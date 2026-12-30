'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {
  activeRows, bootstrap, build, categoriesFor, collectUnits, confidenceFor, costFor, curveAt, effortCostFor, fitFactors,
  fitScoreMap, main, readInput, report, traitsFor, transform, weight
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
    'config/models.json': input.table, 'data/evidence.jsonl': input.evidenceText, 'data/traits.jsonl': input.traitsText,
    'data/hand-scores.json': input.handScores, 'config/thresholds.json': input.thresholds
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

test('a weak model with one result stays weak, however close together the scores of that board lie', () => {
  const { policy } = fixture().benchmarks;
  const unit = (scale, rows) => ({ observations: rows.map(([model, y]) => ({ model, y: y * scale, w: 0.5, independent: true })) });
  const wide = [['alpha', 1], ['beta', 0], ['gamma', -1]];
  const ability = scale => fitFactors([unit(1, wide), unit(scale, [...wide, ['weak', -2]])], policy).theta.get('weak');
  for (const scale of [1, 0.5]) assert.ok(ability(scale) < -1.5, scale + ': ' + ability(scale));
});

test('a result of exactly 0% or 100% stays out of the build, so it moves no other model', () => {
  const picked = value => {
    const input = fixture();
    const base = row('alpha', 'one', 0.7);
    input.evidenceText += jsonl([{ ...base, id: 'edge', effort: 'high', value }]);
    return collectUnits(input, today).units[0].observations.map(entry => entry.id);
  };
  assert.ok(picked(0.5).includes('edge'), 'a normal value counts');
  assert.ok(!picked(0).includes('edge')); assert.ok(!picked(1).includes('edge'));
  assert.equal(picked(0).length, picked(0.5).length, 'the older result still counts');
  const shipped = collectUnits(readInput(repo).input, require('../data/scores.generated.json').today);
  assert.ok(!shipped.units.some(unit => unit.observations.some(entry => entry.model === 'qwen3-coder-next')));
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
  input.benchmarks.policy.scoreMap.default.slope = 0;
  input.traitsText = jsonl(rows);
  const result = build(input, { today });
  assert.deepEqual(result.models.alpha.traits, {
    applied: { implementation: 0.5 }, listed: ['anecdote', 'verified']
  });
  assert.equal(result.models.alpha.scores.implementation, 5.5);
  assert.equal(result.models.beta.scores.implementation, 5);
  assert.deepEqual(traitsFor([{ ...trait, direction: '-' }], input.benchmarks).applied, { implementation: -0.3 });
  input.benchmarks.policy.scoreMap.default.slope = 20;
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
  assert.deepEqual(confidenceFor([0, 0], 2, 2, policy.confidence, 4), { spread: 0, level: 'high' });
  assert.deepEqual(confidenceFor([0, 0], 2, 2, policy.confidence, 5), { spread: 0, level: 'low' });
  assert.deepEqual(confidenceFor([0, 0], 1, 1, policy.confidence, 2), { spread: 0, level: 'medium' });
  assert.deepEqual(confidenceFor([0, 3], 3, 3, policy.confidence, 2), { spread: 1.5, level: 'low' });
  // One benchmark cannot disagree with itself: minBenchmarks asks for a second one.
  const strict = { ...policy.confidence, medium: { maxSd: 1, minBenchmarks: 2 } };
  assert.equal(confidenceFor([0, 0], 1, 1, strict, 2).level, 'low');
  assert.equal(confidenceFor([0, 0], 2, 2, strict, 2).level, 'high');
  assert.equal(confidenceFor([0, 0], 1, 0, policy.confidence, 2).level, 'low');
});

test('bootstrap skips degenerate draws and uses the category slope for usable draws', () => {
  const input = fixture();
  const { policy } = input.benchmarks;
  const { units } = collectUnits(input, today);
  for (const entry of units[1].observations) entry.y = 0;
  policy.bootstrap.seed = 5;
  policy.bootstrap.samples = 1;
  const draw = () => bootstrap(units, input.benchmarks, input.table.categories);
  assert.equal(draw().size, 0);
  policy.bootstrap.samples = 10;
  const baseline = draw();
  const scores = baseline.get('alpha').implementation;
  assert.ok(scores.length > 0 && scores.length < policy.bootstrap.samples);
  policy.scoreMap.categories.implementation = { center: 5, slope: 4, n: 5, rmse: 0 };
  assert.deepEqual(draw().get('alpha').implementation, scores.map(score => score * 2));
  policy.referenceModels.models = ['alpha'];
  assert.equal(draw().size, 0);
});

