'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const lib = require('../scripts/lib');
const listed = require('../scripts/listed-models');

const NOW = Date.parse('2026-12-30T12:00:00Z');
const each = value => Object.fromEntries(lib.CATEGORIES.map(category => [category, value]));
const rating = (names, cost, price) => ({ names, scores: each(8), confidence: each('medium'), cost, price });
const payload = { format: 1, sequence: 1, routes: {}, models: {
  'gemini-9-neon': rating(['gemini-9-neon'], 3, { input: 3, output: 15 }), 'claude-opus-9': rating(['claude-opus-9'], 10, { input: 4, output: 20 }),
  'glm-9': rating(['glm-9'], 1, { input: 1, output: 2 }) } };
const providers = lib.BUILTIN_PROVIDERS.providers;
const run = (pool, listing, change = {}, registry = {}) => listed.entries(registry, { now: NOW, payload,
  providers: { ...providers, [pool]: { ...providers[pool], enabled: true, ...change } }, plans: { providers: { [pool]: { listedAt: NOW - 3600000, ...listing } } } });

test('Antigravity: slugs with an effort become one model with those levels', () => {
  const added = run('antigravity', { newIds: ['gemini-9-neon-high', 'gemini-9-neon-low', 'gemini-9-neon-xhigh', 'gemini-9-neon', 'something-else-high'] });
  assert.deepEqual(Object.keys(added), ['antigravity-gemini-9-neon']);
  const model = added['antigravity-gemini-9-neon'];
  assert.deepEqual([model.cliModel, model.efforts, model.cost, model.scores.review, model.confidence.review], ['gemini-9-neon', ['low', 'high', 'xhigh'], 3, 8, 'medium']);
  assert.ok(lib.cliArgsForModel(providers.antigravity.cli, model.cliModel, 'high', model.efforts).includes('gemini-9-neon-high'));
});

test('Devin: one fixed slug, and only a paid plan adds models', () => {
  const ids = { newIds: ['claude-opus-9-high', 'claude-opus-9-medium', 'claude-opus-9-fast'] };
  const model = run('devin', { ...ids, plan: 'paid' })['devin-claude-opus-9'];
  assert.deepEqual([model.cliModel, model.efforts], ['claude-opus-9-medium', []]);
  assert.ok(lib.cliArgsForModel(providers.devin.cli, model.cliModel, null, []).includes('claude-opus-9-medium'));
  assert.deepEqual(run('devin', { ...ids, plan: 'free' }), {});
});

test('Kiro: the credit rate sets the cost', () => {
  const cost = rates => run('kiro', { newIds: ['claude-opus-9'], plan: 'paid', rates })['kiro-claude-opus-9'].cost;
  assert.equal(cost({ 'claude-opus-9': 2 }), 10, 'the rate of Opus 5.5 at the price of Opus 5.5');
  assert.equal(cost({ 'claude-opus-9': 4 }), 20);
  assert.equal(cost(undefined), 10);
});

test('Kilo: a free variant takes the scores of its model and costs nothing', () => {
  const added = run('kilo-free', { newIds: ['z-ai/glm-9:free'] });
  const [model] = Object.values(added);
  assert.deepEqual([model.cliModel, model.cost], ['z-ai/glm-9:free', 0]);
});

test('nothing joins without a fresh list, a provider that is on, a rating and a free place', () => {
  const ids = { newIds: ['gemini-9-neon-high'] };
  assert.deepEqual(run('antigravity', { ...ids, listedAt: NOW - 9 * 86400000 }), {});
  assert.deepEqual(run('antigravity', { ...ids, listedAt: undefined }), {});
  assert.deepEqual(run('antigravity', ids, { enabled: false }), {});
  assert.deepEqual(run('antigravity', { newIds: ['unrated-high'] }), {});
  assert.deepEqual(run('antigravity', { newIds: [] }), {});
  assert.deepEqual(run('antigravity', ids, {}, { mine: { pool: 'antigravity', cliModel: 'gemini-9-neon' } }), {});
  assert.deepEqual(run('antigravity', ids, {}, { 'antigravity-gemini-9-neon': { pool: 'antigravity' } }), {});
  assert.deepEqual(run('codex', { newIds: ['claude-opus-9'] }), {});
  assert.deepEqual(run('antigravity', ids, { cli: { command: 'agy', args: ['-p', '{prompt}'] } }), {}, 'a command that cannot select a model');
  assert.deepEqual(listed.mergeInto({}, { plans: { providers: { x: { newIds: ['a'] } } } }), {}, 'a failure never breaks the table');
});

test('effort levels come from the list, a free model of a paid plan costs nothing, and -thinking is the same model', () => {
  const copilot = run('copilot', { newIds: ['claude-opus-9'], plan: 'paid', efforts: { 'claude-opus-9': ['low', 'high'] } })['copilot-claude-opus-9'];
  assert.deepEqual([copilot.cliModel, copilot.efforts, copilot.cost], ['claude-opus-9', ['low', 'high'], 10]);
  assert.deepEqual(lib.cliArgsForModel(providers.copilot.cli, copilot.cliModel, 'high', copilot.efforts).slice(-4), ['--model', 'claude-opus-9', '--reasoning-effort', 'high']);
  const junie = run('jetbrains', { newIds: ['claude-opus-9'], plan: 'paid' })['jetbrains-claude-opus-9'];
  assert.deepEqual(junie.efforts, [], 'no named level: no effort argument');
  assert.ok(!lib.cliArgsForModel(providers.jetbrains.cli, junie.cliModel, null, junie.efforts).some(arg => arg.startsWith('--effort')));
  assert.equal(run('devin', { newIds: ['claude-opus-9-medium'], plan: 'paid', rates: { 'claude-opus-9-medium': 0 } })['devin-claude-opus-9'].cost, 0);
  assert.equal(run('antigravity', { newIds: ['claude-opus-9-thinking-high'] })['antigravity-claude-opus-9-thinking'].cliModel, 'claude-opus-9-thinking');
});
