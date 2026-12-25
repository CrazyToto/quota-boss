#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { SIZES, TIERS, qualityFailure, validOutcome } = require('../scripts/lib');
const { confidenceOf, inheritScores, routeTable, successProbability } = require('../scripts/route');
const { categoriesFor, collectUnits, fitFactors, fitScoreMap, readInput } = require('./build-scores');
const { apply } = require('./apply-scores');

const repo = path.resolve(__dirname, '..');
const sum = values => values.reduce((total, value) => total + value, 0);
const mean = values => values.length ? sum(values) / values.length : null;
const benchmarkId = unit => unit.unit.split('/')[0];
const finite = (value, fallback) => Number.isFinite(value) ? value : fallback;
// Router defaults (scripts/route.js MIN_P) when thresholds.minP leaves a tier out.
const DEFAULT_MIN_P = { critical: 0.75, normal: 0.55, trivial: 0.4 };

function ranks(values) {
  const order = values.map((value, index) => ({ value, index })).sort((a, b) => a.value - b.value);
  const result = [];
  for (let first = 0; first < order.length;) {
    let end = first + 1;
    while (end < order.length && order[end].value === order[first].value) end++;
    for (let i = first; i < end; i++) result[order[i].index] = (first + end + 1) / 2;
    first = end;
  }
  return result;
}

function spearman(predicted, actual) {
  const center = (actual.length + 1) / 2;
  const x = ranks(predicted).map(rank => rank - center);
  const y = ranks(actual).map(rank => rank - center);
  const scale = Math.sqrt(sum(x.map(rank => rank ** 2)) * sum(y.map(rank => rank ** 2)));
  return scale ? sum(x.map((rank, i) => rank * y[i])) / scale : null;
}

function concordance(predicted, actual) {
  let points = 0;
  let pairs = 0;
  for (let i = 0; i < actual.length; i++) {
    for (let j = 0; j < i; j++) {
      const direction = Math.sign(actual[i] - actual[j]);
      if (!direction) continue;
      const order = Math.sign(predicted[i] - predicted[j]);
      points += order === 0 ? 0.5 : Number(order === direction);
      pairs++;
    }
  }
  return { points, pairs, rate: pairs ? points / pairs : null };
}

function holdoutFolds(units) {
  const targets = new Map();
  for (const unit of units) {
    if (!unit.observations.some(observation => observation.independent === true)) continue;
    const id = benchmarkId(unit);
    if (!targets.has(id)) targets.set(id, []);
    targets.get(id).push(unit);
  }
  return [...targets].map(([benchmark, targets]) => ({
    benchmark, training: units.filter(unit => benchmarkId(unit) !== benchmark), targets
  }));
}

function targetPairs(unit, cells, input) {
  const weights = Object.entries(unit.benchmark.categories).map(([category, { weight }]) => [category, weight]);
  const total = sum(weights.map(([, weight]) => weight));
  const weighted = score => sum(weights.map(([category, weight]) => weight * score(category))) / total;
  const pairs = [];
  for (const { model, y } of unit.observations) {
    const cell = cells.get(model);
    if (!cell || !total || !weights.every(([category]) => cell[category])) continue;
    const hand = Object.keys(input.catalog.models[model].routes).map(route => input.handScores.routes[route])
      .find(scores => weights.every(([category]) => Number.isFinite(scores?.[category])));
    if (hand) pairs.push({ model, actual: y, baseline: weighted(category => hand[category]), cell });
  }
  return { pairs, weighted };
}

function evaluateTarget(unit, cells, input, scoreMap, fitError) {
  const { pairs, weighted } = targetPairs(unit, cells, input);
  const predictions = scoreMap ? pairs.map(({ cell, ...pair }) => ({
    ...pair, predicted: weighted(category => {
      const { center, slope } = scoreMap.categories[category] ?? scoreMap.default;
      return center + slope * cell[category].ability;
    })
  })) : [];
  const result = { unit: unit.unit, n: pairs.length, predictions };
  if (pairs.length < 4) return { ...result, skipped: 'fewer than 4 paired models' };
  if (fitError) return { ...result, skipped: fitError };
  const actual = predictions.map(row => row.actual);
  for (const key of ['predicted', 'baseline']) {
    const values = predictions.map(row => row[key]);
    result[key] = { spearman: spearman(values, actual), concordance: concordance(values, actual) };
  }
  return result;
}

