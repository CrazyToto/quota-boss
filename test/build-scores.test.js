'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {
  activeRows, bootstrap, build, categoriesFor, collectUnits, confidenceFor, costFor, effortCostFor, fitFactors,
  main, readInput, traitsFor, transform, weight
} = require('../tools/build-scores');
const { fixture, jsonl, row, today, website } = require('./fixtures/build-scores/fixture');

const repo = path.resolve(__dirname, '..');
const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-10, actual + ' != ' + expected);

function run(t, root, date, ...args) {
  const stdout = [];
  const stderr = [];
  const log = t.mock.method(console, 'log', value => stdout.push(value));
  const error = t.mock.method(console, 'error', value => stderr.push(value));
  try {
    return { status: main(['--root', root, '--today', date, ...args]), stdout: stdout.join('\n'), stderr: stderr.join('\n') };
  } finally {
    log.mock.restore();
    error.mock.restore();
  }
}

function writeFixture(t, input) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'build-scores-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const dir of ['data', 'config']) fs.mkdirSync(path.join(root, dir));
  for (const [file, value] of Object.entries({
    'data/catalog.json': input.catalog, 'data/benchmarks.json': input.benchmarks,
    'config/models.json': input.table, 'data/evidence.jsonl': input.evidenceText, 'data/traits.jsonl': input.traitsText
  })) fs.writeFileSync(path.join(root, file), typeof value === 'string' ? value : JSON.stringify(value));
  return root;
}

test('transform the three benchmark scales and clamp both endpoints', () => {
  const fraction = { scale: 'fraction' };
  const ranged = { scale: 'score', range: [10, 30] };
  close(transform(0.75, fraction), Math.log(3));
  close(transform(0, fraction), -Math.log(199));
  close(transform(1, fraction), Math.log(199));
  close(transform(10, ranged), -Math.log(199));
  close(transform(30, ranged), Math.log(199));
  close(transform(20, ranged), 0);
  close(transform(-400, { scale: 'elo' }), -Math.log(10));
});

test('filter corrections and copies, drop sparse units, and select harness, effort, date and id in order', () => {
  const input = fixture();
  const base = row('alpha', 'one', 0.7);
  input.evidenceText += jsonl([
    { ...base, id: 'outside', effort: 'high', harness: 'alternate' },
    { ...base, id: 'low', effort: 'low' },
    { ...base, id: 'old', effort: 'medium', date: '2026-02-28' },
    { ...base, id: 'z-tied', effort: 'medium' },
    { ...base, id: 'a-tied', effort: 'medium', replaces: base.id },
    { ...base, id: 'copy', effort: 'high', sameAs: 'a-tied' },
    row('beta', 'three', 0.7), row('gamma', 'three', 0.7)
  ]);
  const { units, dropped } = collectUnits(input, today);
  assert.ok(!activeRows(input.evidenceText).some(entry => entry.id === base.id));
  assert.equal(units.length, 2);
  assert.equal(units[0].observations[0].id, 'a-tied');
  assert.equal(dropped[0].unit, 'three/2/site');
  assert.match(dropped[0].reason, /2\)/);
  input.evidenceText += jsonl([{ ...base, id: 'better', effort: 'high' }]);
  assert.equal(collectUnits(input, today).units[0].observations[0].id, 'better');
});

test('weights combine age, runner, harness and version', () => {
  const { benchmarks } = fixture();
  const old = row('alpha', 'one', 0.5, { version: '1', date: '2025-09-02' });
  const w = (entry, own) => weight(entry, benchmarks.benchmarks.one, benchmarks.policy, today, own);
  close(w(old, true), 0.25);
  close(w(old, false), 0.125);
  close(w({ ...old, version: '2', runner: 'vendor' }, true), 0.125);
});

test('ALS recovers the order of synthetic ability and normalizes to population SD one', () => {
  const input = fixture();
  const { units } = collectUnits(input, today);
  const { theta } = fitFactors(units, input.benchmarks.policy);
  const values = ['alpha', 'beta', 'gamma'].map(id => theta.get(id));
  assert.ok(values[0] > values[1] && values[1] > values[2]);
  close(values.reduce((a, b) => a + b) / 3, 0);
  close(values.reduce((total, x) => total + x * x, 0) / 3, 1);
});

