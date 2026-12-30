'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const lib = require('../scripts/lib');
const catalog = require('../scripts/catalog');
const { route, bossModelId, formatExplain } = require('../scripts/route');
const { newModelLines } = require('../scripts/diagnostics');
const tool = require('../tools/catalog');

const NOW = Date.parse('2026-12-20T12:00:00Z');
const DAY = 86400000;
const SCORES = { architecture: 7, debugging: 7, implementation: 7.5, review: 7, research: 7, mechanical: 7 };
const ENTRY = { template: 'gpt-6.2-sol', cliModel: 'gpt-6.4-sol', label: 'GPT-6.4-Sol', cost: 5, scores: SCORES, contextTokens: 400000,
  evidence: ['https://example.com/bench'], note: 'From public benchmarks.' };
const KEYS = crypto.generateKeyPairSync('ed25519');
const PUB = KEYS.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
const OTHER = crypto.generateKeyPairSync('ed25519');

const payload = (change = {}) => ({ format: 1, sequence: 2, issued: '2026-12-15', expires: '2027-02-15', provisional: { 'gpt-6.4-sol': ENTRY }, ...change });
function seal(value, { key = KEYS.privateKey, epoch = 1, signature } = {}) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  const encoded = Buffer.from(text).toString('base64');
  const sig = signature ?? crypto.sign(null, Buffer.from('quota-boss-catalog:' + epoch + ':' + encoded, 'ascii'), key).toString('base64');
  return JSON.stringify({ epoch, payload: encoded, signature: sig });
}
const options = (change = {}) => ({ publicKey: PUB, now: NOW, table: lib.shippedModels, version: '0.5.2', ...change });
const reason = (text, change) => {
  try { catalog.accept(text, options(change)); } catch (error) { assert.ok(error instanceof catalog.CatalogError, error.stack); return error.message; }
  assert.fail('accepted');
};
/** A fetch double that serves text and records its calls; nothing here touches the network. */
function serve(text, { delay = 0, calls = [], response } = {}) {
  return async (url, init) => {
    calls.push({ url, init });
    if (delay) await new Promise(resolve => setTimeout(resolve, delay));
    return response ?? new Response(text);
  };
}

test.describe('catalog', () => {
let temporary, savedEnv, savedCwd, project;
test.beforeEach(() => {
  temporary = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'quota-boss-catalog-'));
  savedCwd = process.cwd();
  savedEnv = Object.fromEntries(['QUOTA_BOSS_HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'QUOTA_BOSS_BOSS_MODEL', 'QUOTA_BOSS_NO_CATALOG'].map(key => [key, process.env[key]]));
  process.env.QUOTA_BOSS_HOME = path.join(temporary, 'quota-boss');
  process.env.CLAUDE_CONFIG_DIR = path.join(temporary, 'claude');
  process.env.CODEX_HOME = path.join(temporary, 'codex');
  delete process.env.QUOTA_BOSS_BOSS_MODEL;
  delete process.env.QUOTA_BOSS_NO_CATALOG;
  project = path.join(temporary, 'project');
  fs.mkdirSync(project);
  process.chdir(project);
});
test.afterEach(() => {
  process.chdir(savedCwd);
  for (const [key, value] of Object.entries(savedEnv)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  fs.rmSync(temporary, { recursive: true, force: true });
});
const codexCache = slugs => lib.writeJson(path.join(process.env.CODEX_HOME, 'models_cache.json'), { models: slugs.map(slug => ({ slug, visibility: 'list' })) });

test('a valid envelope is accepted, and the release ships an empty plain payload with a pinned key', () => {
  const accepted = catalog.accept(seal(payload()), options());
  assert.equal(accepted.sequence, 2);
  assert.deepEqual(accepted.provisional['gpt-6.4-sol'], ENTRY);
  assert.equal(catalog.EPOCH, 1);
  assert.equal(crypto.createPublicKey({ key: Buffer.from(catalog.PUBLIC_KEY, 'base64'), format: 'der', type: 'spki' }).asymmetricKeyType, 'ed25519');
  assert.equal(catalog.CATALOG_URL, 'https://raw.githubusercontent.com/CrazyToto/quota-boss/catalog/catalog.json');
  assert.deepEqual(catalog.SAFE_AUTO_ACTIVATE, { codex: 'included', 'kilo-free': 'free' }, 'Claude has no model lister, so it is not safe');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'provisional.json'), 'utf8')), { format: 1, sequence: 0, provisional: {} });
  const shipped = catalog.readShipped(lib.shippedModels);
  assert.deepEqual(shipped, { payload: { format: 1, sequence: 0, provisional: {} } });
  assert.equal(catalog.offReason(), null);
  assert.equal(catalog.offReason(null), 'no public key in this release');
  assert.equal(catalog.refreshIfDue({ publicKey: null, spawn: () => assert.fail('no key, no download') }), false);
});

test('signature, epoch and envelope faults are rejected with a reason', () => {
  const good = payload();
  assert.match(reason(seal(good, { key: OTHER.privateKey })), /signature does not verify/);
  assert.match(reason(seal(good, { epoch: 2 }), {}), /wrong epoch/);
  assert.match(reason(seal(good), { epoch: 2 }), /wrong epoch/);
  assert.match(reason(seal(good), { publicKey: OTHER.publicKey.export({ type: 'spki', format: 'der' }).toString('base64') }), /signature does not verify/);
  const signature = Buffer.from(JSON.parse(seal(good)).signature, 'base64');
  assert.match(reason(seal(good, { signature: signature.subarray(0, 63).toString('base64') })), /64 bytes/);
  assert.match(reason(seal(good, { signature: Buffer.concat([signature, Buffer.from([0])]).toString('base64') })), /64 bytes/);
  // Tampered payload: same signature, one changed byte.
  const envelope = JSON.parse(seal(good));
  const tampered = Buffer.from(envelope.payload, 'base64').toString().replace('"cost":5', '"cost":6');
  assert.match(reason(JSON.stringify({ ...envelope, payload: Buffer.from(tampered).toString('base64') })), /signature does not verify/);
  assert.match(reason(JSON.stringify({ ...envelope, extra: 1 })), /unknown field extra/);
  assert.match(reason('{"epoch":1,"epoch":1,"payload":"' + envelope.payload + '","signature":"' + envelope.signature + '"}'), /duplicate key epoch/);
  assert.match(reason(JSON.stringify({ ...envelope, payload: envelope.payload + '\n' })), /not base64/);
  assert.match(reason(seal(good), { publicKey: null }), /no public key/);
});

