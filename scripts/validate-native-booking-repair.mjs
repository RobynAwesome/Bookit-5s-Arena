// Exercises the real Next routes and database engine using only disposable local data.
import assert from 'node:assert/strict';
import { MongoMemoryReplSet } from 'mongodb-memory-server-core';
import { MongoClient, ObjectId } from 'mongodb';
import { encode } from 'next-auth/jwt';
import { spawn } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { validateGuestManagement } from './guest-management-regression.mjs';

const output = process.env.BOOKIT_REPAIR_RECEIPT || 'docs/hackathon-build/native-repair-receipt.json';
const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bookit-native-regression-'));
const checks = [];
const pass = name => { checks.push(name); console.log('PASS ' + name); };
let mongo, client, app, helperMongo, browser;
const inbox = [];
const smtp = net.createServer(socket => {
  let pending = '', data = false, body = '', recipient = '';
  socket.setEncoding('utf8'); socket.write('220 bookit-test ESMTP\r\n');
  socket.on('data', chunk => {
    pending += chunk;
    while (pending.includes('\r\n')) {
      const end = pending.indexOf('\r\n'), line = pending.slice(0, end); pending = pending.slice(end + 2);
      if (data) {
        if (line === '.') { inbox.push({ recipient, raw: body }); data = false; body = ''; socket.write('250 Captured\r\n'); }
        else body += line + '\r\n';
      } else if (/^(EHLO|HELO)/i.test(line)) socket.write('250 bookit-test\r\n');
      else if (/^RCPT TO:/i.test(line)) { recipient = line.match(/<([^>]+)>/)?.[1] || ''; socket.write('250 OK\r\n'); }
      else if (/^DATA$/i.test(line)) { data = true; socket.write('354 Send data\r\n'); }
      else if (/^QUIT$/i.test(line)) socket.end('221 Bye\r\n');
      else socket.write('250 OK\r\n');
    }
  }); socket.on('error', () => {});
});
await new Promise(resolve => smtp.listen(0, '127.0.0.1', resolve));