test('low confidence preserves route-specific hand scores and still outputs computed scores', () => {
  const input = fixture();
  input.evidenceText = input.evidenceText.replaceAll('"runner":"independent"', '"runner":"vendor"');
  input.catalog.models.alpha.routes.second = 'cli';
  input.catalog.models.alpha.routes.third = 'cli';
  input.table.models.second = { ...input.table.models.alpha, scores: { implementation: 7 } };
  input.table.models.third = { ...input.table.models.alpha, scores: { implementation: 7 } };
  input.handScores.routes.second = { implementation: 2 };
  // The table may hold adopted built scores; only the frozen hand baseline is kept.
  input.table.models.alpha.scores.implementation = 3;
  const output = build(input, { today });
  const { alpha, second, third } = output.models;
  assert.equal(alpha.confidence.implementation, 'low');
  assert.equal(alpha.scores.implementation, 10);
  assert.equal(second.scores.implementation, 2);
  assert.equal(second.scores.research, second.computed.research);
  assert.equal(third.scores.implementation, third.computed.implementation);
  assert.deepEqual(second.computed, alpha.computed);
  assert.notEqual(alpha.computed.implementation, alpha.scores.implementation);
  assert.equal(alpha.provisional, true);
  assert.equal(second.provisional, true);
  assert.equal(Object.hasOwn(third, 'provisional'), false);
  assert.deepEqual([alpha.kept.includes('implementation'), third.kept], [true, []]);
  // From handBelow independent benchmarks on, results that disagree beat the old guess; the cell stays marked low.
  input.evidenceText = input.evidenceText.replaceAll('"runner":"vendor"', '"runner":"independent"');
  Object.assign(input.benchmarks.policy.confidence, { high: { maxSd: 0, minIndependent: 2 }, medium: { maxSd: 0, handBelow: 3 } });
  assert.equal(build(input, { today }).models.alpha.scores.implementation, 10);
  input.benchmarks.policy.confidence.medium.handBelow = 2;
  const measured = build(input, { today }).models.alpha;
  assert.deepEqual([measured.confidence.implementation, measured.scores.implementation], ['low', measured.computed.implementation]);
  assert.equal(Object.hasOwn(measured, 'provisional'), false);
  assert.match(report(output, input.table, input.handScores), /3 -> 10 \(kept\)/);
  input.handScores.routes.ghost = {};
  assert.throws(() => build(input, { today }), /hand-scores\.json names routes missing from config\/models\.json: ghost/);
  delete input.handScores.routes;
  assert.throws(() => build(input, { today }), /hand-scores\.json has no routes/);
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
    price('two', 'beta', 'medium', 4),
    price('three', 'alpha', 'minimal', 1), price('three', 'beta', 'minimal', 20), row('gamma', 'three', 0.5)
  ]);
  const { units, rank } = collectUnits(input, today);
  const none = new Map();
  // Unit one pairs at medium although high ranks first; unit two only shares high, whose curves are equal by default.
  // Unit three has no effort the router has a curve for.
  assert.deepEqual(costFor(units, input, 'beta', 'beta', rank, none), { value: 8, ratio: 0.4, pairs: 2, min: 0.2, max: 0.6 });
  assert.equal(costFor(units, input, 'alpha', 'alpha', rank, none), null);
  assert.equal(costFor(units, input, 'gamma', 'gamma', rank, none), null);
  assert.deepEqual(effortCostFor(units, 'beta'), { high: 2.5 });
  assert.equal(effortCostFor(units, 'gamma'), null);
  // A high-effort price ratio goes back to medium: beta's measured high curve 2.5 against alpha's default 1.25.
  const measured = new Map([['beta', effortCostFor(units, 'beta')]]);
  assert.deepEqual(costFor(units, input, 'beta', 'beta', rank, measured), { value: 5, ratio: 0.25, pairs: 2, min: 0.2, max: 0.3 });
  // Without a measured curve the router's own curve converts it.
  input.thresholds = { effortCostByModel: { alpha: { high: 2.5 } } };
  assert.equal(costFor(units, input, 'beta', 'beta', rank, none).max, 1.2);
  input.benchmarks.policy.costReference.minPairs = 3;
  assert.equal(costFor(units, input, 'beta', 'beta', rank, none), null);
});

