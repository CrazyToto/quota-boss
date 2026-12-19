'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { build } = require('../tools/build-scores');
const { concordance, main, replay, routeDiff, runD1, runGrid, spearman, summarizeTargets } = require('../tools/validate-scores');
const { fixture, jsonl, row, today } = require('./fixtures/build-scores/fixture');

const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-10, actual + ' != ' + expected);

function foldFixture() {
  const input = fixture();
  input.catalog.models.delta = { vendor: 'vendor', routes: { delta: 'cli' } };
  input.table.models.delta = structuredClone(input.table.models.gamma);
  input.handScores.routes.delta = { implementation: 3 };
  input.benchmarks.policy.referenceModels.models.push('delta');
  const models = ['alpha', 'beta', 'gamma', 'delta'];
  const observations = (benchmark, values, fields) => models.map((model, i) => row(model, benchmark, values[i], fields));
  input.evidenceText += jsonl([
    row('delta', 'one', 0.1), row('delta', 'two', 0.05),
    ...observations('three', [0.8, 0.4, 0.2, 0.15]),
    ...observations('one', [0.9, 0.55, 0.2, 0.1], { version: '1' }),
    ...observations('one', [0.1, 0.25, 0.5, 0.8], { source: 'other', runner: 'vendor' })
  ].map(entry => ({ ...entry, id: entry.id + '/' + entry.version + '/' + entry.source })));
  return input;
}

test('Spearman averages ties and reports perfect and reversed rankings', () => {
  assert.equal(spearman([10, 20, 30], [1, 2, 3]), 1);
  assert.equal(spearman([30, 20, 10], [1, 2, 3]), -1);
  close(spearman([1, 2, 2, 3], [1, 2, 3, 4]), 3 / Math.sqrt(10));
  assert.equal(spearman([1, 1, 1], [1, 2, 3]), null);
});

test('concordance ignores actual ties and gives half credit to predictor ties', () => {
  assert.deepEqual(concordance([2, 1, 2, 3], [1, 1, 2, 3]), { points: 4.5, pairs: 5, rate: 0.9 });
});

test('a fold holds out every version and source and refits without those observations', () => {
  const input = foldFixture();
  const fold = () => runD1(input, today).folds.find(fold => fold.benchmark === 'one');
  const before = fold();
  assert.deepEqual(before.targets.map(target => [target.unit, target.n]), [['one/1/site', 4], ['one/2/site', 4]]);
  assert.ok(before.targets.every(target => target.predictions.length === 4 && !target.skipped));
  input.evidenceText = jsonl(input.evidenceText.trim().split('\n').map(JSON.parse).map(entry =>
    entry.benchmark === 'one' ? { ...entry, value: 1 - entry.value } : entry));
  const after = fold();
  const predictions = fold => fold.targets.map(target => target.predictions.map(({ model, predicted }) => [model, predicted]));
  assert.deepEqual(predictions(after), predictions(before));
  assert.notDeepEqual(after.targets.map(target => target.predicted), before.targets.map(target => target.predicted));
});

test('D1 reports sparse targets and the grid covers 48 combinations without changing the policy', () => {
  const sparse = runD1(fixture(), today);
  assert.ok(sparse.folds.every(fold => fold.targets[0].skipped));
  const input = foldFixture();
  const policy = structuredClone(input.benchmarks.policy);
  const grid = runGrid(input, today);
  assert.equal(grid.lines.length, 48);
  assert.equal(grid.lines.filter(line => line.current).length, 1);
  assert.equal(grid.lines[grid.current.rank - 1].current, true);
  assert.deepEqual(input.benchmarks.policy, policy);
});

const outcome = (t, result, fields) => ({ t, model: 'alpha', category: 'implementation', tier: 'normal', result, ...fields });
const variant = score => ({
  models: { models: { alpha: { scores: { implementation: score }, confidence: { implementation: 'low' } } } },
  thresholds: {}
});

test('replay targets bench outcomes, excludes infra, and only learns from earlier non-bench outcomes', () => {
  const bench = outcome(10, 'fail', { bench: true });
  const infra = outcome(20, 'limited');
  const first = outcome(30, 'pass');
  const sameTime = outcome(30, 'fail', { kind: 'check-fail' });
  const last = outcome(40, 'pass');
  const variants = { old: variant(7), new: variant(8) };
  const run = (first, bench) => replay([first, bench, last, infra, sameTime], variants);
  const result = run(first, bench);
  assert.equal(result.infra, 1);
  assert.deepEqual(result.rows.map(row => row.outcome), [bench, first, sameTime, last]);
  assert.deepEqual(result.rows.map(row => row.P), [
    result.rows[0].P, result.rows[0].P, result.rows[0].P, result.rows[3].P
  ]);
  assert.notEqual(result.rows[0].P.old, result.rows[0].P.new);
  assert.notDeepEqual(result.rows[3].P, result.rows[0].P);
  const changed = run({ ...first, result: 'fail' }, { ...bench, result: 'pass' });
  assert.deepEqual(changed.rows.slice(0, 3).map(row => row.P), result.rows.slice(0, 3).map(row => row.P));
  assert.notDeepEqual(changed.rows[3].P, result.rows[3].P);
  assert.equal(result.overall.n, 4);
  assert.equal(result.overall.passRate, 0.5);
  close(result.overall.variants.old.brier, result.rows.reduce((total, row) => total + (row.P.old - row.pass) ** 2, 0) / 4);
});