test('the payload schema is strict and the clamps hold', () => {
  const entry = change => payload({ provisional: { 'gpt-6.4-sol': { ...ENTRY, ...change } } });
  const signed = value => reason(seal(value));
  assert.match(signed('{"format":1,"format":1,"sequence":2,"issued":"2026-12-15","expires":"2027-02-15","provisional":{}}'), /duplicate key format/);
  assert.match(signed('{"format":1,"sequence":2,"issued":"2026-12-15","expires":"2027-02-15","provisional":{"a":{"x":1,"x":2}}}'), /duplicate key x/);
  assert.match(signed('{"format":1,"sequence":2,"issued":"2026-12-15","expires":"2027-02-15","provisional":{"__proto__":{}}}'), /forbidden key __proto__/);
  assert.match(signed('{"format":1,"sequence":2,"issued":"2026-12-15","expires":"2027-02-15","provisional":{},"constructor":1}'), /forbidden key constructor/);
  assert.match(signed(payload({ rated: {} })), /unknown field rated/);
  assert.match(signed(entry({ extra: true })), /unknown field extra/);
  assert.match(signed(entry({ scores: { ...SCORES, speed: 1 } })), /unknown field speed/);
  assert.match(signed(entry({ scores: { ...SCORES, review: 7.6 } })), /above 7.5/);
  assert.match(signed(entry({ scores: { ...SCORES, review: undefined } })), /score review/);
  assert.match(signed(entry({ cost: 2.4 })), /cost below half of its template/);
  assert.equal(catalog.accept(seal(entry({ cost: 2.5 })), options()).sequence, 2, 'half the template cost is allowed');
  assert.match(signed(entry({ contextTokens: 500001 })), /contextTokens above its template/);
  assert.match(signed(entry({ cliModel: '-gpt-6.4-sol' })), /invalid cliModel/);
  assert.match(signed(entry({ cliModel: '--model=x' })), /invalid cliModel/);
  assert.match(signed(entry({ label: 'x'.repeat(41) })), /invalid label/);
  assert.match(signed(entry({ label: 'bad\u001b[31m' })), /invalid label/);
  assert.match(signed(entry({ evidence: ['http://example.com'] })), /evidence/);
  assert.match(signed(entry({ evidence: [] })), /evidence/);
  assert.match(signed(entry({ note: 'n'.repeat(301) })), /invalid note/);
  assert.match(signed(payload({ provisional: { 'Bad-Id': ENTRY } })), /id is invalid/);
  assert.match(signed(payload({ provisional: Object.fromEntries(Array.from({ length: 51 }, (_, i) => ['m' + i, ENTRY])) })), /more than 50/);
  assert.match(signed(payload({ format: 2 })), /format must be 1/);
  assert.match(signed(payload({ sequence: 0 })), /positive safe integer/);
  assert.match(signed(payload({ sequence: 2 ** 53 })), /positive safe integer/);
  assert.match(signed(payload({ expires: undefined })), /required/);
  assert.match(signed(payload({ issued: '2026-02-30' })), /not a date/);
  assert.match(signed(payload({ minClient: '9.0.0' })), /needs Quota Boss 9.0.0/);
  assert.match(reason(seal(payload({ minClient: '0.5.0' })), { version: null }), /needs Quota Boss/, 'an unknown own version fails closed');
  assert.equal(catalog.accept(seal(payload({ minClient: '0.5.2' })), options()).sequence, 2);
});

test('time, sequence and size limits reject a catalog', () => {
  assert.match(reason(seal(payload({ issued: '2026-11-01', expires: '2026-12-20' }))), /expired/);
  assert.match(reason(seal(payload({ issued: '2026-12-22', expires: '2027-01-22' }))), /issued in the future/);
  assert.equal(catalog.accept(seal(payload({ issued: '2026-12-21', expires: '2027-01-22' })), options()).sequence, 2, 'up to a day ahead is clock skew');
  assert.match(reason(seal(payload({ issued: '2026-12-15', expires: '2027-03-16' }))), /more than 90 days/);
  assert.match(reason(seal(payload({ issued: '2026-12-15', expires: '2026-12-15' }))), /not after issued/);
  assert.match(reason(seal(payload({ sequence: 3 })), { shipped: { sequence: 3 } }), /not newer than the shipped/);
  assert.match(reason(seal(payload({ sequence: 2 })), { shipped: { sequence: 3 } }), /not newer than the shipped/);
  assert.throws(() => catalog.strictJson('﻿{}'), /invalid JSON/);
  assert.throws(() => catalog.strictJson('{} x'), /trailing data/);
  assert.throws(() => catalog.strictJson('['.repeat(40) + ']'.repeat(40)), /nested too deep/);
});

test('refresh stores a verified catalog, keeps the high-water mark after expiry and refuses lower or equal sequences', async () => {
  const calls = [];
  const fetchOf = (value, more) => serve(seal(value), { calls, ...more });
  const run = (value, change = {}) => catalog.refresh({ fetch: fetchOf(value), publicKey: PUB, now: NOW, version: '0.5.2', env: {}, random: () => 0.5, ...change });
  assert.deepEqual(await run(payload({ sequence: 5 })), { ok: true, changed: true, sequence: 5 });
  assert.deepEqual(calls[0], { url: catalog.CATALOG_URL, init: { redirect: 'error', signal: calls[0].init.signal } }, 'no headers, no query, redirects refused');
  assert.equal(catalog.readState().sequence, 5);
  assert.equal(catalog.readState().nextAt, NOW + 7 * DAY + DAY / 2, 'next check in a week plus jitter');
  const set = catalog.effective({ publicKey: PUB, now: NOW, table: lib.shippedModels, version: '0.5.2', env: {} });
  assert.equal(set.source, 'downloaded');
  assert.equal(set.payload.sequence, 5);
  assert.deepEqual(await run(payload({ sequence: 5 })), { ok: true, changed: false, sequence: 5 }, 'equal is a no-op');
  const lower = await run(payload({ sequence: 4 }));
  assert.equal(lower.ok, false);
  assert.match(lower.reason, /older than the last accepted/);
  assert.equal(catalog.readState().nextAt, NOW + 6 * 3600000, 'a failure retries after six hours');
  // After expiry the shipped set counts again, but the high-water mark stays.
  const later = NOW + 70 * DAY;
  const expired = catalog.effective({ publicKey: PUB, now: later, table: lib.shippedModels, version: '0.5.2', env: {} });
  assert.equal(expired.source, 'shipped');
  assert.match(expired.error, /expired/);
  assert.equal(catalog.readState().sequence, 5);
  const replay = await run(payload({ sequence: 4, issued: '2027-02-20', expires: '2027-04-01' }), { now: later });
  assert.match(replay.reason, /older than the last accepted/);
  assert.equal(catalog.readState().sequence, 5);
  // A stored file below the high-water mark is never used.
  lib.atomicWrite(catalog.catalogFile(), seal(payload({ sequence: 4 })));
  const below = catalog.effective({ publicKey: PUB, now: NOW, table: lib.shippedModels, version: '0.5.2', env: {} });
  assert.equal(below.source, 'shipped');
  assert.match(below.error, /older than the last accepted/);
});