test('cost falls back to board-default prices (no effort named) only when named pairs are too few', () => {
  const input = fixture();
  const price = (unit, model, effort, costPerTask) => row(model, unit, 0.5, {
    id: [unit, model, effort ?? 'unspecified'].join('/'), effort, costPerTask
  });
  input.evidenceText += jsonl([
    // Unit one: both default, ratio 0.2. Unit two: default and medium both shared, medium wins (0.5, not 0.9).
    price('one', 'alpha', undefined, 10), price('one', 'beta', undefined, 2),
    price('two', 'alpha', undefined, 10), price('two', 'beta', undefined, 9),
    price('two', 'alpha', 'medium', 4), price('two', 'beta', 'medium', 2),
    // Unit three: a default price never pairs with a named effort.
    price('three', 'alpha', undefined, 10), price('three', 'beta', 'high', 1)
  ]);
  const { units, rank } = collectUnits(input, today);
  const none = new Map();
  const cost = costFor(units, input, 'beta', 'beta', rank, none);
  assert.equal(cost.pairs, 2);
  assert.equal(cost.min, 0.2);
  assert.equal(cost.max, 0.5);
  // A default price is no effort level: it never becomes an effort curve.
  assert.equal(effortCostFor(units, 'beta'), null);
  // Enough named pairs: default prices stay out, so rated models keep their named-effort price.
  input.benchmarks.policy.costReference.minPairs = 1;
  assert.deepEqual(costFor(units, input, 'beta', 'beta', rank, none), { value: 10, ratio: 0.5, pairs: 1, min: 0.5, max: 0.5 });
  input.benchmarks.policy.costReference.minPairs = 3;
  assert.equal(costFor(units, input, 'beta', 'beta', rank, none), null);
});

test('cost fallback: no second pair from a named benchmark, a zero default baseline is skipped, wide spread keeps the cost', () => {
  const input = fixture();
  const price = (unit, model, effort, costPerTask) => row(model, unit, 0.5, {
    id: [unit, model, effort ?? 'unspecified'].join('/'), effort, costPerTask
  });
  input.evidenceText += jsonl([
    // Unit one gives a named pair (0.5); its default prices (ratio 0.1) must not add a second pair.
    price('one', 'alpha', 'medium', 4), price('one', 'beta', 'medium', 2),
    price('one', 'alpha', undefined, 10), price('one', 'beta', undefined, 1),
    // Unit two: a zero default baseline is no pair and no error.
    price('two', 'alpha', undefined, 0), price('two', 'beta', undefined, 3)
  ]);
  let { units, rank } = collectUnits(input, today);
  const none = new Map();
  assert.equal(costFor(units, input, 'beta', 'beta', rank, none), null);
  // Unit three adds a default pair of 3: 0.5 and 3 disagree by 6x, more than maxFallbackSpread 4.
  input.evidenceText += jsonl([price('three', 'alpha', undefined, 1), price('three', 'beta', undefined, 3), row('gamma', 'three', 0.5)]);
  ({ units, rank } = collectUnits(input, today));
  assert.equal(costFor(units, input, 'beta', 'beta', rank, none), null);
  input.benchmarks.policy.costReference.maxFallbackSpread = 8;
  assert.deepEqual(costFor(units, input, 'beta', 'beta', rank, none), { value: 35, ratio: 1.75, pairs: 2, min: 0.5, max: 3 });
});

