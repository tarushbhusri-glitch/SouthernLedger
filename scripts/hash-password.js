#!/usr/bin/env node
'use strict';
/* Prints an argon2id hash of a password, for the ADMIN_PASSWORD_HASH env var.
 *
 *   node scripts/hash-password.js            (prompts, input hidden)
 *   echo -n 'my secret' | node scripts/hash-password.js
 *
 * Paste the printed $argon2id$... line into Render -> Environment ->
 * ADMIN_PASSWORD_HASH, then delete ADMIN_PASSWORD there. */

const { hashPassword } = require('../auth.js');

function readHidden(prompt) {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    if (!stdin.isTTY) {
      let d = '';
      stdin.setEncoding('utf8');
      stdin.on('data', (c) => { d += c; });
      stdin.on('end', () => resolve(d.replace(/\r?\n$/, '')));
      return;
    }
    process.stderr.write(prompt);
    stdin.setRawMode(true); stdin.resume(); stdin.setEncoding('utf8');
    let pw = '';
    stdin.on('data', function onData(ch) {
      if (ch === '\r' || ch === '\n' || ch === '\u0004') {
        stdin.setRawMode(false); stdin.pause(); stdin.removeListener('data', onData);
        process.stderr.write('\n'); resolve(pw);
      } else if (ch === '\u0003') { process.exit(130); }
      else if (ch === '\u007f' || ch === '\b') { pw = pw.slice(0, -1); }
      else pw += ch;
    });
  });
}

(async () => {
  const pw = await readHidden('Admin password: ');
  if (!pw || pw.length < 8) { console.error('Use at least 8 characters.'); process.exit(1); }
  console.log(await hashPassword(pw));
})().catch((e) => { console.error(e.message); process.exit(1); });