test('every download fault keeps the shipped set: bad signature, oversize, redirect, HTTP error, timeout', async () => {
  const run = fetch => catalog.refresh({ fetch, publicKey: PUB, now: NOW, version: '0.5.2', env: {}, deadline: 100 });
  const cases = [
    [serve(seal(payload(), { key: OTHER.privateKey })), /signature does not verify/],
    [serve('x'.repeat(catalog.MAX_BYTES + 1)), /too large/],
    [serve('', { response: new Response('x', { headers: { 'content-length': String(catalog.MAX_BYTES + 1) } }) }), /too large/],
    [serve('', { response: { status: 200, redirected: true } }), /redirected/],
    [serve('', { response: new Response('', { status: 302 }) }), /redirected/],
    [async () => { throw new TypeError('fetch failed: redirect mode is set to error'); }, /download failed/],
    [serve('', { response: new Response('nope', { status: 404 }) }), /HTTP 404/],
    [(url, init) => new Promise((_, fail) => init.signal.addEventListener('abort', () => fail(new Error('aborted')))), /timed out/],
    [() => new Promise(() => {}), /timed out/],
    [serve('{"epoch":1}'), /unknown field|payload is not base64/],
  ];
  for (const [fetch, expected] of cases) {
    const result = await run(fetch);
    assert.equal(result.ok, false);
    assert.match(result.reason, expected);
    const set = catalog.effective({ publicKey: PUB, now: NOW, table: lib.shippedModels, version: '0.5.2', env: {} });
    assert.equal(set.source, 'shipped');
    assert.equal(set.payload.sequence, 0);
  }
  assert.equal(fs.existsSync(catalog.catalogFile()), false);
});

test('concurrent refreshes keep the higher sequence', async () => {
  const run = (sequence, delay) => catalog.refresh({ fetch: serve(seal(payload({ sequence })), { delay }), publicKey: PUB, now: NOW, version: '0.5.2', env: {} });
  const [high, low] = await Promise.all([run(3, 5), run(2, 40)]);
  assert.equal(high.ok, true);
  assert.match(low.reason, /older than the last accepted/);
  await Promise.all([run(7, 40), run(6, 5)]);
  assert.equal(catalog.readState().sequence, 7);
  assert.equal(catalog.effective({ publicKey: PUB, now: NOW, table: lib.shippedModels, version: '0.5.2', env: {} }).payload.sequence, 7);
});

test('a crash between the two writes never lowers the high-water mark', async t => {
  const run = (sequence, more = {}) => catalog.refresh({ fetch: serve(seal(payload({ sequence, ...more }))), publicKey: PUB, now: NOW, version: '0.5.2', env: {} });
  const set = () => catalog.effective({ publicKey: PUB, now: NOW, table: lib.shippedModels, version: '0.5.2', env: {} });
  assert.equal((await run(4)).ok, true);
  // A failed catalog write puts the mark back: the old catalog is still on disk and stays in use.
  const write = lib.atomicWrite;
  const failing = t.mock.method(lib, 'atomicWrite', (file, ...rest) => {
    if (file === catalog.catalogFile()) throw new Error('disk full');
    return write(file, ...rest);
  });
  assert.equal((await run(6)).ok, false);
  failing.mock.restore();
  assert.equal(catalog.readState().sequence, 4, 'the mark is back at the stored catalog');
  assert.equal(set().payload.sequence, 4, 'the stored 4 stays in use');
  // The process dies after the high-water mark is written and before the catalog is: no rollback runs.
  fs.writeFileSync(catalog.stateFile(), JSON.stringify({ ...catalog.readState(), sequence: 6 }));
  assert.equal(catalog.readState().sequence, 6, 'the mark went first');
  assert.match((await run(5)).reason, /older than the last accepted/, 'a signed 5 cannot follow');
  assert.equal(set().source, 'shipped', 'the stored 4 is below the mark and does not count');
  assert.deepEqual(await run(6), { ok: true, changed: true, sequence: 6 }, 'the same release again restores the catalog');
  assert.equal(set().payload.sequence, 6);
  // The other order (catalog 8 stored, mark still 6, as an older build could leave it): the stored catalog lifts the mark,
  // even once it has expired.
  write(catalog.catalogFile(), seal(payload({ sequence: 8 })));
  assert.equal(catalog.readState().sequence, 6);
  const later = NOW + 70 * DAY;
  const replay = await catalog.refresh({ fetch: serve(seal(payload({ sequence: 7, issued: '2027-02-20', expires: '2027-04-01' }))), publicKey: PUB, now: later, version: '0.5.2', env: {} });
  assert.match(replay.reason, /older than the last accepted/);
  assert.equal(catalog.storedSequence({ publicKey: PUB }), 8);
  // A stored file with a foreign signature lifts nothing.
  write(catalog.catalogFile(), seal(payload({ sequence: 99 }), { key: OTHER.privateKey }));
  assert.equal(catalog.storedSequence({ publicKey: PUB }), 0);
});

