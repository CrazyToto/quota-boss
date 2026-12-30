'use strict';
// Provisional entries: models a release does not rate yet, scored provisionally from public benchmarks. The shipped
// data/provisional.json and a signed catalog downloaded between releases carry them. The catalog proposes, this code
// decides what may run: an entry only becomes a table model when the user's own CLI lists it as included, its provider
// is on and safe to activate automatically, and its template is a rated model of the shipped table. Everything that
// runs comes from the template. A provisional model never gets critical work, and a release grants trusted status.
// Routing never waits on the network: the download runs in a detached background process, and any failure keeps the
// shipped file.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const child = require('node:child_process');
const lib = require('./lib');

// Key rotation is a client release with EPOCH + 1 and a new key. The private key stays offline (tools/catalog.js keygen).
const EPOCH = 1;
// Ed25519 public key, SPKI DER in base64. While it is null the download is off and only the shipped file counts.
const PUBLIC_KEY = 'MCowBQYDK2VwAyEAcFlqMxGL6+dEM0XmVHP7AsWCP8s0GkZN/YTUF3/txc0=';
const CATALOG_URL = 'https://raw.githubusercontent.com/CrazyToto/quota-boss/catalog/catalog.json';
// Providers whose provisional entries may go on without a release: usage is visible and the router stops at an
// exhausted pool, the same guard every table model of the pool has. `free`: only ids the lister marks free.
// Claude is not here: it has no model lister, so nothing could show that the account includes a new model.
const SAFE_AUTO_ACTIVATE = Object.freeze({ codex: 'included', 'kilo-free': 'free' });

const FORMAT = 1;
const MAX_BYTES = 256 * 1024;
const DEADLINE_MS = 20000;
const DAY_MS = 86400000, WEEK_MS = 7 * DAY_MS, RETRY_MS = 6 * 3600000, CLAIM_MS = 15 * 60000;
const MAX_SPAN_MS = 90 * DAY_MS, FRESH_MS = 8 * DAY_MS;
const MAX_SCORE = 7.5, MAX_ENTRIES = 50;
const ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const CLI_MODEL = /^[a-z0-9][a-z0-9._:/-]{0,63}$/;
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const PRINTABLE = /^[\x20-\x7e]*$/;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const FREE_ID = /(?::free|[/-]free)$/;
const FORBIDDEN_KEYS = ['__proto__', 'constructor', 'prototype'];
const PAYLOAD_FIELDS = ['format', 'sequence', 'issued', 'expires', 'minClient', 'provisional'];
const ENTRY_FIELDS = ['template', 'cliModel', 'label', 'cost', 'scores', 'contextTokens', 'evidence', 'note'];
const EMPTY = Object.freeze({ format: FORMAT, sequence: 0, provisional: Object.freeze({}) });
const NOT_SAFE = 'not routed automatically for ';

class CatalogError extends Error {}
const reject = reason => { throw new CatalogError(reason); };
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
/** Short, printable text for messages: nothing from a rejected file reaches output unfiltered. */
const clean = (text, max = 120) => String(text ?? '').replace(/[^\x20-\x7e]/g, '').slice(0, max);

/** JSON.parse after a scan that rejects duplicate keys and prototype keys in every object. */
function strictJson(text) {
  if (typeof text !== 'string') reject('not text');
  const STRING = /"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/y;
  const NUMBER = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
  let i = 0;
  const fail = what => reject('invalid JSON: ' + what + ' at ' + i);
  const space = () => { while (i < text.length && ' \t\n\r'.includes(text[i])) i++; };
  const string = () => {
    STRING.lastIndex = i;
    const match = STRING.exec(text);
    if (!match) fail('bad string');
    i = STRING.lastIndex;
    return JSON.parse(match[0]);
  };
  const value = depth => {
    if (depth > 16) fail('nested too deep');
    space();
    const c = text[i];
    if (c === '{') {
      i++; space();
      const keys = new Set();
      if (text[i] === '}') { i++; return; }
      for (;;) {
        space();
        if (text[i] !== '"') fail('expected a key');
        const key = string();
        if (FORBIDDEN_KEYS.includes(key)) reject('invalid JSON: forbidden key ' + key);
        if (keys.has(key)) reject('invalid JSON: duplicate key ' + clean(key, 64));
        keys.add(key);
        space();
        if (text[i++] !== ':') fail('expected a colon');
        value(depth + 1);
        space();
        if (text[i] === ',') { i++; continue; }
        if (text[i] === '}') { i++; return; }
        fail('unterminated object');
      }
    }
    if (c === '[') {
      i++; space();
      if (text[i] === ']') { i++; return; }
      for (;;) {
        value(depth + 1);
        space();
        if (text[i] === ',') { i++; continue; }
        if (text[i] === ']') { i++; return; }
        fail('unterminated array');
      }
    }
    if (c === '"') { string(); return; }
    for (const word of ['true', 'false', 'null']) if (text.startsWith(word, i)) { i += word.length; return; }
    NUMBER.lastIndex = i;
    if (!NUMBER.exec(text)) fail('unexpected character');
    i = NUMBER.lastIndex;
  };
  value(0);
  space();
  if (i !== text.length) fail('trailing data');
  return JSON.parse(text);
}