const probe = net.createServer();
await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
const port = probe.address().port;
await new Promise(resolve => probe.close(resolve));
const origin = 'http://127.0.0.1:' + port;
const secret = 'disposable-native-bookit-regression-secret';
let ip = 0;
async function request(url, body, cookie, method = body ? 'POST' : 'GET', headers = {}) {
  const response = await fetch(origin + url, { method, headers: { 'Content-Type': 'application/json',
    'x-forwarded-for': '127.1.0.' + (++ip), ...(cookie ? { cookie } : {}), ...headers },
    ...(body ? { body: JSON.stringify(body) } : {}) });
  const text = await response.text();
  return { status: response.status, body: JSON.parse(text) };
}
try {
  mongo = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: 'wiredTiger', args: process.platform === 'win32' ? [] : ['--nounixsocket'] },
  });
  const uri = mongo.getUri('bookit_native_regression');
  assert.match(uri, /^mongodb:\/\/127\.0\.0\.1:/);
  client = await new MongoClient(uri).connect();
  const db = client.db();
  const owner = new ObjectId(), stranger = new ObjectId(), player = new ObjectId(), manager = new ObjectId();
  const superAdmin = new ObjectId(), guard = new ObjectId(), viewer = new ObjectId();
  await db.collection('users').insertMany([
    { _id: owner, name: 'Isolated Operator', email: 'owner@example.invalid', roles: ['user', 'admin'] },
    { _id: stranger, name: 'Other Operator', email: 'other@example.invalid', roles: ['user', 'admin'] },
    { _id: player, name: 'Isolated Player', email: 'player@example.invalid', roles: ['user'] },
    { _id: manager, name: 'Isolated Manager', email: 'manager@example.invalid', roles: ['user', 'manager'] },
    { _id: guard, name: 'Venue Guard', email: 'guard@companyb.invalid', roles: ['user'] },
    { _id: viewer, name: 'Venue Viewer', email: 'viewer@companyb.invalid', roles: ['user', 'security_guard'] },
    { _id: superAdmin, name: 'Super Admin', email: 'rkholofelo@gmail.com', roles: ['user', 'security_guard', 'manager', 'admin'] },
  ]);
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(RESEND|GMAIL|GOOGLE|FACEBOOK|WHATSAPP|SMS_|PAYSTACK|STRIPE)/.test(key)) env[key] = '';
  Object.assign(env, { MONGODB_URI: uri, MONGODB_DIRECT_URI: uri, MONGODB_URI_DIRECT: uri, DATABASE_URL: uri,
    NEXTAUTH_URL: origin, NEXTAUTH_SECRET: secret, AUTH_SECRET: secret, BOOKIT_SANDBOX: 'true',
    VERCEL_ENV: 'development', VERCEL_URL: '',
    BOOKING_COMMUNICATIONS_ENABLED: 'false', NEXT_TELEMETRY_DISABLED: '1',
    BOOKIT_EMAIL_MODE: 'sandbox', BOOKIT_TEST_SMTP_PORT: String(smtp.address().port),
    BOOKIT_TEST_EMAIL_ALLOWLIST: 'guest@example.invalid,other@example.invalid,owner@example.invalid,player@example.invalid,venue@example.invalid,north@companyb.invalid,south@companyb.invalid,guard@companyb.invalid,viewer@companyb.invalid,manager@example.invalid',
    BOOKING_BUSINESS_EMAIL: 'venue@example.invalid', BOOKING_EMAIL_FROM: 'Bookit <test@example.invalid>' });
  const log = await fs.open(path.join(dir, 'next.log'), 'a');
  app = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'dev', '-p', String(port), '-H', '127.0.0.1'],
    { env, stdio: ['ignore', 'pipe', 'pipe'] });
  app.stdout.on('data', data => log.write(data)); app.stderr.on('data', data => log.write(data));
  let ready = false;
  for (let i = 0; i < 90; i++) {
    if (app.exitCode !== null) throw new Error('App exited; ' + dir);
    try { if ((await fetch(origin + '/api/courts')).ok) { ready = true; break; } } catch {}
    await delay(1000);
  }
  assert(ready, 'Native app did not start; ' + dir);
  const jwt = await encode({ token: { sub: String(owner), id: String(owner), email: 'owner@example.invalid',
    name: 'Isolated Operator', roles: ['user', 'admin'], activeRole: 'admin', role: 'admin' }, secret });
  const cookie = 'next-auth.session-token=' + jwt;
  const otherJwt = await encode({ token: { sub: String(stranger), id: String(stranger),
    email: 'other@example.invalid', roles: ['user', 'admin'], activeRole: 'admin', role: 'admin' }, secret });
  const otherCookie = 'next-auth.session-token=' + otherJwt;
  const playerJwt = await encode({ token: { sub: String(player), id: String(player),
    name: 'Isolated Player', email: 'player@example.invalid', roles: ['user'], activeRole: 'user', role: 'user' }, secret });
  const playerCookie = 'next-auth.session-token=' + playerJwt;
  const managerJwt = await encode({ token: { sub: String(manager), id: String(manager),
    name: 'Isolated Manager', email: 'manager@example.invalid', roles: ['user', 'manager'], activeRole: 'manager', role: 'manager' }, secret });
  const managerCookie = 'next-auth.session-token=' + managerJwt;
  const superJwt = await encode({ token: { sub: String(superAdmin), id: String(superAdmin),
    name: 'Super Admin', email: 'rkholofelo@gmail.com', roles: ['user', 'security_guard', 'manager', 'admin'], activeRole: 'admin', role: 'admin' }, secret });
  const superCookie = 'next-auth.session-token=' + superJwt;

  assert.equal((await request('/api/courts', { name: 'Player Denied', price_per_hour: 400 }, playerCookie)).status, 403);
  assert.equal((await request('/api/courts', { name: 'Manager Denied', price_per_hour: 400 }, managerCookie)).status, 403);
  assert.equal((await request('/api/courts?mine=true', null, playerCookie)).status, 403);
  assert.equal((await request('/api/courts?mine=true', null, managerCookie)).status, 403);

  const createdCourt = await request('/api/courts', { name: 'Native Test Court', price_per_hour: 400,
    image: 'court-1.jpg', amenities: ['Floodlights'], address: 'Isolated fixture only' }, cookie);
  assert.equal(createdCourt.status, 201, JSON.stringify(createdCourt));
  assert.equal(createdCourt.body.price_per_hour, 400);
  const courtId = createdCourt.body._id;
  assert.equal((await request('/api/courts')).body.length, 1);
  assert.equal((await request('/api/courts?mine=true', null, cookie)).body.length, 1);
  assert.equal((await request('/api/courts?mine=true', null, otherCookie)).body.length, 0);
  assert.equal((await request('/api/courts/' + courtId, { price_per_hour: 999 }, otherCookie, 'PUT')).status, 403);
  assert.equal((await request('/api/courts/' + courtId, null, otherCookie, 'DELETE')).status, 403);
  assert.equal((await request('/api/courts/' + courtId, { price_per_hour: 999 }, managerCookie, 'PUT')).status, 403);

  const otherCourt = await request('/api/courts', { name: 'Company B Court', price_per_hour: 550,
    image: 'court-2.jpg', address: 'Company B Venue' }, otherCookie);
  assert.equal(otherCourt.status, 201, JSON.stringify(otherCourt));
  const otherCourtId = otherCourt.body._id;
  assert.equal((await request('/api/courts')).body.length, 2);
  assert.deepEqual((await request('/api/courts?mine=true', null, otherCookie)).body.map(c => c._id), [otherCourtId]);
  assert.equal((await request('/api/courts/' + otherCourtId, { price_per_hour: 600 }, otherCookie, 'PUT')).body.price_per_hour, 600);
  assert.equal((await request('/api/courts?mine=true', null, superCookie)).body.length, 2);
  assert.equal((await request('/api/courts/' + otherCourtId, null, otherCookie, 'DELETE')).status, 200);
  assert.equal((await request('/api/courts')).body.length, 1);
  pass('Multi-role and company ownership rules scope court CRUD and public discovery');

  const playerInput = { courtId, date: '2030-01-10', start_time: '10:00', duration: 1, payAtVenue: true };
  const playerKey = { 'idempotency-key': 'native-player-retry-01' };
  assert.equal((await request('/api/bookings', playerInput, null, 'POST', playerKey)).status, 401);
  let playerSave;
  if (process.env.BOOKIT_REPAIR_BROWSER) {
    const { chromium } = await import('playwright');
    browser = await chromium.launch(process.env.BOOKIT_REPAIR_BROWSER === 'playwright'
      ? {} : { executablePath: process.env.BOOKIT_REPAIR_BROWSER });
    const context = await browser.newContext({ serviceWorkers: 'block' });
    context.setDefaultNavigationTimeout(180_000);
    context.setDefaultTimeout(120_000);
    await context.addInitScript(() => {
      localStorage.setItem('cookie_consent', 'declined');
      localStorage.setItem('5s_newsletter_dismissed_forever', 'true');
      localStorage.setItem('5sa_hide_welcome_popup', 'true');
      window.bookitTestFetch = window.fetch.bind(window);
    });
    await context.route('**/*', route => new URL(route.request().url()).origin === origin
      ? route.continue() : route.abort());
    await context.addCookies([{ name: 'next-auth.session-token', value: playerJwt, url: origin }]);
    const page = await context.newPage();
    const diagnostics = [];
    page.on('pageerror', error => diagnostics.push(error.message));
    page.on('requestfailed', request => {
      if (new URL(request.url()).origin === origin) diagnostics.push(request.failure()?.errorText);
    });
    await page.goto(origin + '/book?courtId=' + courtId, { waitUntil: 'domcontentloaded' });
    await page.getByText('Booking as Isolated Player').waitFor();
    await page.getByRole('button', { name: /Native Test Court/ }).click();
    await page.getByLabel('Date', { exact: true }).fill(playerInput.date);
    await page.getByRole('button', { name: '10am', exact: true }).click();
    // Use the browser's own transport on loopback, without Vercel's hosted challenge.
    // The form, session cookie, API and MongoDB remain real.
    await page.evaluate(() => { window.fetch = window.bookitTestFetch; });
    const [response] = await Promise.all([
      page.waitForResponse(response => response.request().method() === 'POST' &&
        new URL(response.url()).pathname.startsWith('/api/bookings')),
      page.getByRole('button', { name: /Reserve court/ }).click({ timeout: 8000 }),
    ]).catch(async error => {
      const alerts = await page.getByRole('alert').allTextContents();
      throw new Error([...alerts, ...diagnostics, error.message].join('\n'));
    });
    assert.equal(new URL(response.url()).pathname, '/api/bookings');
    playerKey['idempotency-key'] = response.request().headers()['idempotency-key'];
    playerSave = { status: response.status(), body: await response.json() };
    await page.getByRole('heading', { name: 'Reservation saved' }).waitFor();
    await page.getByRole('link', { name: 'View my bookings' }).waitFor();
    await context.close();
    pass('Signed-in player clicks a real court slot in the browser and receives a native reservation reference');
  } else {
    playerSave = await request('/api/bookings', playerInput, playerCookie, 'POST', playerKey);
  }
  assert.equal(playerSave.status, 201, JSON.stringify(playerSave));
  const playerId = playerSave.body._id;
  assert.equal(playerSave.body.paymentStatus, 'reserved');
  assert.equal(String((await db.collection('bookings').findOne({ _id: new ObjectId(playerId) })).user), String(player));
  const playerReplay = await request('/api/bookings', playerInput, playerCookie, 'POST', playerKey);
  assert.equal(playerReplay.status, 200);
  assert.equal(playerReplay.body._id, playerId);
  assert((await request('/api/bookings', null, playerCookie)).body.some(row => row._id === playerId));
  assert(!(await request('/api/bookings', null, cookie)).body.some(row => row._id === playerId));
  assert((await request('/api/admin/bookings', null, cookie)).body.some(row => row._id === playerId));
  assert.equal((await request('/api/admin/bookings', null, playerCookie)).status, 403);
  const stats = await request('/api/admin/stats', null, cookie);
  assert.equal(stats.status, 200, JSON.stringify(stats));
  assert(stats.body.recentBookings.some(row => row._id === playerId && row.total_price === 400));
  assert.equal(stats.body.paidRevenue, 0);
  const otherStats = await request('/api/admin/stats', null, otherCookie);
  assert.equal(otherStats.status, 200, JSON.stringify(otherStats));
  assert.equal(otherStats.body.totalCourts, 0);
  assert.equal(otherStats.body.totalBookings, 0);
  assert.equal((await request('/api/admin/stats', null, managerCookie)).status, 403);
  assert.equal((await request('/api/admin/rights/users/' + player + '/roles', { roles: ['user', 'manager'] }, cookie, 'PATCH')).status, 403);
  const rolePatch = await request('/api/admin/rights/users/' + player + '/roles', { roles: ['user', 'manager'] }, superCookie, 'PATCH');
  assert.equal(rolePatch.status, 200, JSON.stringify(rolePatch));
  assert.deepEqual(rolePatch.body.user.roles, ['user', 'manager']);
  assert(inbox.some(mail => mail.recipient === 'player@example.invalid' && mail.raw.includes(playerId)));
  pass('Player reservation, private history, company-scoped stats, rights assignment and email share the saved booking');

  let operatorContext, operatorPage, operatorStatus;
  if (browser) {
    operatorContext = await browser.newContext({ serviceWorkers: 'block' });
    operatorContext.setDefaultNavigationTimeout(180_000);
    operatorContext.setDefaultTimeout(30_000);
    await operatorContext.addInitScript(() => localStorage.setItem('cookie_consent', 'declined'));
    await operatorContext.route('**/*', route => new URL(route.request().url()).origin === origin
      ? route.continue() : route.abort());
    await operatorContext.addCookies([{ name: 'next-auth.session-token', value: jwt, url: origin }]);
    operatorPage = await operatorContext.newPage();
    const featuresLoaded = operatorPage.waitForResponse(
      response => new URL(response.url()).pathname === '/api/user/features' && response.status() === 200,
      { timeout: 90_000 },
    );
    await operatorPage.goto(origin + '/admin/bookings', { waitUntil: 'domcontentloaded' });
    await featuresLoaded;
    const row = operatorPage.getByRole('row').filter({ hasText: playerId });
    await row.getByText('Isolated Player', { exact: true }).waitFor();
    operatorStatus = row.getByRole('combobox');
    assert.equal(await operatorStatus.inputValue(), 'pending');
    pass('The operator opens Manage Bookings and sees the same player reservation');
  }

  const features = db.collection('featureaccesses');
  const restrictions = [
    { featureKey: 'admin.bookings.view', defaultEnabled: true, roleOverrides: { admin: false }, userOverrides: { [owner]: true } },
    { featureKey: 'admin.bookings.edit', defaultEnabled: true, userOverrides: { [owner]: false } },
    { featureKey: 'admin.bookings.payment', defaultEnabled: false },
    { featureKey: 'admin.courts.manage', defaultEnabled: true, userOverrides: { [owner]: false } },
  ];
  if (operatorPage) {
    // Revoke the grant between the dashboard's display and the server's check.
    await operatorPage.route(origin + '/api/admin/bookings/' + playerId, async route => {
      await features.insertMany(restrictions);
      await route.continue();
    }, { times: 1 });
    await operatorStatus.selectOption('confirmed');
    await operatorPage.getByRole('alert').filter({ hasText: 'You do not have permission for this booking action.' }).waitFor();
    assert.equal(await operatorStatus.inputValue(), 'pending');
    await operatorContext.close();
    pass('When a grant is revoked after loading the dashboard, the rejected change stays pending on screen');
  } else {
    await features.insertMany(restrictions);
  }
  const flags = await request('/api/user/features', null, cookie);
  assert.equal(flags.body['admin.bookings.view'], true);
  assert.equal(flags.body['admin.bookings.edit'], false);
  assert.equal((await request('/api/admin/bookings', null, cookie)).status, 200);
  assert.equal((await request('/api/admin/bookings', null, 'next-auth.session-token=' + otherJwt)).status, 403);
  assert.equal((await request('/api/admin/bookings/' + playerId, { status: 'confirmed' }, cookie, 'PATCH')).status, 403);
  assert.equal((await request('/api/admin/bookings/' + playerId + '/payment', { paymentStatus: 'paid' }, cookie, 'PATCH')).status, 403);
  assert.equal((await request('/api/courts?mine=true', null, cookie)).status, 403);
  assert.equal((await request('/api/courts', { name: 'Blocked Court', price_per_hour: 450 }, cookie)).status, 403);
  assert.equal((await request('/api/courts/' + courtId, { price_per_hour: 450 }, cookie, 'PUT')).status, 403);
  const unchanged = await db.collection('bookings').findOne({ _id: new ObjectId(playerId) });
  assert.equal(unchanged.status, 'pending');
  assert.equal(unchanged.paymentStatus, 'reserved');
  await features.deleteMany({});
  pass('Role and account feature grants control operator reads and writes without false saved state');

  const input = { courtId, date: '2030-01-11', start_time: '10:00', duration: 2,
    guestName: 'Native Guest', guestEmail: 'guest@example.invalid', guestPhone: '0712345678' };
  assert.equal((await request('/api/availability?date=2027-02-30')).status, 400);
  assert.equal((await request('/api/bookings/guest', { ...input, date: '2027-02-30' })).status, 400);
  pass('Availability and reservation reject impossible calendar dates');
  const key = { 'idempotency-key': 'native-retry-00000001' };
  const saved = await request('/api/bookings/guest', input, null, 'POST', key);
  assert.equal(saved.status, 201, JSON.stringify(saved));
  const id = saved.body._id, token = saved.body.guestManagementToken;
  assert.deepEqual(saved.body.communicationReceipts.map(row => row.status), ['sent', 'sent']);
  for (const recipient of ['guest@example.invalid', 'venue@example.invalid'])
    assert(inbox.some(mail => mail.recipient === recipient && mail.raw.includes(id)));
  pass('Customer and venue SMTP captures contain the identical saved booking reference');

  assert(token);
  for (const internal of ['guestManagementTokenHash', 'idempotencyKey', 'idempotencyFingerprint']) assert.equal(saved.body[internal], undefined);
  const stored = await db.collection('bookings').findOne({ _id: new ObjectId(id) });
  assert.equal(stored.total_price, 800);
  assert.equal(await db.collection('bookingslotclaims').countDocuments({ booking: stored._id }), 2);
  const operator = await request('/api/admin/bookings', null, cookie);
  assert.equal(operator.status, 200); assert(operator.body.some(row => row._id === id));
  pass('Guest saves native reservation; independent DB, hour ownership and operator records match');
  const replay = await request('/api/bookings/guest', input, null, 'POST', key);
  assert.equal(replay.status, 200, JSON.stringify(replay)); assert.equal(replay.body._id, id);
  for (const field of ['guestEmail', 'guestPhone', 'guestManagementToken', 'guestManagementTokenHash', 'idempotencyKey']) assert.equal(replay.body[field], undefined);
  assert.equal((await request('/api/bookings/guest', { ...input, start_time: '14:00' }, null, 'POST', key)).status, 409);
  const otherIdentity = await request('/api/bookings/guest', { ...input, guestEmail: 'other@example.invalid', start_time: '14:00' }, null, 'POST', key);
  assert.equal(otherIdentity.status, 201, JSON.stringify(otherIdentity)); assert.notEqual(otherIdentity.body._id, id);
  pass('Retry identity and payload are bound; replay exposes no contact or internal token fields');
  const attempts = await Promise.all([
    request('/api/bookings/guest', { ...input, date: '2030-01-12' }),
    request('/api/bookings/guest', { ...input, date: '2030-01-12', start_time: '11:00', duration: 1 }),
  ]);
  assert.deepEqual(attempts.map(r => r.status).sort(), [201, 409], JSON.stringify(attempts));
  assert.equal(await db.collection('bookings').countDocuments({ date: '2030-01-12' }), 1);
  pass('Concurrent overlapping creates commit exactly one booking');
  const headers = { 'x-booking-management-token': token };
  assert.equal((await request('/api/bookings/' + id, null, null, 'GET', headers)).status, 200);
  assert.equal((await request('/api/bookings/' + id, null, null, 'GET', { 'x-booking-management-token': token + 'bad' })).status, 401);
  assert.equal((await request('/api/admin/bookings/' + id, { status: 'confirmed' }, 'next-auth.session-token=' + otherJwt, 'PATCH')).status, 404);
  pass('Guest management requires its token and other arena operators cannot change the booking');
  const timeline = await request('/api/admin/bookings/' + id + '/communications', null, cookie);
  assert.equal(timeline.status, 200); assert.equal(timeline.body.deliveries.length, 2);
  assert(timeline.body.deliveries.every(row => row.status === 'sent'));
  assert.equal((await request('/api/admin/bookings/' + id + '/communications', null, 'next-auth.session-token=' + otherJwt)).status, 404);
  pass('Only the correct arena operator can inspect customer and venue communication receipts');

  const changes = await Promise.all(['14:00', '16:00'].map(start_time => request('/api/bookings/' + id,
    { date: '2030-01-13', start_time, duration: 1 }, null, 'PUT', headers)));
  assert(changes.every(result => [200, 409].includes(result.status)), JSON.stringify(changes));
  assert(changes.some(result => result.status === 200), JSON.stringify(changes));
  const moved = await db.collection('bookings').findOne({ _id: new ObjectId(id) });
  const claims = await db.collection('bookingslotclaims').find({ booking: moved._id }).toArray();
  assert.deepEqual(claims.map(row => row.hour), [moved.start_time]);
  assert(claims.every(row => row.date === moved.date));
  pass('Concurrent edits leave only claims matching the final saved reservation');
  const { default: mongoose } = await import('mongoose');
  helperMongo = mongoose;
  await mongoose.connect(uri);
  await import('../models/Court.js');
  const { default: Booking } = await import('../models/Booking.js');
  const { updateReservation } = await import('../lib/bookings/reservationOwnership.js');
  const snapshots = await Promise.all([Booking.findById(id), Booking.findById(id)]);
  const edits = await Promise.allSettled(snapshots.map((booking, index) => updateReservation({ booking,
    changes: { date: '2030-01-14', start_time: index ? '16:00' : '14:00', duration: 1, total_price: 400 } })));
  assert.equal(edits.filter(result => result.status === 'fulfilled').length, 1,
    edits.map(result => result.status === 'fulfilled' ? 'fulfilled' : result.reason?.stack).join('\n'));
  assert.equal(edits.find(result => result.status === 'rejected').reason.code, 'BOOKING_CHANGED');
  const winner = await db.collection('bookings').findOne({ _id: new ObjectId(id) });
  const owned = await db.collection('bookingslotclaims').find({ booking: winner._id }).toArray();
  assert.deepEqual(owned.map(row => [row.date, row.hour]), [[winner.date, winner.start_time]]);
  Object.assign(moved, winner);
  await mongoose.disconnect();
  pass('Two edits from the same revision accept one winner with no ghost hour claims');

  const paid = await request('/api/admin/bookings/' + id + '/payment', { paymentStatus: 'paid' }, cookie, 'PATCH');
  assert.equal(paid.status, 200, JSON.stringify(paid)); assert.equal(paid.body.booking.paymentStatus, 'paid');
  const paidStats = await request('/api/admin/stats', null, cookie);
  assert.equal(paidStats.status, 200);
  assert.equal(paidStats.body.paidRevenue, moved.total_price);
  const cancelled = await request('/api/admin/bookings/' + id, { status: 'cancelled' }, cookie, 'PATCH');
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled));
  const replacement = await request('/api/bookings/guest', { ...input, date: moved.date, start_time: moved.start_time, duration: 1 });
  assert.equal(replacement.status, 201, JSON.stringify(replacement));
  assert.equal((await request('/api/admin/bookings/' + id, { status: 'confirmed' }, cookie, 'PATCH')).status, 409);
  assert.equal((await db.collection('bookings').findOne({ _id: moved._id })).status, 'cancelled');
  assert.equal(await db.collection('bookingslotclaims').countDocuments({ booking: moved._id }), 0);
  pass('Operator payment persists; cancellation releases capacity; conflicting reactivation rolls back');
  const managedGuestId = await validateGuestManagement({ browser, request, db, inbox, origin, courtId, cookie, input, pass });
  if (browser) {
    const publicContext = await browser.newContext({ serviceWorkers: 'block' });
    publicContext.setDefaultNavigationTimeout(180_000);
    publicContext.setDefaultTimeout(30_000);
    await publicContext.addInitScript(() => {
      localStorage.setItem('cookie_consent', 'declined');
      localStorage.setItem('bookings_tutorial_dismissed', 'true');
      localStorage.setItem('5s_newsletter_dismissed_forever', 'true');
      localStorage.setItem('5sa_hide_welcome_popup', 'true');
    });
    await publicContext.route('**/*', route => new URL(route.request().url()).origin === origin
      ? route.continue() : route.abort());
    const publicPage = await publicContext.newPage();
    await publicPage.goto(origin + '/courts', { waitUntil: 'domcontentloaded' });
    await publicPage.getByRole('heading', { name: 'Native Test Court' }).first().waitFor();
    const courtLink = publicPage.locator(`a[href="/book?courtId=${courtId}"]:visible`).first();
    await courtLink.waitFor();

    const unauthBookings = await fetch(origin + '/bookings', { redirect: 'manual' });
    assert([302, 303, 307, 308].includes(unauthBookings.status), `Expected redirect on unauth /bookings, got ${unauthBookings.status}`);
    assert.match(unauthBookings.headers.get('location') || '', /\/login/, 'Unauthenticated /bookings redirects to /login');
    await publicContext.addCookies([{ name: 'next-auth.session-token', value: playerJwt, url: origin }]);
    await publicPage.goto(origin + '/bookings', { waitUntil: 'domcontentloaded' });
    await publicPage.getByText('Native Test Court').first().waitFor();
    await publicPage.getByRole('button', { name: /BOOK COURT/i }).click();
    await publicPage.getByRole('heading', { name: /CHOOSE YOUR COURT/i }).waitFor();
    await publicPage.getByText('Native Test Court').first().waitFor();
    await publicPage.locator(`a[href="/book?courtId=${courtId}"]`).first().waitFor();
    await publicContext.close();

    await fetch(origin + '/api/user/features', { headers: { cookie } }).catch(() => {});
    const adminCourtsContext = await browser.newContext({ serviceWorkers: 'block' });
    adminCourtsContext.setDefaultNavigationTimeout(180_000);
    adminCourtsContext.setDefaultTimeout(90_000);
    await adminCourtsContext.addInitScript(() => {
      localStorage.setItem('cookie_consent', 'declined');
      localStorage.setItem('5s_newsletter_dismissed_forever', 'true');
      localStorage.setItem('5sa_hide_welcome_popup', 'true');
    });
    await adminCourtsContext.route('**/*', route => new URL(route.request().url()).origin === origin
      ? route.continue() : route.abort());
    await adminCourtsContext.addCookies([{ name: 'next-auth.session-token', value: jwt, url: origin }]);
    const adminCourtsPage = await adminCourtsContext.newPage();
    await adminCourtsPage.goto(origin + '/my-courts', { waitUntil: 'domcontentloaded' });
    await adminCourtsPage.getByText('Native Test Court').first().waitFor();
    await adminCourtsPage.getByRole('link', { name: /Add Court/i }).first().click();
    await adminCourtsPage.waitForURL('**/courts/add');
    await adminCourtsPage.locator('input[name="name"]').waitFor();
    await delay(700);
    const fillAddCourt = async () => {
      await adminCourtsPage.locator('input[name="name"]').fill('Browser Company Court');
      await adminCourtsPage.locator('textarea[name="description"]').fill('Added via company admin UI');
      await adminCourtsPage.locator('input[name="address"]').fill('Milnerton Venue');
      await adminCourtsPage.locator('input[name="price_per_hour"]').fill('480');
      await adminCourtsPage.locator('input[name="image"]').fill('court-2.jpg');
    };
    let addCourtRes = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await fillAddCourt();
      try {
        [addCourtRes] = await Promise.all([
          adminCourtsPage.waitForResponse(
            r => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/courts',
            { timeout: 20_000 },
          ),
          adminCourtsPage.getByRole('button', { name: /Add Court/i }).click(),
        ]);
        break;
      } catch (err) {
        if (attempt === 1) throw err;
      }
    }
    assert.equal(addCourtRes.status(), 201, `Add Court UI returned HTTP ${addCourtRes.status()}`);
    await adminCourtsPage.getByRole('heading', { name: 'Court Added!' }).waitFor();
    await adminCourtsPage.getByRole('button', { name: 'View My Courts' }).click();
    await adminCourtsPage.getByText('Browser Company Court').first().waitFor();
    const editRow = adminCourtsPage.locator('div.rounded-2xl', { hasText: 'Browser Company Court' }).first();
    await editRow.getByRole('link', { name: /Edit/i }).click();
    await adminCourtsPage.locator('input[name="price_per_hour"]').fill('490');
    await adminCourtsPage.getByRole('button', { name: /Save Changes/i }).click();
    await adminCourtsPage.getByText('R490/hr').first().waitFor();
    const deleteRow = adminCourtsPage.locator('div.rounded-2xl', { hasText: 'Browser Company Court' }).first();
    adminCourtsPage.once('dialog', dialog => dialog.accept());
    await deleteRow.getByRole('button', { name: /Delete/i }).click();
    await adminCourtsPage.getByText('Browser Company Court').waitFor({ state: 'detached' });
    await adminCourtsContext.close();
    pass('Browser verifies /courts, /bookings BOOK COURT tab native links, and /my-courts + /courts/add + /courts/[id]/edit CRUD');

    // B01: Mobile (360/390/430) & Desktop (1440) Edge overflow, local image hydration, and dark BookingCalendarPopover
    const b01Context = await browser.newContext({ serviceWorkers: 'block' });
    b01Context.setDefaultNavigationTimeout(180_000);
    b01Context.setDefaultTimeout(30_000);
    await b01Context.addInitScript(() => {
      localStorage.setItem('cookie_consent', 'declined');
      localStorage.setItem('5s_newsletter_dismissed_forever', 'true');
      localStorage.setItem('5sa_hide_welcome_popup', 'true');
    });
    await b01Context.route('**/*', route => new URL(route.request().url()).origin === origin
      ? route.continue() : route.abort());
    await b01Context.addCookies([{ name: 'next-auth.session-token', value: playerJwt, url: origin }]);
    const b01Page = await b01Context.newPage();
    const b01Errors = [];
    b01Page.on('pageerror', error => b01Errors.push(error.message));
    for (const width of [360, 390, 430, 1440]) {
      await b01Page.setViewportSize({ width, height: width === 1440 ? 900 : 844 });
      for (const routePath of ['/', '/courts', `/courts/${courtId}`]) {
        await b01Page.goto(origin + routePath, { waitUntil: 'domcontentloaded' });
        if (routePath === '/') {
          await b01Page.locator('#courts').scrollIntoViewIfNeeded();
        }
        const visibleCourtName = b01Page.locator(':text("Native Test Court"):visible').first();
        await visibleCourtName.waitFor();
        await visibleCourtName.scrollIntoViewIfNeeded();
        if (routePath === `/courts/${courtId}`) {
          const detailHero = await b01Page.evaluate(async () => {
            const hero = document.querySelector('.court-card-bg');
            const bg = hero ? getComputedStyle(hero).backgroundImage : '';
            const match = bg.match(/url\(["']?([^"')]+)["']?\)/);
            const assetUrl = match?.[1] || '';
            const assetStatus = assetUrl ? (await fetch(assetUrl)).status : 0;
            return {
              overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
              scrollWidth: document.documentElement.scrollWidth,
              innerWidth: window.innerWidth,
              assetUrl,
              assetStatus,
            };
          });
          await b01Page.evaluate(() => window.scrollTo(0, 0));
          assert.equal(detailHero.overflow, false, `Horizontal overflow on ${routePath} at ${width}px: ${JSON.stringify(detailHero)}`);
          assert.match(detailHero.assetUrl, /\/images\/courts\//, `Expected local court hero image on ${routePath}: ${detailHero.assetUrl}`);
          assert.equal(detailHero.assetStatus, 200, `Court detail hero asset returned HTTP ${detailHero.assetStatus}`);
          continue;
        }
        const visibleCourtImg = b01Page.locator('img[src*="/images/courts/"]:visible').first();
        await visibleCourtImg.waitFor({ state: 'visible' });
        const layout = await b01Page.evaluate(async () => {
          const imgs = Array.from(document.querySelectorAll('img')).filter(img => {
            const src = img.getAttribute('src') || '';
            return img.getClientRects().length > 0 && src.includes('/images/courts/');
          });
          await Promise.all(imgs.map(img => img.complete ? Promise.resolve() : new Promise(resolve => {
            const done = () => resolve();
            img.addEventListener('load', done, { once: true });
            img.addEventListener('error', done, { once: true });
            setTimeout(done, 5000);
          })));
          const brokenImgs = imgs.filter(img => !img.complete || img.naturalWidth === 0).map(img => img.getAttribute('src'));
          return {
            overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
            scrollWidth: document.documentElement.scrollWidth,
            innerWidth: window.innerWidth,
            visibleCourtImgs: imgs.length,
            brokenImgs,
          };
        });
        await b01Page.evaluate(() => window.scrollTo(0, 0));
        assert(layout.visibleCourtImgs >= 1, `No visible local court images on ${routePath} at ${width}px`);
        assert.equal(layout.overflow, false, `Horizontal overflow on ${routePath} at ${width}px: ${JSON.stringify(layout)}`);
        assert.equal(layout.brokenImgs.length, 0, `Broken local court image(s) on ${routePath}: ${JSON.stringify(layout.brokenImgs)}`);
      }
    }
    await b01Page.setViewportSize({ width: 390, height: 844 });
    await b01Page.goto(origin + '/book?courtId=' + courtId, { waitUntil: 'domcontentloaded' });
    await b01Page.getByText('Booking as Isolated Player').waitFor();
    await b01Page.locator('#booking-date').click();
    await b01Page.locator('[role="dialog"][aria-label="Choose booking date"]').waitFor();
    const bookOverflow = await b01Page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    assert.equal(bookOverflow, false, 'Horizontal overflow on /book mobile viewport');
    assert.deepEqual(b01Errors, []);
    await b01Context.close();
    pass('B01 Edge mobile (360/390/430px) + desktop (1440px) layout, local court images, and dark BookingCalendarPopover verified');

    // B07: Manager RoleSwitcher inside ManagerNavbar switches cleanly into Player mode for booking
    const mgrContext = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 800 } });
    mgrContext.setDefaultNavigationTimeout(180_000);
    mgrContext.setDefaultTimeout(90_000);
    await mgrContext.addInitScript(() => {
      localStorage.setItem('cookie_consent', 'declined');
      localStorage.setItem('5s_newsletter_dismissed_forever', 'true');
      localStorage.setItem('5sa_hide_welcome_popup', 'true');
    });
    await mgrContext.route('**/*', route => new URL(route.request().url()).origin === origin
      ? route.continue() : route.abort());
    await mgrContext.addCookies([{ name: 'next-auth.session-token', value: managerJwt, url: origin }]);
    const mgrPage = await mgrContext.newPage();
    await mgrPage.goto(origin + '/book?courtId=' + courtId, { waitUntil: 'domcontentloaded' });
    await mgrPage.getByText(/Court bookings are unavailable in manager mode/i).waitFor();
    await mgrPage.goto(origin + '/manager/dashboard', { waitUntil: 'domcontentloaded' });
    const navTrigger = mgrPage.locator('header').getByRole('button', { name: /Manager/i }).first();
    await navTrigger.waitFor();
    await navTrigger.click();
    await mgrPage.locator('header').getByRole('button', { name: /Player/i }).first().click();
    await mgrPage.waitForURL(url => new URL(url).pathname === '/');
    await mgrPage.goto(origin + '/book?courtId=' + courtId, { waitUntil: 'domcontentloaded' });
    await mgrPage.getByText('Booking as Isolated Manager').waitFor();
    await mgrContext.close();
    pass('B07 Manager RoleSwitcher inside ManagerNavbar unlocks Player booking flow cleanly');
  }

  // B02: Retiring a court with historical bookings preserves booking history, hides public listing, blocks new bookings, and supports reactivation
  const retireRes = await request('/api/courts/' + courtId, null, cookie, 'DELETE');
  assert.equal(retireRes.status, 200, JSON.stringify(retireRes));
  assert.equal(retireRes.body.retired, true);
  assert.equal(retireRes.body.court.active, false);
  assert.equal((await request('/api/courts')).body.some(c => c._id === courtId), false);
  assert.equal((await request('/api/courts/' + courtId)).status, 404);
  assert.equal((await request('/api/availability?courtId=' + courtId + '&date=2030-01-10')).status, 404);
  assert.equal((await request('/api/bookings/guest', {
    courtId, date: '2030-02-01', start_time: '12:00', duration: 1,
    guestName: 'Retired Test', guestEmail: 'guest@example.invalid', guestPhone: '0820000001',
  })).status, 409);
  assert((await request('/api/bookings', null, playerCookie)).body.some(b => String(b.court?._id || b.court) === courtId));
  assert((await request('/api/admin/bookings', null, cookie)).body.some(b => String(b.court?._id || b.court) === courtId));
  const reactivateRes = await request('/api/courts/' + courtId, { active: true }, cookie, 'PUT');
  assert.equal(reactivateRes.status, 200, JSON.stringify(reactivateRes));
  assert.equal(reactivateRes.body.active, true);
  assert.equal((await request('/api/courts')).body.some(c => c._id === courtId), true);
  pass('B02 Court retirement preserves historical bookings while hiding public discovery and blocking new bookings until reactivated');

  // B03 & B06: Multi-venue isolation + per-venue staff assignment/revocation matrix (cleaned up before inventory preflight)
  const venueNorth = await request('/api/courts', {
    name: 'Company B North', price_per_hour: 450, image: 'court-1.jpg', address: 'North Complex',
    businessName: 'Company B', venueName: 'Venue North', contactEmail: 'north@companyb.invalid',
  }, otherCookie);
  const venueSouth = await request('/api/courts', {
    name: 'Company B South', price_per_hour: 500, image: 'court-2.jpg', address: 'South Complex',
    businessName: 'Company B', venueName: 'Venue South', contactEmail: 'south@companyb.invalid',
  }, otherCookie);
  assert.equal(venueNorth.status, 201, JSON.stringify(venueNorth));
  assert.equal(venueSouth.status, 201, JSON.stringify(venueSouth));
  const venueNorthId = venueNorth.body._id;
  const venueSouthId = venueSouth.body._id;
  const guardJwt = await encode({ token: { sub: String(guard), id: String(guard), name: 'Venue Guard',
    email: 'guard@companyb.invalid', roles: ['user', 'security_guard'], activeRole: 'security_guard', role: 'security_guard' }, secret });
  const guardCookie = 'next-auth.session-token=' + guardJwt;
  const viewerJwt = await encode({ token: { sub: String(viewer), id: String(viewer), name: 'Venue Viewer',
    email: 'viewer@companyb.invalid', roles: ['user', 'security_guard'], activeRole: 'security_guard', role: 'security_guard' }, secret });
  const viewerCookie = 'next-auth.session-token=' + viewerJwt;

  assert.equal((await request('/api/admin/bookings', null, viewerCookie)).status, 403);
  assert.equal((await request('/api/courts/' + venueNorthId + '/staff', null, cookie)).status, 403);
  assert.equal((await request('/api/courts/' + venueNorthId + '/staff', {
    email: 'rkholofelo@gmail.com', scopes: ['bookings.view'],
  }, otherCookie)).status, 400);
  assert.equal((await request('/api/courts/' + venueNorthId + '/staff', {
    email: 'guard@companyb.invalid', scopes: ['bookings.view', 'bookings.confirm'], grantSecurityRole: true,
  }, otherCookie)).status, 200);
  assert((await db.collection('users').findOne({ _id: guard })).roles.includes('security_guard'));
  assert.equal((await request('/api/courts/' + venueSouthId + '/staff', {
    email: 'viewer@companyb.invalid', scopes: ['bookings.view'],
  }, otherCookie)).status, 200);

  const northBooking = await request('/api/bookings/guest', {
    courtId: venueNorthId, date: '2030-03-05', start_time: '14:00', duration: 1,
    guestName: 'North Guest', guestEmail: 'guest@example.invalid', guestPhone: '0821110001',
  });
  const southBooking = await request('/api/bookings/guest', {
    courtId: venueSouthId, date: '2030-03-05', start_time: '15:00', duration: 1,
    guestName: 'South Guest', guestEmail: 'other@example.invalid', guestPhone: '0821110002',
  });
  assert.equal(northBooking.status, 201, JSON.stringify(northBooking));
  assert.equal(southBooking.status, 201, JSON.stringify(southBooking));

  const guardList = await request('/api/admin/bookings', null, guardCookie);
  assert.equal(guardList.status, 200);
  assert.deepEqual(guardList.body.map(b => b._id), [northBooking.body._id]);
  assert.equal(guardList.body[0].operatorPermissions.canConfirm, true);
  assert.equal(guardList.body[0].operatorPermissions.canMarkPaid, false);
  assert.equal((await request('/api/admin/bookings/' + northBooking.body._id, { status: 'confirmed' }, guardCookie, 'PATCH')).status, 200);
  assert.equal((await request('/api/admin/bookings/' + northBooking.body._id + '/payment', { paymentStatus: 'paid' }, guardCookie, 'PATCH')).status, 403);
  assert([403, 404].includes((await request('/api/admin/bookings/' + southBooking.body._id, { status: 'confirmed' }, guardCookie, 'PATCH')).status));

  const viewerList = await request('/api/admin/bookings', null, viewerCookie);
  assert.equal(viewerList.status, 200);
  assert.deepEqual(viewerList.body.map(b => b._id), [southBooking.body._id]);
  assert.equal((await request('/api/admin/bookings/' + southBooking.body._id, { status: 'confirmed' }, viewerCookie, 'PATCH')).status, 403);

  assert.equal((await request('/api/courts/' + venueNorthId + '/staff?userId=' + String(guard), null, otherCookie, 'DELETE')).status, 200);
  assert.equal((await request('/api/admin/bookings', null, guardCookie)).status, 403);

  await db.collection('bookingslotclaims').deleteMany({ court: { $in: [new ObjectId(venueNorthId), new ObjectId(venueSouthId)] } });
  await db.collection('bookings').deleteMany({ court: { $in: [new ObjectId(venueNorthId), new ObjectId(venueSouthId)] } });
  assert.equal((await request('/api/courts/' + venueNorthId, null, otherCookie, 'DELETE')).status, 200);
  assert.equal((await request('/api/courts/' + venueSouthId, null, otherCookie, 'DELETE')).status, 200);
  pass('B03 & B06 Two-venue scoping, delegated security_guard staff check-in/payment bounds, and immediate revocation verified');

  const preflightPath = path.join(dir, 'inventory.json');
  const countBefore = await db.collection('bookings').countDocuments();
  const namesBefore = (await db.listCollections({}, { nameOnly: true }).toArray()).map(row => row.name).sort();
  const preflightExit = await new Promise((resolve, reject) => {
    const preflight = spawn(process.execPath, ['scripts/inspect-bookit-inventory.mjs', '--discover', preflightPath],
      { env, stdio: 'ignore' });
    preflight.on('error', reject); preflight.on('exit', resolve);
  });
  assert.equal(preflightExit, 0);
  const inventory = JSON.parse(await fs.readFile(preflightPath, 'utf8'));
  assert.equal(inventory.selectedDatabase, 'bookit_native_regression');
  assert.equal(inventory.discoveryState, 'complete-for-authorized-databases');
  assert.equal(inventory.databaseCandidates.find(row => row.selected).counts.bookings, countBefore);
  assert.equal(inventory.collections.courts, 1);
  assert(inventory.bookingIndexes.some(index => index.name === 'booking_idempotency_key' && index.unique));
  assert.equal(await db.collection('bookings').countDocuments(), countBefore);
  assert.deepEqual((await db.listCollections({}, { nameOnly: true }).toArray()).map(row => row.name).sort(), namesBefore);
  assert(!JSON.stringify(inventory).includes('guest@example.invalid'));
  pass('Read-only inventory discovery identifies the selected database, court counts and booking indexes without creating data');
  await fs.mkdir(path.dirname(output), { recursive: true });
  await fs.writeFile(output, JSON.stringify({ observedAt: new Date().toISOString(), checks,
    references: { player: playerId.slice(-8).toUpperCase(), guest: id.slice(-8).toUpperCase(), managedGuest: managedGuestId.slice(-8).toUpperCase() },
    environment: 'disposable local MongoDB replica set and real Next HTTP routes', productionWrites: 0,
    limits: ['Local SMTP acceptance only; no external inbox delivery, production inventory or deployment proof',
      browser ? 'Browser BotID challenge bypassed on loopback' : 'Browser flow was not requested for this run'] }, null, 2) + '\n');
  console.log('Receipt: ' + output);
} finally {
  await browser?.close().catch(() => {});
  if (app && app.exitCode === null) {
    if (process.platform === 'win32') {
      const killer = spawn('taskkill', ['/PID', String(app.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      await new Promise(resolve => killer.on('exit', resolve));
    } else {
      app.kill('SIGTERM');
      await Promise.race([new Promise(resolve => app.once('exit', resolve)), delay(3000)]);
    }
  }
  await helperMongo?.disconnect().catch(() => {});
  await client?.close().catch(() => {});
  await mongo?.stop().catch(() => {});
  smtp.close();
}
