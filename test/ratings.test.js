'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const lib = require('../scripts/lib');
const catalog = require('../scripts/catalog');
const ratings = require('../scripts/ratings');

const NOW = Date.parse('2026-12-20T12:00:00Z'), DAY = 86400000;
const KEYS = crypto.generateKeyPairSync('ed25519');
const PUB = KEYS.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
const each = value => Object.fromEntries(lib.CATEGORIES.map(category => [category, value]));
const MODEL = { names: ['deepseek-v9', 'deepseek-v9-chat'], scores: each(7), confidence: each('medium'), cost: 2, price: { input: 1, output: 3 } };
const payload = (change = {}) => ({ format: 1, sequence: 5, issued: '2026-12-15', expires: '2027-01-15', models: { 'deepseek-v9': MODEL }, routes: {}, ...change });
function seal(value, { key = KEYS.privateKey, domain = ratings.DOMAIN, epoch = catalog.EPOCH } = {}) {
  const encoded = Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64');
  return JSON.stringify({ epoch, payload: encoded, signature: crypto.sign(null, Buffer.from(domain + ':' + epoch + ':' + encoded, 'ascii'), key).toString('base64') });
}
const EMPTY = { format: 1, sequence: 0, models: {}, routes: {} };
const options = (change = {}) => ({ publicKey: PUB, now: NOW, version: '0.6.6', shipped: EMPTY, env: {}, ...change });
const serve = text => async () => new Response(text);
const refused = (value, change, seals) => assert.throws(() => ratings.accept(seal(value, seals), options(change)), catalog.CatalogError);