function only(value, fields, what) {
  const extra = Object.keys(value).filter(key => !fields.includes(key));
  if (extra.length) reject(what + ' has an unknown field ' + clean(extra[0], 64));
}
function utcDay(text) {
  if (typeof text !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(text)) return NaN;
  const time = Date.parse(text + 'T00:00:00Z');
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === text ? time : NaN;
}
const finiteIn = (value, low, high) => typeof value === 'number' && Number.isFinite(value) && value >= low && value <= high;
const text = (value, max) => typeof value === 'string' && value.length <= max && PRINTABLE.test(value);
function httpsUrl(value) {
  if (!text(value, 300) || !/^https:\/\/[\x21-\x7e]+$/.test(value)) return false;
  try { return new URL(value).protocol === 'https:'; } catch { return false; }
}

/** One provisional entry. The template clamps apply when the template is in the shipped table. */
function validateEntry(id, entry, table) {
  if (!ID.test(id)) reject('an entry id is invalid: ' + clean(id, 64));
  const where = 'entry ' + id;
  if (!plain(entry)) reject(where + ' is not an object');
  only(entry, ENTRY_FIELDS, where);
  if (typeof entry.template !== 'string' || !ID.test(entry.template)) reject(where + ': invalid template');
  if (typeof entry.cliModel !== 'string' || !CLI_MODEL.test(entry.cliModel)) reject(where + ': invalid cliModel');
  if (!text(entry.label, 40) || !entry.label.trim()) reject(where + ': invalid label');
  if (!finiteIn(entry.cost, 0, 50)) reject(where + ': cost must be 0 to 50');
  if (!plain(entry.scores)) reject(where + ': scores must be an object');
  only(entry.scores, lib.CATEGORIES, where + ' scores');
  for (const category of lib.CATEGORIES) {
    if (!finiteIn(entry.scores[category], 0, 10)) reject(where + ': score ' + category + ' must be 0 to 10');
    if (entry.scores[category] > MAX_SCORE) reject(where + ': score ' + category + ' above ' + MAX_SCORE);
  }
  if (entry.contextTokens !== undefined && !(Number.isInteger(entry.contextTokens) && entry.contextTokens >= 1000 && entry.contextTokens <= 10000000))
    reject(where + ': contextTokens must be an integer from 1000 to 10000000');
  if (!Array.isArray(entry.evidence) || entry.evidence.length < 1 || entry.evidence.length > 5 || !entry.evidence.every(httpsUrl))
    reject(where + ': evidence must be 1 to 5 https URLs');
  if (entry.note !== undefined && !text(entry.note, 300)) reject(where + ': invalid note');
  const template = Object.hasOwn(table, entry.template) && plain(table[entry.template]) ? table[entry.template] : null;
  if (template) {
    if (typeof template.cost === 'number' && Number.isFinite(template.cost) && entry.cost < template.cost * 0.5) reject(where + ': cost below half of its template');
    if (entry.contextTokens !== undefined && !(Number.isInteger(template.contextTokens) && entry.contextTokens <= template.contextTokens))
      reject(where + ': contextTokens above its template');
  }
}