function fitFold(training, input) {
  const { benchmarks, table } = input;
  const factors = fitFactors(training, benchmarks.policy);
  if (!factors) return { cells: new Map(), fitError: 'training factors have no reference spread' };
  const cells = categoriesFor(training, factors, benchmarks, table.categories);
  try {
    return { cells, scoreMap: fitScoreMap(cells, input) };
  } catch (failure) {
    if (failure.message !== 'Cannot fit scoreMap: eligible cells have no ability spread') throw failure;
    return { cells, fitError: failure.message };
  }
}

function summarizeTargets(targets, key) {
  const metrics = targets.filter(target => !target.skipped).map(target => target[key]);
  const pairs = sum(metrics.map(metric => metric.concordance.pairs));
  // Both means cover the same units: a constant predictor (no Spearman) drops the unit from both sides.
  const paired = targets.filter(target => !target.skipped && Number.isFinite(target.predicted.spearman)
    && Number.isFinite(target.baseline.spearman));
  return {
    spearman: mean(paired.map(target => target[key].spearman)),
    concordance: pairs ? sum(metrics.map(metric => metric.concordance.points)) / pairs : null,
    pairs
  };
}

function runD1(input, today, policyOverride = input.benchmarks.policy) {
  input = { ...input, benchmarks: { ...input.benchmarks, policy: policyOverride } };
  const folds = holdoutFolds(collectUnits(input, today).units).map(({ benchmark, training, targets }) => {
    const { cells, scoreMap, fitError } = fitFold(training, input);
    return { benchmark, targets: targets.map(unit => evaluateTarget(unit, cells, input, scoreMap, fitError)) };
  });
  const targets = folds.flatMap(fold => fold.targets);
  return { folds, predicted: summarizeTargets(targets, 'predicted'), baseline: summarizeTargets(targets, 'baseline') };
}

function gridLine(policy, result) {
  const { independent, vendor, community } = policy.runnerWeights;
  return { independent, vendor, community, lambda: policy.lambdaK.value, ...result.predicted };
}

function runGrid(input, today) {
  const policy = input.benchmarks.policy;
  const current = gridLine(policy, runD1(input, today));
  const distance = line => sum(['independent', 'vendor', 'community', 'lambda'].map(key => Math.abs(line[key] - current[key])));
  const lines = [];
  for (const independent of [0.25, 0.5, 0.75, 1]) {
    for (const weight of [0, 0.1, 0.25, 0.5]) {
      for (const lambda of [1, 3, 6]) {
        const override = structuredClone(policy);
        Object.assign(override.runnerWeights, { 'independent-our-harness': 1, independent, vendor: weight, community: weight });
        override.lambdaK.value = lambda;
        const line = gridLine(override, runD1(input, today, override));
        line.current = distance(line) === 0 && policy.runnerWeights['independent-our-harness'] === 1;
        lines.push(line);
      }
    }
  }
  const byMetric = (a, b, key) => (b[key] ?? -2) - (a[key] ?? -2);
  const compare = (a, b) => byMetric(a, b, 'spearman') || byMetric(a, b, 'concordance') || distance(a) - distance(b);
  lines.sort(compare);
  const index = lines.findIndex(line => line.current);
  const rank = index < 0 ? 1 + lines.filter(line => compare(line, current) < 0).length : index + 1;
  const best = lines[0];
  const gain = Number.isFinite(best.spearman) && Number.isFinite(current.spearman) ? best.spearman - current.spearman : null;
  return { lines, current: { ...current, rank }, gain, recommendSwitch: gain !== null && gain >= 0.02 - 1e-12 };
}