test('the opt-out environment variable and the catalog off setting stop the download', async () => {
  const cli = require('../scripts/quota-boss');
  const calls = [];
  const fetch = serve(seal(payload()), { calls });
  const spawn = () => { calls.push('spawn'); return { on() {}, unref() {} }; };
  const offEnv = await catalog.refresh({ fetch, publicKey: PUB, now: NOW, env: { QUOTA_BOSS_NO_CATALOG: '1' } });
  assert.match(offEnv.reason, /QUOTA_BOSS_NO_CATALOG/);
  assert.equal(catalog.refreshIfDue({ publicKey: PUB, now: NOW, spawn, env: { QUOTA_BOSS_NO_CATALOG: '1' } }), false);
  assert.equal(catalog.refreshIfDue({ publicKey: PUB, now: NOW, spawn, env: { NODE_TEST_CONTEXT: 'child-v8' } }), false, 'never from the test runner');
  assert.match(String(cli.run(['catalog', 'off'])), /Catalog off/);
  const offSetting = await catalog.refresh({ fetch, publicKey: PUB, now: NOW, env: {} });
  assert.match(offSetting.reason, /catalog off/);
  assert.equal(catalog.refreshIfDue({ publicKey: PUB, now: NOW, spawn, env: {} }), false);
  assert.deepEqual(calls, []);
  cli.run(['set', 'catalog', 'on']);
  assert.equal(catalog.enabled(), true);
  assert.throws(() => cli.run(['set', 'catalog', 'off', '--project']), /Valid values for catalog/);
  assert.equal((await catalog.refresh({ fetch, publicKey: PUB, now: NOW, version: '0.5.2', env: {} })).ok, true);
  assert.equal(calls.length, 1);
  // Turned off, a stored download no longer counts.
  cli.run(['set', 'catalog', 'off']);
  const set = catalog.effective({ publicKey: PUB, now: NOW, table: lib.shippedModels, version: '0.5.2', env: {} });
  assert.equal(set.source, 'shipped');
  assert.match(set.off, /catalog off/);
});

test('the session start claims one background check a week and spawns nothing else', () => {
  const spawned = [];
  const spawn = (file, args, opts) => { spawned.push({ file, args, opts }); return { on() {}, unref() {} }; };
  assert.equal(catalog.refreshIfDue({ publicKey: PUB, now: NOW, spawn, env: {} }), true);
  assert.equal(spawned.length, 1);
  assert.deepEqual(spawned[0].args, [path.join(__dirname, '..', 'scripts', 'catalog.js'), '--refresh']);
  assert.equal(spawned[0].opts.stdio, 'ignore');
  assert.equal(catalog.refreshIfDue({ publicKey: PUB, now: NOW + 60000, spawn, env: {} }), false, 'claimed');
  lib.writeJson(catalog.stateFile(), { ...catalog.readState(), claimedAt: 0, nextAt: NOW + 3 * DAY });
  assert.equal(catalog.refreshIfDue({ publicKey: PUB, now: NOW + DAY, spawn, env: {} }), false, 'not due yet');
  assert.equal(catalog.refreshIfDue({ publicKey: PUB, now: NOW + 3 * DAY, spawn, env: {} }), true);
  assert.equal(catalog.refreshIfDue({ publicKey: PUB, now: NOW, spawn: () => { throw new Error('no spawn'); }, env: {} }), false);
});

