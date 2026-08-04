'use strict';
/* ============================================================================
 * THE SOUTHERN LEDGER — Game Server
 * ----------------------------------------------------------------------------
 * Zero npm dependencies. Node 16+.
 *   node server.js            -> http://localhost:8080
 *   node server.js 3000       -> custom port
 *
 * Endpoints
 *   GET  /                     join screen
 *   GET  /admin  /board        control room, projector
 *   POST /api/join             { code }              -> { token }
 *   GET  /api/player?token=    player state (polled)
 *   POST /api/decide           { token, decisions }
 *   POST /api/admin/login      { password }          -> { token }
 *   GET  /api/admin?token=     full game state (polled)
 *   POST /api/admin/act        { token, action, ... }
 *   GET  /api/board            public projector feed
 *   GET  /api/export?token=    results CSV
 * ========================================================================== */

const http = require('http');
const fs   = require('fs');
const path = require('path');
const os   = require('os');
const crypto = require('crypto');

const E = require('./engine.js');
const CONFIG = E.CONFIG;

/* Port: CLI arg wins, then $PORT (every cloud host injects this), then 8080. */
const PORT = Number(process.argv[2]) || Number(process.env.PORT) || 8080;
const SAVE = process.env.SL_STATE || path.join(__dirname, 'game-state.json');
const PUBLIC = path.join(__dirname, 'public');

/* ==========================================================================
 * GAME STATE
 * ======================================================================== */

const PHASES = { LOBBY: 'lobby', DECISION: 'decision', LOCKED: 'locked', RESULTS: 'results', FINISHED: 'finished' };

let game = null;

function newGame() {
  return {
    phase: PHASES.LOBBY,
    round: 0,
    roundEndsAt: null,
    paused: false,
    pausedRemaining: null,
    teams: {},          // id -> team
    news: [],           // { id, round, text, at }
    adminTokens: {},
    shockOverrides: {}, // round -> partial shock override
    createdAt: Date.now(),
  };
}

function newTeam(id, name, code) {
  return {
    id, name, code,
    token: crypto.randomBytes(12).toString('hex'),
    connected: false, lastSeen: 0,
    state: E.freshState(),
    decisions: E.defaultDecisions(1),
    submitted: false,
    history: [],        // per round: { round, decisions, opening, closing, detail, score }
    score: E.scoreState(E.freshState(), 0),
    notes: '',
  };
}

function load() {
  try {
    if (fs.existsSync(SAVE)) {
      game = JSON.parse(fs.readFileSync(SAVE, 'utf8'));
      console.log('  Resumed saved game: round ' + game.round + ', ' + Object.keys(game.teams).length + ' teams');
      return;
    }
  } catch (e) { console.warn('  Could not read save file, starting fresh:', e.message); }
  game = newGame();
}

/* Throttled save. Coalesces bursts, but ALWAYS lands within maxDelay even if
 * mutations never stop arriving (10 teams polling would starve a naive debounce). */
let saveTimer = null, saveDue = 0, saving = false;
function save() {
  const now = Date.now();
  if (!saveDue) saveDue = now + 2000;                 // hard deadline
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flush, Math.max(0, Math.min(250, saveDue - now)));
}
function flush() {
  clearTimeout(saveTimer); saveTimer = null; saveDue = 0;
  if (saving) { save(); return; }
  saving = true;
  const body = JSON.stringify(game);
  fs.writeFile(SAVE + '.tmp', body, (e) => {          // atomic: temp then rename
    if (e) { saving = false; return console.warn('  save failed:', e.message); }
    fs.rename(SAVE + '.tmp', SAVE, (e2) => {
      saving = false;
      if (e2) console.warn('  save failed:', e2.message);
    });
  });
}
function saveNow() {
  try { fs.writeFileSync(SAVE, JSON.stringify(game)); } catch (e) { console.warn('  final save failed:', e.message); }
}

/* ==========================================================================
 * HELPERS
 * ======================================================================== */

