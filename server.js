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
 *   GET  /api/player           player state (polled)            [team token]
 *   POST /api/decide           { decisions }                    [team token]
 *   POST /api/admin/login      { password }          -> { token }
 *   GET  /api/admin            full game state (polled)         [admin token]
 *   POST /api/admin/act        { action, ... }                  [admin token]
 *   POST /api/admin/restore    { snapshot }                     [admin token]
 *   GET  /api/board            public projector feed
 *   GET  /api/export           results CSV                      [admin token]
 *   GET  /api/export.json      full backup                      [admin token]
 *
 * Tokens travel in the "Authorization: Bearer <token>" header (never in the
 * URL, which ends up in logs). POST bodies may still carry { token } for older
 * pages. Admin vs team role is checked on the server for every call.
 * ========================================================================== */

const http = require('http');
const fs   = require('fs');
const path = require('path');
const os   = require('os');
const crypto = require('crypto');

const E = require('./engine.js');
const CONFIG = E.CONFIG;
const SEC = require('./security.js');
const AUTH = require('./auth.js');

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

const own = (obj, k) => obj != null && typeof k === 'string' && Object.prototype.hasOwnProperty.call(obj, k);

/* Constant-time lookup: every team is compared, no early exit. */
function teamByToken(token) {
  if (typeof token !== 'string' || !token || token.length > 256) return null;
  let found = null;
  for (const t of Object.values(game.teams)) {
    if (SEC.safeEqual(String(t.token || ''), token) && !found) found = t;
  }
  return found;
}

function teamByCode(code) {
  if (typeof code !== 'string' || !code || code.length > 32) return null;
  let found = null;
  for (const t of Object.values(game.teams)) {
    if (SEC.safeEqual(String(t.code || ''), code) && !found) found = t;
  }
  return found;
}

function teamById(id) { return own(game.teams, id) ? game.teams[id] : null; }

/* --- admin sessions: only a SHA-256 of each token is stored, with expiry -- */
const ADMIN_TTL_MS = 12 * 3600 * 1000;
const ADMIN_MAX_SESSIONS = 20;

function newAdminSession() {
  const token = crypto.randomBytes(32).toString('hex');
  if (!game.adminTokens || typeof game.adminTokens !== 'object') game.adminTokens = {};
  game.adminTokens[SEC.sha256Hex(token)] = Date.now();
  const keys = Object.keys(game.adminTokens).sort((a, b) => game.adminTokens[a] - game.adminTokens[b]);
  while (keys.length > ADMIN_MAX_SESSIONS) delete game.adminTokens[keys.shift()];
  return token;
}