test('merge rules decide which entries become table models', () => {
  const shipped = lib.shippedModels();
  const builtin = lib.BUILTIN_PROVIDERS.providers;
  const providers = { ...builtin, grok: { ...builtin.grok, enabled: true }, 'kilo-free': { ...builtin['kilo-free'], enabled: true } };
  const rated = { ...shipped, 'kilo-rated': { pool: 'kilo-free', label: 'Kilo rated', cost: 0, scores: SCORES,
    confidence: Object.fromEntries(Object.keys(SCORES).map(c => [c, 'medium'])) } };
  const kiloList = { on: [], off: [], new: ['kilo/x', 'kilo/y'], newIds: ['kilo/x:free', 'kilo/y'], listedAt: NOW - DAY };
  const fresh = { checkedAt: NOW - DAY, providers: { claude: { on: [], off: [], new: ['claude-sonnet-5-7'], newIds: ['claude-sonnet-5-7'], listedAt: NOW - DAY }, 'kilo-free': kiloList } };
  const evaluate = (entries, change = {}) => catalog.evaluate(change.registry ?? { ...rated }, { format: 1, sequence: 1, provisional: entries },
    { shipped: rated, providers, codexSlugs: () => ['gpt-6.4-sol', 'gpt-6.2-sol'], planModels: fresh, now: NOW, ...change });
  const why = (entries, change) => Object.fromEntries(Object.entries(evaluate(entries, change).entries).map(([id, e]) => [id, e.reason]));
  const active = evaluate({ 'gpt-6.4-sol': ENTRY });
  assert.equal(active.entries['gpt-6.4-sol'].active, true);
  const model = active.added['gpt-6.4-sol'];
  const { $comment, scores, confidence, cost, label, contextTokens, ...rest } = shipped['gpt-6.2-sol'];
  assert.deepEqual(model, { ...rest, pool: 'codex', label: 'gpt-6.4-sol', cost: 5, scores: SCORES, contextTokens: 400000,
    confidence: Object.fromEntries(Object.keys(SCORES).map(c => [c, 'low'])), provisional: true }, 'everything that runs comes from the template; no catalog text');
  assert.equal(evaluate({ 'gpt-6.4-sol': { ...ENTRY, contextTokens: undefined } }).added['gpt-6.4-sol'].contextTokens, 500000);

  assert.equal(why({ 'gpt-6.2-sol': { ...ENTRY, cliModel: 'gpt-6.2-sol' } })['gpt-6.2-sol'], 'already in the table');
  assert.match(why({ 'gpt-6.4-sol': { ...ENTRY, template: 'gpt-0-none' } })['gpt-6.4-sol'], /not in the shipped table/);
  assert.equal(why({ 'gpt-6.4-sol': { ...ENTRY, template: 'kilo-free' } })['gpt-6.4-sol'], 'template is not rated');
  assert.equal(why({ 'gpt-6.4-sol': ENTRY, 'gpt-6.5-sol': { ...ENTRY, template: 'gpt-6.4-sol', cliModel: 'gpt-6.5-sol' } })['gpt-6.5-sol'], 'template is provisional');
  assert.equal(why({ 'gpt-6.4-sol': ENTRY }, { shipped: { ...rated, 'gpt-6.2-sol': { ...rated['gpt-6.2-sol'], provisional: true } } })['gpt-6.4-sol'], 'template is provisional');
  assert.equal(why({ 'gpt-6.4-sol': ENTRY }, { registry: { ...rated, 'gpt-6.2-sol': { ...rated['gpt-6.2-sol'], pool: 'grok' } } })['gpt-6.4-sol'], 'template pool changed');
  assert.equal(why({ 'gpt-6.4-sol': ENTRY }, { codexSlugs: () => ['gpt-6.4-sol-mini', 'gpt-6.4'] })['gpt-6.4-sol'], 'not listed by your Codex CLI', 'the exact slug, not only the family');
  assert.equal(why({ 'gpt-6.4-sol': ENTRY }, { codexSlugs: () => null })['gpt-6.4-sol'], 'no Codex model cache');
  assert.equal(why({ 'gpt-6.4-sol-x': ENTRY })['gpt-6.4-sol-x'], 'id differs from cliModel');
  assert.equal(why({ 'gpt-6.4-sol': ENTRY }, { providers: { ...providers, codex: { ...providers.codex, enabled: false } } })['gpt-6.4-sol'], 'provider codex is off');
  assert.equal(why({ 'gpt-6.4-sol': ENTRY }, { providersOff: ['codex'] })['gpt-6.4-sol'], 'provider codex is off');

  const sonnet = { ...ENTRY, template: 'claude-sonnet-5-5', cliModel: 'claude-sonnet-5-7', contextTokens: undefined };
  const claude = evaluate({ 'claude-sonnet-5-7': sonnet }).entries['claude-sonnet-5-7'];
  assert.equal(claude.reason, 'not routed automatically for claude', 'even a listed Claude model: Claude has no lister');
  assert.equal(claude.unsafe, true);

  const grok = evaluate({ 'grok-5': { ...ENTRY, template: 'grok-4.7', cliModel: 'grok-5', cost: 10, contextTokens: undefined } }).entries['grok-5'];
  assert.equal(grok.reason, 'not routed automatically for grok');
  assert.equal(grok.unsafe, true);

  const kilo = { ...ENTRY, template: 'kilo-rated', cost: 0, contextTokens: undefined };
  assert.equal(why({ 'kilo-y': { ...kilo, cliModel: 'kilo/y' } })['kilo-y'], 'not marked free by the kilo-free CLI');
  const free = evaluate({ 'kilo-x-free': { ...kilo, cliModel: 'kilo/x:free' } });
  assert.equal(free.added['kilo-x-free'].cliModel, 'kilo/x:free', 'a CLI worker runs the cliModel');
  assert.equal(why({ 'kilo-x-free': { ...kilo, cliModel: 'kilo/x:free' }, 'kilo-x2-free': { ...kilo, cliModel: 'kilo/x:free' } })['kilo-x2-free'], 'same CLI model as kilo-x-free');
  assert.equal(why({ 'kilo-x-free': { ...kilo, cliModel: 'kilo/x:free' } }, { registry: { ...rated, 'kilo-alias': { pool: 'kilo-free', cliModel: 'kilo/x:free', cost: 0 } } })['kilo-x-free'],
    'same CLI model as kilo-alias');
  const kiloWith = list => ({ planModels: { ...fresh, providers: { ...fresh.providers, 'kilo-free': { ...kiloList, ...list } } } });
  const x = { 'kilo-x-free': { ...kilo, cliModel: 'kilo/x:free' } };
  assert.equal(why(x, kiloWith({ newIds: ['kilo/x'] }))['kilo-x-free'], 'not listed as included by your kilo-free CLI', 'the exact slug, not the family');
  assert.equal(why(x, kiloWith({ newIds: [] }))['kilo-x-free'], 'not listed as included by your kilo-free CLI', 'priced or gone since');
  // Freshness is the provider's own last successful listing: a global check time does not keep a failing provider fresh.
  assert.equal(why(x, { planModels: { ...fresh, checkedAt: NOW, providers: { ...fresh.providers, 'kilo-free': { ...kiloList, listedAt: NOW - 9 * DAY } } } })['kilo-x-free'],
    'the model list of your kilo-free CLI is older than 8 days');
  const { listedAt, ...never } = kiloList;
  assert.equal(why(x, { planModels: { ...fresh, checkedAt: NOW, providers: { ...fresh.providers, 'kilo-free': never } } })['kilo-x-free'],
    'the model list of your kilo-free CLI is older than 8 days');
});

test('loadConfig adds an active entry, use on cannot force an ineligible one, and use off works', t => {
  const cli = require('../scripts/quota-boss');
  const set = { source: 'downloaded', payload: payload(), shipped: payload({ sequence: 0, provisional: {} }) };
  t.mock.method(catalog, 'effective', () => set);
  assert.equal(lib.loadConfig().models.models['gpt-6.4-sol'], undefined, 'no Codex cache, not active');
  assert.throws(() => cli.run(['use', 'gpt-6.4-sol', 'on']), /gpt-6\.4-sol is a provisional entry that is not active \(no Codex model cache\), and a switch cannot turn it on/);
  assert.equal(lib.loadConfig().models.models['gpt-6.4-sol'], undefined, 'use on stores nothing that turns it on');
  assert.throws(() => cli.run(['use', 'gpt-9-nope', 'on']), /neither a provider id nor a model id/);
  codexCache(['gpt-6.2-sol', 'gpt-6.4-sol']);
  const model = lib.loadConfig().models.models['gpt-6.4-sol'];
  assert.equal(model.provisional, true);
  assert.equal(model.label, 'gpt-6.4-sol');
  assert.equal(model.note, undefined);
  assert.equal(model.evidence, undefined);
  assert.equal(lib.loadConfig(undefined, { use: false }).models.models['gpt-6.4-sol'], undefined, 'model discovery never sees its own output');
  cli.run(['use', 'gpt-6.4-sol', 'off']);
  assert.equal(lib.loadConfig().models.models['gpt-6.4-sol'].enabled, false);
  // Switched off, status and doctor neither call it active nor promise it trial work.
  const off = catalog.status(project).entries['gpt-6.4-sol'];
  assert.equal(off.active, false);
  assert.equal(off.switchedOff, true);
  assert.match(String(cli.run(['catalog'])), /gpt-6\.4-sol \(GPT-6\.4-Sol, like gpt-6\.2-sol\): not active: switched off; turn it on with: quota-boss use gpt-6\.4-sol on/);
  assert.doesNotMatch(String(cli.run(['catalog'])), /trial work/);
  cli.run(['use', 'gpt-6.4-sol', 'on']);
  assert.notEqual(lib.loadConfig().models.models['gpt-6.4-sol'].enabled, false);
  assert.match(String(cli.run(['catalog'])), /gpt-6\.4-sol \(GPT-6\.4-Sol, like gpt-6\.2-sol\): active, trial work on small and normal jobs/);
  // A withdrawn or ineligible entry stays off even with a stored on, and off can be set before it is eligible.
  fs.rmSync(path.join(process.env.CODEX_HOME, 'models_cache.json'));
  assert.equal(lib.loadConfig().models.models['gpt-6.4-sol'], undefined);
  assert.equal(String(cli.run(['use', 'gpt-6.4-sol', 'off'])), 'gpt-6.4-sol off');
  assert.match(String(cli.run(['catalog'])), /gpt-6\.4-sol .*not active: no Codex model cache/);
  // Shipped table routes are unchanged when no entry is active.
  t.mock.method(catalog, 'effective', () => ({ source: 'shipped', payload: payload({ sequence: 0, provisional: {} }), shipped: payload({ sequence: 0, provisional: {} }) }));
  codexCache(['gpt-6.2-sol', 'gpt-6.4-sol']);
  assert.equal(lib.loadConfig().models.models['gpt-6.4-sol'], undefined);
});