function shockFor(round) {
  return Object.assign({}, CONFIG.shocks[round] || CONFIG.shocks[1], game.shockOverrides[round] || {});
}

function teamByToken(token) {
  return Object.values(game.teams).find((t) => t.token === token) || null;
}

function ranked() {
  return Object.values(game.teams)
    .slice()
    .sort((a, b) => b.score.composite - a.score.composite)
    .map((t, i) => ({ rank: i + 1, id: t.id, name: t.name, composite: t.score.composite,
                      pillars: t.score.pillars, unrest: t.score.unrest, state: t.state }));
}

function timeLeft() {
  if (game.paused) return game.pausedRemaining;
  if (!game.roundEndsAt) return null;
  return Math.max(0, game.roundEndsAt - Date.now());
}

function pushNews(text, round) {
  game.news.unshift({ id: crypto.randomBytes(4).toString('hex'), round: round ?? game.round, text, at: Date.now() });
  game.news = game.news.slice(0, 60);
}

/* --- Run the engine for every team, advance to RESULTS ------------------ */
function runEngine() {
  const round = game.round;
  const shock = shockFor(round);

  for (const team of Object.values(game.teams)) {
    const decisions = E.sanitizeDecisions(team.decisions, round);
    const opening = { ...team.state };
    const { next, detail } = E.simulateRound(opening, decisions, shock, round);
    const score = E.scoreState(next, round);

    team.state = next;
    team.score = score;
    team.submitted = false;
    team.history.push({ round, decisions, opening, closing: next, detail, score, autoFilled: !team.everSubmitted });
    team.everSubmitted = false;
    // carry lever positions forward as the starting point for next round
    team.decisions = E.sanitizeDecisions(decisions, Math.min(round + 1, CONFIG.game.rounds));
  }

  game.phase = PHASES.RESULTS;
  game.roundEndsAt = null;
  pushNews('Engine lock complete — Round ' + round + ' results are in.', round);
  save();
}

/* ==========================================================================
 * ADMIN ACTIONS
 * ======================================================================== */