test.describe('ratings', () => {
let temporary, saved, cwd;
test.beforeEach(() => {
  temporary = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'quota-boss-ratings-'));
  cwd = process.cwd();
  saved = Object.fromEntries(['QUOTA_BOSS_HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'QUOTA_BOSS_NO_CATALOG'].map(name => [name, process.env[name]]));
  Object.assign(process.env, { QUOTA_BOSS_HOME: path.join(temporary, 'home'), CLAUDE_CONFIG_DIR: path.join(temporary, 'claude'), CODEX_HOME: path.join(temporary, 'codex') });
  delete process.env.QUOTA_BOSS_NO_CATALOG;
  process.chdir(temporary);
});
test.afterEach(() => {
  process.chdir(cwd);
  for (const [name, value] of Object.entries(saved)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  fs.rmSync(temporary, { recursive: true, force: true });
});

test('names of one model on different sites share a key, variants never match', () => {
  assert.equal(ratings.key('anthropic/claude-opus-5.5'), 'claude-opus-5-5');
  assert.equal(ratings.key('openrouter/x-ai/Grok_4.7'), 'grok-4-7');
  const set = payload();
  assert.equal(ratings.find('openrouter/deepseek/deepseek-v9', set).id, 'deepseek-v9');
  assert.equal(ratings.find('opencode/DeepSeek-V9-Chat', set).id, 'deepseek-v9');
  for (const id of ['deepseek/deepseek-v9:free', 'deepseek/deepseek-v9:batch', 'deepseek-v9-lite', '', null, '__proto__', 'constructor']) assert.equal(ratings.find(id, set), null, String(id));
  // A caller cannot change the shared ratings through what it gets back.
  ratings.find('deepseek-v9', set).scores.review = 0;
  assert.equal(ratings.find('deepseek-v9', set).scores.review, 7);
});

test('an offer costs what its own price says', () => {
  const rating = ratings.find('deepseek-v9', payload());
  assert.equal(ratings.costAt(rating, { input: 1, output: 3 }), 2);
  assert.equal(ratings.costAt(rating, { input: 2, output: 6 }), 4);
  assert.equal(ratings.costAt(rating, { input: 0, output: 0 }), 2, 'a flat plan shows no price: list price');
  assert.equal(ratings.costAt(rating, undefined), 2);
  assert.equal(ratings.costAt(rating, { input: -1, output: 3 }), 2);
  assert.equal(ratings.costAt(rating, { input: 1e-9, output: 0 }), 0.05, 'never free by rounding');
});

test('a signature for another file, key or epoch is refused', () => {
  assert.equal(ratings.accept(seal(payload()), options()).sequence, 5);
  refused(payload(), {}, { domain: 'quota-boss-catalog' });
  refused(payload(), {}, { key: crypto.generateKeyPairSync('ed25519').privateKey });
  refused(payload(), {}, { epoch: catalog.EPOCH + 1 });
  // And ratings never pass as a catalog.
  assert.throws(() => catalog.openEnvelope(seal(payload()), { publicKey: PUB }), /signature does not verify/);
});

test('the schema is strict', () => {
  const model = change => ({ models: { 'deepseek-v9': { ...MODEL, ...change } } });
  const route = change => ({ routes: { 'gpt-6.2-sol': { scores: each(7), confidence: each('high'), cost: 5, ...change } } });
  for (const change of [{ format: 2 }, { sequence: 0 }, { sequence: 1.5 }, { extra: 1 }, { models: [] }, { routes: null }, { minClient: '9.0.0' }, { minClient: 'x' },
    { issued: '2026-13-01' }, { expires: '2026-12-19' }, { issued: undefined }, { expires: '2027-12-01' },
    { models: { 'Bad Id': MODEL } }, { models: { a: MODEL, b: MODEL } }, model({ names: [] }), model({ names: ['Upper'] }), model({ cost: 0 }), model({ cost: '2' }),
    model({ price: { input: 0, output: 0 } }), model({ price: { input: 1 } }), model({ scores: { ...each(7), review: 11 } }), model({ scores: { review: 7 } }),
    model({ confidence: each('certain') }), model({ cliModel: 'evil' }), route({ enabled: true }), route({ cliModel: 'x' }), route({ cost: -1 }), route({ scores: {} }),
    { routes: { '--flag': { scores: each(7), confidence: each('high') } } },
    { models: Object.fromEntries(Array.from({ length: 401 }, (_, i) => ['m' + i, { ...MODEL, names: ['m' + i] }])) }]) refused(payload(change));
  assert.throws(() => ratings.accept(seal('{"format":1,"__proto__":{}}'), options()), /forbidden key/);
  assert.throws(() => ratings.accept(seal(payload()), options({ shipped: { ...EMPTY, sequence: 5 } })), /not newer/);
});

test('refresh stores a verified file and never goes back to an older one', async () => {
  assert.deepEqual(await ratings.refresh(options({ fetch: serve(seal(payload())) })), { ok: true, changed: true, sequence: 5 });
  assert.equal(ratings.current(options()).source, 'downloaded');
  assert.equal((await ratings.refresh(options({ fetch: serve(seal(payload())) }))).changed, false);
  assert.match((await ratings.refresh(options({ fetch: serve(seal(payload({ sequence: 4 }))) }))).reason, /older/);
  assert.equal(ratings.current(options()).payload.sequence, 5);
  // An older signed file put in place by hand is below the mark.
  fs.writeFileSync(ratings.storedFile(), seal(payload({ sequence: 4 })));
  assert.equal(ratings.current(options()).source, 'shipped');
  assert.equal((await ratings.refresh(options({ fetch: serve(seal(payload())) }))).changed, true, 'the same release restores a lost file');
});

test('every fault keeps the numbers in use', async () => {
  await ratings.refresh(options({ fetch: serve(seal(payload())) }));
  for (const fetch of [serve('no json'), serve(seal(payload({ sequence: 6 }), { domain: 'quota-boss-catalog' })), async () => new Response('', { status: 404 }), async () => { throw new Error('offline'); }]) {
    const result = await ratings.refresh(options({ fetch }));
    assert.equal(result.ok, false);
    assert.equal(ratings.current(options()).payload.sequence, 5);
  }
  assert.equal(ratings.current(options({ now: NOW + 60 * DAY })).source, 'shipped', 'expired');
  assert.equal(ratings.current(options({ env: { QUOTA_BOSS_NO_CATALOG: '1' } })).source, 'shipped');
  assert.equal((await ratings.refresh(options({ env: { QUOTA_BOSS_NO_CATALOG: '1' }, fetch: () => assert.fail('no download when off') }))).ok, false);
  fs.writeFileSync(ratings.storedFile(), 'broken');
  assert.equal(ratings.current(options()).source, 'shipped');
});

test('a download moves scores and cost a little, and nothing else', () => {
  const shipped = { rated: { pool: 'codex', label: 'A', cost: 5, enabled: false, cliModel: 'a', scores: each(7), confidence: each('low') },
    free: { pool: 'kiro', cost: 0, scores: each(5), confidence: each('low') }, hand: { pool: 'x', cost: 1, scores: each(5) } };
  const entry = (score, cost) => ({ scores: each(score), confidence: each('high'), ...(cost === undefined ? {} : { cost }) });
  const apply = routes => ratings.applyRoutes(shipped, { source: 'downloaded', payload: payload({ routes }) });
  const small = apply({ rated: entry(7.4, 4) }).rated;
  assert.deepEqual(small, { ...shipped.rated, scores: each(7.4), confidence: each('high'), cost: 4 });
  assert.equal(small.enabled, false, 'never turned on');
  assert.deepEqual([apply({ rated: entry(10, 100) }).rated.scores.review, apply({ rated: entry(10, 100) }).rated.cost], [8, 10]);
  assert.deepEqual([apply({ rated: entry(0, 0.01) }).rated.scores.review, apply({ rated: entry(0, 0.01) }).rated.cost], [6, 2.5]);
  assert.equal(apply({ rated: entry(7) }).rated.cost, 5);
  assert.equal(apply({ free: entry(5, 3) }).free.cost, 0, 'free stays free');
  assert.deepEqual(apply({ hand: entry(9, 3), unknown: entry(9, 3) }), shipped, 'hand scores stay and nothing is added');
  assert.equal(ratings.applyRoutes(shipped, { source: 'shipped', payload: payload({ routes: { rated: entry(8) } }) }), shipped);
  assert.deepEqual(shipped.rated.scores, each(7), 'the shipped table itself is not changed');
});

test('loadConfig uses downloaded ratings, and what the user set wins', async t => {
  const id = 'gpt-6.2-sol', table = lib.shippedModels(), base = table[id];
  const scores = Object.fromEntries(lib.CATEGORIES.map(category => [category, Math.max(0, base.scores[category] - 0.5)]));
  const now = Date.now(), day = offset => new Date(now + offset * DAY).toISOString().slice(0, 10);
  const text = seal(payload({ sequence: Math.floor(now / 60000), issued: day(0), expires: day(30), routes: { [id]: { scores, confidence: base.confidence, cost: base.cost } } }));
  const load = () => lib.loadConfig({}, {}).models.models[id];
  const real = ratings.current;
  await ratings.refresh(options({ now, fetch: serve(text) }));
  // The pinned key cannot sign test files, so the verified result is handed in at the one place that reads it.
  const applyRoutes = ratings.applyRoutes;
  t.mock.method(ratings, 'applyRoutes', shipped => applyRoutes(shipped, real(options({ now }))));
  assert.equal(load().scores.review, Math.round(scores.review * 10) / 10);
  const file = path.join(process.env.QUOTA_BOSS_HOME, 'config', 'models.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ models: { [id]: base } }));
  assert.equal(load().scores.review, Math.round(scores.review * 10) / 10, 'an unedited copy of the shipped entry is no edit');
  fs.writeFileSync(file, JSON.stringify({ models: { [id]: { ...base, scores: { ...base.scores, review: 3 } } } }));
  assert.equal(load().scores.review, 3);
});

test('the weekly check retries soon when only the ratings failed', async () => {
  const sealed = seal({ format: 1, sequence: 9, issued: '2026-12-15', expires: '2027-01-15', provisional: {} }, { domain: 'quota-boss-catalog' });
  const fetch = async url => String(url).endsWith('/ratings.json') ? new Response('', { status: 404 }) : new Response(sealed);
  const result = await catalog.refreshAll(options({ fetch, random: () => 0 }));
  assert.deepEqual([result.ok, result.ratings.ok], [true, false]);
  assert.equal(catalog.readState().nextAt, NOW + 6 * 3600000);
  const good = async url => new Response(String(url).endsWith('/ratings.json') ? seal(payload()) : sealed);
  assert.equal((await catalog.refreshAll(options({ fetch: good, random: () => 0 }))).ratings.ok, true);
  assert.equal(catalog.readState().nextAt, NOW + 7 * DAY);
});

test('the shipped file is valid', () => {
  if (!fs.existsSync(path.join(__dirname, '..', 'data', 'ratings.json'))) return;
  const { payload: shipped, error } = ratings.readShipped(path.join(__dirname, '..', 'data', 'ratings.json'));
  assert.equal(error, undefined);
  assert.ok(Object.keys(shipped.models).length > 20);
  const table = lib.shippedModels();
  for (const id of Object.keys(shipped.routes)) assert.ok(Object.hasOwn(table, id), id);
});
});