test('a provisional model never gets critical work, consensus or the boss pick, but can win normal and trivial rows', () => {
  const low = Object.fromEntries(Object.keys(SCORES).map(c => [c, 'low']));
  const high = Object.fromEntries(Object.keys(SCORES).map(c => [c, 'high']));
  const weak = Object.fromEntries(Object.keys(SCORES).map(c => [c, 3]));
  const strong = Object.fromEntries(Object.keys(SCORES).map(c => [c, 10]));
  const table = provisional => ({ models: {
    'gpt-6.1-sol': { pool: 'codex', label: 'Old', cost: 1, scores: weak, confidence: high, efforts: ['medium'] },
    'gpt-9-sol': { pool: 'codex', label: 'gpt-9-sol', cost: 1, scores: strong, confidence: low, efforts: ['medium'], ...(provisional ? { provisional: true } : {}) } } });
  // Enough verified normal passes that the low-confidence rule alone would allow critical work.
  const outcomes = Object.keys(SCORES).flatMap(category => [1, 2, 3].map(t => ({ t, model: 'gpt-9-sol', category, tier: 'normal', result: 'pass' })));
  const base = { thresholds: { relayCost: { normal: 0.000001 } }, outcomes, now: 10, codexModels: ['gpt-6.1-sol', 'gpt-9-sol'], findExecutable: () => process.execPath,
    limits: { claude: { five_hour: { used_percentage: 0 }, seven_day: { used_percentage: 0 } }, codex: { primary: { used_percent: 0 }, secondary: { used_percent: 0 } } } };
  const control = route({ ...base, models: table(false) });
  assert.ok(control.rows.some(row => row.tier === 'critical' && row.model === 'gpt-9-sol'), 'without the flag the same model wins critical rows');
  const result = route({ ...base, models: table(true) });
  const critical = result.rows.filter(row => row.tier === 'critical');
  assert.ok(critical.length);
  for (const row of critical) {
    assert.notEqual(row.model, 'gpt-9-sol');
    assert.ok(row.ladder.every(step => step.model !== 'gpt-9-sol'));
    assert.notEqual(row.consensus?.model, 'gpt-9-sol');
  }
  assert.ok(result.rows.some(row => row.tier !== 'critical' && row.model === 'gpt-9-sol'), 'normal or trivial work');
  assert.match(formatExplain(result, 'implementation', 'critical'), /provisional: no critical work until a Quota Boss update rates it/);
  // As a Codex boss it may run itself, but only when the session runs exactly this model.
  const registry = Object.entries(table(true).models).map(([id, model]) => ({ ...model, id }));
  assert.equal(bossModelId('gpt-9-sol', registry, 'codex'), 'gpt-9-sol');
  assert.equal(bossModelId('sol', registry, 'codex'), 'gpt-6.1-sol');
  assert.equal(bossModelId(null, registry, 'codex'), 'gpt-6.1-sol');
  assert.equal(bossModelId('gpt-9.1-sol', registry, 'codex'), 'gpt-6.1-sol');
  const self = route({ ...base, models: table(true), host: 'codex', bossModel: 'gpt-9-sol' });
  assert.ok(self.rows.filter(row => row.tier === 'critical' && row.model === 'gpt-9-sol').every(row => row.via === 'self'));
  const other = route({ ...base, models: table(true), host: 'codex', bossModel: 'gpt-6.1-sol' });
  assert.ok(other.rows.every(row => row.tier !== 'critical' || row.model !== 'gpt-9-sol'));
});

test('doctor names new models: active provisional, provisional but not safe, and not rated', () => {
  const config = { models: { models: { 'gpt-6.2-sol': { pool: 'codex' }, 'gpt-6.4-sol': { pool: 'codex', provisional: true } } },
    providers: { providers: { codex: { label: 'ChatGPT/Codex' }, grok: { label: 'Grok' }, devin: { label: 'Devin\u001b[31m' } } } };
  const lines = newModelLines(config, { providers: { grok: { on: [], off: [], new: ['grok-5'] }, devin: { on: [], off: [], new: ['swe-3'] } } },
    [{ slug: 'gpt-6.4-sol' }, { slug: 'gpt-6.5-sol' }, { slug: 'gpt-6.1-sol' }],
    { 'gpt-6.4-sol': { pool: 'codex', cliModel: 'gpt-6.4-sol', active: true }, 'grok-5': { pool: 'grok', cliModel: 'grok-5', active: false, unsafe: true } });
  assert.deepEqual(lines, [
    'Info: ChatGPT/Codex offers gpt-6.4-sol; rated provisionally from public benchmarks, so it gets trial work on small and normal jobs until a Quota Boss update rates it.',
    'Info: ChatGPT/Codex offers gpt-6.5-sol, not rated yet. Routing ignores it until a Quota Boss update rates it.',
    'Info: Grok offers grok-5, rated provisionally but not routed automatically for Grok. Routing ignores it until a Quota Boss update rates it.',
    'Info: Devin31m offers swe-3, not rated yet. Routing ignores it until a Quota Boss update rates it.']);
  assert.deepEqual(newModelLines(config, { providers: {} }, null, {}), []);
  assert.deepEqual(newModelLines(config, { providers: {} }, [{ slug: 'gpt-6.4-sol' }],
    { 'gpt-6.4-sol': { pool: 'codex', cliModel: 'gpt-6.4-sol', active: false, switchedOff: true } }),
  ['Info: ChatGPT/Codex offers gpt-6.4-sol, rated provisionally but switched off. Turn it on with: quota-boss use gpt-6.4-sol on.'], 'no trial work after use off');
});

