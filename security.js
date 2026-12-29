'use strict';
/* ============================================================================
 * THE SOUTHERN LEDGER — Security helpers
 * ----------------------------------------------------------------------------
 * Small, dependency-free pieces used by server.js:
 *   - constant-time string comparison
 *   - in-memory rate limiters (sliding counters + failure lockout with backoff)
 *   - client IP resolution that only trusts X-Forwarded-For behind a known proxy
 *   - CSV cell neutralising (formula injection)
 *   - standard security headers
 * ========================================================================== */

const crypto = require('crypto');

/* Compare two strings without leaking where they differ. Both sides are hashed
 * first so the comparison is fixed-length whatever the inputs are. */
function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ha = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hb = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(ha, hb) && a.length === b.length;
}

function sha256Hex(s) {
  return crypto.createHash('sha256').update(String(s), 'utf8').digest('hex');
}

/* ---------------------------------------------------------------------------
 * Rate limiter: fixed window per key, with a cap on how many keys it remembers
 * so a flood of distinct IPs can't grow memory without bound.
 * ------------------------------------------------------------------------- */
function createLimiter({ windowMs, max, maxKeys = 10000, now = Date.now }) {
  const hits = new Map(); // key -> { count, resetAt }

  function prune(t) {
    for (const [k, v] of hits) if (v.resetAt <= t) hits.delete(k);
  }

  return {
    /* Count one request. Returns { ok, retryAfter } (retryAfter in seconds). */
    hit(key) {
      const t = now();
      let e = hits.get(key);
      if (!e || e.resetAt <= t) {
        if (!e && hits.size >= maxKeys) {
          prune(t);
          if (hits.size >= maxKeys) hits.delete(hits.keys().next().value); // evict oldest
        }
        e = { count: 0, resetAt: t + windowMs };
        hits.delete(key);
        hits.set(key, e);
      }
      e.count++;
      if (e.count > max) return { ok: false, retryAfter: Math.max(1, Math.ceil((e.resetAt - t) / 1000)) };
      return { ok: true, retryAfter: 0 };
    },
    size() { return hits.size; },
    reset() { hits.clear(); },
  };
}

/* ---------------------------------------------------------------------------
 * Failure limiter for passwords / access codes. Only FAILED attempts count
 * (so many teams behind one venue Wi-Fi don't lock each other out by joining).
 * After `max` failures inside `windowMs` the key is locked; each further
 * failure doubles the lockout, up to `maxBlockMs`.
 * ------------------------------------------------------------------------- */
function createFailureLimiter({ windowMs, max, baseBlockMs = 30000, maxBlockMs = 15 * 60000, maxKeys = 10000, now = Date.now }) {
  const fails = new Map(); // key -> { count, resetAt, blockedUntil }

  function prune(t) {
    for (const [k, v] of fails) if (v.resetAt <= t && v.blockedUntil <= t) fails.delete(k);
  }

  return {
    /* Is this key allowed to try right now? */
    check(key) {
      const t = now();
      const e = fails.get(key);
      if (!e) return { ok: true, retryAfter: 0 };
      if (e.blockedUntil > t) return { ok: false, retryAfter: Math.max(1, Math.ceil((e.blockedUntil - t) / 1000)) };
      return { ok: true, retryAfter: 0 };
    },
    fail(key) {
      const t = now();
      let e = fails.get(key);
      if (!e || (e.resetAt <= t && e.blockedUntil <= t)) {
        if (!e && fails.size >= maxKeys) {
          prune(t);
          if (fails.size >= maxKeys) fails.delete(fails.keys().next().value);
        }
        e = { count: 0, resetAt: t + windowMs, blockedUntil: 0 };
        fails.set(key, e);
      }
      e.count++;
      if (e.count >= max) {
        const block = Math.min(maxBlockMs, baseBlockMs * Math.pow(2, e.count - max));
        e.blockedUntil = t + block;
        e.resetAt = Math.max(e.resetAt, e.blockedUntil);
      }
    },
    succeed(key) { fails.delete(key); },
    size() { return fails.size; },
    reset() { fails.clear(); },
  };
}

/* ---------------------------------------------------------------------------
 * Client IP. X-Forwarded-For can be typed by anyone, so it is only read when
 * the app is told it sits behind a proxy that sets it (Render does). Set
 * TRUST_PROXY=true/false to override; on Render (RENDER env present) it
 * defaults to true. The first (left-most) entry is the original client as the
 * proxy recorded it.
 * ------------------------------------------------------------------------- */
function trustProxy(env = process.env) {
  const v = String(env.TRUST_PROXY || '').toLowerCase();
  if (v === 'true' || v === '1') return true;
  if (v === 'false' || v === '0') return false;
  return !!env.RENDER;
}

const IP_RE = /^[0-9a-fA-F:.]{2,45}$/;

function clientIp(req, trust) {
  if (trust) {
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff.length < 2048) {
      const first = xff.split(',')[0].trim();
      if (IP_RE.test(first)) return first;
    }
  }
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}

/* ---------------------------------------------------------------------------
 * CSV: quote every text cell and neutralise anything a spreadsheet would run
 * as a formula (= + - @ tab CR at the start).
 * ------------------------------------------------------------------------- */
function csvCell(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : '';
  if (v === null || v === undefined) return '';
  let s = String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return '"' + s.replace(/"/g, '""') + '"';
}

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "frame-ancestors 'none'; object-src 'none'; base-uri 'self'; form-action 'self'",
  'Cross-Origin-Opener-Policy': 'same-origin',
};

module.exports = { safeEqual, sha256Hex, createLimiter, createFailureLimiter, trustProxy, clientIp, csvCell, SECURITY_HEADERS };