function adminAuth(token) {
  if (typeof token !== 'string' || token.length < 32 || token.length > 256) return false;
  const store = game.adminTokens || {};
  const h = SEC.sha256Hex(token);
  if (!own(store, h)) return false;
  const at = Number(store[h]);
  if (!Number.isFinite(at) || Date.now() - at > ADMIN_TTL_MS) { delete store[h]; return false; }
  return true;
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
      ? names.slice(0, 40)
      : Array.from({ length: clampInt(count, 1, 40) }, (_, i) => 'Team ' + (i + 1));
    for (const raw of list) {
      if (Object.keys(game.teams).length >= 200) break;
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
    const t = teamById(teamId); if (!t) return { error: 'no such team' };
    t.name = String(name).trim().slice(0, 40) || t.name;
    return { ok: true };
  },

  removeTeam({ teamId }) { if (teamById(teamId)) delete game.teams[teamId]; return { ok: true }; },

  openRound({ round, minutes }) {
    const r = clampInt(round ?? game.round + 1, 1, CONFIG.game.rounds);
    game.round = r;
    game.phase = PHASES.DECISION;
    game.paused = false; game.pausedRemaining = null;
    const mins = Number(minutes) > 0 ? Math.min(600, Number(minutes)) : CONFIG.game.decisionMinutes;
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
    const ms = Math.max(-600, Math.min(600, Number(minutes) || 0)) * 60000;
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
    const t = teamById(teamId); if (!t) return { error: 'no such team' };
    const allowed = ['gdp','treasury','debt','inflation','approval','food','fleet','readiness'];
    for (const k of allowed) {
      if (patch && typeof patch === 'object' && patch[k] !== undefined && Number.isFinite(Number(patch[k]))) t.state[k] = Number(patch[k]);
    }
    t.score = E.scoreState(t.state, game.round);
    pushNews('The Council has revised the ledgers of ' + t.name + '.');
    return { ok: true };
  },

  /* Set a team's sliders on their behalf (e.g. a device died). */
  overrideDecisions({ teamId, decisions }) {
    const t = teamById(teamId); if (!t) return { error: 'no such team' };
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
  if (!p || typeof p !== 'object') return out;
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
 * RESTORE — rebuild a clean game from an uploaded backup. Everything in the
 * file is treated as data: unknown keys are dropped, types and sizes checked,
 * and admin sessions in the file are ignored.
 * ======================================================================== */

const STATE_KEYS = ['gdp', 'treasury', 'debt', 'inflation', 'approval', 'food', 'fleet', 'readiness'];
const ID_RE = /^[A-Za-z0-9_-]{1,32}$/;
const CODE_RE = /^[A-Z0-9]{3,12}$/;
const TOKEN_RE = /^[a-f0-9]{16,128}$/;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const num = (v, d = 0) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Number(v) : d);

function cleanNumbers(src, keys, fallback) {
  const out = {};
  for (const k of keys) out[k] = num(isObj(src) ? src[k] : undefined, fallback ? fallback[k] : 0);
  return out;
}

function cleanTrail(arr) {
  if (!Array.isArray(arr)) return [];
  return arr.slice(0, 60).filter(isObj).map((r) => ({ label: String(r.label ?? '').slice(0, 120), value: num(r.value) }));
}

function cleanDetail(d) {
  const out = {};
  if (!isObj(d)) d = {};
  for (const [k, v] of Object.entries(d)) {
    if (k === 'trail') continue;
    if (typeof v === 'number' && Number.isFinite(v) && ID_RE.test(k)) out[k] = v;
  }
  if (out.growth === undefined) out.growth = 0;
  const t = isObj(d.trail) ? d.trail : {};
  out.trail = { growth: cleanTrail(t.growth), inflation: cleanTrail(t.inflation),
                approval: cleanTrail(t.approval), treasury: cleanTrail(t.treasury) };
  return out;
}

function cleanScore(sc, state, round) {
  const base = E.scoreState(state, round || 0);
  if (!isObj(sc)) return base;
  const pillars = cleanNumbers(sc.pillars, Object.keys(base.pillars), base.pillars);
  const weights = cleanNumbers(sc.weights, Object.keys(base.weights), base.weights);
  return Object.assign({}, base, { pillars, weights, composite: num(sc.composite, base.composite), unrest: !!sc.unrest });
}

function sanitizeRestoredGame(incoming) {
  if (!isObj(incoming) || !isObj(incoming.teams)) return null;
  const g = newGame();
  const phases = Object.values(PHASES);
  g.phase = phases.includes(incoming.phase) ? incoming.phase : PHASES.LOBBY;
  g.round = Math.min(CONFIG.game.rounds, Math.max(0, Math.round(num(incoming.round, 0))));
  g.roundEndsAt = incoming.roundEndsAt == null ? null : num(incoming.roundEndsAt, null);
  g.paused = !!incoming.paused;
  g.pausedRemaining = incoming.pausedRemaining == null ? null : Math.max(0, num(incoming.pausedRemaining, 0));
  g.createdAt = num(incoming.createdAt, Date.now());

  if (Array.isArray(incoming.news)) {
    g.news = incoming.news.slice(0, 60).filter(isObj).map((n) => ({
      id: ID_RE.test(String(n.id)) ? String(n.id) : crypto.randomBytes(4).toString('hex'),
      round: Math.round(num(n.round, 0)), text: String(n.text ?? '').slice(0, 400), at: num(n.at, Date.now()),
    }));
  }
  if (isObj(incoming.shockOverrides)) {
    for (let r = 1; r <= CONFIG.game.rounds; r++) {
      if (own(incoming.shockOverrides, String(r))) {
        const sh = sanitizeShock(incoming.shockOverrides[r]);
        if (Object.keys(sh).length) g.shockOverrides[r] = sh;
      }
    }
  }

  const usedCodes = new Set();
  for (const [key, t] of Object.entries(incoming.teams).slice(0, 200)) {
    if (!isObj(t)) continue;
    const id = ID_RE.test(String(t.id)) ? String(t.id) : (ID_RE.test(key) ? key : crypto.randomBytes(4).toString('hex'));
    if (own(g.teams, id)) continue;
    let code = String(t.code ?? '').toUpperCase();
    if (!CODE_RE.test(code) || usedCodes.has(code)) { do { code = randomCode(); } while (usedCodes.has(code)); }
    usedCodes.add(code);
    const team = newTeam(id, String(t.name ?? '').trim().slice(0, 40) || 'Team', code);
    if (typeof t.token === 'string' && TOKEN_RE.test(t.token)) team.token = t.token;
    team.state = cleanNumbers(t.state, STATE_KEYS, E.freshState());
    team.decisions = E.sanitizeDecisions(t.decisions, g.round || 1);
    team.submitted = !!t.submitted;
    team.everSubmitted = !!t.everSubmitted;
    team.notes = typeof t.notes === 'string' ? t.notes.slice(0, 4000) : '';
    team.lastSeen = 0;
    team.history = (Array.isArray(t.history) ? t.history.slice(0, 20) : []).filter(isObj).map((h) => {
      const round = Math.min(CONFIG.game.rounds, Math.max(1, Math.round(num(h.round, 1))));
      const closing = cleanNumbers(h.closing, STATE_KEYS, team.state);
      return {
        round,
        decisions: E.sanitizeDecisions(h.decisions, round),
        opening: cleanNumbers(h.opening, STATE_KEYS, E.freshState()),
        closing,
        detail: cleanDetail(h.detail),
        score: cleanScore(h.score, closing, round),
        autoFilled: !!h.autoFilled,
      };
    });
    team.score = cleanScore(t.score, team.state, g.round);
    g.teams[id] = team;
  }
  return g;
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
      rows.push([t.name, h.round, d.rate, d.tax, d.tariff, d.spend, d.milShare, d.draft,
        x.growth, c.gdp, c.treasury, c.debt, c.inflation, c.approval, c.food, c.fleet, c.readiness,
        x.titheRevenue, x.customsRevenue, x.interest,
        p.growth, p.approval, p.fiscal, p.inflation, p.readiness,
        h.score.composite, h.score.unrest ? 1 : 0, h.autoFilled ? 1 : 0].map(SEC.csvCell).join(','));
    }
  }
  return rows.join('\n');
}