test('cost fallback takes the newest declared version, skips other versions of a named benchmark, and works from defaults alone', () => {
  const input = fixture();
  input.benchmarks.benchmarks.three.versions = ['5.9', '5.10'];
  const price = (unit, version, model, effort, costPerTask) => row(model, unit, 0.5, {
    id: [unit, version, model, effort ?? 'unspecified'].join('/'), version, effort, costPerTask
  });
  const three = (version, alpha, beta) => [price('three', version, 'alpha', undefined, alpha), price('three', version, 'beta', undefined, beta),
    row('gamma', 'three', 0.5, { id: 'three/' + version + '/gamma', version })];
  input.evidenceText += jsonl([
    // Defaults only: unit two gives 0.4; benchmark three gives 0.3 at 5.9 and 0.4 at 5.10, and 5.10 is newer.
    price('two', '2', 'alpha', undefined, 10), price('two', '2', 'beta', undefined, 4),
    ...three('5.9', 10, 3), ...three('5.10', 10, 4)
  ]);
  let { units, rank } = collectUnits(input, today);
  const none = new Map();
  assert.deepEqual(costFor(units, input, 'beta', 'beta', rank, none), { value: 8, ratio: 0.4, pairs: 2, min: 0.4, max: 0.4 });
  // A named pair in version 2 of unit one keeps the default price of its version 1 out (ratio 0.1 would widen the spread).
  input.evidenceText += jsonl([
    price('one', '2', 'alpha', 'medium', 4), price('one', '2', 'beta', 'medium', 2),
    price('one', '1', 'alpha', undefined, 10), price('one', '1', 'beta', undefined, 1),
    row('gamma', 'one', 0.5, { id: 'one/1/gamma', version: '1' })
  ]);
  input.benchmarks.policy.costReference.minPairs = 3;
  ({ units, rank } = collectUnits(input, today));
  const cost = costFor(units, input, 'beta', 'beta', rank, none);
  assert.deepEqual([cost.pairs, cost.min, cost.max], [3, 0.4, 0.5]);
});

test('cost fallback: one default per group in a fixed order, unused old versions change nothing, a zero price is no estimate', () => {
  const input = fixture();
  input.benchmarks.benchmarks.two.group = 'shared';
  input.benchmarks.benchmarks.three.group = 'shared';
  const price = (unit, model, costPerTask) => row(model, unit, 0.5, { id: [unit, model].join('/'), costPerTask });
  input.evidenceText += jsonl([
    price('one', 'alpha', 10), price('one', 'beta', 5),
    price('two', 'alpha', 10), price('two', 'beta', 4),
    price('three', 'alpha', 10), price('three', 'beta', 3), row('gamma', 'three', 0.5)
  ]);
  const none = new Map();
  const run = () => { const { units, rank } = collectUnits(input, today); return costFor(units, input, 'beta', 'beta', rank, none); };
  // Group 'shared' gives one default, from benchmark 'three' (0.3, first by id); 'one' gives 0.5.
  const expected = { value: 8, ratio: 0.4, pairs: 2, min: 0.3, max: 0.5 };
  assert.deepEqual(run(), expected);
  input.benchmarks.benchmarks.three.versions = ['0.1', '0.2', '1', '2'];
  assert.deepEqual(run(), expected);
  // A zero default price makes the spread infinite: no estimate, the cost stays as it is.
  const zero = fixture();
  zero.evidenceText += jsonl([price('one', 'alpha', 10), price('one', 'beta', 0), price('two', 'alpha', 10), price('two', 'beta', 4)]);
  const { units, rank } = collectUnits(zero, today);
  assert.equal(costFor(units, zero, 'beta', 'beta', rank, none), null);
});

test('effort curves for cost: medium is one, measured first, router curve with max read as xhigh, none for other levels', () => {
  const input = fixture();
  const curves = new Map([['alpha', { max: 9, high: 2 }]]);
  assert.equal(curveAt(input, curves, 'alpha', 'alpha', 'medium'), 1);
  assert.equal(curveAt(input, curves, 'alpha', 'alpha', 'max'), 9);
  assert.equal(curveAt(input, curves, 'alpha', 'alpha', 'high'), 2);
  assert.equal(curveAt(input, curves, 'alpha', 'alpha', 'low'), 0.85);
  assert.equal(curveAt(input, curves, 'beta', 'beta', 'max'), 1.6);
  input.thresholds = { effortCost: { xhigh: 2 }, effortCostByModel: { beta: { low: 0.5 } } };
  assert.equal(curveAt(input, curves, 'beta', 'beta', 'max'), 2);
  assert.equal(curveAt(input, curves, 'beta', 'beta', 'low'), 0.5);
  assert.equal(curveAt(input, curves, 'beta', 'beta', 'minimal'), null);
  // No measured max: the measured xhigh, which apply-scores adopts, before the router's curve. Unknown levels stay unpaired.
  curves.set('beta', { xhigh: 4, minimal: 2 });
  assert.equal(curveAt(input, curves, 'beta', 'beta', 'max'), 4);
  assert.equal(curveAt(input, curves, 'beta', 'beta', 'minimal'), null);
});