function sortedOutcomes(log) {
  return log.filter(validOutcome).sort((a, b) => a.t - b.t);
}

function readOutcomes(file) {
  const rows = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(line => line.trim()).map(line => {
    try { return JSON.parse(line); } catch { return null; }
  });
  return sortedOutcomes(rows);
}

function tableEntries(table) {
  const { models } = table.models;
  return new Map(Object.entries(models).map(([id, model]) => {
    const scores = inheritScores(id, model, models);
    return [id, { ...model, id, scores, confidence: confidenceOf(model, scores) }];
  }));
}

function replayMetrics(rows, variants, losses) {
  const result = { n: rows.length, passRate: mean(rows.map(row => row.pass)), variants: {} };
  for (const name of variants) {
    const metrics = { meanP: mean(rows.map(row => row.P[name])) };
    if (losses) {
      metrics.brier = mean(rows.map(row => (row.P[name] - row.pass) ** 2));
      metrics.logLoss = mean(rows.map(row => {
        const P = Math.max(1e-6, Math.min(1 - 1e-6, row.P[name]));
        return row.pass ? -Math.log(P) : -Math.log1p(-P);
      }));
    }
    result.variants[name] = metrics;
  }
  return result;
}

function replay(log, tableVariants) {
  log = sortedOutcomes(log);
  const tables = Object.entries(tableVariants).map(([name, table]) => [name, table.thresholds, tableEntries(table)]);
  const variants = Object.keys(tableVariants);
  const rows = [];
  let infra = 0;
  let unknown = 0;
  let earlier = 0;
  for (const outcome of log) {
    const { model, category, tier, t, effort, result } = outcome;
    // Only the outcomes before t, so the router's line window counts back from this outcome, not from the log's end.
    while (log[earlier].t < t) earlier++;
    const history = log.slice(0, earlier);
    if (result !== 'pass' && !qualityFailure(outcome)) { infra++; continue; }
    if (tables.some(([, , entries]) => !entries.has(model))) { unknown++; continue; }
    const P = Object.fromEntries(tables.map(([name, thresholds, entries]) => [
      name, successProbability(entries.get(model), category, tier, history, thresholds, t - 1, effort ?? null)
    ]));
    rows.push({ outcome, pass: Number(result === 'pass'), P });
  }
  const models = [...new Set(rows.map(({ outcome }) => outcome.model))].sort();
  const grouped = (key, values) => Object.fromEntries(values.map(value => [
    value, replayMetrics(rows.filter(({ outcome }) => outcome[key] === value), variants, false)
  ]));
  return {
    rows, variants, infra, unknown, overall: replayMetrics(rows, variants, true),
    tiers: grouped('tier', TIERS), models: grouped('model', models)
  };
}

function routeDiff(oldTable, newTable, context = {}) {
  const hosts = { 'claude-code': 'claude-opus-5-6', codex: 'gpt-6.3-astra' };
  // Every CLI counts as installed, so the diff depends on the two tables alone.
  const defaults = { profile: 'balanced', limits: {}, history: {}, outcomes: [], findExecutable: () => process.execPath };
  const oldEntries = tableEntries(oldTable);
  const newEntries = tableEntries(newTable);
  const changes = [];
  for (const [host, bossModel] of Object.entries(hosts)) {
    for (const size of SIZES) {
      const params = { ...defaults, ...context, host, size, bossModel, bossEffort: 'high' };
      const before = routeTable({ ...params, models: oldTable.models, thresholds: oldTable.thresholds });
      const after = routeTable({ ...params, models: newTable.models, thresholds: newTable.thresholds });
      const key = row => row.tier + '/' + row.category;
      const oldRows = new Map(before.rows.map(row => [key(row), row]));
      const newRows = new Map(after.rows.map(row => [key(row), row]));
      for (const id of new Set([...oldRows.keys(), ...newRows.keys()])) {
        const old = oldRows.get(id);
        const next = newRows.get(id);
        if (['model', 'via', 'effort'].every(field => old?.[field] === next?.[field])) continue;
        const { tier, category } = next ?? old;
        const flags = [];
        if (tier === 'critical') flags.push('CRITICAL');
        // The chosen P crosses the tier's minP, each side against its own table's thresholds.
        const minP = thresholds => finite(thresholds.minP?.[tier], DEFAULT_MIN_P[tier]);
        if (Number.isFinite(old?.P) && Number.isFinite(next?.P)
          && (old.P >= minP(oldTable.thresholds)) !== (next.P >= minP(newTable.thresholds))) flags.push('MINP');
        if (Number.isFinite(next?.jobCost) && !(next.jobCost <= old?.jobCost)) flags.push('COST+');
        const scores = row => ({ old: oldEntries.get(row?.model)?.scores[category], new: newEntries.get(row?.model)?.scores[category] });
        changes.push({ host, size, tier, category, old, new: next, oldScores: scores(old), newScores: scores(next), flags });
      }
    }
  }
  return changes;
}