/* ==========================================================================
 * HTTP
 * ======================================================================== */

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };

function send(res, code, body, type, extra) {
  res.writeHead(code, Object.assign({ 'Content-Type': type || 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
    SEC.SECURITY_HEADERS, extra || {}));
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

function tooMany(res, retryAfter) {
  return send(res, 429, { error: 'Too many requests — wait a moment and try again.' }, null, { 'Retry-After': String(retryAfter) });
}

/* Body reader with a hard size cap. Resolves { ok, body } or { ok:false, status }. */
const BODY_LIMIT = 64 * 1024;          // every normal call
const RESTORE_LIMIT = 4 * 1024 * 1024; // a backup file
function readBody(req, limit = BODY_LIMIT) {
  return new Promise((resolve) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > limit) { req.resume(); return resolve({ ok: false, status: 413 }); }
    const chunks = []; let size = 0, done = false;
    req.on('data', (c) => {
      if (done) return;
      size += c.length;
      if (size > limit) { done = true; chunks.length = 0; req.resume(); return resolve({ ok: false, status: 413 }); }
      chunks.push(c);
    });
    req.on('end', () => {
      if (done) return; done = true;
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { body = {}; }
      if (!isObj(body)) body = {};
      resolve({ ok: true, body });
    });
    req.on('error', () => { if (!done) { done = true; resolve({ ok: false, status: 400 }); } });
  });
}