test('CLI fits without scoreMap and refuses builds with invalid input', t => {
  const input = fixture();
  delete input.benchmarks.policy.scoreMap;
  const root = writeFixture(t, input);
  const fit = run(t, root, today, '--fit-map');
  assert.equal(fit.status, 0, fit.stderr);
  const map = JSON.parse(fit.stdout);
  const { center, slope, n, rmse } = map.categories.implementation;
  assert.equal(n, 3);
  assert.ok(Number.isFinite(center) && slope > 0 && rmse < 0.1);
  assert.deepEqual({ center, slope }, map.default);
  assert.deepEqual(map.categories.mechanical, { ...map.default, n: 0, rmse: null });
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

test('fit independent category lines at five cells and use the shared line below five', () => {
  const input = fixture();
  const ids = ['a', 'b', 'c', 'd', 'e'];
  input.benchmarks.policy.referenceModels.models = ids;
  const cells = new Map();
  for (const [index, id] of ids.entries()) {
    input.catalog.models[id] = { routes: { [id]: 'cli' } };
    // Only the frozen hand baseline is fitted, never the table.
    input.table.models[id] = { scores: { implementation: 0, research: 0 } };
    input.handScores.routes[id] = { implementation: index + 4, research: 8 - index };
    cells.set(id, {
      implementation: { ability: index, independent: 2 },
      research: { ability: index, independent: index < 4 ? 2 : 1 }
    });
  }
  const fit = fitScoreMap(cells, input);
  assert.deepEqual(fit.categories.implementation, { center: 4, slope: 1, n: 5, rmse: 0 });
  const { center, slope, n, rmse } = fit.categories.research;
  assert.deepEqual({ center, slope }, fit.default);
  assert.equal(n, 4);
  assert.ok(rmse > 0);
});

test('report shows cost ratios and pair counts and lists changes at the 25 percent threshold', () => {
  const input = fixture();
  const output = build(input, { today });
  output.models.alpha.cost = { value: 7.5, ratio: 0.75, pairs: 2 };
  output.models.beta.cost = { value: 11.24, ratio: 1.124, pairs: 3 };
  const markdown = report(output, input.table);
  assert.match(markdown, /\| Cost \|/);
  assert.match(markdown, /\| 10 -> 7\.5 \(0\.75x, 2 pairs\) \|/);
  assert.match(markdown, /\| 9 -> 11\.24 \(1\.12x, 3 pairs\) \|/);
  const section = markdown.split('## Cost changes of 25% or more\n')[1].split('## Dropped units')[0];
  assert.match(section, /- alpha: 10 -> 7\.5 \(0\.75x, 2 pairs\) \(-25%\)/);
  assert.doesNotMatch(section, /beta/);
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

test('a route through another plan follows the cost on the model\'s own route', () => {
  const input = structuredClone(readInput(repo).input);
  const run = () => build(input, { today: '2026-12-30', sha256: '' }).models;
  const before = run(), rule = input.benchmarks.policy.routeCost.factors['kiro-claude-haiku-5-5'];
  assert.deepEqual(before['kiro-claude-haiku-5-5'].cost, { value: Math.round(before['claude-haiku-5-5'].cost.value * rule.factor * 100) / 100, from: 'claude-haiku-5-5', factor: rule.factor });
  // The reference model has no price ratio of its own, so the table cost counts.
  assert.equal(before['claude-opus-5-5'].cost, null);
  assert.equal(before['kiro-claude-opus-5-5'].cost.value, input.table.models['claude-opus-5-5'].cost);
  rule.factor *= 2;
  assert.equal(run()['kiro-claude-haiku-5-5'].cost.value, Math.round(before['claude-haiku-5-5'].cost.value * rule.factor * 100) / 100);
});

test('plans that bill at list price take the measured cost of the model, free routes stay free', () => {
  const { input } = readInput(repo);
  const { models, catalog } = build(input, { today: require('../data/scores.generated.json').today });
  assert.equal(models['copilot-gpt-6.1-sol'].cost.value, Math.round(catalog['gpt-6.1-sol'].cost * 100) / 100);
  assert.equal(models['jetbrains-gpt-6.2-sol'].cost.value, models['devin-gpt-6.2-sol'].cost.value);
  assert.equal(models['devin-swe-2'].cost, null);
});

test('real-data build adds catalog scores and reproduces the shipped file byte for byte', t => {
  const root = writeFixture(t, fixture());
  const out = path.join(root, 'real.json');
  const result = run(t, repo, require('../data/scores.generated.json').today, '--out', out);
  assert.equal(result.status, 0, result.stderr);
  const { input } = readInput(repo);
  const text = fs.readFileSync(out, 'utf8');
  const { catalog, ...built } = JSON.parse(text);
  for (const [id, model] of Object.entries(input.catalog.models)) {
    for (const route of Object.keys(model.routes)) {
      assert.equal(built.models[route].catalog, id);
      assert.deepEqual(Object.keys(built.models[route].scores), [...input.table.categories].sort());
      for (const value of Object.values(built.models[route].scores)) assert.ok(value >= 0 && value <= 10);
    }
  }
  assert.equal(catalog['claude-opus-5-5'].cost, 10);
  assert.equal(text, fs.readFileSync(path.join(repo, 'data/scores.generated.json'), 'utf8'));
});

test('catalog costs use comparable benchmark prices and the median token ratio for models without task cost', () => {
  const input = fixture();
  const base = 'claude-opus-5-5';
  input.catalog.models[base] = input.catalog.models.alpha;
  delete input.catalog.models.alpha;
  input.benchmarks.policy.referenceModels.models[0] = base;
  input.benchmarks.policy.costReference.pools.primary = base;
  input.catalog.models.delta = { vendor: 'vendor', routes: {} };
  input.evidenceText = jsonl(['one', 'two'].flatMap(benchmark => [
    row(base, benchmark, 0.85, { costPerTask: 4 }),
    row('beta', benchmark, 0.5, { costPerTask: 4 }),
    row('gamma', benchmark, 0.15, { costPerTask: 4 }),
    row('delta', benchmark, 0.33)
  ]));
  const original = build(input, { today, sha256: 'x' });
  input.catalog.models.beta.price = { input: 2, output: 10 };
  input.catalog.models.gamma.price = { input: 1, output: 5 };
  input.catalog.models.delta.price = { input: 0.4, output: 2 };
  const result = build(input, { today, sha256: 'x' });
  assert.deepEqual(result.models, original.models);
  assert.ok(!Object.hasOwn(result.models, 'delta'));
  assert.deepEqual(result.catalog[base].price, { input: 4, output: 20 });
  assert.equal(result.catalog.beta.costFrom, 'benchmark');
  assert.equal(result.catalog.beta.cost, 10);
  assert.equal(result.catalog.delta.costFrom, 'price');
  close(result.catalog.delta.cost, 2);
  assert.deepEqual(Object.keys(result.catalog.delta.scores), input.table.categories);
});

test('replayIntercept shifts every built score but no hand-kept cell, and must be a bounded number', () => {
  const plain = build(fixture(), { today, sha256: 'x' });
  const input = fixture();
  input.benchmarks.policy.replayIntercept = { value: 0.5, reason: 'Synthetic' };
  const shifted = build(input, { today, sha256: 'x' });
  assert.equal(shifted.replayIntercept, 0.5);
  assert.equal(plain.replayIntercept, undefined);
  let moved = 0;
  for (const [id, model] of Object.entries(shifted.models)) {
    for (const [category, value] of Object.entries(model.computed)) {
      const before = plain.models[id].computed[category];
      if (before + 0.5 <= 10 && before + 0.5 >= 0) { close(value, Math.round((before + 0.5) * 10) / 10); moved++; }
      const kept = model.confidence[category] === 'low' && Number.isFinite(input.handScores.routes[id]?.[category]);
      if (kept) assert.equal(model.scores[category], plain.models[id].scores[category]);
    }
  }
  assert.ok(moved > 0);
  input.benchmarks.policy.replayIntercept.value = 3;
  assert.throws(() => build(input, { today, sha256: 'x' }), /replayIntercept/);
});
