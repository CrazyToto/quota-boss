#!/usr/bin/env node
'use strict';
// Owner tool for the signed catalog of provisional entries (scripts/catalog.js).
//   keygen <path>  new Ed25519 key pair: the private key goes to <path> outside the repo, the PUBLIC_KEY line is printed
//   build          checks data/provisional.json as a download and copies its bytes to dist/payload.json
//   sign <key>     signs dist/payload.json into the envelope dist/catalog.json
//   publish <out>  refreshes sequence and dates, signs with CATALOG_SIGNING_KEY, verifies the pinned key and writes <out>
//   verify [file]  checks an envelope (default dist/catalog.json) with the PUBLIC_KEY of this release
// publish (the catalog workflow) uses UTC minutes since the Unix epoch as the sequence. Clients refuse a lower sequence
// than one they accepted, so after the first publish a manual build/sign with the file's small sequence is never taken.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const catalog = require('../scripts/catalog');
const lib = require('../scripts/lib');

const repo = path.resolve(__dirname, '..');
const USAGE = 'Usage: node tools/catalog.js keygen <path outside the repo> | build | sign <private key file> | publish <out file> | verify [<envelope file>]';

/** True when file lies in folder, also through links of an existing parent. */
function inside(file, folder) {
  const real = target => {
    let current = path.resolve(target), rest = [];
    while (!fs.existsSync(current) && path.dirname(current) !== current) { rest.unshift(path.basename(current)); current = path.dirname(current); }
    return path.join(fs.realpathSync.native(current), ...rest);
  };
  const relative = path.relative(real(folder).toLowerCase(), real(file).toLowerCase());
  return !relative || !relative.startsWith('..') && !path.isAbsolute(relative);
}

function envelope(payloadBytes, privateKey) {
  const payload = Buffer.from(payloadBytes).toString('base64');
  const signature = crypto.sign(null, Buffer.from('quota-boss-catalog:' + catalog.EPOCH + ':' + payload, 'ascii'), privateKey).toString('base64');
  return JSON.stringify({ epoch: catalog.EPOCH, payload, signature }) + '\n';
}

/** The payload as a download must be: signed fields, sequence above zero, dates valid now. */
function checkPayload(text, now) {
  const payload = catalog.validatePayload(catalog.strictJson(text), { table: lib.shippedModels, remote: true });
  catalog.checkTime(payload, now);
  return payload;
}

function main(args = process.argv.slice(2), { root = repo, publicKey = catalog.PUBLIC_KEY, now = Date.now(), log = console.log, env = process.env } = {}) {
  const [command, ...rest] = args;
  const dist = path.join(root, 'dist');
  try {
    if (command === 'publish' && rest.length === 1) {
      const source = catalog.validatePayload(catalog.strictJson(fs.readFileSync(path.join(root, 'data', 'provisional.json'), 'utf8')), { table: lib.shippedModels });
      const sequence = Math.floor(now / 60000);
      if (sequence <= source.sequence) throw new Error('the publish sequence must be greater than the file sequence');
      const issued = new Date(now).toISOString().slice(0, 10);
      const expires = new Date(Date.parse(issued + 'T00:00:00Z') + 35 * 86400000).toISOString().slice(0, 10);
      const bytes = JSON.stringify({ format: source.format, sequence, issued, expires, minClient: source.minClient, provisional: source.provisional });
      const payload = checkPayload(bytes, now);
      if (!env.CATALOG_SIGNING_KEY) throw new Error('CATALOG_SIGNING_KEY is required');
      let key;
      // Never forward parser errors: the environment's private key must not reach output.
      try { key = crypto.createPrivateKey({ key: env.CATALOG_SIGNING_KEY, format: 'pem' }); }
      catch { throw new Error('CATALOG_SIGNING_KEY must be an Ed25519 PEM private key'); }
      if (key.asymmetricKeyType !== 'ed25519') throw new Error('CATALOG_SIGNING_KEY must be an Ed25519 PEM private key');
      const text = envelope(bytes, key);
      try { catalog.accept(text, { publicKey, now, table: lib.shippedModels }); }
      catch { throw new Error('the signing key does not match PUBLIC_KEY'); }
      const target = path.resolve(rest[0]);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, text);
      log('Published sequence ' + payload.sequence + ', ' + Object.keys(payload.provisional).length + ' entries, expires ' + payload.expires + '.');
      return 0;
    }
    if (command === 'keygen' && rest.length === 1) {
      const target = path.resolve(rest[0]);
      if (inside(target, root)) throw new Error('the private key must not be inside the repo: ' + target);
      const { publicKey: pub, privateKey } = crypto.generateKeyPairSync('ed25519');
      fs.writeFileSync(target, privateKey.export({ type: 'pkcs8', format: 'pem' }), { flag: 'wx', mode: 0o600 });
      log('Private key written to ' + target + '. Keep it offline. Put this line into scripts/catalog.js:');
      log("const PUBLIC_KEY = '" + pub.export({ type: 'spki', format: 'der' }).toString('base64') + "';");
      return 0;
    }
    if (command === 'build' && !rest.length) {
      const bytes = fs.readFileSync(path.join(root, 'data', 'provisional.json'));
      const payload = checkPayload(bytes.toString('utf8'), now);
      fs.mkdirSync(dist, { recursive: true });
      fs.writeFileSync(path.join(dist, 'payload.json'), bytes);
      log('dist/payload.json: sequence ' + payload.sequence + ', ' + Object.keys(payload.provisional).length + ' entries, expires ' + payload.expires + '. Sign it next.');
      return 0;
    }
    if (command === 'sign' && rest.length === 1) {
      const key = crypto.createPrivateKey(fs.readFileSync(path.resolve(rest[0])));
      if (key.asymmetricKeyType !== 'ed25519') throw new Error('the key is not Ed25519');
      const bytes = fs.readFileSync(path.join(dist, 'payload.json'));
      checkPayload(bytes.toString('utf8'), now);
      const text = envelope(bytes, key);
      // The signature must verify with the key's own public half before the file exists.
      catalog.accept(text, { publicKey: crypto.createPublicKey(key).export({ type: 'spki', format: 'der' }).toString('base64'), now, table: lib.shippedModels });
      fs.writeFileSync(path.join(dist, 'catalog.json'), text);
      log('dist/catalog.json signed. Check it with: node tools/catalog.js verify');
      return 0;
    }
    if (command === 'verify' && rest.length <= 1) {
      if (!publicKey) throw new Error('PUBLIC_KEY in scripts/catalog.js is not set; run keygen and paste its line there');
      const file = rest[0] ? path.resolve(rest[0]) : path.join(dist, 'catalog.json');
      const payload = catalog.accept(fs.readFileSync(file, 'latin1'), { publicKey, now, table: lib.shippedModels });
      log('Valid: epoch ' + catalog.EPOCH + ', sequence ' + payload.sequence + ', issued ' + payload.issued + ', expires ' + payload.expires
        + ', ' + Object.keys(payload.provisional).length + ' entries.');
      return 0;
    }
    console.error(USAGE);
    return 2;
  } catch (failure) {
    console.error('error: ' + String(failure?.message ?? failure));
    return 1;
  }
}

module.exports = { main, envelope, inside };
if (require.main === module) process.exitCode = main();
