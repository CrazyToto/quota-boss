'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { check, format, command } = require('../scripts/models-watch');
const { validate } = require('../tools/evidence');
const catalog = require('../data/catalog.json');
const benchmarks = require('../data/benchmarks.json');
const table = require('../config/models.json');

const fixture = file => path.join(__dirname, 'fixtures', 'models-watch', file);
const dev = require('./fixtures/models-watch/models-dev.json');
const aa = require('./fixtures/models-watch/aa.json');
const today = '2026-12-20';
const inputs = [fixture('models-dev.json'), fixture('openrouter.json'), '--today', today];

test('finds recent catalog gaps, family upgrades and missing models.dev aliases', () => {
  const models = {
    'gpt-6.2-sol': { vendor: 'openai', aliases: { vals: ['Covered Display'], 'models.dev': ['openai/existing-slug'] } },
    'gpt-6.1-sol': { vendor: 'openai', aliases: { 'models.dev': ['missing-slug'] } }
  };
  const result = check({ dev, models, routing: {}, today });
  assert.equal(result.recent.length, 3);
  assert.ok(result.recent.some(row => row.name === 'openai/fresh-model'));
  assert.deepEqual(result.newer, [{ name: 'openai/gpt-6.4-sol', previous: 'gpt-6.2-sol' }]);
  assert.deepEqual(result.retired, [{ id: 'gpt-6.1-sol', alias: 'missing-slug' }]);
  const report = format(result);
  assert.match(report, /^Models watch: 5 findings\n/);
  assert.doesNotMatch(report, /[^\x20-\x7e\n]|[\x60$]/);
  assert.match(report, /openai\/bad\?+/);
});

test('compares AA against newest evidence and skips unmeasured and out-of-range values', () => {
  const evidence = [
    { model: 'gpt-6.2-sol', benchmark: 'aa-intelligence-index', version: '5.1', date: '2026-12-19', value: 42 },
    { model: 'gpt-6.2-sol', benchmark: 'aa-intelligence-index', version: '5.1', date: '2026-12-18', value: 41 }
  ];
  const models = { 'gpt-6.2-sol': catalog.models['gpt-6.2-sol'] };
  assert.deepEqual(check({ dev: {}, aa, models, evidence, today }).aa, []);
  evidence[0].value = 40;
  assert.equal(check({ dev: {}, aa, models, evidence, today }).aa[0].value, 42);
  assert.deepEqual(check({ dev: {}, aa: { ...aa, intelligence_index_version: 99 }, models, evidence, today }).aa, []);
});

test('CLI emits valid evidence only with --aa', () => {
  const without = command(inputs), withAA = command([...inputs, '--aa', fixture('aa.json')]);
  assert.equal(without.code, 0);
  assert.equal(withAA.code, 0);
  assert.doesNotMatch(without.text, /AA candidate/);
  assert.match(withAA.text, /AA candidate/);
  const rows = withAA.text.split(/\r?\n/).filter(line => line.startsWith('{'));
  assert.deepEqual(rows.map(line => JSON.parse(line).model), ['gpt-6.2-sol']);
  assert.equal(JSON.parse(rows[0]).checked, today);
  const read = file => fs.readFileSync(path.join(__dirname, '../data', file), 'utf8');
  const evidenceText = read('evidence.jsonl').trimEnd() + '\n' + rows.join('\n') + '\n';
  assert.deepEqual(validate({ catalog, benchmarks, table, evidenceText, traitsText: read('traits.jsonl') }, { today: require('../data/scores.generated.json').today }).errors, []);
});

test('CLI rejects unreadable or invalid lists and invalid dates', () => {
  assert.equal(command([fixture('missing.json'), inputs[1]]).code, 2);
  assert.equal(command([inputs[1], inputs[0]]).code, 2);
  assert.equal(command([...inputs, '--aa', inputs[1]]).code, 2);
  assert.equal(command([inputs[0], inputs[1], '--today', '2026-02-30']).code, 2);
});

test('empty watch has zero findings', () => {
  assert.match(format(check({ dev: {}, models: {}, routing: {}, today })), /^Models watch: 0 findings\n/);
});

test('caps long names and finds newer models from the routing table', () => {
  const id = 'x'.repeat(300);
  const listed = { release_date: today };
  const result = check({
    dev: { openai: { models: { [id]: listed, 'gpt-6.10-sol': listed } } },
    models: { 'gpt-5.0-astra': { vendor: 'openai' } },
    routing: { 'gpt-6.9-sol': {} },
    today
  });
  assert.deepEqual(result.newer, [{ name: 'openai/gpt-6.10-sol', previous: 'gpt-6.9-sol' }]);
  assert.match(format(result), /\nopenai\/x{113}  2026-12-20\n/);
});