/* Token from "Authorization: Bearer <tok>", else (POST only) from the JSON body. */
function bearer(req) {
  const h = req.headers.authorization;
  if (typeof h === 'string') {
    const m = /^Bearer\s+([A-Za-z0-9._~-]{1,256})$/.exec(h.trim());
    if (m) return m[1];
  }
  return null;
}
function tokenFrom(req, body) {
  return bearer(req) || (body && typeof body.token === 'string' ? body.token : null);
}

/* --- rate limits (in memory; this app runs as a single instance) --------- */
const TRUST_PROXY = SEC.trustProxy();
const LIMITS = {
  // every request, per IP. Generous: a whole venue may share one Wi-Fi IP and
  // every screen polls every 1.5–2 s. Tune with RATE_LIMIT_PER_MIN.
  general: SEC.createLimiter({ windowMs: 60000, max: Number(process.env.RATE_LIMIT_PER_MIN) || 3000 }),
  // heavy admin calls (backup download/restore, CSV), per IP
  heavy: SEC.createLimiter({ windowMs: 10 * 60000, max: 60 }),
  // wrong admin passwords: per IP, and across all IPs (X-Forwarded-For can be forged)
  loginIp: SEC.createFailureLimiter({ windowMs: 15 * 60000, max: 8 }),
  loginAll: SEC.createFailureLimiter({ windowMs: 15 * 60000, max: 200, baseBlockMs: 60000 }),
  // wrong team access codes: per IP (venue NAT shares one IP, so not too tight), and global
  joinIp: SEC.createFailureLimiter({ windowMs: 15 * 60000, max: 40 }),
  joinAll: SEC.createFailureLimiter({ windowMs: 15 * 60000, max: 1000, baseBlockMs: 60000 }),
};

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