test('category cap scales effective weights before shrinkage, zero weight falls back to theta', () => {
  const input = fixture();
  input.benchmarks.benchmarks.one.group = 'shared';
  input.benchmarks.benchmarks.two.group = 'shared';
  const { units } = collectUnits(input, today);
  const factors = { theta: new Map([['alpha', 0.2]]), fits: units.map(() => ({ a: 0, b: 1 })) };
  const cells = categoriesFor(units, factors, input.benchmarks, input.table.categories).get('alpha');
  const residual = units.reduce((sum, unit) => sum + unit.observations[0].y - 0.2, 0);
  close(cells.implementation.ability, 0.2 + 0.375 * residual / 3.75);
  assert.equal(cells.implementation.independent, 2);
  assert.deepEqual(cells.implementation.evidence, ['one/alpha', 'two/alpha']);
  close(cells.research.ability, 0.2);
  assert.deepEqual(cells.research.evidence, []);
});

test('traits apply bounded specialty points, ignore expired or replaced rows, and list other levels', () => {
  const input = fixture();
  const trait = {
    model: 'alpha', trait: 'frontend', direction: '+', level: 'specialty', checked: '2026-02-22', expires: today,
    sources: [{ url: website, date: '2026-02-21' }, { url: 'https://other.example/result', date: '2026-02-21' }]
  };
  const rows = [
    { ...trait, id: 'replaced', direction: '-' }, { ...trait, id: 'first', replaces: 'replaced' },
    { ...trait, id: 'second' }, { ...trait, id: 'expired', expires: '2026-02-28', direction: '-' },
    { ...trait, id: 'anecdote', level: 'anecdote', direction: '-' }, { ...trait, id: 'verified', level: 'verified' }
  ];
  input.benchmarks.policy.scoreMap.slope = 0;
  input.traitsText = jsonl(rows);
  const result = build(input, { today });
  assert.deepEqual(result.models.alpha.traits, {
    applied: { implementation: 0.5 }, listed: ['anecdote', 'verified']
  });
  assert.equal(result.models.alpha.scores.implementation, 5.5);
  assert.equal(result.models.beta.scores.implementation, 5);
  assert.deepEqual(traitsFor([{ ...trait, direction: '-' }], input.benchmarks).applied, { implementation: -0.3 });
  input.benchmarks.policy.scoreMap.slope = 20;
  const clamped = build(input, { today });
  assert.equal(clamped.models.alpha.scores.implementation, 10);
  assert.equal(clamped.models.gamma.scores.implementation, 0);
});

test('bootstrap is seeded, checks independence, and handles a model absent from all draws', () => {
  const input = fixture();
  input.catalog.models.delta = { vendor: 'vendor', routes: { delta: 'cli' } };
  input.catalog.models.epsilon = { vendor: 'vendor', routes: { epsilon: 'cli' } };
  input.table.models.delta = input.table.models.gamma;
  input.table.models.epsilon = input.table.models.gamma;
  input.evidenceText += jsonl([row('delta', 'one', 0.4), row('epsilon', 'two', 0.25, { runner: 'vendor' })]);
  const { units } = collectUnits(input, today);
  const policy = input.benchmarks.policy;
  const draw = () => bootstrap(units, input.benchmarks, input.table.categories);
  assert.deepEqual(draw(), draw());
  // One draw with seed 5 selects the second family twice, omitting delta's only unit.
  policy.bootstrap.samples = 1;
  policy.bootstrap.seed = 5;
  assert.equal(draw().has('delta'), false);
  const { models } = build(input, { today });
  assert.equal(models.delta.confidence.implementation, 'low');
  assert.equal(models.epsilon.confidence.implementation, 'low');
  assert.deepEqual(confidenceFor([0, 0], 2, true, policy.confidence), { spread: 0, level: 'high' });
  assert.deepEqual(confidenceFor([0, 0], 1, true, policy.confidence), { spread: 0, level: 'medium' });
  assert.deepEqual(confidenceFor([0, 3], 3, true, policy.confidence), { spread: 1.5, level: 'low' });
});