/** The payload schema, shared by the shipped file and the download. `remote` adds the rules only a download has. */
function validatePayload(value, { table = {}, remote = false } = {}) {
  if (!plain(value)) reject('the payload is not an object');
  only(value, PAYLOAD_FIELDS, 'the payload');
  if (value.format !== FORMAT) reject('format must be ' + FORMAT);
  if (!Number.isSafeInteger(value.sequence) || value.sequence < (remote ? 1 : 0)) reject('sequence must be a positive safe integer');
  for (const key of ['issued', 'expires']) if (value[key] !== undefined && !Number.isFinite(utcDay(value[key]))) reject(key + ' is not a date');
  if (remote && (value.issued === undefined || value.expires === undefined)) reject('issued and expires are required');
  if (value.minClient !== undefined && !(typeof value.minClient === 'string' && SEMVER.test(value.minClient))) reject('minClient is not a version');
  if (!plain(value.provisional)) reject('provisional must be an object');
  const ids = Object.keys(value.provisional);
  if (ids.length > MAX_ENTRIES) reject('more than ' + MAX_ENTRIES + ' provisional entries');
  const models = ids.length && typeof table === 'function' ? table() : table;
  for (const id of ids) validateEntry(id, value.provisional[id], plain(models) ? models : {});
  return value;
}

/** UTC dates: issued at most a day ahead, before expires, at most 90 days of validity, not yet expired. */
function checkTime(payload, now) {
  const issued = utcDay(payload.issued), expires = utcDay(payload.expires);
  if (issued > now + DAY_MS) reject('issued in the future');
  if (!(issued < expires)) reject('expires is not after issued');
  if (expires - issued > MAX_SPAN_MS) reject('valid for more than 90 days');
  if (!(expires > now)) reject('expired');
}

function compareVersions(a, b) {
  const x = a.split('.').map(Number), y = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}
/** The package version; an installed copy without package.json has none, so a catalog that names minClient is refused. */
function clientVersion() {
  const value = String(lib.readJson(path.join(__dirname, '..', 'package.json'), {})?.version ?? '');
  const core = /^(\d+\.\d+\.\d+)(?:[-+].*)?$/.exec(value)?.[1];
  return core && SEMVER.test(core) ? core : null;
}

/** Refuses a file made for a newer Quota Boss; without a known own version, every file that names one. */
function checkClient(minClient, version = clientVersion()) {
  if (minClient !== undefined && (!version || compareVersions(minClient, version) > 0)) reject('needs Quota Boss ' + minClient + ' or newer');
}

function canonicalBase64(value, max) {
  if (typeof value !== 'string' || !value.length || value.length > max || !BASE64.test(value)) return null;
  const bytes = Buffer.from(value, 'base64');
  return bytes.toString('base64') === value ? bytes : null;
}

/** Verifies the envelope and returns the parsed payload. Signed message: `<domain>:<epoch>:<base64 payload>`; every kind of
 *  file has its own domain, so a signature made for one never fits another. */
