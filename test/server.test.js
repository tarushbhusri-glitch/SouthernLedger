'use strict';
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const fs = require('fs');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sl-test-'));
process.env.SL_STATE = path.join(tmp, 'state.json');
process.env.ADMIN_PASSWORD = 'correct-horse-battery';
delete process.env.ADMIN_PASSWORD_HASH;
delete process.env.RENDER;
delete process.env.TRUST_PROXY;

const S = require('../server.js');
let base;

test.before(async () => {
  const srv = await S.start(0);
  base = 'http://127.0.0.1:' + srv.address().port;
});
test.after(() => { S.server.close(); S.server.closeAllConnections && S.server.closeAllConnections(); });
test.beforeEach(() => { for (const l of Object.values(S.LIMITS)) l.reset(); });

async function call(p, { method = 'GET', body, token, headers = {} } = {}) {
  const h = Object.assign({}, headers);
  if (body !== undefined) h['Content-Type'] = 'application/json';
  if (token) h.Authorization = 'Bearer ' + token;
  const r = await fetch(base + p, { method, headers: h, body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)) });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  return { status: r.status, headers: r.headers, text, json };
}
async function adminToken() {
  const r = await call('/api/admin/login', { method: 'POST', body: { password: 'correct-horse-battery' } });
  assert.strictEqual(r.status, 200);
  return r.json.token;
}

test('old default password "sunspear" is rejected; configured one works', async () => {
  assert.strictEqual((await call('/api/admin/login', { method: 'POST', body: { password: 'sunspear' } })).status, 401);
  assert.ok(await adminToken());
});

test('prototype keys are not admin tokens (auth bypass regression)', async () => {
  for (const tok of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
    assert.strictEqual((await call('/api/admin', { token: tok })).status, 401, tok);
    assert.strictEqual((await call('/api/admin/act', { method: 'POST', body: { token: tok, action: 'resetGame' } })).status, 401, tok);
  }
});

test('admin endpoints need an admin token in the header; query tokens are ignored', async () => {
  const tok = await adminToken();
  assert.strictEqual((await call('/api/admin')).status, 401);
  assert.strictEqual((await call('/api/admin?token=' + tok)).status, 401);
  assert.strictEqual((await call('/api/export?token=' + tok)).status, 401);
  assert.strictEqual((await call('/api/export.json?token=' + tok)).status, 401);
  assert.strictEqual((await call('/api/admin', { token: tok })).status, 200);
  // admin session is stored hashed, not as the token itself
  assert.ok(!Object.keys(S._game().adminTokens).includes(tok));
});

test('unknown / inherited admin actions are refused', async () => {
  const tok = await adminToken();
  for (const action of ['constructor', 'toString', '__proto__', 'nope']) {
    const r = await call('/api/admin/act', { method: 'POST', token: tok, body: { action } });
    assert.strictEqual(r.status, 400, action);
  }
});

test('a team token cannot use admin endpoints and one team cannot act as another', async () => {
  const tok = await adminToken();
  await call('/api/admin/act', { method: 'POST', token: tok, body: { action: 'resetGame' } });
  await call('/api/admin/act', { method: 'POST', token: tok, body: { action: 'createTeams', names: ['Alpha', 'Beta'] } });
  const teams = Object.values(S._game().teams);
  const a = await call('/api/join', { method: 'POST', body: { code: teams[0].code } });
  assert.strictEqual(a.status, 200);
  const ta = a.json.token;
  assert.strictEqual((await call('/api/admin', { token: ta })).status, 401);
  assert.strictEqual((await call('/api/admin/act', { method: 'POST', token: ta, body: { action: 'resetGame' } })).status, 401);
  const pv = await call('/api/player', { token: ta });
  assert.strictEqual(pv.status, 200);
  assert.strictEqual(pv.json.team.name, teams[0].name);
  assert.strictEqual((await call('/api/player?token=' + ta)).status, 401, 'query token not accepted');
  // decide only touches the caller's own team
  await call('/api/admin/act', { method: 'POST', token: tok, body: { action: 'openRound', round: 1 } });
  const before = JSON.stringify(teams[1].decisions);
  const d = await call('/api/decide', { method: 'POST', token: ta, body: { decisions: { rate: 9 }, teamId: teams[1].id } });
  assert.strictEqual(d.status, 200);
  assert.strictEqual(teams[0].decisions.rate, 9);
  assert.strictEqual(JSON.stringify(teams[1].decisions), before);
});

test('admin login is rate limited with 429 + Retry-After', async () => {
  let last;
  for (let i = 0; i < 9; i++) last = await call('/api/admin/login', { method: 'POST', body: { password: 'wrong' + i } });
  assert.strictEqual(last.status, 429);
  assert.ok(Number(last.headers.get('retry-after')) >= 1);
  // still locked even with the right password
  assert.strictEqual((await call('/api/admin/login', { method: 'POST', body: { password: 'correct-horse-battery' } })).status, 429);
});

test('team code guessing is rate limited', async () => {
  let last;
  for (let i = 0; i < 41; i++) last = await call('/api/join', { method: 'POST', body: { code: 'ZZZZ' + (i % 10) } });
  assert.strictEqual(last.status, 429);
  assert.ok(last.headers.get('retry-after'));
});