const fixed = (value, digits = 4) => Number.isFinite(value) ? value.toFixed(digits) : '—';
const delta = (before, after) => Number.isFinite(before) && Number.isFinite(after) ? after - before : null;
const signed = (value, digits) => (value > 0 ? '+' : '') + fixed(value, digits);

function markdownTable(headers, rows) {
  const line = cells => '| ' + cells.map(cell => String(cell ?? '—').replaceAll('|', '\\|')).join(' | ') + ' |';
  return [line(headers), line(headers.map(() => '---')), ...rows.map(line)];
}

function renderD1(d1) {
  const targets = d1.folds.flatMap(fold => fold.targets);
  const { predicted, baseline } = d1;
  const comparable = Number.isFinite(predicted.spearman) && Number.isFinite(baseline.spearman);
  const pass = comparable && predicted.spearman > baseline.spearman;
  return [
    '## D1. Leave-one-benchmark-out', '',
    ...markdownTable(['Target unit', 'n', 'New Spearman', 'Baseline Spearman', 'New concordance', 'Baseline concordance', 'Status'],
      targets.map(target => [
        target.unit, target.n, fixed(target.predicted?.spearman), fixed(target.baseline?.spearman),
        fixed(target.predicted?.concordance.rate), fixed(target.baseline?.concordance.rate),
        target.skipped ? 'skipped: ' + target.skipped : ''
      ])),
    '', ...markdownTable(['Method', 'Mean Spearman', 'Pooled concordance', 'Pairs'],
      [['New', predicted], ['Baseline', baseline]].map(([name, row]) =>
        [name, fixed(row.spearman), fixed(row.concordance), row.pairs])),
    '', 'Pass rule: new mean Spearman > baseline mean Spearman. ' + (comparable ? (pass ? 'PASS' : 'FAIL') : 'N/A') + '.'
  ];
}

function renderGrid(grid) {
  const row = (line, rank) => [
    rank, line.independent, line.vendor, line.community, line.lambda,
    fixed(line.spearman), fixed(line.concordance), line.current ? 'current' : ''
  ];
  return [
    '## D1b. Weight grid', '',
    ...markdownTable(['Rank', 'Independent', 'Vendor', 'Community', 'Lambda K', 'Mean Spearman', 'Pooled concordance', 'Policy'],
      [...grid.lines.slice(0, 10).map((line, i) => row(line, i + 1)), row({ ...grid.current, current: true }, grid.current.rank)]),
    '', 'Recommendation: ' + (grid.recommendSwitch ? 'switch to rank 1' : 'keep current weights') +
      ' (best grid combo vs current mean Spearman: ' + signed(grid.gain) + '; switch at +0.02 or more).'
  ];
}

