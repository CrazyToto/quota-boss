'use strict';
// Benchmark ratings that update between releases: scores and costs of known models, built every week from public
// benchmarks (tools/build-ratings.js) and signed like the catalog. A release ships the file it was built with.
// The ratings propose numbers, this code decides what they may do: a downloaded file can only move the scores and the
// cost of models the shipped table already rates, by a limited amount, and rate models the user's own accounts list. It never adds, turns
// on or renames anything, and never sets a command, an effort level or a provider. Values the user set always win.
// Routing never waits on the network, and any failure keeps the shipped numbers.

const fs = require('node:fs');
const path = require('node:path');
const lib = require('./lib');
const catalog = require('./catalog');

const FORMAT = 1;
const DOMAIN = 'quota-boss-ratings';
const URL = catalog.CATALOG_URL.replace(/catalog\.json$/, 'ratings.json');
// tools/build-ratings.js checks what it builds with validatePayload, so a limit here is a limit there too.
const MAX_MODELS = 400, MAX_ROUTES = 200, MAX_NAMES = 12;
// How far a download may move a shipped number. Larger moves are cut off here and wait for a release.
const MAX_SHIFT = 1, MIN_COST_FACTOR = 0.5, MAX_COST_FACTOR = 2;
const LEVELS = ['high', 'medium', 'low'];
const MODEL_ID = /^[a-z0-9][a-z0-9.-]{0,63}$/, NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
// Prices of these variants differ from the model's own, or they may be gone tomorrow.
const VARIANT = /:[a-z0-9-]+$/i;
const EMPTY = Object.freeze({ format: FORMAT, sequence: 0, models: Object.freeze({}), routes: Object.freeze({}) });

const reject = reason => { throw new catalog.CatalogError(reason); };
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const within = (value, low, high) => typeof value === 'number' && Number.isFinite(value) && value >= low && value <= high;
const own = (object, key) => plain(object) && Object.hasOwn(object, key) ? object[key] : undefined;
const clamp = (value, low, high) => Math.max(low, Math.min(high, value));
const clean = (text, max = 120) => String(text ?? '').replace(/[^\x20-\x7e]/g, '').slice(0, max);
function only(value, fields, what) {
  if (!plain(value)) reject(what + ' is not an object');
  const extra = Object.keys(value).find(key => !fields.includes(key));
  if (extra !== undefined) reject(what + ' has an unknown field ' + clean(extra, 64));
}