test('X-Forwarded-For is ignored when not behind a trusted proxy', async () => {
  for (let i = 0; i < 8; i++) await call('/api/admin/login', { method: 'POST', body: { password: 'x' }, headers: { 'X-Forwarded-For': '198.51.100.' + i } });
  const r = await call('/api/admin/login', { method: 'POST', body: { password: 'x' }, headers: { 'X-Forwarded-For': '198.51.100.99' } });
  assert.strictEqual(r.status, 429);
});

test('oversized bodies get 413', async () => {
  const r = await call('/api/decide', { method: 'POST', body: JSON.stringify({ notes: 'x'.repeat(70 * 1024) }) });
  assert.strictEqual(r.status, 413);
});

test('security headers on pages and API', async () => {
  for (const p of ['/', '/api/board']) {
    const r = await call(p);
    assert.strictEqual(r.headers.get('x-content-type-options'), 'nosniff');
    assert.strictEqual(r.headers.get('x-frame-options'), 'DENY');
    assert.ok(r.headers.get('referrer-policy'));
  }
  assert.strictEqual((await call('/server.js')).status, 404);
  assert.strictEqual((await call('/config.js')).status, 404);
});

test('CSV export neutralises formula team names', async () => {
  const tok = await adminToken();
  await call('/api/admin/act', { method: 'POST', token: tok, body: { action: 'resetGame' } });
  await call('/api/admin/act', { method: 'POST', token: tok, body: { action: 'createTeams', names: ['=HYPERLINK("http://evil")', '@SUM(A1)'] } });
  await call('/api/admin/act', { method: 'POST', token: tok, body: { action: 'openRound', round: 1 } });
  await call('/api/admin/act', { method: 'POST', token: tok, body: { action: 'lockRound' } });
  await call('/api/admin/act', { method: 'POST', token: tok, body: { action: 'runEngine' } });
  const r = await call('/api/export', { token: tok });
  assert.strictEqual(r.status, 200);
  const lines = r.text.split('\n').slice(1);
  assert.strictEqual(lines.length, 2);
  for (const l of lines) assert.ok(l.startsWith(`"'=`) || l.startsWith(`"'@`), l);
});

test('backup has no admin sessions or password; restore sanitises and ignores injected admin tokens', async () => {
  const tok = await adminToken();
  const b = await call('/api/export.json', { token: tok });
  assert.strictEqual(b.status, 200);
  assert.ok(!('adminTokens' in b.json.game));
  assert.ok(!b.text.includes('correct-horse-battery'));
  assert.ok(!b.text.includes('sunspear\''));

  const snap = b.json;
  const tid = Object.keys(snap.game.teams)[0];
  snap.game.teams[tid].name = '<img src=x onerror=alert(1)>';
  snap.game.teams[tid].state.gdp = 'NaN-ish';
  snap.game.teams.__proto__ = { polluted: true };
  snap.game.adminTokens = { evil: Date.now() };
  snap.game.teams.bad = 'not an object';
  snap.game.phase = 'hacked';
  const r = await call('/api/admin/restore', { method: 'POST', token: tok, body: { snapshot: snap } });
  assert.strictEqual(r.status, 200, r.text);
  const g = S._game();
  assert.strictEqual(g.phase, 'lobby');
  assert.ok(!('evil' in g.adminTokens));
  assert.ok(!('bad' in g.teams));
  assert.strictEqual(typeof g.teams[tid].state.gdp, 'number');
  assert.strictEqual(({}).polluted, undefined);
  // views still render after restore
  assert.strictEqual((await call('/api/admin', { token: tok })).status, 200);
  assert.strictEqual((await call('/api/board')).status, 200);
  // team keeps its token so players carry on after a restore
  const pv = await call('/api/player', { token: g.teams[tid].token });
  assert.strictEqual(pv.status, 200);

  assert.strictEqual((await call('/api/admin/restore', { method: 'POST', token: tok, body: { snapshot: { nope: 1 } } })).status, 400);
  assert.strictEqual((await call('/api/admin/restore', { method: 'POST', body: { snapshot: snap } })).status, 401);
});

test('full round flow still works for legitimate users', async () => {
  const tok = await adminToken();
  const act = (body) => call('/api/admin/act', { method: 'POST', token: tok, body });
  await act({ action: 'resetGame' });
  await act({ action: 'createTeams', count: 3 });
  const g = S._game();
  const tokens = [];
  for (const t of Object.values(g.teams)) tokens.push((await call('/api/join', { method: 'POST', body: { code: t.code.toLowerCase() } })).json.token);
  for (let r = 1; r <= 3; r++) {
    assert.strictEqual((await act({ action: 'openRound', round: r })).status, 200);
    for (const tt of tokens) assert.strictEqual((await call('/api/decide', { method: 'POST', token: tt, body: { decisions: { tax: 30 }, submit: true } })).status, 200);
    // body token still accepted for older pages
    assert.strictEqual((await call('/api/decide', { method: 'POST', body: { token: tokens[0], decisions: { tax: 31 } } })).status, 200);
    assert.strictEqual((await act({ action: 'lockRound' })).status, 200);
    assert.strictEqual((await act({ action: 'runEngine' })).status, 200);
  }
  assert.strictEqual((await act({ action: 'finish' })).status, 200);
  const pv = await call('/api/player', { token: tokens[0] });
  assert.strictEqual(pv.json.history.length, 3);
  assert.strictEqual(S._game().phase, 'finished');
});
