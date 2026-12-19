'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { apply, main } = require('../tools/apply-scores');
const { readInput } = require('../tools/build-scores');

const generated = () => ({ models: {
  alpha: { scores: { architecture: 8.4, implementation: 9 }, confidence: { architecture: 'high', implementation: 'low' },
    cost: { value: 4.75, pairs: 3 }, effortCost: { low: 0.7, high: 2.2, max: 18, medium: 1 } },
  free: { scores: { implementation: 6 }, confidence: { implementation: 'medium' }, cost: { value: 2, pairs: 2 }, effortCost: null },
  ghost: { scores: { implementation: 5 }, confidence: { implementation: 'low' }, cost: null, effortCost: null }
} });
const table = () => ({ $comment: 'c', models: {
  alpha: { pool: 'claude', label: 'A', cost: 5, scores: { architecture: 8, implementation: 9, review: 7 }, confidence: { review: 'high' }, inputs: ['text'] },
  free: { pool: 'kilo', label: 'F', cost: 0, scores: { implementation: 5 } }
} });
const limits = () => ({ n0: 6, effortCostByModel: { alpha: { low: 1, xhigh: 1.75 } } });

test('apply adopts scores, confidence, paid cost and measured effort levels and lists every change', () => {
  const models = table(), thresholds = limits();
  const result = apply(generated(), models, thresholds);
  const alpha = result.models.models.alpha;
  assert.deepEqual(Object.keys(alpha), ['pool', 'label', 'cost', 'scores', 'confidence', 'inputs']);
  assert.deepEqual(alpha.scores, { architecture: 8.4, implementation: 9, review: 7 });
  // Confidence is rebuilt from the build only; a stale level for a category the build did not score goes.
  assert.deepEqual(alpha.confidence, { architecture: 'high', implementation: 'low' });
  assert.equal(alpha.cost, 4.75);
  assert.equal(result.models.models.free.cost, 0);
  assert.deepEqual(result.models.models.free.scores, { implementation: 6 });
  assert.deepEqual(result.thresholds.effortCostByModel.alpha, { low: 0.7, xhigh: 1.75, high: 2.2 });
  assert.deepEqual(result.changes, [
    'alpha architecture: 8 -> 8.4 (high)', 'alpha architecture confidence: - -> high', 'alpha implementation confidence: - -> low',
    'alpha review confidence: high -> -', 'alpha cost: 5 -> 4.75 (3 pairs)', 'alpha effort low: 1 -> 0.7', 'alpha effort high: - -> 2.2',
    'free implementation: 5 -> 6 (medium)', 'free implementation confidence: - -> medium', 'ghost: not in config/models.json, skipped'
  ]);
  // Inputs stay untouched.
  assert.deepEqual(models, table());
  assert.deepEqual(thresholds, limits());
  // Applying the result again changes nothing.
  const again = apply(generated(), result.models, result.thresholds);
  assert.deepEqual(again.changes, ['ghost: not in config/models.json, skipped']);
  assert.deepEqual(again.models, result.models);
});

test('apply refuses invalid scores and confidence', () => {
  for (const [score, level, message] of [[11, 'high', /invalid score/], ['9', 'high', /invalid score/], [NaN, 'high', /invalid score/],
    [9, 'sure', /invalid confidence/], [9, undefined, /invalid confidence/]]) {
    const input = generated();
    input.models.alpha.scores.architecture = score;
    input.models.alpha.confidence.architecture = level;
    assert.throws(() => apply(input, table(), limits()), message);
  }
  assert.throws(() => apply({}, table(), limits()), /no models/);
});

function run(t, args) {
  const stdout = [], stderr = [];
  const log = t.mock.method(console, 'log', value => stdout.push(value));
  const error = t.mock.method(console, 'error', value => stderr.push(value));
  try { return { status: main(args), stdout: stdout.join('\n'), stderr: stderr.join('\n') }; }
  finally { log.mock.restore(); error.mock.restore(); }
}

test('main writes only after a fresh build, to config with --write or to --out', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qb-apply-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const dir of ['data', 'config']) fs.mkdirSync(path.join(root, dir));
  const repo = path.resolve(__dirname, '..');
  for (const file of ['data/catalog.json', 'data/benchmarks.json', 'data/evidence.jsonl', 'data/traits.jsonl', 'data/hand-scores.json'])
    fs.copyFileSync(path.join(repo, file), path.join(root, file));
  const write = (file, value) => fs.writeFileSync(path.join(root, file), JSON.stringify(value, null, 2) + '\n');
  write('config/models.json', table());
  write('config/thresholds.json', limits());
  write('data/scores.generated.json', { ...generated(), inputs: { sha256: 'old' } });
  let result = run(t, ['--root', root]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /stale/);
  const fresh = build => write('data/scores.generated.json', { ...generated(), today: build, inputs: { sha256: readInput(root).sha256 } });
  // The build date counts too: no build for a later day, none older than a week, none without a date.
  for (const build of ['2026-12-20', '2026-12-11', undefined]) {
    fresh(build);
    result = run(t, ['--root', root, '--today', '2026-12-19']);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /was built for .*not within 7 days before 2026-12-19/);
  }
  fresh(new Date().toISOString().slice(0, 10));
  assert.equal(run(t, ['--root', root]).status, 0);
  fresh('2026-12-12');
  result = run(t, ['--root', root, '--today', '2026-12-19']);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /Dry run: 10 changes, nothing written/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'config/models.json'))), table());
  assert.equal(run(t, ['--root', root, '--write', '--out', root]).status, 1);
  assert.equal(run(t, ['--root', root, '--bogus', 'x']).status, 1);
  assert.equal(run(t, ['--root', root, '--out']).status, 1);
  result = run(t, ['--root', root, '--today', '2026-12-19', '--out', path.join(root, 'candidate')]);
  assert.equal(result.status, 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'candidate/models.json'))).models.alpha.cost, 4.75);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'config/models.json'))), table());
  assert.match(run(t, ['--root', root, '--today', '2000-01-01', '--write']).stderr, /--today cannot be used with --write/);
  fresh(new Date().toISOString().slice(0, 10));
  result = run(t, ['--root', root, '--write']);
  assert.equal(result.status, 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'config/models.json'))).models.alpha.cost, 4.75);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'config/thresholds.json'))).effortCostByModel.alpha, { low: 0.7, xhigh: 1.75, high: 2.2 });
  // The table changed, so the same build is stale now.
  assert.match(run(t, ['--root', root]).stderr, /stale/);
});