const ACTIONS = {

  createTeams({ count, names }) {
    const list = Array.isArray(names) && names.length
      ? names
      : Array.from({ length: clampInt(count, 1, 40) }, (_, i) => 'Team ' + (i + 1));
    for (const raw of list) {
      const name = String(raw).trim().slice(0, 40);
      if (!name) continue;
      const id = crypto.randomBytes(4).toString('hex');
      let code;
      do { code = randomCode(); } while (Object.values(game.teams).some((t) => t.code === code));
      game.teams[id] = newTeam(id, name, code);
    }
    return { ok: true };
  },

  renameTeam({ teamId, name }) {
    const t = game.teams[teamId]; if (!t) return { error: 'no such team' };
    t.name = String(name).trim().slice(0, 40) || t.name;
    return { ok: true };
  },

  removeTeam({ teamId }) { delete game.teams[teamId]; return { ok: true }; },

  openRound({ round, minutes }) {
    const r = clampInt(round ?? game.round + 1, 1, CONFIG.game.rounds);
    game.round = r;
    game.phase = PHASES.DECISION;
    game.paused = false; game.pausedRemaining = null;
    const mins = Number(minutes) > 0 ? Number(minutes) : CONFIG.game.decisionMinutes;
    game.roundEndsAt = Date.now() + mins * 60000;
    for (const t of Object.values(game.teams)) {
      t.submitted = false;
      t.decisions = E.sanitizeDecisions(t.decisions, r);
    }
    const s = shockFor(r);
    pushNews('ROUND ' + r + ' — ' + s.name + '. ' + s.headline, r);
    return { ok: true };
  },

  pause() {
    if (game.phase !== PHASES.DECISION || game.paused) return { ok: true };
    game.pausedRemaining = timeLeft(); game.paused = true; game.roundEndsAt = null;
    return { ok: true };
  },

  resume() {
    if (!game.paused) return { ok: true };
    game.roundEndsAt = Date.now() + (game.pausedRemaining || 0);
    game.paused = false; game.pausedRemaining = null;
    return { ok: true };
  },

  addTime({ minutes }) {
    const ms = (Number(minutes) || 0) * 60000;
    if (game.paused) game.pausedRemaining = Math.max(0, (game.pausedRemaining || 0) + ms);
    else if (game.roundEndsAt) game.roundEndsAt = Math.max(Date.now(), game.roundEndsAt + ms);
    return { ok: true };
  },

  lockRound() {
    if (game.phase !== PHASES.DECISION) return { error: 'no decision window is open' };
    game.phase = PHASES.LOCKED;
    game.roundEndsAt = null;
    return { ok: true };
  },

  runEngine() {
    if (game.phase !== PHASES.LOCKED && game.phase !== PHASES.DECISION) return { error: 'lock the round first' };
    runEngine();
    return { ok: true };
  },

  finish() {
    game.phase = PHASES.FINISHED;
    const board = ranked();
    if (board[0]) pushNews('The council names ' + board[0].name + ' stewards of the realm — final score ' + board[0].composite + '.', game.round);
    return { ok: true };
  },

  news({ text }) {
    const t = String(text || '').trim().slice(0, 400);
    if (t) pushNews(t);
    return { ok: true };
  },

  setShock({ round, patch }) {
    const r = clampInt(round, 1, CONFIG.game.rounds);
    game.shockOverrides[r] = Object.assign({}, game.shockOverrides[r] || {}, sanitizeShock(patch));
    return { ok: true };
  },

  clearShock({ round }) { delete game.shockOverrides[clampInt(round, 1, CONFIG.game.rounds)]; return { ok: true }; },

  /* Manual override of a team's live metrics — for fixing mistakes. */
  overrideState({ teamId, patch }) {
    const t = game.teams[teamId]; if (!t) return { error: 'no such team' };
    const allowed = ['gdp','treasury','debt','inflation','approval','food','fleet','readiness'];
    for (const k of allowed) {
      if (patch && patch[k] !== undefined && Number.isFinite(Number(patch[k]))) t.state[k] = Number(patch[k]);
    }
    t.score = E.scoreState(t.state, game.round);
    pushNews('The Council has revised the ledgers of ' + t.name + '.');
    return { ok: true };
  },

  /* Set a team's sliders on their behalf (e.g. a device died). */
  overrideDecisions({ teamId, decisions }) {
    const t = game.teams[teamId]; if (!t) return { error: 'no such team' };
    t.decisions = E.sanitizeDecisions(decisions, game.round || 1);
    t.submitted = true; t.everSubmitted = true;
    return { ok: true };
  },

  rescore() {
    for (const t of Object.values(game.teams)) t.score = E.scoreState(t.state, game.round);
    return { ok: true };
  },

  resetGame() {
    const keepAdmins = game.adminTokens;   // don't log the admin out of their own session
    const n = newGame();
    n.teams = {};
    n.adminTokens = keepAdmins;
    game = n;
    return { ok: true };
  },
};

function sanitizeShock(p) {
  const out = {};
  if (!p) return out;
  for (const k of ['growth', 'inflation', 'tradeMult', 'food', 'warCost']) {
    if (p[k] !== undefined && Number.isFinite(Number(p[k]))) out[k] = Number(p[k]);
  }
  if (typeof p.headline === 'string') out.headline = p.headline.slice(0, 400);
  if (typeof p.name === 'string') out.name = p.name.slice(0, 80);
  return out;
}

function clampInt(v, lo, hi) { return Math.min(hi, Math.max(lo, Math.round(Number(v) || lo))); }

function randomCode() {
  const A = 'ACDEFGHJKLMNPQRTUVWXY34679';  // no ambiguous glyphs
  let s = ''; for (let i = 0; i < 5; i++) s += A[crypto.randomInt(A.length)];
  return s;
}

/* ==========================================================================
 * VIEW BUILDERS
 * ======================================================================== */