test('publish refreshes metadata, signs and verifies before writing, without exposing its key', t => {
  const root = path.join(temporary, 'root');
  const source = payload({ sequence: 0, minClient: '0.5.0', issued: '2020-01-01', expires: '2020-02-01' });
  lib.writeJson(path.join(root, 'data', 'provisional.json'), source);
  const out = path.join(temporary, 'nested', 'output', 'catalog.json');
  const pem = KEYS.privateKey.export({ type: 'pkcs8', format: 'pem' });
  const logs = [];
  t.mock.method(console, 'error', line => logs.push(line));
  const now = Date.parse('2026-12-31T23:59:59.999Z');
  assert.equal(tool.main(['publish', out], { root, now, publicKey: PUB, env: { CATALOG_SIGNING_KEY: pem }, log: line => logs.push(line) }), 0);
  const text = fs.readFileSync(out, 'utf8');
  const result = catalog.accept(text, options({ now }));
  assert.equal(result.sequence, Math.floor(now / 60000));
  assert.equal(result.issued, '2026-12-31');
  assert.equal(result.expires, '2027-02-04');
  assert.equal(Date.parse(result.expires) - Date.parse(result.issued), 35 * DAY);
  assert.equal(result.format, source.format);
  assert.equal(result.minClient, source.minClient);
  assert.deepEqual(result.provisional, source.provisional);
  assert.deepEqual(Object.keys(result), ['format', 'sequence', 'issued', 'expires', 'minClient', 'provisional']);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'data', 'provisional.json'), 'utf8')), source, 'the source stays unchanged');
  assert.match(logs.join('\n'), new RegExp('sequence ' + result.sequence + ', 1 entries, expires 2027-02-04'));
  for (const line of pem.trim().split('\n')) assert.ok(!(text + logs.join('\n')).includes(line), 'no part of the PEM in output');

  // With no optional minClient or entries, publication still works across a UTC day boundary.
  lib.writeJson(path.join(root, 'data', 'provisional.json'), { format: 1, sequence: 0, provisional: {} });
  assert.equal(tool.main(['publish', out], { root, now: now + 1, publicKey: PUB, env: { CATALOG_SIGNING_KEY: pem }, log: () => {} }), 0);
  const next = catalog.accept(fs.readFileSync(out, 'utf8'), options({ now: now + 1 }));
  assert.equal(next.issued, '2027-01-01');
  assert.equal(next.expires, '2027-02-05');
  assert.equal(next.sequence, result.sequence + 1);
  assert.equal(Object.hasOwn(next, 'minClient'), false);
});

test('publish refuses missing, malformed, non-Ed25519 and mismatched keys without writing or leaking them', t => {
  const root = path.join(temporary, 'root');
  lib.writeJson(path.join(root, 'data', 'provisional.json'), payload({ sequence: 0 }));
  const out = path.join(temporary, 'output', 'catalog.json');
  const logs = [];
  t.mock.method(console, 'error', line => logs.push(line));
  const pem = KEYS.privateKey.export({ type: 'pkcs8', format: 'pem' });
  const wrong = OTHER.privateKey.export({ type: 'pkcs8', format: 'pem' });
  const ec = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  const cases = [
    [{}, PUB, /CATALOG_SIGNING_KEY is required/],
    [{ CATALOG_SIGNING_KEY: '' }, PUB, /CATALOG_SIGNING_KEY is required/],
    [{ CATALOG_SIGNING_KEY: 'malformed-secret-material' }, PUB, /Ed25519 PEM private key/],
    [{ CATALOG_SIGNING_KEY: ec }, PUB, /Ed25519 PEM private key/],
    [{ CATALOG_SIGNING_KEY: wrong }, PUB, /the signing key does not match PUBLIC_KEY/],
    [{ CATALOG_SIGNING_KEY: pem }, null, /the signing key does not match PUBLIC_KEY/],
    [{ CATALOG_SIGNING_KEY: pem }, undefined, /the signing key does not match PUBLIC_KEY/],
  ];
  for (const [env, publicKey, expected] of cases) {
    assert.equal(tool.main(['publish', out], { root, now: NOW, publicKey, env, log: line => logs.push(line) }), 1);
    assert.match(logs.at(-1), expected);
    assert.equal(fs.existsSync(path.dirname(out)), false, 'no output directory before verification');
  }
  const output = logs.join('\n');
  for (const secret of [pem, wrong, ec, 'malformed-secret-material']) {
    for (const line of secret.trim().split('\n')) assert.ok(!output.includes(line), 'no secret in diagnostics');
  }
  fs.mkdirSync(path.dirname(out));
  fs.writeFileSync(out, 'existing output');
  assert.equal(tool.main(['publish', out], { root, now: NOW, publicKey: PUB, env: { CATALOG_SIGNING_KEY: wrong } }), 1);
  assert.equal(fs.readFileSync(out, 'utf8'), 'existing output', 'a mismatch never overwrites a file');
});

