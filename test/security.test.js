'use strict';
const test = require('node:test');
const assert = require('node:assert');
const SEC = require('../security.js');
const AUTH = require('../auth.js');

test('safeEqual compares strings exactly', () => {
  assert.ok(SEC.safeEqual('abc', 'abc'));
  assert.ok(!SEC.safeEqual('abc', 'abd'));
  assert.ok(!SEC.safeEqual('abc', 'abcd'));
  assert.ok(!SEC.safeEqual('abc', undefined));
});

test('csvCell neutralises formulas and quotes text', () => {
  assert.strictEqual(SEC.csvCell('=HYPERLINK("x")'), `"'=HYPERLINK(""x"")"`);
  for (const c of ['+', '-', '@', '\t', '\r']) assert.ok(SEC.csvCell(c + '1').startsWith(`"'`));
  assert.strictEqual(SEC.csvCell('Team 1'), '"Team 1"');
  assert.strictEqual(SEC.csvCell(-3.5), '-3.5');
  assert.strictEqual(SEC.csvCell(NaN), '');
});

test('createLimiter blocks past max and caps its memory', () => {
  let t = 0;
  const L = SEC.createLimiter({ windowMs: 1000, max: 2, maxKeys: 3, now: () => t });
  assert.ok(L.hit('a').ok); assert.ok(L.hit('a').ok);
  const r = L.hit('a'); assert.ok(!r.ok); assert.ok(r.retryAfter >= 1);
  t = 1001; assert.ok(L.hit('a').ok);
  for (const k of ['b', 'c', 'd', 'e']) L.hit(k);
  assert.ok(L.size() <= 3);
});

test('failure limiter locks out with growing backoff and resets on success', () => {
  let t = 0;
  const L = SEC.createFailureLimiter({ windowMs: 60000, max: 3, baseBlockMs: 1000, maxBlockMs: 8000, now: () => t });
  L.fail('x'); L.fail('x'); assert.ok(L.check('x').ok);
  L.fail('x'); assert.ok(!L.check('x').ok);           // 3rd failure -> 1s lock
  t += 1001; assert.ok(L.check('x').ok);
  L.fail('x');                                          // 4th -> 2s lock
  t += 1500; assert.ok(!L.check('x').ok);
  L.succeed('x'); assert.ok(L.check('x').ok);
});

test('clientIp only trusts X-Forwarded-For when told to', () => {
  const req = { headers: { 'x-forwarded-for': '203.0.113.7, 10.0.0.1' }, socket: { remoteAddress: '10.0.0.9' } };
  assert.strictEqual(SEC.clientIp(req, false), '10.0.0.9');
  assert.strictEqual(SEC.clientIp(req, true), '203.0.113.7');
  assert.strictEqual(SEC.clientIp({ headers: { 'x-forwarded-for': '<script>' }, socket: { remoteAddress: '1.2.3.4' } }, true), '1.2.3.4');
  assert.strictEqual(SEC.trustProxy({ RENDER: 'true' }), true);
  assert.strictEqual(SEC.trustProxy({}), false);
  assert.strictEqual(SEC.trustProxy({ RENDER: 'true', TRUST_PROXY: 'false' }), false);
});

test('security headers are present', () => {
  assert.strictEqual(SEC.SECURITY_HEADERS['X-Content-Type-Options'], 'nosniff');
  assert.ok(SEC.SECURITY_HEADERS['Referrer-Policy']);
  assert.match(SEC.SECURITY_HEADERS['Content-Security-Policy'], /frame-ancestors 'none'/);
});

test('argon2id: hashes are argon2id with strong params and verify', async () => {
  const h = await AUTH.hashPassword('hunter2-long');
  assert.match(h, /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=\d+\$/);
  const [, m, t] = h.match(/m=(\d+),t=(\d+)/);
  assert.ok(Number(m) >= 19456 && Number(t) >= 2);
  assert.ok(AUTH.isArgon2idHash(h));
  assert.ok(!AUTH.isArgon2idHash('$argon2i$v=19$m=65536,t=3,p=1$abc$def'));
});

test('initAdmin: ADMIN_PASSWORD_HASH preferred, plaintext hashed, no default password', async () => {
  const h = await AUTH.hashPassword('from-hash-var');
  await AUTH.initAdmin({ ADMIN_PASSWORD_HASH: h, ADMIN_PASSWORD: 'ignored' });
  assert.strictEqual(AUTH._state().source, 'hash');
  assert.ok(await AUTH.verifyAdmin('from-hash-var'));
  assert.ok(!(await AUTH.verifyAdmin('ignored')));

  await AUTH.initAdmin({ ADMIN_PASSWORD: 'plain-at-boot' });
  assert.strictEqual(AUTH._state().source, 'plain');
  assert.ok(await AUTH.verifyAdmin('plain-at-boot'));
  assert.ok(!(await AUTH.verifyAdmin('sunspear')));

  const r = await AUTH.initAdmin({});
  assert.strictEqual(r.source, 'generated');
  assert.ok(r.generated && r.generated.length >= 10);
  assert.ok(!(await AUTH.verifyAdmin('sunspear')), 'old public default must not work');
  assert.ok(await AUTH.verifyAdmin(r.generated));

  await AUTH.initAdmin({ ADMIN_PASSWORD_HASH: 'not-a-hash' });
  assert.ok(!(await AUTH.verifyAdmin('not-a-hash')));
  assert.ok(!(await AUTH.verifyAdmin(123)));
});

test('config.js no longer carries a password', () => {
  const CONFIG = require('../config.js');
  assert.strictEqual(CONFIG.game.adminPassword, undefined);
  assert.ok(!JSON.stringify(CONFIG).includes('sunspear\''));
});