function publicMeta() {
  return {
    title: CONFIG.game.title, realm: CONFIG.game.realm,
    phase: game.phase, round: game.round, totalRounds: CONFIG.game.rounds,
    timeLeft: timeLeft(), paused: game.paused,
    shock: game.round ? shockFor(game.round) : null,
    news: game.news.slice(0, 12),
    levers: CONFIG.levers,
  };
}

function playerView(team) {
  const showResults = game.phase === PHASES.RESULTS || game.phase === PHASES.FINISHED;
  const last = team.history[team.history.length - 1] || null;
  const board = ranked();
  return {
    meta: publicMeta(),
    team: {
      id: team.id, name: team.name, code: team.code,
      decisions: team.decisions, submitted: team.submitted, notes: team.notes,
      state: team.state,
      rank: board.findIndex((b) => b.id === team.id) + 1,
      totalTeams: board.length,
    },
    // Fully hidden until lock: no previews, no live metrics mid-round.
    results: showResults && last ? last : null,
    score: showResults ? team.score : null,
    history: showResults ? team.history : team.history.slice(0, Math.max(0, team.history.length)),
    standings: showResults || game.phase === PHASES.FINISHED
      ? board.map((b) => ({ rank: b.rank, name: b.name, composite: b.composite }))
      : null,
  };
}

function adminView() {
  return {
    meta: publicMeta(),
    phaseNames: PHASES,
    shockOverrides: game.shockOverrides,
    baseShocks: CONFIG.shocks,
    teams: Object.values(game.teams).map((t) => ({
      id: t.id, name: t.name, code: t.code, submitted: t.submitted,
      connected: Date.now() - t.lastSeen < 12000,
      decisions: t.decisions, state: t.state, score: t.score,
      history: t.history.map((h) => ({ round: h.round, decisions: h.decisions, closing: h.closing,
                                       growth: h.detail.growth, score: h.score.composite, autoFilled: h.autoFilled })),
    })),
    standings: ranked(),
  };
}

function boardView() {
  return { meta: publicMeta(), standings: ranked().map((b) => ({
    rank: b.rank, name: b.name, composite: b.composite, pillars: b.pillars,
    unrest: b.unrest, gdp: b.state.gdp, approval: b.state.approval,
    inflation: b.state.inflation, treasury: b.state.treasury, debt: b.state.debt,
    readiness: b.state.readiness,
  })) };
}

function exportCSV() {
  const head = ['team','round','rate','tax','tariff','spend','mil_share','draft',
    'growth_pct','gdp','treasury','debt','inflation','approval','food','fleet','readiness',
    'tithe_rev','customs_rev','interest','pillar_growth','pillar_approval','pillar_fiscal',
    'pillar_inflation','pillar_readiness','composite','unrest','auto_filled'];
  const rows = [head.join(',')];
  for (const t of Object.values(game.teams)) {
    for (const h of t.history) {
      const d = h.decisions, c = h.closing, x = h.detail, p = h.score.pillars;
      rows.push([q(t.name), h.round, d.rate, d.tax, d.tariff, d.spend, d.milShare, d.draft,
        x.growth, c.gdp, c.treasury, c.debt, c.inflation, c.approval, c.food, c.fleet, c.readiness,
        x.titheRevenue, x.customsRevenue, x.interest,
        p.growth, p.approval, p.fiscal, p.inflation, p.readiness,
        h.score.composite, h.score.unrest ? 1 : 0, h.autoFilled ? 1 : 0].join(','));
    }
  }
  return rows.join('\n');
  function q(s) { return '"' + String(s).replace(/"/g, '""') + '"'; }
}

/* ==========================================================================
 * HTTP
 * ======================================================================== */

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };

function send(res, code, body, type) {
  res.writeHead(code, { 'Content-Type': type || 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve) => {
    let d = ''; req.on('data', (c) => { d += c; if (d.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(d || '{}')); } catch { resolve({}); } });
  });
}

