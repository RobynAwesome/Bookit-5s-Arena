import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";

const ROOT = process.cwd();
const SOURCE_LOGO = path.join(ROOT, "public/images/logo.png");
const BRAND_DIR = path.join(ROOT, "public/images/brand");
const ICONS_DIR = path.join(ROOT, "public/icons");
const FAVICON_ICO = path.join(ROOT, "app/favicon.ico");
const DARK_BG = { r: 3, g: 7, b: 18, alpha: 1 }; // #030712
const TRANSPARENT_BG = { r: 0, g: 0, b: 0, alpha: 0 };

function luminance(r, g, b) {
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

async function trimAndPadSquare(rawBuffer, width, height, channels, targetSize, padFraction = 0.06) {
  const trimmed = await sharp(rawBuffer, { raw: { width, height, channels } })
    .trim()
    .toBuffer({ resolveWithObject: true });

  const maxSide = Math.max(trimmed.info.width, trimmed.info.height);
  const pad = Math.round(maxSide * padFraction);
  const squareSide = maxSide + pad * 2;
  const padLeft = Math.floor((squareSide - trimmed.info.width) / 2);
  const padRight = squareSide - trimmed.info.width - padLeft;
  const padTop = Math.floor((squareSide - trimmed.info.height) / 2);
  const padBottom = squareSide - trimmed.info.height - padTop;

  return sharp(trimmed.data, {
    raw: {
      width: trimmed.info.width,
      height: trimmed.info.height,
      channels: trimmed.info.channels,
    },
  })
    .extend({
      top: padTop,
      bottom: padBottom,
      left: padLeft,
      right: padRight,
      background: TRANSPARENT_BG,
    })
    .resize(targetSize, targetSize, { fit: "contain", background: TRANSPARENT_BG })
    .png()
    .toBuffer();
}

async function renderContainedSquare(markBuffer, size, ratio, background) {
  const innerSize = Math.max(1, Math.round(size * ratio));
  const resizedMark = await sharp(markBuffer)
    .resize(innerSize, innerSize, { fit: "contain", background: TRANSPARENT_BG })
    .png()
    .toBuffer();

  return sharp({
    create: {
      width: size,
      height: size,
      channels: 4,
      background,
    },
  })
    .composite([{ input: resizedMark, gravity: "center" }])
    .png()
    .toBuffer();
}

function buildIcoFromPngs(entries) {
  const count = entries.length;
  const headerSize = 6;
  const dirEntrySize = 16;
  let offset = headerSize + dirEntrySize * count;

  const header = Buffer.alloc(headerSize);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(count, 4);

  const dirBuffers = [];
  const dataBuffers = [];

  for (const { size, buffer } of entries) {
    const dir = Buffer.alloc(dirEntrySize);
    dir.writeUInt8(size >= 256 ? 0 : size, 0);
    dir.writeUInt8(size >= 256 ? 0 : size, 1);
    dir.writeUInt8(0, 2);
    dir.writeUInt8(0, 3);
    dir.writeUInt16LE(1, 4);
    dir.writeUInt16LE(32, 6);
    dir.writeUInt32LE(buffer.length, 8);
    dir.writeUInt32LE(offset, 12);
    offset += buffer.length;
    dirBuffers.push(dir);
    dataBuffers.push(buffer);
  }

  return Buffer.concat([header, ...dirBuffers, ...dataBuffers]);
}

async function main() {
  await mkdir(BRAND_DIR, { recursive: true });
  await mkdir(ICONS_DIR, { recursive: true });

  const { data: srcData, info } = await sharp(SOURCE_LOGO)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const { width, height, channels } = info;

  // 1. Extract text-free figure mark ("5" + players)
  // Blue figure lives at x<=539 with high saturation (b > r); neutral dark "FIVES" starts at x>=600;
  // orange "arena" sits strictly inside x>=580, y>=330 (below the upper-right orange wing tip).
  const markRaw = Buffer.from(srcData);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * channels;
      const r = markRaw[idx];
      const g = markRaw[idx + 1];
      const b = markRaw[idx + 2];
      const a = markRaw[idx + 3];
      if (a === 0) continue;
      const maxC = Math.max(r, g, b);
      const sat = maxC - Math.min(r, g, b);
      const isRightOfWingText = x >= 610 && y >= 305;
      const isFLeftEdge = x >= 595 && y >= 290 && sat < 55;
      const isBelowWingText = x >= 580 && y >= 330;
      if (isRightOfWingText || isFLeftEdge || isBelowWingText) {
        markRaw[idx + 3] = 0;
      }
    }
  }

  const markBuffer = await trimAndPadSquare(markRaw, width, height, channels, 1024, 0.06);
  await writeFile(path.join(BRAND_DIR, "mark.png"), markBuffer);

  // 2. Recolor neutral dark "FIVES" wordmark (x>=590, y<=445) for dark UI surfaces without touching blue/orange strokes
  const darkLogoRaw = Buffer.from(srcData);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * channels;
      const r = darkLogoRaw[i];
      const g = darkLogoRaw[i + 1];
      const b = darkLogoRaw[i + 2];
      const a = darkLogoRaw[i + 3];
      if (a === 0) continue;
      const maxC = Math.max(r, g, b);
      const sat = maxC - Math.min(r, g, b);
      if (x >= 590 && y >= 290 && y <= 445 && sat < 40 && luminance(r, g, b) < 120) {
        darkLogoRaw[i] = 248;
        darkLogoRaw[i + 1] = 250;
        darkLogoRaw[i + 2] = 252;
      }
    }
  }

  const trimmedDarkLogo = await sharp(darkLogoRaw, { raw: { width, height, channels } })
    .trim()
    .toBuffer({ resolveWithObject: true });
  const padX = Math.round(trimmedDarkLogo.info.width * 0.04);
  const padY = Math.round(trimmedDarkLogo.info.height * 0.04);

  await sharp(trimmedDarkLogo.data, {
    raw: {
      width: trimmedDarkLogo.info.width,
      height: trimmedDarkLogo.info.height,
      channels: trimmedDarkLogo.info.channels,
    },
  })
    .extend({
      top: padY,
      bottom: padY,
      left: padX,
      right: padX,
      background: TRANSPARENT_BG,
    })
    .png()
    .toFile(path.join(BRAND_DIR, "logo-on-dark.png"));

  // 3. Generate PWA icons on #030712
  for (const size of [48, 72, 96, 128, 144, 192, 256, 384, 512]) {
    const buf = await renderContainedSquare(markBuffer, size, 0.8, DARK_BG);
    await writeFile(path.join(ICONS_DIR, `icon-${size}x${size}.png`), buf);
  }

  await writeFile(
    path.join(ICONS_DIR, "icon-maskable-512x512.png"),
    await renderContainedSquare(markBuffer, 512, 0.6, DARK_BG),
  );

  await writeFile(
    path.join(ICONS_DIR, "apple-touch-icon.png"),
    await renderContainedSquare(markBuffer, 180, 0.78, DARK_BG),
  );

  // 4. Transparent favicons & multi-resolution ICO
  const fav16 = await renderContainedSquare(markBuffer, 16, 0.96, TRANSPARENT_BG);
  const fav32 = await renderContainedSquare(markBuffer, 32, 0.96, TRANSPARENT_BG);
  const fav48 = await renderContainedSquare(markBuffer, 48, 0.96, TRANSPARENT_BG);

  await writeFile(path.join(ICONS_DIR, "favicon-32x32.png"), fav32);
  await writeFile(path.join(ICONS_DIR, "favicon-48x48.png"), fav48);
  await writeFile(
    FAVICON_ICO,
    buildIcoFromPngs([
      { size: 16, buffer: fav16 },
      { size: 32, buffer: fav32 },
      { size: 48, buffer: fav48 },
    ]),
  );

  const darkMeta = await sharp(path.join(BRAND_DIR, "logo-on-dark.png")).metadata();
  console.log(
    `Generated brand icons successfully. mark=1024x1024, logo-on-dark=${darkMeta.width}x${darkMeta.height}`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