test('replay counts the router line window back from each outcome, not from the end of the log', () => {
  const early = [outcome(1, 'fail'), outcome(2, 'fail'), outcome(3, 'pass')];
  const later = Array.from({ length: 2100 }, (_, index) => outcome(100 + index, 'pass'));
  const variants = { old: variant(7), new: variant(8) };
  const full = replay([...early, ...later], variants);
  const alone = replay(early, variants);
  assert.deepEqual(full.rows[2].P, alone.rows[2].P);
});

test('routeDiff flags a critical route change across minP and includes scores and costs', () => {
  const table = (opus, astra) => ({
    models: { categories: ['implementation'], models: {
      'claude-opus-5-5': { pool: 'claude', label: 'Opus', cost: 1, agentModel: 'opus', scores: { implementation: opus } },
      'gpt-6.3-astra': { pool: 'codex', label: 'Astra', cost: 0.5, scores: { implementation: astra } }
    } },
    thresholds: { minP: { critical: 0.75 } }
  });
  const changes = routeDiff(table(8.5, 7), table(7, 10), { now: 1 });
  const critical = changes.find(row => row.host === 'codex' && row.size === 'medium' && row.tier === 'critical' && row.category === 'implementation');
  assert.equal(critical.old.model, 'claude-opus-5-5');
  assert.equal(critical.new.model, 'gpt-6.3-astra');
  assert.deepEqual(critical.flags, ['CRITICAL', 'MINP']);
  assert.deepEqual(critical.newScores, { old: 7, new: 10 });
  assert.ok(critical.old.P < 0.75 && critical.new.P >= 0.75);
  assert.ok(critical.new.jobCost < critical.old.jobCost);
});

test('main exits 1 with an error on an unknown flag', t => {
  const stderr = t.mock.method(console, 'error', () => {});
  assert.equal(main(['--bogus']), 1);
  assert.match(stderr.mock.calls[0].arguments[0], /^error: Unknown option: --bogus/);
});

test('the CLI skips invalid log lines, renders the requested variant, and protects build inputs', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'validate-scores-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const dir of ['data', 'config']) fs.mkdirSync(path.join(root, dir));
  const input = fixture();
  const hash = '1234567890abcdef';
  const generated = build(input, { today, sha256: hash });
  const files = {
    'data/catalog.json': input.catalog, 'data/benchmarks.json': input.benchmarks, 'data/hand-scores.json': input.handScores,
    'data/evidence.jsonl': input.evidenceText, 'data/traits.jsonl': input.traitsText, 'data/scores.generated.json': generated,
    'config/models.json': input.table, 'config/thresholds.json': input.thresholds,
    'synthetic.jsonl': 'bad\n\n{}\n' + jsonl([outcome(3, 'pass'), outcome(1, 'fail', { bench: true }), outcome(2, 'limited')])
  };
  for (const [file, value] of Object.entries(files)) {
    fs.writeFileSync(path.join(root, file), typeof value === 'string' ? value : JSON.stringify(value));
  }
  const out = path.join(root, 'report.md');
  const args = ['--root', root, '--outcomes', path.join(root, 'synthetic.jsonl'), '--n0-low', '3', '--out', out];
  assert.equal(main(args), 0);
  const markdown = fs.readFileSync(out, 'utf8');
  assert.match(markdown, /^# Score validation \(2026-03-01, build 1234567890ab\)/);
  assert.match(markdown, /\| new-n0low3 \| 2 \|/);
  assert.match(markdown, /Excluded 1 infrastructure/);
  assert.equal(main(args), 0);
  assert.equal(fs.readFileSync(out, 'utf8'), markdown);
  const target = path.join(root, 'data/scores.generated.json');
  const stderr = t.mock.method(console, 'error', () => {});
  assert.equal(main(['--root', root, '--out', target]), 1);
  assert.match(stderr.mock.calls[0].arguments[0], /^error: --out must be outside/);
  assert.equal(fs.readFileSync(target, 'utf8'), JSON.stringify(generated));
});

test('mean Spearman covers the same target units for the method and the baseline', () => {
  const metric = spearman => ({ spearman, concordance: { pairs: 1, points: 1 } });
  const targets = [
    { predicted: metric(0.2), baseline: metric(null) },
    { predicted: metric(0.8), baseline: metric(0.6) },
    { skipped: 'fewer than 4 paired models' }
  ];
  assert.equal(summarizeTargets(targets, 'predicted').spearman, 0.8);
  assert.equal(summarizeTargets(targets, 'baseline').spearman, 0.6);
  assert.equal(summarizeTargets(targets, 'predicted').pairs, 2);
});
