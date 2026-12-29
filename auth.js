'use strict';
/* ============================================================================
 * THE SOUTHERN LEDGER — Admin password (argon2id)
 * ----------------------------------------------------------------------------
 * Where the admin password comes from, in order of preference:
 *   1. ADMIN_PASSWORD_HASH  an argon2id hash (make one with
 *                           `node scripts/hash-password.js`)            <- best
 *   2. ADMIN_PASSWORD       plain text; hashed with argon2id at boot and only
 *                           the hash is kept in memory
 *   3. neither              a random password is generated at boot and
 *                           printed to the server log (never to a page)
 * There is no built-in default password.
 * ========================================================================== */

const crypto = require('crypto');

let argon2 = null;
try { argon2 = require('argon2'); } catch (e) { argon2 = null; }

/* OWASP minimums for argon2id are m=19 MiB, t=2. These are comfortably above. */
const HASH_OPTS = { memoryCost: 65536, timeCost: 3, parallelism: 1 };

function available() { return !!argon2; }

async function hashPassword(plain) {
  if (!argon2) throw new Error('argon2 module is not installed (run npm install)');
  return argon2.hash(String(plain), Object.assign({ type: argon2.argon2id }, HASH_OPTS));
}

function isArgon2idHash(h) {
  return typeof h === 'string' && /^\$argon2id\$v=\d+\$m=\d+,t=\d+,p=\d+\$[A-Za-z0-9+/]+\$[A-Za-z0-9+/]+$/.test(h.trim());
}

let adminHash = null;     // argon2id hash held in memory
let source = 'none';      // 'hash' | 'plain' | 'generated' | 'none'
let generated = null;     // only set when we made the password up ourselves

/* Called once at boot. Returns { source, generated } so the caller can log. */
async function initAdmin(env = process.env) {
  adminHash = null; source = 'none'; generated = null;
  const h = env.ADMIN_PASSWORD_HASH && env.ADMIN_PASSWORD_HASH.trim();
  if (h) {
    if (!isArgon2idHash(h)) {
      console.error('  !! ADMIN_PASSWORD_HASH is set but is not an argon2id hash — admin login disabled.');
      return { source, generated };
    }
    adminHash = h; source = 'hash';
    if (!argon2) console.error('  !! The argon2 module is missing (run `npm install`). Admin login fails until it is installed.');
    return { source, generated };
  }
  if (!argon2) {
    console.error('  !! The argon2 module is missing (run `npm install`). Admin login is disabled until it is installed.');
    return { source, generated };
  }
  if (env.ADMIN_PASSWORD) {
    adminHash = await hashPassword(env.ADMIN_PASSWORD);
    source = 'plain';
    return { source, generated };
  }
  generated = crypto.randomBytes(9).toString('base64url');
  adminHash = await hashPassword(generated);
  source = 'generated';
  return { source, generated };
}

/* A dummy hash so a wrong password costs the same as a right one. */
let dummyHash = null;
async function dummy() {
  if (!dummyHash && argon2) dummyHash = await hashPassword(crypto.randomBytes(16).toString('hex'));
  return dummyHash;
}

async function verifyAdmin(password) {
  if (typeof password !== 'string' || password.length === 0 || password.length > 1024) return false;
  if (!argon2) return false;
  if (!adminHash) { const d = await dummy(); if (d) await argon2.verify(d, password).catch(() => false); return false; }
  try { return await argon2.verify(adminHash, password); }
  catch { return false; }
}

module.exports = { initAdmin, verifyAdmin, hashPassword, isArgon2idHash, available, HASH_OPTS,
  _state: () => ({ source, hasHash: !!adminHash }) };