test('publish rejects a file sequence at or above the computed minute and invalid payloads', t => {
  const root = path.join(temporary, 'root');
  const source = path.join(root, 'data', 'provisional.json');
  const out = path.join(temporary, 'catalog.json');
  const logs = [];
  t.mock.method(console, 'error', line => logs.push(line));
  const settings = { root, now: NOW, publicKey: PUB, env: { CATALOG_SIGNING_KEY: KEYS.privateKey.export({ type: 'pkcs8', format: 'pem' }) } };
  for (const sequence of [Math.floor(NOW / 60000), Math.floor(NOW / 60000) + 1]) {
    lib.writeJson(source, payload({ sequence }));
    assert.equal(tool.main(['publish', out], settings), 1);
    assert.match(logs.at(-1), /greater than the file sequence/);
  }
  for (const invalid of [payload({ format: 2 }), payload({ sequence: -1 }), payload({ provisional: { bad: { ...ENTRY, scores: { ...SCORES, review: 10 } } } })]) {
    lib.writeJson(source, invalid);
    assert.equal(tool.main(['publish', out], settings), 1);
  }
  fs.writeFileSync(source, '{"format":1,"format":1}');
  assert.equal(tool.main(['publish', out], settings), 1);
  assert.match(logs.at(-1), /duplicate key/);
  assert.equal(fs.existsSync(out), false);
  assert.equal(tool.main(['publish'], settings), 2);
  assert.match(logs.at(-1), /publish <out file>/);
  assert.equal(tool.main(['publish', out, 'extra'], settings), 2);
  fs.unlinkSync(source);
  assert.equal(tool.main(['publish', out], settings), 1);
  assert.match(logs.at(-1), /ENOENT/);
  lib.writeJson(source, payload({ sequence: 0 }));
  const blocker = path.join(temporary, 'not-a-folder');
  fs.writeFileSync(blocker, 'keep');
  assert.equal(tool.main(['publish', path.join(blocker, 'catalog.json')], settings), 1);
  assert.match(logs.at(-1), /EEXIST|ENOTDIR/);
  assert.equal(fs.readFileSync(blocker, 'utf8'), 'keep');
});

test('publish signs ratings in its own domain and refreshes the previous ratings for fewer than 60 days', () => {
  const root = path.join(temporary, 'root');
  lib.writeJson(path.join(root, 'data', 'provisional.json'), payload({ sequence: 0 }));
  const catalogOut = path.join(temporary, 'catalog.json');
  const ratingsOut = path.join(temporary, 'ratings.json');
  const oldOut = path.join(temporary, 'previous-ratings.json');
  const file = path.join(temporary, 'ratings-payload.json');
  const rating = {
    format: 1, sequence: 1, issued: '2026-01-01', expires: '2026-02-05',
    models: { example: { names: ['example'], scores: SCORES,
      confidence: Object.fromEntries(Object.keys(SCORES).map(key => [key, 'medium'])), price: { input: 1, output: 2 }, cost: 3 } },
    routes: {}
  };
  lib.writeJson(file, rating);
  const settings = { root, now: NOW, publicKey: PUB, log: () => {},
    env: { CATALOG_SIGNING_KEY: KEYS.privateKey.export({ type: 'pkcs8', format: 'pem' }) } };
  assert.equal(tool.main(['publish', catalogOut], settings), 0);
  const catalogBytes = fs.readFileSync(catalogOut, 'utf8');
  assert.equal(tool.main(['publish', catalogOut, '--ratings', file, '--ratings-out', oldOut], settings), 0);
  assert.equal(fs.readFileSync(catalogOut, 'utf8'), catalogBytes);
  const old = JSON.parse(fs.readFileSync(oldOut, 'utf8'));
  const opened = tool.openRatings(old, PUB);
  assert.deepEqual(opened.models, rating.models);
  assert.equal(opened.issued, '2026-12-20');
  assert.equal(opened.expires, '2027-01-24');
  assert.equal(opened.sequence, Math.floor(NOW / 60000));
  assert.match(reason(JSON.stringify(old)), /signature/);
  assert.throws(() => tool.openRatings(JSON.parse(catalogBytes), PUB), /Invalid ratings signature/);
  const fallback = ['publish', catalogOut, '--keep-ratings', oldOut, '--ratings-since', opened.issued, '--ratings-out', ratingsOut];
  assert.equal(tool.main(fallback, { ...settings, now: NOW + 59 * DAY }), 0);
  const refreshed = tool.openRatings(JSON.parse(fs.readFileSync(ratingsOut, 'utf8')), PUB);
  assert.deepEqual(refreshed.models, opened.models);
  assert.equal(refreshed.sequence, Math.floor((NOW + 59 * DAY) / 60000));
  assert.equal(Date.parse(refreshed.expires) - Date.parse(refreshed.issued), 35 * DAY);
  assert.equal(tool.main(fallback, { ...settings, now: NOW + 60 * DAY }), 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(ratingsOut, 'utf8')), old);
});

test('owner tool: keygen refuses the repo, build, sign and verify round-trip', () => {
  const repo = path.join(__dirname, '..');
  const logs = [];
  const log = line => logs.push(line);
  const inRepo = path.join(repo, 'test-key-should-not-exist.pem');
  assert.equal(tool.main(['keygen', inRepo], { log }), 1);
  assert.equal(fs.existsSync(inRepo), false);
  const root = path.join(temporary, 'root'), keys = path.join(temporary, 'keys');
  fs.mkdirSync(path.join(root, 'data'), { recursive: true });
  fs.mkdirSync(keys);
  assert.equal(tool.main(['keygen', path.join(root, 'key.pem')], { root, log }), 1, 'not inside the root either');
  const key = path.join(keys, 'key.pem');
  assert.equal(tool.main(['keygen', key], { root, log }), 0);
  const publicKey = /^const PUBLIC_KEY = '([A-Za-z0-9+/=]+)';$/.exec(logs.at(-1))?.[1];
  assert.ok(publicKey);
  assert.equal(tool.main(['keygen', key], { root, log }), 1, 'never overwrites a key');
  fs.writeFileSync(path.join(root, 'data', 'provisional.json'), JSON.stringify(payload({ sequence: 0 })));
  assert.equal(tool.main(['build'], { root, log, now: NOW }), 1, 'a download needs sequence above zero');
  const text = JSON.stringify(payload({ sequence: 3 }), null, 2) + '\n';
  fs.writeFileSync(path.join(root, 'data', 'provisional.json'), text);
  assert.equal(tool.main(['build'], { root, log, now: NOW }), 0);
  assert.equal(fs.readFileSync(path.join(root, 'dist', 'payload.json'), 'utf8'), text, 'the exact bytes');
  assert.equal(tool.main(['sign', key], { root, log, now: NOW }), 0);
  assert.equal(tool.main(['verify'], { root, log, now: NOW, publicKey }), 0);
  assert.equal(catalog.accept(fs.readFileSync(path.join(root, 'dist', 'catalog.json'), 'latin1'), options({ publicKey })).sequence, 3);
  assert.equal(tool.main(['verify'], { root, log, now: NOW, publicKey: PUB }), 1, 'another key fails');
  assert.equal(tool.main(['verify'], { root, log, now: NOW, publicKey: null }), 1, 'no pinned key');
});
});
