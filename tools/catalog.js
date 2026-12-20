#!/usr/bin/env node
'use strict';
// Owner tool for the signed catalog of provisional entries (scripts/catalog.js).
//   keygen <path>  new Ed25519 key pair: the private key goes to <path> outside the repo, the PUBLIC_KEY line is printed
//   build          checks data/provisional.json as a download and copies its bytes to dist/payload.json
//   sign <key>     signs dist/payload.json into the envelope dist/catalog.json
//   verify [file]  checks an envelope (default dist/catalog.json) with the PUBLIC_KEY of this release
// The sequence lives in data/provisional.json: raise it there for every catalog, nothing here bumps it.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const catalog = require('../scripts/catalog');
const lib = require('../scripts/lib');

const repo = path.resolve(__dirname, '..');
const USAGE = 'Usage: node tools/catalog.js keygen <path outside the repo> | build | sign <private key file> | verify [<envelope file>]';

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

function main(args = process.argv.slice(2), { root = repo, publicKey = catalog.PUBLIC_KEY, now = Date.now(), log = console.log } = {}) {
  const [command, ...rest] = args;
  const dist = path.join(root, 'dist');
  try {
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