/* The four screens plus their two assets. Only these names are ever served over
 * HTTP — server.js, engine.js and config.js can never be fetched. */
const SERVABLE = new Set(['index.html', 'player.html', 'admin.html', 'board.html',
                          'style.css', 'common.js', 'favicon.ico']);

/* Look in ./public first, then alongside server.js. This means the app works whether
 * the page files live in a public/ folder or sit flat next to the code — so an upload
 * that loses the folder structure still runs. */
function resolveAsset(file) {
  const name = path.basename(file);
  if (!SERVABLE.has(name)) return null;
  for (const dir of [PUBLIC, __dirname]) {
    const p = path.join(dir, name);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function serveFile(res, file) {
  const p = resolveAsset(file);
  if (!p) return send(res, 404, 'Not found', 'text/plain');
  send(res, 200, fs.readFileSync(p), MIME[path.extname(p)] || 'application/octet-stream');
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;

  try {
    /* --- pages ------------------------------------------------------- */
    if (req.method === 'GET' && (p === '/' || p === '/index.html')) return serveFile(res, 'index.html');
    if (req.method === 'GET' && (p === '/play' || p === '/player')) return serveFile(res, 'player.html');
    if (req.method === 'GET' && p === '/admin') return serveFile(res, 'admin.html');
    if (req.method === 'GET' && p === '/board') return serveFile(res, 'board.html');
    if (req.method === 'GET' && !p.startsWith('/api/')) return serveFile(res, p.replace(/^\//, ''));

    /* --- player API --------------------------------------------------- */
    if (p === '/api/join' && req.method === 'POST') {
      const { code } = await readBody(req);
      const t = Object.values(game.teams).find((x) => x.code === String(code || '').trim().toUpperCase());
      if (!t) return send(res, 404, { error: 'That access code is not on the Council rolls.' });
      t.connected = true; t.lastSeen = Date.now(); save();
      return send(res, 200, { token: t.token, name: t.name });
    }

    if (p === '/api/player' && req.method === 'GET') {
      const t = teamByToken(url.searchParams.get('token'));
      if (!t) return send(res, 401, { error: 'session expired' });
      t.lastSeen = Date.now();
      return send(res, 200, playerView(t));
    }

    if (p === '/api/decide' && req.method === 'POST') {
      const b = await readBody(req);
      const t = teamByToken(b.token);
      if (!t) return send(res, 401, { error: 'session expired' });
      if (game.phase !== PHASES.DECISION) return send(res, 409, { error: 'The decision window is closed.' });
      t.decisions = E.sanitizeDecisions(b.decisions, game.round);
      if (typeof b.notes === 'string') t.notes = b.notes.slice(0, 4000);
      if (b.submit) { t.submitted = true; t.everSubmitted = true; }
      t.lastSeen = Date.now(); save();
      return send(res, 200, { ok: true, decisions: t.decisions, submitted: t.submitted });
    }

    /* --- board -------------------------------------------------------- */
    if (p === '/api/board' && req.method === 'GET') return send(res, 200, boardView());

    /* --- admin -------------------------------------------------------- */
    if (p === '/api/admin/login' && req.method === 'POST') {
      const { password } = await readBody(req);
      if (String(password) !== CONFIG.game.adminPassword) return send(res, 401, { error: 'wrong password' });
      const token = crypto.randomBytes(16).toString('hex');
      game.adminTokens[token] = Date.now(); save();
      return send(res, 200, { token });
    }

    const adminAuth = (tok) => !!game.adminTokens[tok];

    if (p === '/api/admin' && req.method === 'GET') {
      if (!adminAuth(url.searchParams.get('token'))) return send(res, 401, { error: 'unauthorised' });
      return send(res, 200, adminView());
    }

    if (p === '/api/admin/act' && req.method === 'POST') {
      const b = await readBody(req);
      if (!adminAuth(b.token)) return send(res, 401, { error: 'unauthorised' });
      const fn = ACTIONS[b.action];
      if (!fn) return send(res, 400, { error: 'unknown action: ' + b.action });
      const out = fn(b) || { ok: true };
      save();
      return send(res, out.error ? 400 : 200, out);
    }

    if (p === '/api/export' && req.method === 'GET') {
      if (!adminAuth(url.searchParams.get('token'))) return send(res, 401, 'unauthorised', 'text/plain');
      res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="southern-ledger-results.csv"' });
      return res.end(exportCSV());
    }

    if (p === '/api/admin/restore' && req.method === 'POST') {
      const b = await readBody(req);
      if (!adminAuth(b.token)) return send(res, 401, { error: 'unauthorised' });
      /* Accept either a raw game object or a full export ({config, game}). */
      const incoming = b.game && b.game.teams ? b.game : (b.snapshot && b.snapshot.game) || b.snapshot;
      if (!incoming || typeof incoming !== 'object' || !incoming.teams)
        return send(res, 400, { error: 'That file is not a Southern Ledger backup.' });
      const keepAdmins = game.adminTokens;
      game = incoming;
      game.adminTokens = Object.assign({}, keepAdmins, game.adminTokens || {});
      pushNews('The Council has restored the ledgers from the archive.');
      saveNow();
      return send(res, 200, { ok: true, round: game.round, teams: Object.keys(game.teams).length });
    }

    if (p === '/api/export.json' && req.method === 'GET') {
      if (!adminAuth(url.searchParams.get('token'))) return send(res, 401, { error: 'unauthorised' });
      res.writeHead(200, { 'Content-Type': 'application/json',
        'Content-Disposition': 'attachment; filename="southern-ledger-results.json"' });
      return res.end(JSON.stringify({ config: CONFIG, game }, null, 2));
    }

    send(res, 404, { error: 'not found' });
  } catch (err) {
    console.error(err);
    send(res, 500, { error: err.message });
  }
});

/* --- auto-lock when the timer expires ---------------------------------- */
setInterval(() => {
  if (game.phase === PHASES.DECISION && !game.paused && game.roundEndsAt && Date.now() >= game.roundEndsAt) {
    game.phase = PHASES.LOCKED;
    game.roundEndsAt = null;
    pushNews('Time. The decision window for Round ' + game.round + ' is closed — sliders are locked.');
    save();
  }
}, 1000);

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => { console.log('\n  Saving game state…'); saveNow(); process.exit(0); });
}
process.on('exit', saveNow);

load();

function lanIPs() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list || []) if (i.family === 'IPv4' && !i.internal) out.push(i.address);
  }
  return out;
}

