/**
 * Prefer real court photos over SVG placeholders shipped for empty-cache recovery.
 */
export function normalizeCourtImageFilename(filename) {
  if (!filename || typeof filename !== 'string') return filename;
  const trimmed = filename.trim();
  if (!trimmed || trimmed === 'court-default.jpg') return 'court-1.jpg';
  if (/^court-[1-4]\.svg$/i.test(trimmed)) {
    return trimmed.replace(/\.svg$/i, '.jpg');
  }
  return trimmed;
}

export function courtImageUrl(filename) {
  const normalized = normalizeCourtImageFilename(filename);
  return normalized ? `/images/courts/${normalized}` : '';
}

export function courtImageFallbackUrl(filename) {
  if (!filename || typeof filename !== 'string') return '/images/courts/court-1.jpg';
  if (/^court-[1-4]\.jpg$/i.test(filename)) {
    return `/images/courts/${filename.replace(/\.jpg$/i, '.svg')}`;
  }
  return '/images/courts/court-1.jpg';
}