/* A full backup. Admin session hashes are never written into it. */
function backupJSON() {
  const { adminTokens, ...rest } = game;   // eslint-disable-line no-unused-vars
  return JSON.stringify({ config: CONFIG, game: rest }, null, 2);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  const ip = SEC.clientIp(req, TRUST_PROXY);

  try {
    const g = LIMITS.general.hit(ip);
    if (!g.ok) return tooMany(res, g.retryAfter);

    /* --- pages ------------------------------------------------------- */
    if (req.method === 'GET' && (p === '/' || p === '/index.html')) return serveFile(res, 'index.html');
    if (req.method === 'GET' && (p === '/play' || p === '/player')) return serveFile(res, 'player.html');
    if (req.method === 'GET' && p === '/admin') return serveFile(res, 'admin.html');
    if (req.method === 'GET' && p === '/board') return serveFile(res, 'board.html');
    if (req.method === 'GET' && !p.startsWith('/api/')) return serveFile(res, p.replace(/^\//, ''));

    /* --- player API --------------------------------------------------- */
    if (p === '/api/join' && req.method === 'POST') {
      const a = LIMITS.joinIp.check(ip), b = LIMITS.joinAll.check('*');
      if (!a.ok || !b.ok) return tooMany(res, Math.max(a.retryAfter, b.retryAfter));
      const rb = await readBody(req); if (!rb.ok) return send(res, rb.status, { error: 'bad request' });
      const code = typeof rb.body.code === 'string' ? rb.body.code.trim().toUpperCase().slice(0, 32) : '';
      const t = teamByCode(code);
      if (!t) {
        LIMITS.joinIp.fail(ip); LIMITS.joinAll.fail('*');
        return send(res, 404, { error: 'That access code is not on the Council rolls.' });
      }
      t.connected = true; t.lastSeen = Date.now(); save();
      return send(res, 200, { token: t.token, name: t.name });
    }

    if (p === '/api/player' && req.method === 'GET') {
      const t = teamByToken(bearer(req));
      if (!t) return send(res, 401, { error: 'session expired' });
      t.lastSeen = Date.now();
      return send(res, 200, playerView(t));
    }

    if (p === '/api/decide' && req.method === 'POST') {
      const rb = await readBody(req); if (!rb.ok) return send(res, rb.status, { error: 'request too large' });
      const b = rb.body;
      const t = teamByToken(tokenFrom(req, b));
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
      const a = LIMITS.loginIp.check(ip), b = LIMITS.loginAll.check('*');
      if (!a.ok || !b.ok) return tooMany(res, Math.max(a.retryAfter, b.retryAfter));
      const rb = await readBody(req); if (!rb.ok) return send(res, rb.status, { error: 'bad request' });
      const ok = await AUTH.verifyAdmin(rb.body.password);
      if (!ok) {
        LIMITS.loginIp.fail(ip); LIMITS.loginAll.fail('*');
        return send(res, 401, { error: 'wrong password' });
      }
      LIMITS.loginIp.succeed(ip);
      const token = newAdminSession(); save();
      return send(res, 200, { token });
    }

    if (p === '/api/admin' && req.method === 'GET') {
      if (!adminAuth(bearer(req))) return send(res, 401, { error: 'unauthorised' });
      return send(res, 200, adminView());
    }

    if (p === '/api/admin/act' && req.method === 'POST') {
      const rb = await readBody(req); if (!rb.ok) return send(res, rb.status, { error: 'request too large' });
      const b = rb.body;
      if (!adminAuth(tokenFrom(req, b))) return send(res, 401, { error: 'unauthorised' });
      const action = typeof b.action === 'string' ? b.action : '';
      if (!own(ACTIONS, action)) return send(res, 400, { error: 'unknown action' });
      const out = ACTIONS[action](b) || { ok: true };
      save();
      return send(res, out.error ? 400 : 200, out);
    }

    if (p === '/api/export' && req.method === 'GET') {
      if (!adminAuth(bearer(req))) return send(res, 401, 'unauthorised', 'text/plain');
      const h = LIMITS.heavy.hit(ip); if (!h.ok) return tooMany(res, h.retryAfter);
      return send(res, 200, exportCSV(), 'text/csv; charset=utf-8',
        { 'Content-Disposition': 'attachment; filename="southern-ledger-results.csv"' });
    }

    if (p === '/api/admin/restore' && req.method === 'POST') {
      const pre = bearer(req);
      if (pre && !adminAuth(pre)) return send(res, 401, { error: 'unauthorised' });
      const h = LIMITS.heavy.hit(ip); if (!h.ok) return tooMany(res, h.retryAfter);
      const rb = await readBody(req, RESTORE_LIMIT); if (!rb.ok) return send(res, rb.status, { error: 'That backup file is too large.' });
      const b = rb.body;
      if (!adminAuth(tokenFrom(req, b))) return send(res, 401, { error: 'unauthorised' });
      /* Accept either a raw game object or a full export ({config, game}). */
      const incoming = isObj(b.game) && b.game.teams ? b.game : (isObj(b.snapshot) && isObj(b.snapshot.game) ? b.snapshot.game : b.snapshot);
      const clean = sanitizeRestoredGame(incoming);
      if (!clean) return send(res, 400, { error: 'That file is not a Southern Ledger backup.' });
      clean.adminTokens = game.adminTokens || {};   // keep current admin sessions; ignore any in the file
      game = clean;
      pushNews('The Council has restored the ledgers from the archive.');
      saveNow();
      return send(res, 200, { ok: true, round: game.round, teams: Object.keys(game.teams).length });
    }

    if (p === '/api/export.json' && req.method === 'GET') {
      if (!adminAuth(bearer(req))) return send(res, 401, { error: 'unauthorised' });
      const h = LIMITS.heavy.hit(ip); if (!h.ok) return tooMany(res, h.retryAfter);
      return send(res, 200, backupJSON(), 'application/json; charset=utf-8',
        { 'Content-Disposition': 'attachment; filename="southern-ledger-results.json"' });
    }

    send(res, 404, { error: 'not found' });
  } catch (err) {
    console.error(err);
    if (!res.headersSent) send(res, 500, { error: 'server error' });
  }
});

/* --- auto-lock when the timer expires ---------------------------------- */
const autoLock = setInterval(() => {
  if (game.phase === PHASES.DECISION && !game.paused && game.roundEndsAt && Date.now() >= game.roundEndsAt) {
    game.phase = PHASES.LOCKED;
    game.roundEndsAt = null;
    pushNews('Time. The decision window for Round ' + game.round + ' is closed — sliders are locked.');
    save();
  }
}, 1000);
autoLock.unref();

function lanIPs() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list || []) if (i.family === 'IPv4' && !i.internal) out.push(i.address);
  }
  return out;
}