test('cost pairs use explicit matching effort, harness-based price selection, median and plan factor', () => {
  const input = fixture();
  const price = (unit, model, effort, costPerTask, suffix = '', extra = {}) => row(model, unit, 0.5, {
    id: [unit, model, effort ?? 'unspecified'].join('/') + suffix, effort, costPerTask, ...extra
  });
  input.evidenceText += jsonl([
    price('one', 'alpha', 'high', 10), price('one', 'beta', 'high', 2),
    price('one', 'alpha', 'medium', 5), price('one', 'beta', 'medium', 1),
    price('one', 'alpha', 'high', 100, '-foreign', { harness: 'alternate' }),
    price('one', 'alpha', 'high', 200, '-old', { date: '2026-02-28' }),
    price('one', 'alpha', 'high', 300, '-tie'),
    price('one', 'beta', 'low', 1),
    price('two', 'alpha', 'high', 20), price('two', 'beta', 'high', 12),
    price('two', 'alpha', 'medium', 5), price('two', 'beta', 'medium', 4),
    price('three', 'alpha', undefined, 1),
    price('three', 'beta', undefined, 20), row('gamma', 'three', 0.5)
  ]);
  const { units, rank } = collectUnits(input, today);
  assert.deepEqual(costFor(units, input, 'beta', 'beta', rank), { value: 8, ratio: 0.4, pairs: 2, min: 0.2, max: 0.6 });
  assert.equal(costFor(units, input, 'alpha', 'alpha', rank), null);
  assert.equal(costFor(units, input, 'gamma', 'gamma', rank), null);
  assert.deepEqual(effortCostFor(units, 'beta'), { high: 2.5 });
  assert.equal(effortCostFor(units, 'gamma'), null);
  input.benchmarks.policy.costReference.minPairs = 3;
  assert.equal(costFor(units, input, 'beta', 'beta', rank), null);
});

test('CLI fits without scoreMap and refuses builds with invalid input', t => {
  const input = fixture();
  delete input.benchmarks.policy.scoreMap;
  const root = writeFixture(t, input);
  const fit = run(t, root, today, '--fit-map');
  assert.equal(fit.status, 0, fit.stderr);
  const { center, slope, n, rmse } = JSON.parse(fit.stdout);
  assert.equal(n, 3);
  assert.ok(Number.isFinite(center) && slope > 0 && rmse < 0.1);
  const missing = run(t, root, today);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /run --fit-map/);
  fs.appendFileSync(path.join(root, 'data/evidence.jsonl'), 'bad\nnull\n');
  const invalid = run(t, root, today, '--fit-map');
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /data\/evidence.jsonl:7: invalid JSON/);
  assert.match(invalid.stderr, /data\/evidence.jsonl:8: expected an object/);
  assert.equal(fs.existsSync(path.join(root, 'data/scores.generated.json')), false);
  assert.equal(run(t, root, '2026-02-29').status, 1);
});

test('fixed inputs produce identical bytes and a report sorted by pool and route', t => {
  const root = writeFixture(t, fixture());
  const first = path.join(root, 'first.json');
  const second = path.join(root, 'second.json');
  const result = run(t, root, today, '--out', first, '--report');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\| other \| gamma \|[\s\S]*\| primary \| alpha \|[\s\S]*\| primary \| beta \|/);
  for (const heading of ['Changes of 1 point or more', 'Dropped units', 'Score map']) assert.ok(result.stdout.includes('## ' + heading));
  assert.equal(run(t, root, today, '--out', second).status, 0);
  assert.deepEqual(fs.readFileSync(first), fs.readFileSync(second));
  const text = fs.readFileSync(first, 'utf8');
  assert.ok(text.endsWith('\n'));
  const output = JSON.parse(text);
  assert.deepEqual(Object.keys(output), Object.keys(output).sort());
  assert.deepEqual(output.unscored, ['auto']);
  assert.deepEqual(output.inputs, { evidence: 6, units: 2, sha256: readInput(root).sha256 });
});

test('real-data build scores every catalog route and reproduces the checked-in artifact', t => {
  const root = writeFixture(t, fixture());
  const out = path.join(root, 'real.json');
  const result = run(t, repo, '2026-12-19', '--out', out);
  assert.equal(result.status, 0, result.stderr);
  const { input } = readInput(repo);
  const bytes = fs.readFileSync(out);
  const built = JSON.parse(bytes);
  for (const [id, model] of Object.entries(input.catalog.models)) {
    for (const route of Object.keys(model.routes)) {
      assert.equal(built.models[route].catalog, id);
      assert.deepEqual(Object.keys(built.models[route].scores), [...input.table.categories].sort());
      for (const value of Object.values(built.models[route].scores)) assert.ok(value >= 0 && value <= 10);
    }
  }
  assert.deepEqual(bytes, fs.readFileSync(path.join(repo, 'data/scores.generated.json')));
});
