#!/usr/bin/env node
// Generates the secrets Boli needs in production: JWT_SECRET, DATA_ENCRYPTION_KEY and a web-push (VAPID) key pair.
// Needs only Node (no packages); nothing leaves this machine.
//
//   node scripts/generate-secrets.mjs                               print KEY=value lines to paste
//   node scripts/generate-secrets.mjs --fill deploy/production.env  fill the EMPTY lines of that file in place
//
// --fill never overwrites a value that is already set: DATA_ENCRYPTION_KEY must not change once real sellers exist
// (it encrypts their bank details), and changing the VAPID keys turns off everyone's notifications.
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createECDH, randomBytes } from 'node:crypto';

function vapidKeys() {
  // Web push uses an ECDSA P-256 key pair: public = 65-byte uncompressed point, private = 32 bytes, both base64url.
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  let priv = ecdh.getPrivateKey();
  if (priv.length < 32) priv = Buffer.concat([Buffer.alloc(32 - priv.length), priv]);
  return { publicKey: ecdh.getPublicKey().toString('base64url'), privateKey: priv.toString('base64url') };
}

const vapid = vapidKeys();
const secrets = {
  JWT_SECRET: randomBytes(32).toString('hex'),
  DATA_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
  VAPID_PUBLIC_KEY: vapid.publicKey,
  VAPID_PRIVATE_KEY: vapid.privateKey,
};

const args = process.argv.slice(2);
const fillAt = args.indexOf('--fill');

if (fillAt === -1) {
  for (const [key, value] of Object.entries(secrets)) console.log(`${key}=${value}`);
  console.error('\nPaste these into deploy/production.env. Keep DATA_ENCRYPTION_KEY and the VAPID keys forever.');
  process.exit(0);
}

const file = args[fillAt + 1];
if (!file || !existsSync(file)) {
  console.error(`Usage: node scripts/generate-secrets.mjs --fill deploy/production.env   (file not found: ${file ?? '(none)'})`);
  process.exit(2);
}

let text = readFileSync(file, 'utf8');
const report = [];
for (const [key, value] of Object.entries(secrets)) {
  const line = new RegExp(`^${key}=(.*)$`, 'm');
  const found = text.match(line);
  if (!found) {
    text += `${text.endsWith('\n') ? '' : '\n'}${key}=${value}\n`;
    report.push(`  + ${key} added`);
  } else if (found[1].trim() === '') {
    text = text.replace(line, `${key}=${value}`);
    report.push(`  + ${key} filled`);
  } else {
    report.push(`  = ${key} already set, kept as is`);
  }
}
writeFileSync(file, text);
try {
  chmodSync(file, 0o600); // secrets: readable by you only
} catch {
  // Not fatal (e.g. on filesystems without POSIX permissions).
}
console.log(`${file}:\n${report.join('\n')}\nBack this file up somewhere safe (a password manager): losing DATA_ENCRYPTION_KEY loses sellers' bank details.`);