function renderReplay(result) {
  const heading = ['## D2. Time-order replay', ''];
  if (!result) return [...heading, 'skipped: no --outcomes'];
  const { overall, variants } = result;
  const old = overall.variants.old;
  const next = overall.variants.new;
  const lossDelta = delta(old.logLoss, next.logLoss);
  const brierDelta = delta(old.brier, next.brier);
  const pass = lossDelta <= 0 && brierDelta <= 0;
  const grouped = (label, groups) => markdownTable([label, 'n', 'Pass rate', ...variants.map(name => name + ' mean P')],
    Object.entries(groups).map(([name, row]) => [name, row.n, fixed(row.passRate), ...variants.map(variant => fixed(row.variants[variant].meanP))]));
  return [
    ...heading, 'Excluded ' + result.infra + ' infrastructure or other non-quality outcomes and ' + result.unknown +
      ' pass or quality-failure outcomes for models outside the tables.', '',
    ...markdownTable(['Variant', 'n', 'Log loss', 'Brier', 'Mean P', 'Pass rate'], variants.map(name => {
      const { logLoss, brier, meanP } = overall.variants[name];
      return [name, overall.n, fixed(logLoss), fixed(brier), fixed(meanP), fixed(overall.passRate)];
    })),
    '', ...grouped('Tier', result.tiers), '', ...grouped('Model', result.models),
    '', 'Pass rule: new log loss and Brier must not be worse than old. ' + (overall.n ? (pass ? 'PASS' : 'FAIL') : 'N/A') + '.',
    'New minus old: log loss ' + signed(lossDelta) + ', Brier ' + signed(brierDelta) + '.',
    'About 90% of the original targets are from two models, so the replay checks probability levels rather than ranking.'
  ];
}

function renderComparison(generated, oldTable, newTable, handScores, changes) {
  const routes = Object.keys(generated.models).sort();
  const pairs = routes.map(id => [id, generated.models[id], oldTable.models.models[id], newTable.models.models[id]]);
  const scores = pairs.flatMap(([id, entry, old, next]) => oldTable.models.categories.map(category => {
    const before = old?.scores?.[category];
    const after = next?.scores?.[category];
    const change = delta(before, after);
    const confidence = entry.confidence?.[category];
    const hand = handScores.routes[id]?.[category];
    const kept = confidence === 'low' && Number.isFinite(hand) && after === hand;
    return [id, category, fixed(before, 1), fixed(after, 1), signed(change, 1), confidence, kept ? 'yes' : '',
      entry.evidence?.[category]?.slice(0, 3).join(', '), Math.abs(change) >= 1 - 1e-12 ? '!' : ''];
  }));
  const costs = pairs.map(([id, entry, old, next]) => {
    const change = old?.cost > 0 ? (next?.cost - old.cost) / old.cost : 0;
    return [id, old?.cost, next?.cost, fixed(entry.cost?.ratio, 2), entry.cost?.pairs, Math.abs(change) >= 0.25 - 1e-12 ? '!' : ''];
  });
  const choice = row => row?.model ? [row.model, row.via, row.effort].filter(Boolean).join(' / ') : '—';
  const rowCosts = row => [fixed(row?.P), row?.price, row?.jobCost];
  const rowScores = scores => fixed(scores.old, 1) + ' → ' + fixed(scores.new, 1);
  const counts = ['CRITICAL', 'MINP', 'COST+'].map(flag => flag + ' ' + changes.filter(change => change.flags.includes(flag)).length);
  return [
    '## D3. Comparison', '', '### Scores', '',
    ...markdownTable(['Route', 'Category', 'Old', 'New', 'Delta', 'Confidence', 'Kept', 'Evidence IDs', 'Flag'], scores),
    '', '### Cost', '',
    ...markdownTable(['Route', 'Old cost', 'New cost', 'Benchmark ratio', 'Pairs', 'Flag'], costs),
    '', '### Route changes', '',
    ...markdownTable(['Host', 'Size', 'Tier', 'Category', 'Old choice', 'Old P', 'Old price', 'Old job cost', 'Old choice score (old → new)',
      'New choice', 'New P', 'New price', 'New job cost', 'New choice score (old → new)', 'Flags'],
    changes.map(({ host, size, tier, category, old, new: next, oldScores, newScores, flags }) =>
      [host, size, tier, category, choice(old), ...rowCosts(old), rowScores(oldScores),
        choice(next), ...rowCosts(next), rowScores(newScores), flags.join(', ')])),
    '', 'Flag counts: ' + counts.join(', ') + '.'
  ];
}