load();
if (!game.adminTokens || typeof game.adminTokens !== 'object' || Array.isArray(game.adminTokens)) game.adminTokens = {};
/* Older saves kept raw admin tokens; only SHA-256 hashes (64 hex) are valid now. */
for (const k of Object.keys(game.adminTokens)) if (!/^[a-f0-9]{64}$/.test(k)) delete game.adminTokens[k];

async function start(port = PORT) {
  const admin = await AUTH.initAdmin();
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => { console.log('\n  Saving game state…'); saveNow(); process.exit(0); });
  }
  process.on('exit', saveNow);

  const missing = ['index.html', 'player.html', 'admin.html', 'board.html', 'style.css', 'common.js']
    .filter((f) => !resolveAsset(f));

  return new Promise((resolve) => server.listen(port, () => {
    port = server.address().port;
    const ips = lanIPs();
    const pwNote = admin.source === 'hash' ? 'from ADMIN_PASSWORD_HASH'
      : admin.source === 'plain' ? 'from ADMIN_PASSWORD (hashed with argon2id at boot)'
      : admin.source === 'generated' ? 'generated for this run: ' + admin.generated
      : 'NOT SET — admin login disabled';
    console.log('');
    console.log('  ══════════════════════════════════════════════════════');
    console.log('   THE SOUTHERN LEDGER  ·  Axentia \'26  ·  House Martell');
    console.log('  ══════════════════════════════════════════════════════');
    console.log('');
    console.log('   Players   http://localhost:' + port + '/');
    console.log('   Admin     http://localhost:' + port + '/admin      (password ' + pwNote + ')');
    console.log('   Projector http://localhost:' + port + '/board');
    console.log('');
    if (admin.source === 'generated') {
      console.log('   No ADMIN_PASSWORD_HASH / ADMIN_PASSWORD set, so a one-off password was made.');
      console.log('   It changes on every restart — set ADMIN_PASSWORD_HASH for a fixed one.');
      console.log('');
    }
    if (ips.length) {
      console.log('   On the venue Wi-Fi, teams should open:');
      for (const ip of ips) console.log('     ->  http://' + ip + ':' + port + '/');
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
    resolve(server);
  }));
}

if (require.main === module) start();

module.exports = { server, start, LIMITS, sanitizeRestoredGame, exportCSV, backupJSON,
  _game: () => game, _setGame: (g) => { game = g; } };