/** Sites and CLIs spell one model differently: `anthropic/claude-opus-5.5` and `claude-opus-5-5` get the same key. */
function key(id) { return String(id).toLowerCase().replace(/^.*\//, '').replace(/[._ ]/g, '-'); }

function checkRating(value, what) {
  only(value.scores, lib.CATEGORIES, what + ' scores');
  only(value.confidence, lib.CATEGORIES, what + ' confidence');
  for (const category of lib.CATEGORIES) {
    if (!within(value.scores[category], 0, 10)) reject(what + ': score ' + category + ' must be 0 to 10');
    if (!LEVELS.includes(value.confidence[category])) reject(what + ': confidence ' + category + ' is invalid');
  }
}

/** The payload schema, shared by the shipped file and the download. `remote` adds the rules only a download has. */
function validatePayload(value, { remote = false } = {}) {
  only(value, ['format', 'sequence', 'issued', 'expires', 'minClient', 'models', 'routes'], 'the payload');
  if (value.format !== FORMAT) reject('format must be ' + FORMAT);
  if (!Number.isSafeInteger(value.sequence) || value.sequence < (remote ? 1 : 0)) reject('sequence must be a positive safe integer');
  if (value.minClient !== undefined && !(typeof value.minClient === 'string' && /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(value.minClient))) reject('minClient is not a version');
  if (!plain(value.models) || !plain(value.routes)) reject('models and routes must be objects');
  if (Object.keys(value.models).length > MAX_MODELS) reject('more than ' + MAX_MODELS + ' models');
  if (Object.keys(value.routes).length > MAX_ROUTES) reject('more than ' + MAX_ROUTES + ' routes');
  const names = new Set();
  for (const [id, model] of Object.entries(value.models)) {
    if (!MODEL_ID.test(id)) reject('a model id is invalid: ' + clean(id, 64));
    const what = 'model ' + id;
    only(model, ['names', 'scores', 'confidence', 'cost', 'price'], what);
    checkRating(model, what);
    if (!Array.isArray(model.names) || !model.names.length || model.names.length > MAX_NAMES) reject(what + ': needs 1 to ' + MAX_NAMES + ' names');
    for (const name of model.names) {
      if (typeof name !== 'string' || !NAME.test(name)) reject(what + ': invalid name');
      if (names.has(name)) reject(what + ': the name ' + name + ' is used twice');
      names.add(name);
    }
    if (!within(model.cost, 0.01, 1000)) reject(what + ': cost must be 0.01 to 1000');
    only(model.price, ['input', 'output'], what + ' price');
    if (!within(model.price.input, 0, 1000) || !within(model.price.output, 0, 1000) || blend(model.price) <= 0) reject(what + ': invalid price');
  }
  for (const [id, entry] of Object.entries(value.routes)) {
    if (!lib.validUseModelId(id)) reject('a route id is invalid: ' + clean(id, 64));
    only(entry, ['scores', 'confidence', 'cost'], 'route ' + id);
    checkRating(entry, 'route ' + id);
    if (entry.cost !== undefined && !within(entry.cost, 0.01, 1000)) reject('route ' + id + ': cost must be 0.01 to 1000');
  }
  return value;
}

/** One price for comparing offers: list prices weighted by the usual mix of an agent's job, three parts input to one output. */
function blend(price) { return (3 * price.input + price.output) / 4; }

function shippedFile() {
  const installed = path.join(__dirname, '..', 'defaults', 'ratings.json');
  return fs.existsSync(installed) ? installed : path.join(__dirname, '..', 'data', 'ratings.json');
}
function readShipped(file = shippedFile()) {
  try { return { payload: validatePayload(catalog.strictJson(lib.readBounded(file, catalog.MAX_BYTES))) }; }
  catch (error) { return { payload: EMPTY, ...(error?.code === 'ENOENT' ? {} : { error: clean(error?.message) }) }; }
}

const folder = () => path.join(lib.getPaths().quotaBossHome, 'catalog');
const storedFile = () => path.join(folder(), 'ratings.json');
const stateFile = () => path.join(folder(), 'ratings-state.json');
function readState() {
  const raw = lib.readJson(stateFile(), {});
  return { sequence: Number.isSafeInteger(raw?.sequence) && raw.sequence > 0 ? raw.sequence : 0,
    checkedAt: within(raw?.checkedAt, 1, Number.MAX_SAFE_INTEGER) ? raw.checkedAt : 0, ...(typeof raw?.error === 'string' ? { error: clean(raw.error) } : {}) };
}

/** Everything a download must pass before it is stored or used: signature in its own domain, schema, version and dates. */
function accept(text, { publicKey = catalog.PUBLIC_KEY, epoch = catalog.EPOCH, now = Date.now(), version, shipped = EMPTY } = {}) {
  const payload = validatePayload(catalog.openEnvelope(text, { publicKey, epoch, domain: DOMAIN }), { remote: true });
  catalog.checkClient(payload.minClient, version);
  catalog.checkTime(payload, now);
  if (payload.sequence <= shipped.sequence) reject('not newer than the shipped ratings');
  return payload;
}
/** The sequence of the stored file when its signature holds, whatever its dates; 0 without one. */
function storedSequence({ publicKey = catalog.PUBLIC_KEY, epoch = catalog.EPOCH } = {}) {
  try {
    const value = catalog.openEnvelope(lib.readBounded(storedFile(), catalog.MAX_BYTES), { publicKey, epoch, domain: DOMAIN });
    return Number.isSafeInteger(value?.sequence) && value.sequence > 0 ? value.sequence : 0;
  } catch { return 0; }
}

/** The ratings that count: a valid download newer than the shipped file, else the shipped file. Never throws. */
function current({ env = process.env, shipped, ...options } = {}) {
  const base = shipped ? { payload: shipped } : readShipped();
  const result = { source: 'shipped', payload: base.payload, ...(base.error ? { shippedError: base.error } : {}) };
  const off = catalog.offReason(options.publicKey, env);
  if (off) return { ...result, off };
  try {
    if (!fs.existsSync(storedFile())) return result;
    const payload = accept(lib.readBounded(storedFile(), catalog.MAX_BYTES), { ...options, shipped: base.payload });
    if (payload.sequence < readState().sequence) reject('older than the last accepted ratings');
    return { ...result, source: 'downloaded', payload };
  } catch (error) { return { ...result, error: clean(error?.message) }; }
}

/** Downloads, verifies and stores the ratings. A failure keeps what is there. Runs with the weekly catalog check. */
async function refresh({ fetch = globalThis.fetch, now = Date.now(), deadline, env = process.env, shipped = readShipped().payload, ...options } = {}) {
  const off = catalog.offReason(options.publicKey, env);
  if (off) return { ok: false, changed: false, reason: off };
  const save = (state, verify) => lib.atomicWrite(stateFile(), JSON.stringify(state, null, 2) + '\n', verify);
  const locked = work => {
    const result = lib.withLock(stateFile(), work, 2000);
    if (result === null) throw new Error('the ratings state is busy');
    return result;
  };
  try {
    const text = (await catalog.download(fetch, { url: URL, ...(deadline ? { deadline } : {}) })).toString('latin1');
    const payload = accept(text, { ...options, now, shipped });
    return locked(verify => {
      // The mark is written first: a crash in between only drops the download until the next check, never revives an old one.
      const stored = storedSequence(options), mark = Math.max(readState().sequence, stored);
      if (payload.sequence < mark) reject('older than the last accepted ratings');
      save({ sequence: payload.sequence, checkedAt: now }, verify);
      if (payload.sequence === stored) return { ok: true, changed: false, sequence: stored };
      lib.atomicWrite(storedFile(), text, verify);
      return { ok: true, changed: true, sequence: payload.sequence };
    });
  } catch (error) {
    const reason = clean(error?.message) || 'failed';
    try { locked(verify => { save({ ...readState(), error: reason }, verify); return true; }); } catch { /* only the note is lost */ }
    return { ok: false, changed: false, reason };
  }
}

/**
 * The shipped table with downloaded numbers. Only entries the shipped table already rates from evidence change, each score by at most
 * MAX_SHIFT and the cost by at most a factor of two, always measured from the shipped value. A free model stays free.
 */
function applyRoutes(shipped, ratings = fs.existsSync(storedFile()) ? current() : { source: 'shipped' }) {
  if (ratings.source !== 'downloaded') return shipped;
  const table = { ...shipped };
  for (const [id, entry] of Object.entries(ratings.payload.routes)) {
    const model = own(shipped, id);
    if (!plain(model?.confidence) || !plain(model.scores)) continue;
    const scores = { ...model.scores }, confidence = { ...model.confidence };
    for (const category of lib.CATEGORIES) {
      if (!Number.isFinite(model.scores[category]) || !Object.hasOwn(model.confidence, category)) continue;
      scores[category] = Math.round(clamp(entry.scores[category], model.scores[category] - MAX_SHIFT, model.scores[category] + MAX_SHIFT) * 10) / 10;
      confidence[category] = entry.confidence[category];
    }
    const cost = entry.cost === undefined || !(model.cost > 0) ? model.cost
      : Math.round(clamp(entry.cost, model.cost * MIN_COST_FACTOR, model.cost * MAX_COST_FACTOR) * 100) / 100;
    table[id] = { ...model, scores, confidence, cost };
  }
  return table;
}

const indexes = new WeakMap();
/** The rating of a model by the id a CLI or API lists, or null. A variant such as `:free` or `:batch` is another offer. */
function find(id, payload = current().payload) {
  if (typeof id !== 'string' || VARIANT.test(id)) return null;
  if (!indexes.has(payload)) indexes.set(payload, new Map(Object.entries(payload.models).flatMap(([model, entry]) => entry.names.map(name => [name, model]))));
  const model = indexes.get(payload).get(key(id));
  if (model === undefined) return null;
  const { scores, confidence, cost, price } = payload.models[model];
  return { id: model, scores: { ...scores }, confidence: { ...confidence }, cost, price: { ...price } };
}
/** Table cost of a rated model at an offer's own price. Without a usable price it costs what it does at list price. */
function costAt(rating, price) {
  const usable = plain(price) && within(price.input, 0, 1000) && within(price.output, 0, 1000) && blend(price) > 0;
  const cost = usable ? rating.cost * blend(price) / blend(rating.price) : rating.cost;
  return Math.max(0.05, Math.round(cost * 100) / 100);
}

/** One line for `quota-boss catalog`. */
function summary() {
  const set = current(), state = readState();
  const date = set.payload.issued ?? (set.payload.sequence ? new Date(set.payload.sequence * 60000).toISOString().slice(0, 10) : '-');
  return 'Ratings: ' + Object.keys(set.payload.models).length + ' models from public benchmarks, ' + set.source + ', from ' + date
    + (set.off ? ', updates off (' + set.off + ')' : ', checked weekly') + (set.error ?? state.error ? ', last problem: ' + (set.error ?? state.error) : '');
}

module.exports = { FORMAT, DOMAIN, URL, MAX_SHIFT, key, blend, validatePayload, readShipped, accept, current, refresh, applyRoutes, find, costAt, summary, storedFile, stateFile, MAX_NAMES };
