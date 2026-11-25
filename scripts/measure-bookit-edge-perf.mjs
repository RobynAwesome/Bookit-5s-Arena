// Conditional web-performance telemetry + screenshot harness on Microsoft Edge (production `next start`, disposable MongoMemoryReplSet).
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { MongoMemoryReplSet } from 'mongodb-memory-server-core';
import { MongoClient, ObjectId } from 'mongodb';
import { encode } from 'next-auth/jwt';

const picturesDir = 'C:\\Users\\rkhol\\Bookit-5s-Arena\\STRUCTURE\\18-AUDITS\\PICTURES';
const receiptPath = 'C:\\Users\\rkhol\\Bookit-5s-Arena\\STRUCTURE\\18-AUDITS\\DOCUMENTS\\2026-11-25_EDGE_PERF_MEASUREMENT.json';
const edgePath = process.env.BOOKIT_REPAIR_BROWSER || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const secret = 'disposable-edge-perf-measurement-secret';

const probe = net.createServer();
await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
const port = probe.address().port;
await new Promise(resolve => probe.close(resolve));
const origin = `http://127.0.0.1:${port}`;

let mongo, client, app, browser;
const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bookit-edge-perf-'));

try {
  await fs.mkdir(picturesDir, { recursive: true });
  await fs.mkdir(path.dirname(receiptPath), { recursive: true });

  mongo = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: 'wiredTiger', args: process.platform === 'win32' ? [] : ['--nounixsocket'] },
  });
  const uri = mongo.getUri('bookit_edge_perf');
  client = await new MongoClient(uri).connect();
  const db = client.db();

  const ownerId = new ObjectId();
  const playerId = new ObjectId();
  const court1Id = new ObjectId();
  const court2Id = new ObjectId();

  await db.collection('users').insertMany([
    { _id: ownerId, name: 'Perf Venue Owner', email: 'owner@example.invalid', roles: ['user', 'admin'], activeRole: 'admin' },
    { _id: playerId, name: 'Perf Player', email: 'player@example.invalid', roles: ['user'], activeRole: 'user' },
  ]);
  await db.collection('courts').insertMany([
    {
      _id: court1Id,
      name: 'Main Arena Pitch A',
      description: 'FIFA-grade 5v5 synthetic turf with floodlights.',
      address: 'Milnerton Sports Precinct',
      price_per_hour: 400,
      image: 'court-1.jpg',
      amenities: ['Floodlights', 'Change Rooms', 'Parking'],
      active: true,
      owner: ownerId,
      businessName: 'Fives Arena',
      venueName: 'Milnerton Flagship',
    },
    {
      _id: court2Id,
      name: 'Rooftop Cage Pitch B',
      description: 'Fast-paced caged 5s court with rebound walls.',
      address: 'Milnerton Sports Precinct',
      price_per_hour: 420,
      image: 'court-2.jpg',
      amenities: ['Floodlights', 'Scoreboard'],
      active: true,
      owner: ownerId,
      businessName: 'Fives Arena',
      venueName: 'Milnerton Flagship',
    },
  ]);

  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(RESEND|GMAIL|GOOGLE|FACEBOOK|WHATSAPP|SMS_|PAYSTACK|STRIPE)/.test(key)) env[key] = '';
  }
  Object.assign(env, {
    MONGODB_URI: uri,
    MONGODB_DIRECT_URI: uri,
    MONGODB_URI_DIRECT: uri,
    DATABASE_URL: uri,
    NEXTAUTH_URL: origin,
    NEXTAUTH_SECRET: secret,
    AUTH_SECRET: secret,
    BOOKIT_SANDBOX: 'false',
    BOOKING_COMMUNICATIONS_ENABLED: 'false',
    NEXT_TELEMETRY_DISABLED: '1',
    VERCEL_ENV: 'development',
    VERCEL_URL: '',
  });

  const logHandle = await fs.open(path.join(tmpDir, 'next-start.log'), 'w');
  app = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'start', '-p', String(port), '-H', '127.0.0.1'], {
    env,
    stdio: ['ignore', logHandle.fd, logHandle.fd],
  });

  let ready = false;
  for (let i = 0; i < 60; i += 1) {
    if (app.exitCode !== null) throw new Error('next start exited early');
    try {
      if ((await fetch(`${origin}/api/courts`)).ok) {
        ready = true;
        break;
      }
    } catch {}
    await delay(500);
  }
  assert(ready, 'Production server did not become ready');

  const { chromium } = await import('playwright');
  browser = await chromium.launch({ executablePath: edgePath });

  const attachPerfScript = async (context) => {
    await context.addInitScript(() => {
      localStorage.setItem('cookie_consent', 'declined');
      localStorage.setItem('5s_newsletter_dismissed_forever', 'true');
      localStorage.setItem('5sa_hide_welcome_popup', 'true');
      window.__perf = { cls: 0, longtasks: [] };
      try {
        new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            if (!entry.hadRecentInput) window.__perf.cls += entry.value;
          }
        }).observe({ type: 'layout-shift', buffered: true });
      } catch {}
      try {
        new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            window.__perf.longtasks.push(Math.round(entry.duration));
          }
        }).observe({ type: 'longtask', buffered: true });
      } catch {}
    });
  };

  // 1. Desktop 1440x900
  const desktopCtx = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1440, height: 900 } });
  await attachPerfScript(desktopCtx);
  await desktopCtx.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  const dPage = await desktopCtx.newPage();
  const desktopErrors = [];
  dPage.on('pageerror', e => desktopErrors.push(e.message));
  await dPage.goto(`${origin}/`, { waitUntil: 'networkidle' });
  await dPage.locator('#courts').scrollIntoViewIfNeeded();
  await dPage.locator(':text("Main Arena Pitch A"):visible').first().waitFor();
  await dPage.screenshot({ path: path.join(picturesDir, '2026-11-25_edge_desktop_home.png'), fullPage: false });
  const desktopMetrics = await dPage.evaluate(() => ({
    overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
    cls: Number(window.__perf.cls.toFixed(4)),
    longtaskCount: window.__perf.longtasks.length,
    tbtApproxMs: window.__perf.longtasks.reduce((sum, d) => sum + Math.max(0, d - 50), 0),
  }));
  assert.equal(desktopMetrics.overflow, false, 'Desktop / overflow');
  assert.deepEqual(desktopErrors, []);
  await desktopCtx.close();

  // 2. Throttled Mobile 390x844 (4x CPU throttle via CDP) + rAF smooth-scroll + calendar
  const playerJwt = await encode({
    token: {
      sub: String(playerId),
      id: String(playerId),
      name: 'Perf Player',
      email: 'player@example.invalid',
      roles: ['user'],
      activeRole: 'user',
      role: 'user',
    },
    secret,
  });
  const mobileCtx = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 390, height: 844 } });
  await attachPerfScript(mobileCtx);
  await mobileCtx.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await mobileCtx.addCookies([{ name: 'next-auth.session-token', value: playerJwt, url: origin }]);
  const mPage = await mobileCtx.newPage();
  const cdp = await mobileCtx.newCDPSession(mPage);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  const mobileErrors = [];
  mPage.on('pageerror', e => mobileErrors.push(e.message));

  await mPage.goto(`${origin}/courts`, { waitUntil: 'networkidle' });
  await mPage.locator(':text("Main Arena Pitch A"):visible').first().waitFor();
  const courtsScrollRaf = await mPage.evaluate(async () => {
    const deltas = [];
    let last = performance.now();
    await new Promise((resolve) => {
      let step = 0;
      const tick = (now) => {
        deltas.push(now - last);
        last = now;
        step += 1;
        window.scrollBy(0, 12);
        if (step < 45) requestAnimationFrame(tick);
        else resolve();
      };
      requestAnimationFrame(tick);
    });
    const sorted = deltas.slice(1).sort((a, b) => a - b);
    const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] || 0;
    const max = sorted[sorted.length - 1] || 0;
    return {
      overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
      cls: Number(window.__perf.cls.toFixed(4)),
      longtaskCount: window.__perf.longtasks.length,
      tbtApproxMs: window.__perf.longtasks.reduce((sum, d) => sum + Math.max(0, d - 50), 0),
      rafP95Ms: Number(p95.toFixed(2)),
      rafMaxMs: Number(max.toFixed(2)),
    };
  });
  await mPage.evaluate(() => window.scrollTo(0, 0));
  await mPage.screenshot({ path: path.join(picturesDir, '2026-11-25_edge_mobile_courts.png'), fullPage: false });
  assert.equal(courtsScrollRaf.overflow, false, 'Mobile /courts overflow');

  await mPage.goto(`${origin}/book?courtId=${String(court1Id)}`, { waitUntil: 'networkidle' });
  await mPage.getByText('Booking as Perf Player').waitFor();
  await mPage.locator('#booking-date').click();
  await mPage.locator('[role="dialog"][aria-label="Choose booking date"]').waitFor();
  const bookCalendarMetrics = await mPage.evaluate(() => ({
    overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
    cls: Number(window.__perf.cls.toFixed(4)),
    longtaskCount: window.__perf.longtasks.length,
    tbtApproxMs: window.__perf.longtasks.reduce((sum, d) => sum + Math.max(0, d - 50), 0),
  }));
  await mPage.screenshot({ path: path.join(picturesDir, '2026-11-25_edge_mobile_book_calendar.png'), fullPage: false });
  assert.equal(bookCalendarMetrics.overflow, false, 'Mobile /book calendar overflow');
  assert.deepEqual(mobileErrors, []);
  await mobileCtx.close();

  // 3. Reduced motion parity
  const reducedCtx = await browser.newContext({
    serviceWorkers: 'block',
    viewport: { width: 390, height: 844 },
    reducedMotion: 'reduce',
  });
  await attachPerfScript(reducedCtx);
  await reducedCtx.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  const rPage = await reducedCtx.newPage();
  await rPage.goto(`${origin}/`, { waitUntil: 'networkidle' });
  const reducedMetrics = await rPage.evaluate(() => ({
    reducedMotionMatches: window.matchMedia('(prefers-reduced-motion: reduce)').matches,
    overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
    cls: Number(window.__perf.cls.toFixed(4)),
  }));
  assert.equal(reducedMetrics.reducedMotionMatches, true);
  assert.equal(reducedMetrics.overflow, false);
  await reducedCtx.close();

  const report = {
    measuredAt: new Date().toISOString(),
    browser: path.basename(edgePath),
    serverMode: 'next start (production build)',
    cpuThrottlingRateMobile: 4,
    desktopHome: desktopMetrics,
    mobileCourts4xCpu: courtsScrollRaf,
    mobileBookCalendar4xCpu: bookCalendarMetrics,
    mobileReducedMotion: reducedMetrics,
    screenshots: [
      '2026-11-25_edge_desktop_home.png',
      '2026-11-25_edge_mobile_courts.png',
      '2026-11-25_edge_mobile_book_calendar.png',
    ],
  };
  await fs.writeFile(receiptPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
  console.log('EDGE_PERF_OK', JSON.stringify(report));
} finally {
  await browser?.close().catch(() => {});
  if (app && app.exitCode === null) app.kill('SIGTERM');
  await client?.close().catch(() => {});
  await mongo?.stop().catch(() => {});
  await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
}