const missing = ['index.html', 'player.html', 'admin.html', 'board.html', 'style.css', 'common.js']
  .filter((f) => !resolveAsset(f));

server.listen(PORT, () => {
  const ips = lanIPs();
  console.log('');
  console.log('  ══════════════════════════════════════════════════════');
  console.log('   THE SOUTHERN LEDGER  ·  Axentia \'26  ·  House Martell');
  console.log('  ══════════════════════════════════════════════════════');
  console.log('');
  console.log('   Players   http://localhost:' + PORT + '/');
  console.log('   Admin     http://localhost:' + PORT + '/admin      (password: ' + CONFIG.game.adminPassword + ')');
  console.log('   Projector http://localhost:' + PORT + '/board');
  console.log('');
  if (ips.length) {
    console.log('   On the venue Wi-Fi, teams should open:');
    for (const ip of ips) console.log('     ->  http://' + ip + ':' + PORT + '/');
  } else {
    console.log('   No LAN address found — connect this machine to the venue Wi-Fi.');
  }
  console.log('');
  if (missing.length) {
    console.log('   !! MISSING PAGE FILES: ' + missing.join(', '));
    console.log('   !! Put them either in a public/ folder or next to server.js.');
    console.log('');
  }
  console.log('   State auto-saves to game-state.json (delete it to wipe the game)');
  console.log('');
});