function openEnvelope(envelopeText, { publicKey = PUBLIC_KEY, epoch = EPOCH, domain = 'quota-boss-catalog' } = {}) {
  if (!publicKey) reject('no public key in this release');
  if (typeof envelopeText !== 'string' || !/^[\t\n\r\x20-\x7e]*$/.test(envelopeText)) reject('the envelope is not ASCII text');
  const envelope = strictJson(envelopeText);
  if (!plain(envelope)) reject('the envelope is not an object');
  only(envelope, ['epoch', 'payload', 'signature'], 'the envelope');
  if (envelope.epoch !== epoch) reject('wrong epoch');
  const payload = canonicalBase64(envelope.payload, MAX_BYTES * 2);
  if (!payload) reject('the payload is not base64');
  const signature = canonicalBase64(envelope.signature, 100);
  if (!signature || signature.length !== 64) reject('the signature must be 64 bytes');
  let key;
  try { key = crypto.createPublicKey({ key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki' }); }
  catch { reject('the public key is invalid'); }
  if (key.asymmetricKeyType !== 'ed25519') reject('the public key is not Ed25519');
  const message = Buffer.from(domain + ':' + epoch + ':' + envelope.payload, 'ascii');
  if (!crypto.verify(null, message, key, signature)) reject('the signature does not verify');
  let payloadText;
  try { payloadText = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(payload); }
  catch { reject('the payload is not UTF-8'); }
  return strictJson(payloadText);
}

/** Everything a download must pass before it may be stored or used. Returns the payload. */
function accept(envelopeText, { publicKey = PUBLIC_KEY, epoch = EPOCH, now = Date.now(), shipped = EMPTY, table = {}, version = clientVersion() } = {}) {
  const payload = validatePayload(openEnvelope(envelopeText, { publicKey, epoch }), { table, remote: true });
  checkClient(payload.minClient, version);
  checkTime(payload, now);
  if (payload.sequence <= shipped.sequence) reject('not newer than the shipped catalog');
  return payload;
}

// Files: ~/.quota-boss/catalog/catalog.json (the verified envelope as downloaded) and state.json (high-water mark, times).
function folder() { return path.join(lib.getPaths().quotaBossHome, 'catalog'); }
function catalogFile() { return path.join(folder(), 'catalog.json'); }
function stateFile() { return path.join(folder(), 'state.json'); }
function settingFile() { return path.join(lib.getPaths().quotaBossHome, 'config', 'catalog.json'); }
function readState() {
  const raw = lib.readJson(stateFile(), {});
  const time = value => Number.isFinite(value) && value > 0 ? value : 0;
  const state = plain(raw) ? raw : {};
  return { sequence: Number.isSafeInteger(state.sequence) && state.sequence > 0 ? state.sequence : 0,
    checkedAt: time(state.checkedAt), failedAt: time(state.failedAt), nextAt: time(state.nextAt), claimedAt: time(state.claimedAt),
    ...(typeof state.error === 'string' ? { error: clean(state.error) } : {}) };
}
function writeState(state, verify) { lib.atomicWrite(stateFile(), JSON.stringify(state, null, 2) + '\n', verify); }
function updateState(change, wait = 2000) {
  const result = lib.withLock(stateFile(), verify => change(readState(), verify), wait);
  if (result === null) throw new Error('the catalog state is busy');
  return result;
}

/** The setting `catalog off` and QUOTA_BOSS_NO_CATALOG stop the download and keep only the shipped entries. */
function enabled() { const saved = lib.readJson(settingFile(), {}); return !plain(saved) || saved.enabled !== false; }
function saveEnabled(value) {
  const saved = lib.withLock(settingFile(), verify => {
    const current = lib.readJson(settingFile(), {});
    lib.atomicWrite(settingFile(), JSON.stringify({ ...(plain(current) ? current : {}), enabled: value === true }, null, 2) + '\n', verify);
    return true;
  });
  if (saved === null) throw new Error('The catalog setting is busy; retry.');
}
function offReason(publicKey = PUBLIC_KEY, env = process.env) {
  if (!publicKey) return 'no public key in this release';
  if (env.QUOTA_BOSS_NO_CATALOG && env.QUOTA_BOSS_NO_CATALOG !== '0') return 'QUOTA_BOSS_NO_CATALOG is set';
  if (!enabled()) return 'turned off with quota-boss catalog off';
  return null;
}

/** The shipped payload: defaults/ in an installed copy, data/ in the package. A broken file counts as empty. */
function shippedFile() {
  const installed = path.join(__dirname, '..', 'defaults', 'provisional.json');
  return fs.existsSync(installed) ? installed : path.join(__dirname, '..', 'data', 'provisional.json');
}
function readShipped(table = {}, file = shippedFile()) {
  try {
    const payload = validatePayload(strictJson(lib.readBounded(file, MAX_BYTES)), { table });
    return { payload };
  } catch (error) {
    return { payload: EMPTY, ...(error?.code === 'ENOENT' ? {} : { error: clean(error?.message) }) };
  }
}

/** The stored download, checked again in full: signature, schema, time, and never below the high-water mark. */
function loadStored({ publicKey = PUBLIC_KEY, epoch = EPOCH, now = Date.now(), shipped = EMPTY, table = {}, version } = {}) {
  const payload = accept(lib.readBounded(catalogFile(), MAX_BYTES), { publicKey, epoch, now, shipped, table, ...(version === undefined ? {} : { version }) });
  if (payload.sequence < readState().sequence) reject('older than the last accepted catalog');
  return payload;
}

/** The set that counts: the stored download when it is valid and newer than the shipped file, else the shipped file. */
function effective({ publicKey = PUBLIC_KEY, epoch = EPOCH, now = Date.now(), table, shipped, version, env = process.env } = {}) {
  const models = typeof table === 'function' ? table : () => table ?? {};
  const own = shipped ?? readShipped(models);
  const base = { source: 'shipped', payload: own.payload, shipped: own.payload, ...(own.error ? { shippedError: own.error } : {}) };
  const off = offReason(publicKey, env);
  if (off) return { ...base, off };
  try {
    if (!fs.existsSync(catalogFile())) return base;
    const payload = loadStored({ publicKey, epoch, now, shipped: own.payload, table: models, version });
    return { ...base, source: 'downloaded', payload };
  } catch (error) { return { ...base, error: clean(error?.message) }; }
}

/** A template counts as rated when every score has a confidence and the shipped catalog does not list it as unrated. */
function rated(id, template) {
  const confidence = plain(template.confidence) ? template.confidence : {};
  if (!lib.CATEGORIES.every(category => Number.isFinite(template.scores?.[category]) && ['high', 'medium', 'low'].includes(confidence[category]))) return false;
  // defaults/ in an installed copy, data/ in the package; without the list nothing counts as rated (fail closed).
  const installed = path.join(__dirname, '..', 'defaults', 'catalog.json');
  const unrated = lib.readJson(fs.existsSync(installed) ? installed : path.join(__dirname, '..', 'data', 'catalog.json'), {})?.unrated;
  return plain(unrated) && !Object.hasOwn(unrated, id);
}

/**
 * Which entries of a payload go on, and the model each adds. Pure apart from reading the shipped catalog's unrated list.
 * registry: the table before plan models and use switches; shipped: the shipped table; codexSlugs: () => the slugs the
 * Codex cache lists, or null without a cache. Returns { added, entries } with { pool, cliModel, label, active, reason, unsafe }.
 */
function evaluate(registry, payload, { shipped = {}, providers = {}, providersOff = [], planModels = { checkedAt: 0, providers: {} }, codexSlugs = () => null, now = Date.now() } = {}) {
  const table = { ...registry }, added = {}, entries = {};
  const own = (object, key) => plain(object) && Object.hasOwn(object, key) ? object[key] : undefined;
  for (const id of Object.keys(payload.provisional).sort()) {
    const entry = payload.provisional[id];
    const template = plain(own(shipped, entry.template)) ? shipped[entry.template] : null;
    const pool = template?.pool;
    const status = { template: entry.template, pool: typeof pool === 'string' ? pool : null, cliModel: entry.cliModel, label: lib.sanitizeLabel(entry.label) };
    const reason = (() => {
      if (Object.hasOwn(table, id)) return 'already in the table';
      if (template?.provisional === true || Object.hasOwn(payload.provisional, entry.template)) return 'template is provisional';
      if (!template || !lib.validProviderId(pool)) return 'template ' + entry.template + ' is not in the shipped table';
      if (!rated(entry.template, template)) return 'template is not rated';
      if (template.enabled === false) return 'template ships off';
      if (own(table, entry.template)?.pool !== pool) return 'template pool changed';
      const provider = own(providers, pool);
      if (!plain(provider) || provider.enabled === false || providersOff.includes(pool)) return 'provider ' + pool + ' is off';
      const mode = own(SAFE_AUTO_ACTIVATE, pool);
      if (!mode) { status.unsafe = true; return NOT_SAFE + pool; }
      if (mode === 'free' && !FREE_ID.test(entry.cliModel)) return 'not marked free by the ' + pool + ' CLI';
      // Codex and Claude workers run the model id itself.
      if (provider.worker !== 'cli-worker' && entry.cliModel !== id) return 'id differs from cliModel';
      if (pool === 'codex') {
        const slugs = codexSlugs();
        if (!Array.isArray(slugs)) return 'no Codex model cache';
        if (!slugs.includes(entry.cliModel)) return 'not listed by your Codex CLI';
      } else {
        // Fresh means this provider's own last successful listing, not the time of the whole check.
        const listing = own(planModels.providers, pool);
        const listedAt = Number.isFinite(listing?.listedAt) ? listing.listedAt : 0;
        if (!(listedAt > now - FRESH_MS && listedAt <= now + DAY_MS)) return 'the model list of your ' + pool + ' CLI is older than 8 days';
        if (!(listing?.newIds ?? []).includes(entry.cliModel)) return 'not listed as included by your ' + pool + ' CLI';
      }
      const twin = Object.keys(table).find(other => own(table, other)?.pool === pool && (table[other].cliModel ?? other) === entry.cliModel);
      if (twin) return 'same CLI model as ' + twin;
      return '';
    })();
    entries[id] = { ...status, active: !reason, reason };
    if (reason) continue;
    const { $comment, scores, confidence, cost, label, cliModel, contextTokens, enabled: on, ...rest } = template;
    const context = entry.contextTokens ?? contextTokens;
    // Catalog text never reaches the routing table: the table label is the id.
    // Codex and Claude run the id, CLI workers the cliModel.
    const runs = own(providers, pool).worker === 'cli-worker' ? { cliModel: entry.cliModel } : {};
    added[id] = table[id] = { ...rest, pool, ...runs, label: lib.sanitizeLabel(id), cost: entry.cost, scores: { ...entry.scores },
      ...(context === undefined ? {} : { contextTokens: context }), confidence: Object.fromEntries(lib.CATEGORIES.map(category => [category, 'low'])), provisional: true };
  }
  return { added, entries };
}

function codexSlugs() {
  try {
    if (!fs.existsSync(path.join(lib.getPaths().codexDir, 'models_cache.json'))) return null;
    return lib.readCodexModels().map(item => item.slug);
  } catch { return null; }
}

/** loadConfig: adds the active provisional entries to the table. Never throws; any failure keeps the table as it is. */
function mergeInto(registry, { shipped, providers, providersOff, planModels, now = Date.now() } = {}) {
  try {
    const set = module.exports.effective({ now, table: shipped });
    if (!Object.keys(set.payload.provisional).length) return {};
    const { added } = evaluate(registry, set.payload, { shipped: shipped(), providers, providersOff, planModels: planModels(), codexSlugs, now });
    Object.assign(registry, added);
    return added;
  } catch { return {}; }
}

/** The effective set with each entry's state, for `quota-boss catalog`, `use` and doctor. */
function status(project = lib.findProjectConfig(), { now = Date.now() } = {}) {
  const config = lib.loadConfig(project, { use: false, tolerant: true });
  const set = module.exports.effective({ now, table: lib.shippedModels });
  const { entries } = evaluate(config.models.models, set.payload, { shipped: lib.shippedModels(), providers: config.providers.providers,
    providersOff: lib.readUse().providersOff, planModels: lib.readPlanModels(), codexSlugs, now });
  // An eligible entry that a use switch or the plan turns off is not active: check the table routing really uses.
  const routed = Object.values(entries).some(entry => entry.active) ? lib.loadConfig(project, { tolerant: true }).models.models : {};
  for (const [id, entry] of Object.entries(entries)) {
    if (entry.active && !(Object.hasOwn(routed, id) && routed[id]?.provisional === true && routed[id].enabled !== false))
      Object.assign(entry, { active: false, switchedOff: true, reason: 'switched off; turn it on with: quota-boss use ' + id + ' on' });
  }
  return { ...set, entries };
}

/** Downloads the envelope: no headers or query, redirects refused, a wall-clock deadline and a size cap. */
async function download(fetch = globalThis.fetch, { url = CATALOG_URL, deadline = DEADLINE_MS } = {}) {
  if (typeof fetch !== 'function') throw new CatalogError('this Node.js has no fetch');
  const controller = new AbortController();
  let timer;
  const expired = new Promise((_, fail) => { timer = setTimeout(() => { controller.abort(); fail(new CatalogError('timed out')); }, deadline); });
  const work = (async () => {
    const response = await fetch(url, { redirect: 'error', signal: controller.signal });
    if (response?.redirected === true || response?.status >= 300 && response?.status < 400) reject('redirected');
    if (!response || response.status !== 200) reject('HTTP ' + clean(response?.status, 8));
    const declared = Number(response.headers?.get?.('content-length'));
    if (Number.isFinite(declared) && declared > MAX_BYTES) reject('too large');
    const reader = response.body?.getReader?.();
    if (!reader) reject('no body');
    const chunks = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BYTES) { controller.abort(); try { reader.cancel().catch(() => {}); } catch { /* aborted */ } reject('too large'); }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks);
  })();
  work.catch(() => {});
  try { return await Promise.race([work, expired]); }
  catch (error) { throw error instanceof CatalogError ? error : new CatalogError(controller.signal.aborted ? 'timed out' : 'download failed: ' + clean(error?.message, 80)); }
  finally { clearTimeout(timer); }
}

/** Stores a verified envelope under the state lock: lower sequences are refused, an equal one changes nothing. */
function store(envelopeText, payload, { publicKey = PUBLIC_KEY, epoch = EPOCH, now, shipped, table, version } = {}) {
  return updateState((state, verify) => {
    // The mark is the higher of the state and the signed catalog on disk, even an expired one, so no crash lowers it.
    const mark = Math.max(state.sequence, storedSequence({ publicKey, epoch }));
    if (payload.sequence < mark) reject('older than the last accepted catalog');
    if (payload.sequence === mark) {
      // The same release again: nothing changes, except that a lost or broken cache is restored from verified bytes.
      try {
        if (loadStored({ publicKey, epoch, now, shipped, table, version }).sequence === payload.sequence) {
          if (state.sequence < mark) writeState({ ...state, sequence: mark }, verify);
          return { changed: false, sequence: payload.sequence };
        }
      } catch { /* restore below */ }
    }
    // The high-water mark is committed before the catalog: a crash between the two leaves a mark at least as high.
    writeState({ ...state, sequence: payload.sequence }, verify);
    try {
      lib.atomicWrite(catalogFile(), envelopeText, () => {
        verify();
        if (readState().sequence > payload.sequence) reject('older than the last accepted catalog');
      });
    } catch (error) {
      // The write is atomic, so the old catalog is still on disk: put the mark back so it stays in use until a retry.
      // A crash skips this and leaves the higher mark, which only drops downloaded entries, never brings back an older set.
      try { writeState({ ...state, sequence: mark }, verify); } catch { /* the higher mark stays: safe */ }
      throw error;
    }
    // A newer release, or the same one restored after a lost or broken file: either way the set in use changed.
    return { changed: true, sequence: payload.sequence };
  });
}
/** The sequence of the stored catalog when its signature holds, whatever its dates; 0 without one. */
function storedSequence({ publicKey = PUBLIC_KEY, epoch = EPOCH } = {}) {
  try {
    const stored = openEnvelope(lib.readBounded(catalogFile(), MAX_BYTES), { publicKey, epoch });
    return plain(stored) && Number.isSafeInteger(stored.sequence) && stored.sequence > 0 ? stored.sequence : 0;
  } catch { return 0; }
}

/** Weekly check: download, verify, store. A failure keeps the stored or shipped set and retries after six hours. */
async function refresh({ fetch = globalThis.fetch, now = Date.now(), publicKey = PUBLIC_KEY, epoch = EPOCH, version, deadline, random = Math.random, env = process.env } = {}) {
  const off = offReason(publicKey, env);
  if (off) return { ok: false, changed: false, reason: off };
  const table = lib.shippedModels;
  const shipped = readShipped(table).payload;
  const next = (fields, error) => {
    try { updateState((state, verify) => { const { error: old, ...rest } = state; writeState({ ...rest, ...fields, ...(error ? { error } : {}) }, verify); return true; }); }
    catch { /* the next start tries again */ }
  };
  try {
    const bytes = await download(fetch, { ...(deadline ? { deadline } : {}) });
    const envelopeText = bytes.toString('latin1');
    const options = { publicKey, epoch, now, shipped, table, ...(version === undefined ? {} : { version }) };
    const payload = accept(envelopeText, options);
    const result = store(envelopeText, payload, options);
    next({ checkedAt: now, nextAt: now + WEEK_MS + Math.floor(Math.max(0, Math.min(1, random())) * DAY_MS) });
    return { ok: true, ...result };
  } catch (error) {
    const reason = clean(error?.message) || 'failed';
    next({ failedAt: now, nextAt: now + RETRY_MS }, reason);
    return { ok: false, changed: false, reason };
  }
}

/** The catalog and the benchmark ratings in one check. Ratings that fail are tried again after six hours, like the catalog. */
async function refreshAll(options = {}) {
  const now = options.now ?? Date.now();
  const result = await refresh(options), ratings = await require('./ratings').refresh(options);
  if (result.ok && !ratings.ok) {
    try { updateState((state, verify) => { writeState({ ...state, nextAt: Math.min(state.nextAt, now + RETRY_MS) }, verify); return true; }); }
    catch { /* the next weekly check tries again */ }
  }
  return { ...result, ratings };
}

/** Session start: at most one detached check a week (plus jitter), six hours after a failure, never two at once. */
function refreshIfDue({ now = Date.now(), spawn = child.spawn, publicKey = PUBLIC_KEY, env = process.env } = {}) {
  try {
    // Never from inside the test runner: a test that runs the session hook must not reach the network.
    if (offReason(publicKey, env) || env.NODE_TEST_CONTEXT) return false;
    const due = state => (now >= state.nextAt || state.nextAt > now + WEEK_MS + DAY_MS) && !(now - state.claimedAt < CLAIM_MS && state.claimedAt <= now);
    if (!due(readState())) return false;
    const claimed = updateState((state, verify) => {
      if (!due(state)) return false;
      writeState({ ...state, claimedAt: now }, verify);
      return true;
    }, 100);
    if (!claimed) return false;
    const proc = spawn(process.execPath, [__filename, '--refresh'], { cwd: __dirname, detached: true, stdio: 'ignore', windowsHide: true, shell: false });
    proc.on('error', () => {});
    proc.unref();
    return true;
  } catch { return false; }
}

const day = time => time ? new Date(time).toISOString().slice(0, 10) : '-';
/** quota-boss catalog [refresh|on|off] */
function command(rest = []) {
  if (rest.length > 1) throw new Error('Usage: quota-boss catalog [refresh|on|off]');
  if (rest[0] === 'on' || rest[0] === 'off') {
    saveEnabled(rest[0] === 'on');
    return rest[0] === 'on' ? 'Catalog on: Quota Boss checks once a week for new benchmark ratings and provisional entries of new models.'
      : 'Catalog off: no download, and only the ratings and provisional entries shipped with this release count.';
  }
  if (rest[0] === 'refresh') {
    return refreshAll().then(result => (result.ok
      ? (result.changed ? 'Catalog updated to sequence ' + result.sequence + '.' : 'Catalog unchanged (sequence ' + result.sequence + ').') + '\n' + report()
      : 'Catalog not updated: ' + result.reason + '. The ' + module.exports.effective({ table: lib.shippedModels }).source + ' entries stay in use.')
      + (result.ratings.ok || !result.ok ? '' : '\nRatings not updated: ' + result.ratings.reason + '. The numbers in use stay.'));
  }
  if (rest.length) throw new Error('Usage: quota-boss catalog [refresh|on|off]');
  return report();
}
function report() {
  const set = status();
  const state = readState();
  const payload = set.payload;
  const lines = ['Catalog: epoch ' + EPOCH + ', sequence ' + payload.sequence + ', source ' + set.source
    + ', issued ' + (payload.issued ?? '-') + ', expires ' + (payload.expires ?? '-')];
  lines.push('Download: ' + (set.off ? 'off (' + set.off + ')'
    : 'weekly from ' + CATALOG_URL + ', last check ' + day(state.checkedAt) + (state.error ? ', last failure ' + day(state.failedAt) + ': ' + state.error : '')));
  lines.push(require('./ratings').summary());
  if (set.error) lines.push('Stored catalog not used: ' + set.error);
  if (set.shippedError) lines.push('Shipped file not used: ' + set.shippedError);
  const ids = Object.keys(set.entries);
  if (!ids.length) lines.push('No provisional entries.');
  for (const id of ids) {
    const entry = set.entries[id];
    lines.push('  ' + id + ' (' + (entry.label || id) + ', like ' + entry.template + '): ' + (entry.active ? 'active, trial work on small and normal jobs' : 'not active: ' + entry.reason));
  }
  return lines.join('\n');
}

if (require.main === module && process.argv[2] === '--refresh') {
  refreshAll().catch(() => {}).finally(() => { process.exitCode = 0; });
}

module.exports = { EPOCH, PUBLIC_KEY, CATALOG_URL, SAFE_AUTO_ACTIVATE, MAX_BYTES, NOT_SAFE, CatalogError, strictJson, validatePayload, validateEntry, storedSequence,
  checkTime, checkClient, openEnvelope, accept, readShipped, loadStored, effective, evaluate, mergeInto, status, download, store, refresh, refreshAll, refreshIfDue,
  readState, offReason, enabled, saveEnabled, command, report, catalogFile, stateFile, settingFile, shippedFile, clientVersion };