function render({ generated, d1, grid, d2, oldTable, newTable, handScores, changes }) {
  return [
    '# Score validation (' + generated.today + ', build ' + generated.inputs.sha256.slice(0, 12) + ')', '',
    ...renderD1(d1), '', ...(grid ? [...renderGrid(grid), ''] : []), ...renderReplay(d2), '',
    ...renderComparison(generated, oldTable, newTable, handScores, changes), ''
  ].join('\n');
}

function parseArgs(argv) {
  const options = { root: repo, n0Low: 2 };
  const values = { '--root': 'root', '--outcomes': 'outcomes', '--out': 'out', '--n0-low': 'n0Low' };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === '--grid') { options.grid = true; continue; }
    if (!Object.hasOwn(values, flag)) throw new Error('Unknown option: ' + flag);
    const value = argv[++i];
    if (!value || value.startsWith('--')) throw new Error('Expected a value for ' + flag);
    options[values[flag]] = flag === '--n0-low' ? Number(value) : path.resolve(value);
  }
  if (!Number.isFinite(options.n0Low) || options.n0Low <= 0) throw new Error('--n0-low must be a positive number');
  return options;
}

function reportPath(out, root) {
  const parent = fs.realpathSync(path.dirname(out));
  const target = path.join(parent, path.basename(out));
  let actual = target;
  if (fs.lstatSync(target, { throwIfNoEntry: false })) actual = fs.realpathSync(target);
  for (const dir of [root, repo]) {
    for (const name of ['config', 'data']) {
      const protectedDir = path.join(dir, name);
      if ([path.relative(protectedDir, out), path.relative(fs.realpathSync(protectedDir), actual)].some(relative =>
        !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep))) {
        throw new Error('--out must be outside config/ and data/');
      }
    }
  }
  if (fs.statSync(actual, { throwIfNoEntry: false })?.nlink > 1) throw new Error('--out must not be a hard link');
  return actual;
}

function main(argv = process.argv.slice(2)) {
  try {
    const options = parseArgs(argv);
    const { input } = readInput(options.root);
    const generated = JSON.parse(fs.readFileSync(path.join(options.root, 'data/scores.generated.json'), 'utf8'));
    const { today } = generated;
    const out = options.out && reportPath(options.out, options.root);
    const oldTable = { models: input.table, thresholds: input.thresholds };
    const newTable = apply(generated, oldTable.models, oldTable.thresholds);
    const outcomes = options.outcomes ? readOutcomes(options.outcomes) : [];
    const now = outcomes.length ? outcomes.at(-1).t + 1 : Date.parse(today + 'T12:00:00Z');
    const low = { ...newTable, thresholds: {
      ...newTable.thresholds, n0ByConfidence: { ...newTable.thresholds.n0ByConfidence, low: options.n0Low }
    } };
    const report = render({
      generated, oldTable, newTable, handScores: input.handScores, d1: runD1(input, today),
      grid: options.grid && runGrid(input, today),
      d2: options.outcomes && replay(outcomes, { old: oldTable, new: newTable, ['new-n0low' + options.n0Low]: low }),
      changes: routeDiff(oldTable, newTable, { outcomes, now })
    });
    if (out) fs.writeFileSync(out, report);
    else process.stdout.write(report);
    return 0;
  } catch (failure) {
    for (const message of failure.message.split('\n')) console.error('error: ' + message);
    return 1;
  }
}

module.exports = { spearman, concordance, holdoutFolds, runD1, runGrid, replay, routeDiff, render, main, summarizeTargets };
if (require.main === module) process.exitCode = main();
