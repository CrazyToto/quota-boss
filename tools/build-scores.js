#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { validate, benchmarkFor } = require('./evidence');
const { effortCost } = require('../scripts/route');

const files = {
  catalog: 'data/catalog.json', benchmarks: 'data/benchmarks.json', evidenceText: 'data/evidence.jsonl',
  traitsText: 'data/traits.jsonl', table: 'config/models.json', handScores: 'data/hand-scores.json',
  thresholds: 'config/thresholds.json'
};
const day = 86400000;
const compare = (a, b) => (a < b ? -1 : Number(a > b));
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const round = (value, digits) => Number(value.toFixed(digits));
const sum = values => values.reduce((total, value) => total + value, 0);
const mean = values => sum(values) / values.length;
const sd = (values, center = mean(values)) => Math.sqrt(mean(values.map(value => (value - center) ** 2)));

function groupBy(values, key) {
  const groups = new Map();
  for (const value of values) {
    const id = key(value);
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(value);
  }
  return groups;
}

function readInput(root) {
  const hash = createHash('sha256');
  const input = {};
  for (const [key, file] of Object.entries(files)) {
    const bytes = fs.readFileSync(path.join(root, file));
    hash.update(bytes);
    input[key] = file.endsWith('.json') ? JSON.parse(bytes.toString('utf8')) : bytes.toString('utf8');
  }
  return { input, sha256: hash.digest('hex') };
}

function activeRows(text) {
  const rows = text.split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
  const replaced = new Set(rows.map(row => row.replaces));
  return rows.filter(row => !replaced.has(row.id));
}

function transform(value, benchmark) {
  if (benchmark.scale === 'elo') return value * Math.log(10) / 400;
  if (benchmark.scale === 'score') {
    const [min, max] = benchmark.range;
    value = (value - min) / (max - min);
  } else if (benchmark.scale !== 'fraction') {
    throw new Error('Unsupported benchmark scale: ' + benchmark.scale);
  }
  const fraction = clamp(value, 0.005, 0.995);
  return Math.log(fraction / (1 - fraction));
}

// 0% or 100% only says "beyond what this test can measure", not how far. As a number it would stretch the scale of the
// whole benchmark and move every other model on it.
const boundOnly = (row, benchmark) => benchmark.scale === 'fraction' && (row.value <= 0 || row.value >= 1);

function weight(row, benchmark, policy, today, ownHarness) {
  const runner = row.runner === 'independent' && ownHarness ? 'independent-our-harness' : row.runner;
  const ageDays = (Date.parse(today) - Date.parse(row.date)) / day;
  const version = row.version === benchmark.versions.at(-1) ? 1 : policy.oldVersionFactor.value;
  return policy.runnerWeights[runner] * 0.5 ** (ageDays / policy.halfLifeDays) * version;
}

function collectUnits(input, today, { includeSparse = false } = {}) {
  const { catalog, benchmarks, evidenceText } = input;
  const { policy } = benchmarks;
  const order = policy.effortPreference.order;
  const rank = effort => effort === undefined ? order.length + 1 : (order.includes(effort) ? order.indexOf(effort) : order.length);
  const harnessFirst = (a, b) => Number(b.ownHarness) - Number(a.ownHarness);
  const revision = row => /^(.*\/\d{4}-\d{2}-\d{2})(?:\/(\d+))?$/.exec(row.id);
  const newestRevision = (a, b) => {
    const first = revision(a), second = revision(b);
    return first && second && first[1] === second[1] ? Number(second[2] ?? 1) - Number(first[2] ?? 1) : 0;
  };
  const recent = (a, b) => compare(b.date, a.date) || compare(b.checked, a.checked) ||
    newestRevision(a, b) || compare(a.id, b.id);
  const preferred = (a, b) => harnessFirst(a, b) || rank(a.effort) - rank(b.effort) || recent(a, b);
  const definition = id => benchmarkFor(benchmarks.benchmarks, id);
  const rows = activeRows(evidenceText).filter(row => !row.sameAs && definition(row.benchmark)
    && (!boundOnly(row, definition(row.benchmark)) || includeSparse && row.costPerTask > 0));
  const grouped = groupBy(rows, row => JSON.stringify([row.benchmark, row.version, row.source]));
  const units = [];
  const dropped = [];
  for (const [key, lines] of [...grouped].sort(([a], [b]) => compare(a, b))) {
    const unit = JSON.parse(key).join('/');
    const models = groupBy(lines, row => row.model);
    if (models.size < 3 && !includeSparse) {
      dropped.push({ unit, reason: 'Fewer than 3 distinct models (' + models.size + ')' });
      continue;
    }
    const benchmarkId = lines[0].benchmark;
    const benchmark = definition(benchmarkId);
    const observations = [];
    const prices = new Map();
    for (const [model, results] of [...models].sort(([a], [b]) => compare(a, b))) {
      const harnesses = Object.values(catalog.models[model].routes);
      const candidates = results.map(row => ({ ...row, ownHarness: harnesses.includes(row.harness) }));
      const row = candidates.sort(preferred)[0];
      observations.push({
        model, id: row.id, independent: row.runner === 'independent',
        y: transform(row.value, benchmark), w: weight(row, benchmark, policy, today, row.ownHarness)
      });
      // A price without an effort is the board's default setting; it pairs only with another default price.
      const priced = candidates.filter(item => item.costPerTask !== undefined)
        .sort((a, b) => harnessFirst(a, b) || recent(a, b));
      const efforts = groupBy(priced, item => item.effort ?? DEFAULT_EFFORT);
      prices.set(model, new Map([...efforts].map(([effort, entries]) => [effort, entries[0].costPerTask])));
    }
    const family = benchmark.group ? 'group/' + benchmark.group : 'benchmark/' + benchmarkId;
    // Position in the benchmark's declared versions, so 5.10 counts as newer than 5.9; -1 when none are declared.
    const versionRank = Array.isArray(benchmark.versions) ? benchmark.versions.indexOf(lines[0].version) : -1;
    units.push({ unit, benchmark, benchmarkId, family, versionRank, observations, prices });
  }
  return { units, dropped, rank };
}

function fitUnit(observations, theta) {
  const total = sum(observations.map(row => row.w));
  if (!total) return { a: 0, b: 0.2 };
  const x = sum(observations.map(row => row.w * theta.get(row.model))) / total;
  const y = sum(observations.map(row => row.w * row.y)) / total;
  const variance = sum(observations.map(row => row.w * (theta.get(row.model) - x) ** 2));
  const cov = sum(observations.map(row => row.w * (theta.get(row.model) - x) * (row.y - y)));
  const b = Math.max(0.2, variance ? cov / variance : 0);
  return { a: y - b * x, b };
}

function fitFactors(units, policy) {
  const byModel = groupBy(units.flatMap((unit, index) => unit.observations.filter(row => row.w > 0)
    .map(row => ({ ...row, index }))), row => row.model);
  const refs = policy.referenceModels.models.filter(id => byModel.has(id));
  if (refs.length < 2) return null;
  const stats = units.map(({ observations }) => {
    const total = sum(observations.map(row => row.w));
    if (!total) return { center: 0, spread: 0 };
    const center = sum(observations.map(row => row.w * row.y)) / total;
    const spread = Math.sqrt(sum(observations.map(row => row.w * (row.y - center) ** 2)) / total);
    return { center, spread };
  });
  let theta = new Map();
  for (const [model, rows] of byModel) {
    const z = rows.map(row => {
      const { center, spread } = stats[row.index];
      return spread ? row.w * (row.y - center) / spread : 0;
    });
    theta.set(model, sum(z) / sum(rows.map(row => row.w)));
  }
  const unitRows = units.map(unit => unit.observations.filter(row => row.w > 0));
  let fits = unitRows.map(rows => fitUnit(rows, theta));
  for (let round = 0; round < 500; round++) {
    const next = new Map();
    for (const [model, rows] of byModel) {
      let numerator = 0;
      let denominator = 0;
      let weight = 0;
      for (const { index, y, w } of rows) {
        const { a, b } = fits[index];
        numerator += w * b * (y - a);
        denominator += w * b ** 2;
        weight += w;
      }
      // The pull toward the reference mean depends on the weight of the results alone. A board whose scores lie close
      // together (small b) must not count as less evidence: that lifted weak models with one result to the top.
      next.set(model, numerator / denominator * weight / (weight + policy.thetaRidge.value));
    }
    fits = unitRows.map(rows => fitUnit(rows, next));
    const anchors = refs.map(id => next.get(id));
    const center = mean(anchors);
    const spread = sd(anchors, center);
    if (!(spread > 0) || !Number.isFinite(spread)) return null;
    let delta = 0;
    for (const [model, value] of next) {
      const scaled = (value - center) / spread;
      next.set(model, scaled);
      delta = Math.max(delta, Math.abs(scaled - theta.get(model)));
    }
    fits = fits.map(({ a, b }) => ({ a: a + b * center, b: b * spread }));
    theta = next;
    if (delta < 1e-6) break;
  }
  return { theta, fits };
}

function categoriesFor(units, factors, benchmarks, categories) {
  const { theta, fits } = factors;
  const rows = groupBy(units.flatMap(({ benchmark, observations }, index) => observations
    .filter(row => row.w > 0).map(row => ({ ...row, benchmark, fit: fits[index] }))), row => row.model);
  const result = new Map();
  for (const [model, ability] of theta) {
    const cells = {};
    for (const category of categories) {
      const relevant = [];
      for (const row of rows.get(model)) {
        const effective = row.w * (row.benchmark.categories[category]?.weight ?? 0);
        if (effective) relevant.push({ ...row, effective });
      }
      const groups = groupBy(relevant.filter(row => row.benchmark.group), row => row.benchmark.group);
      for (const [group, entries] of groups) {
        const cap = benchmarks.groups[group].cap;
        const scale = Math.min(1, cap / sum(entries.map(row => row.effective)));
        for (const row of entries) row.effective *= scale;
      }
      const used = relevant.filter(row => row.effective > 0);
      const total = sum(used.map(row => row.effective));
      const residual = sum(used.map(({ effective, y, fit }) => effective * ((y - fit.a) / fit.b - ability)));
      cells[category] = {
        ability: ability + residual / (total + benchmarks.policy.lambdaK.value),
        independent: used.filter(row => row.independent).length,
        evidence: used.sort((a, b) => b.effective - a.effective || compare(a.id, b.id)).slice(0, 5).map(row => row.id)
      };
    }
    result.set(model, cells);
  }
  return result;
}

function regress(pairs) {
  const x = mean(pairs.map(([ability]) => ability));
  const y = mean(pairs.map(([, score]) => score));
  const variance = sum(pairs.map(([ability]) => (ability - x) ** 2));
  if (!variance) throw new Error('Cannot fit scoreMap: eligible cells have no ability spread');
  const slope = sum(pairs.map(([ability, score]) => (ability - x) * (score - y))) / variance;
  return { center: y - slope * x, slope };
}

function fitScoreMap(cells, input) {
  const byCategory = new Map(input.table.categories.map(category => [category, []]));
  for (const model of input.benchmarks.policy.referenceModels.models) {
    const route = Object.keys(input.catalog.models[model].routes)[0];
    for (const [category, cell] of Object.entries(cells.get(model) ?? {})) {
      const hand = handScore(input, route, category);
      if (cell.independent >= 2 && hand !== undefined) byCategory.get(category).push([cell.ability, hand]);
    }
  }
  const shared = regress([...byCategory.values()].flat());
  const categories = Object.fromEntries([...byCategory].map(([category, pairs]) => {
    const { center, slope } = pairs.length < 5 ? shared : regress(pairs);
    const rmse = pairs.length ? Math.sqrt(mean(pairs.map(([ability, score]) => (score - center - slope * ability) ** 2))) : null;
    return [category, { center, slope, n: pairs.length, rmse }];
  }));
  return { default: shared, categories };
}

// The frozen hand baseline, never config/models.json: after an apply the table holds built scores, and
// fitting or keeping those would make every rebuild confirm its own output.
function handScore(input, route, category) {
  const score = input.handScores.routes[route]?.[category];
  return Number.isFinite(score) ? score : undefined;
}

const mapFor = (scoreMap, category) => scoreMap.categories[category] ?? scoreMap.default;

function mulberry32(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let value = Math.imul(seed ^ (seed >>> 15), seed | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function bootstrap(units, benchmarks, categories) {
  const { policy } = benchmarks;
  const { samples, seed } = policy.bootstrap;
  const random = mulberry32(seed);
  const families = [...groupBy(units, unit => unit.family).values()];
  const sampled = new Map();
  for (let index = 0; index < samples; index++) {
    const selection = families.flatMap(() => families[Math.floor(random() * families.length)]);
    const factors = fitFactors(selection, policy);
    if (!factors) continue;
    const cells = categoriesFor(selection, factors, benchmarks, categories);
    for (const [model, values] of cells) {
      if (!sampled.has(model)) sampled.set(model, Object.fromEntries(categories.map(category => [category, []])));
      for (const category of categories) {
        sampled.get(model)[category].push(values[category].ability * mapFor(policy.scoreMap, category).slope);
      }
    }
  }
  return sampled;
}

function traitsFor(rows, benchmarks) {
  const { specialty, cap } = benchmarks.policy.traitBonus;
  const applied = {};
  const listed = [];
  for (const row of rows) {
    if (row.level !== 'specialty') {
      listed.push(row.id);
      continue;
    }
    for (const category of benchmarks.traits[row.trait].categories) {
      applied[category] = (applied[category] ?? 0) + (row.direction === '+' ? specialty : -specialty);
    }
  }
  for (const key of Object.keys(applied)) applied[key] = clamp(applied[key], -cap, cap);
  return { applied, listed: listed.sort(compare) };
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// What one task at this effort costs against the same task at medium, as the router will see it: the curve
// measured on benchmarks first (it is what apply-scores adopts), else the curve the router uses today.
// null for an effort the router has no curve for, so no price at that effort is converted.
// A measured max curve is used as measured: the goal is the true medium price. That the router prices max as xhigh
// (and apply-scores adopts no max level) is a router approximation, not a reason to convert prices wrongly.
// The price key for a result that names no effort (a board's default setting).
const DEFAULT_EFFORT = '(default)';

function curveAt(input, curves, model, route, effort) {
  if (effort === 'medium') return 1;
  const level = effort === 'max' ? 'xhigh' : effort;
  if (!['low', 'high', 'xhigh'].includes(level)) return null;
  // Without a measured max, the measured xhigh: apply-scores adopts it, so a rebuild after --write converts alike.
  const measured = curves.get(model);
  for (const value of [measured?.[effort], measured?.[level]]) if (value > 0) return value;
  return effortCost({ id: route, efforts: [] }, level, input.thresholds ?? {});
}

// The table cost is a medium-effort task. Boards price most runs at high or max, so each price ratio is taken back
// to medium with both models' effort curves; the router applies the curve again for the effort it picks.
function costFor(units, input, model, route, rank, curves) {
  const { costReference, planFactor } = input.benchmarks.policy;
  const pool = input.table.models[route].pool;
  const reference = costReference.pools[pool];
  if (!reference || reference === model) return null;
  const refRoute = Object.keys(input.catalog.models[reference].routes).find(id => input.table.models[id].pool === pool);
  const curve = effort => [curveAt(input, curves, model, route, effort), curveAt(input, curves, reference, refRoute, effort)];
  // Prices at a named effort come first. Board-default prices (no effort named) fill in only when a model has too few
  // named pairs, so a new model is priced from the boards that rate it without moving the prices of rated models.
  const named = [], namedFamilies = new Set(), defaults = new Map();
  for (const unit of units) {
    const refPrices = unit.prices.get(reference);
    const prices = unit.prices.get(model);
    if (!refPrices || !prices) continue;
    const effort = [...prices.keys()].filter(key => key !== DEFAULT_EFFORT && refPrices.has(key) && curve(key).every(value => value > 0))
      .sort((a, b) => Number(b === 'medium') - Number(a === 'medium') || rank(a) - rank(b) || compare(a, b))[0];
    if (effort !== undefined) {
      const [own, theirs] = curve(effort);
      named.push(priceRatio(prices.get(effort), refPrices.get(effort), unit.unit) * theirs / own);
      namedFamilies.add(unit.family);
    } else if (prices.has(DEFAULT_EFFORT) && refPrices.get(DEFAULT_EFFORT) > 0) {
      // One default pair per benchmark family, so a run listed under two versions or two boards counts once. The choice
      // is a fixed order: benchmark id first, then its newest declared version (versions compare only within one benchmark).
      const seen = defaults.get(unit.family);
      const candidate = { benchmarkId: unit.benchmarkId ?? '', versionRank: unit.versionRank ?? -1, unit: unit.unit,
        own: prices.get(DEFAULT_EFFORT), ref: refPrices.get(DEFAULT_EFFORT) };
      const before = (a, b) => compare(a.benchmarkId, b.benchmarkId) || b.versionRank - a.versionRank || compare(b.unit, a.unit);
      if (!seen || before(candidate, seen) < 0) defaults.set(unit.family, candidate);
    }
  }
  let ratios = named;
  if (named.length < costReference.minPairs) {
    // A benchmark that already gave a named pair adds no default pair. Defaults assume both models ran the board's
    // default setting; when the estimates disagree by more than maxFallbackSpread, the cost is left as it is.
    const extra = [...defaults].filter(([family]) => !namedFamilies.has(family)).map(([, d]) => d.own / d.ref);
    ratios = [...named, ...extra];
    const spread = Math.max(...ratios) / Math.min(...ratios);
    if (extra.length && ratios.length >= costReference.minPairs && !(spread <= (costReference.maxFallbackSpread ?? 4))) return null;
  }
  if (ratios.length < costReference.minPairs) return null;
  const ratio = median(ratios);
  return {
    value: round(input.table.models[refRoute].cost * ratio * (planFactor.factors[route] ?? 1), 2),
    ratio, pairs: ratios.length, min: Math.min(...ratios), max: Math.max(...ratios)
  };
}

function priceRatio(price, baseline, unit) {
  if (baseline === 0) throw new Error('Cannot compute a price ratio with a zero baseline in ' + unit);
  return price / baseline;
}

function effortCostFor(units, model) {
  const byEffort = new Map();
  for (const unit of units) {
    const prices = unit.prices.get(model);
    if (!prices?.has('medium')) continue;
    for (const [effort, price] of prices) {
      if (effort === 'medium' || effort === DEFAULT_EFFORT) continue;
      if (!byEffort.has(effort)) byEffort.set(effort, []);
      byEffort.get(effort).push(priceRatio(price, prices.get('medium'), unit.unit));
    }
  }
  const results = [...byEffort].filter(([, ratios]) => ratios.length >= 2)
    .map(([effort, ratios]) => [effort, round(median(ratios), 2)]);
  return results.length ? Object.fromEntries(results) : null;
}

function confidenceFor(samples, independent, benchmarks, policy, requested) {
  const spread = samples.length ? sd(samples) : 0;
  let level = 'low';
  // One benchmark cannot disagree with itself, so its small spread proves nothing.
  if (samples.length && samples.length * 2 >= requested && benchmarks >= (policy.medium.minBenchmarks ?? 1)) {
    if (spread <= policy.high.maxSd && independent >= policy.high.minIndependent) level = 'high';
    else if (spread <= policy.medium.maxSd) level = 'medium';
  }
  return { spread, level };
}

// A hand score stands in for thin evidence only. From policy.confidence.medium.handBelow independent benchmarks on, boards
// that disagree still say more than an old guess: the score follows them and stays marked low.
const keepHand = (confidence, score, benchmarks, policy) => confidence === 'low' && Number.isFinite(score) &&
  !(benchmarks >= policy.confidence.medium.handBelow);

const COST_BASE = 'claude-opus-5-5';
const BASE_PRICE = Object.freeze({ input: 4, output: 20 });
const blend = price => (3 * price.input + price.output) / 4;

function catalogCosts(input, units, rank, curves, scored) {
  const prices = new Map(Object.entries(input.catalog.models).map(([id, model]) =>
    [id, id === COST_BASE ? BASE_PRICE : model.price]));
  const routeOf = id => Object.keys(input.catalog.models[id].routes)[0] ?? id;
  const ratio = (prices, refPrices, model, reference) => {
    const curve = (id, effort) => curveAt(input, curves, id, routeOf(id), effort);
    const efforts = [...prices.keys()].filter(effort => prices.get(effort) > 0 && refPrices.get(effort) > 0);
    efforts.sort((a, b) => Number(b === 'medium') - Number(a === 'medium') || rank(a) - rank(b) || compare(a, b));
    for (const effort of efforts) {
      if (effort === DEFAULT_EFFORT) continue;
      const own = curve(model, effort), base = curve(reference, effort);
      if (own > 0 && base > 0) return prices.get(effort) / refPrices.get(effort) * base / own;
    }
    if (efforts.includes(DEFAULT_EFFORT)) return prices.get(DEFAULT_EFFORT) / refPrices.get(DEFAULT_EFFORT);
  };
  const pairs = new Map(), measured = new Map([[COST_BASE, 10]]);
  for (const unit of units) {
    const reference = unit.prices.get(COST_BASE);
    if (!reference) continue;
    for (const [model, own] of unit.prices) {
      if (model === COST_BASE) continue;
      const value = ratio(own, reference, model, COST_BASE);
      if (!(value > 0) || !Number.isFinite(value)) continue;
      if (!pairs.has(model)) pairs.set(model, []);
      pairs.get(model).push(value);
    }
  }
  for (const [model, ratios] of pairs) measured.set(model, 10 * median(ratios));
  // A board without Opus can still use models with measured costs on boards that include Opus.
  const indirect = new Map();
  for (const unit of units) {
    const anchors = [...unit.prices].filter(([model]) => measured.has(model));
    for (const [model, own] of unit.prices) {
      if (measured.has(model)) continue;
      const estimates = anchors.map(([id, base]) => ratio(own, base, model, id) * measured.get(id))
        .filter(value => value > 0 && Number.isFinite(value));
      if (!estimates.length) continue;
      if (!indirect.has(model)) indirect.set(model, []);
      indirect.get(model).push(median(estimates));
    }
  }
  for (const [model, costs] of indirect) measured.set(model, median(costs));
  const tokens = [...scored].filter(model => prices.get(model) && measured.has(model))
    .map(model => measured.get(model) / 10 * blend(BASE_PRICE) / blend(prices.get(model)))
    .filter(value => value > 0 && Number.isFinite(value));
  const typical = tokens.length ? median(tokens) : 1;
  return new Map([...scored].map(model => {
    const price = prices.get(model);
    if (measured.has(model)) return [model, { price, cost: measured.get(model), costFrom: 'benchmark' }];
    const cost = price && 10 * (blend(price) / blend(BASE_PRICE)) * typical;
    return [model, { price, ...(cost > 0 && Number.isFinite(cost) ? { cost, costFrom: 'price' } : {}) }];
  }));
}

function build(input, { today, sha256, fitMap = false }) {
  const { errors } = validate(input, { today });
  if (errors.length) throw new Error(errors.join('\n'));
  const { benchmarks, catalog, table, traitsText } = input;
  const { policy } = benchmarks;
  if (!input.handScores?.routes || typeof input.handScores.routes !== 'object') throw new Error('data/hand-scores.json has no routes');
  const unknown = Object.keys(input.handScores.routes).filter(route => !table.models[route]);
  if (unknown.length) throw new Error('data/hand-scores.json names routes missing from config/models.json: ' + unknown.join(', '));
  if (!fitMap && !policy.scoreMap) throw new Error('Missing scoreMap; run --fit-map');
  const { units, dropped, rank } = collectUnits(input, today);
  const factors = fitFactors(units, policy);
  if (!factors) throw new Error('Cannot rescale the factor model: reference ability has no spread');
  const cells = categoriesFor(units, factors, benchmarks, table.categories);
  if (fitMap) return fitScoreMap(cells, input);
  const sampled = bootstrap(units, benchmarks, table.categories);
  const traits = groupBy(activeRows(traitsText).filter(row => row.expires >= today), row => row.model);
  // Per model the independent benchmarks behind it; versions and copies of one board belong to one family.
  const independent = new Map();
  for (const unit of units) for (const row of unit.observations.filter(row => row.w > 0 && row.independent)) {
    independent.set(row.model, (independent.get(row.model) ?? new Set()).add(unit.family));
  }
  const curves = new Map(Object.keys(catalog.models).map(model => [model, effortCostFor(units, model)]));
  // One global level shift fitted on the outcome replay (phase 5); --fit-map leaves it alone. Hand-kept cells do not move.
  const intercept = policy.replayIntercept?.value ?? 0;
  const models = {};
  const catalogScores = {};
  const catalogPrices = collectUnits(input, today, { includeSparse: true });
  const listCosts = catalogCosts(input, catalogPrices.units, catalogPrices.rank, curves, [...cells.keys()]);
  const routed = new Set();
  for (const [model, { routes }] of Object.entries(catalog.models)) {
    for (const route of Object.keys(routes)) routed.add(route);
    const modelCells = cells.get(model);
    if (!modelCells && Object.keys(routes).length) throw new Error('No usable observations for catalog model ' + model);
    if (!modelCells) continue;
    const modelTraits = traitsFor(traits.get(model) ?? [], benchmarks);
    const data = {
      catalog: model, theta: factors.theta.get(model), computed: {}, sd: {}, confidence: {}, evidence: {},
      traits: modelTraits, effortCost: curves.get(model)
    };
    for (const [category, cell] of Object.entries(modelCells)) {
      const { center, slope } = mapFor(policy.scoreMap, category);
      const bonus = modelTraits.applied[category] ?? 0;
      data.computed[category] = round(clamp(center + intercept + slope * cell.ability + bonus, 0, 10), 1);
      const { spread, level } = confidenceFor(sampled.get(model)?.[category] ?? [],
        cell.independent, independent.get(model)?.size ?? 0, policy.confidence, policy.bootstrap.samples);
      data.sd[category] = spread;
      data.confidence[category] = level;
      data.evidence[category] = cell.evidence;
    }
    catalogScores[model] = { scores: data.computed, confidence: data.confidence, ...listCosts.get(model) };
    for (const route of Object.keys(routes)) {
      const scores = {};
      const keptCells = [];
      for (const [category, computed] of Object.entries(data.computed)) {
        const hand = handScore(input, route, category);
        const kept = keepHand(data.confidence[category], hand, independent.get(model)?.size ?? 0, policy);
        scores[category] = kept ? hand : computed;
        if (kept) keptCells.push(category);
      }
      models[route] = { ...data, scores, kept: keptCells, cost: costFor(units, input, model, route, rank, curves) };
      if (keptCells.length) models[route].provisional = true;
    }
  }
  // Plans that bill by token at list price: the cost of their routes is the measured one of the model itself.
  for (const [route, { pool, cost }] of Object.entries(table.models)) {
    const listed = cost !== 0 && policy.routeCost?.listPrice?.includes(pool) && listCosts.get(models[route]?.catalog)?.cost;
    if (listed > 0) models[route].cost = { value: round(listed, 2), from: 'list price', factor: 1 };
  }
  // The same model through another plan: its cost follows the cost on its own route, so new prices reach both.
  for (const [route, { from, factor }] of Object.entries(policy.routeCost?.factors ?? {})) {
    models[route].cost = { value: round((models[from].cost?.value ?? table.models[from].cost) * factor, 2), from, factor };
  }
  return {
    today, inputs: { evidence: sum(units.map(unit => unit.observations.length)), units: units.length, sha256 },
    scoreMap: policy.scoreMap, ...(policy.replayIntercept ? { replayIntercept: policy.replayIntercept.value } : {}),
    models, catalog: catalogScores, unscored: Object.keys(table.models).filter(id => !routed.has(id)).sort(compare), dropped
  };
}

function report(output, table) {
  const categories = table.categories;
  const rows = [
    '| Pool | Route | ' + categories.join(' | ') + ' | Cost |',
    '|' + ' --- |'.repeat(categories.length + 3)
  ];
  const changes = [];
  const costChanges = [];
  const entries = Object.entries(output.models).sort(([a], [b]) =>
    compare(table.models[a].pool, table.models[b].pool) || compare(a, b));
  for (const [id, model] of entries) {
    const old = table.models[id];
    const scores = categories.map(category => {
      const before = old.scores?.[category];
      const after = model.scores[category];
      const change = (before ?? 'None') + ' -> ' + after;
      if (Math.abs(round(after - before, 1)) >= 1) changes.push('- ' + id + ' (' + category + '): ' + change);
      return change + ' (' + (model.kept.includes(category) ? 'kept' : model.confidence[category]) + ')';
    });
    const cost = model.cost;
    const costLine = old.cost + ' -> ' + (cost?.value ?? old.cost) +
      (cost ? cost.from ? ' (' + cost.from + ' x ' + cost.factor + ')' : ' (' + round(cost.ratio, 2) + 'x, ' + cost.pairs + ' pairs)' : '');
    if (cost && old.cost > 0) {
      const percent = 100 * (cost.value - old.cost) / old.cost;
      if (Math.abs(percent) >= 25) costChanges.push('- ' + id + ': ' + costLine + ' (' + round(percent, 1) + '%)');
    }
    rows.push('| ' + [old.pool, id, ...scores, costLine].join(' | ') + ' |');
  }
  return [
    ...rows, '', '## Changes of 1 point or more', '', ...(changes.length ? changes : ['None.']),
    '', '## Cost changes of 25% or more', '', ...(costChanges.length ? costChanges : ['None.']),
    '', '## Dropped units', '', ...(output.dropped.length ? output.dropped.map(({ unit, reason }) => '- ' + unit + ': ' + reason) : ['None.']),
    '', '## Score map', '', ...['default', ...categories].map(category => {
      const { center, slope } = mapFor(output.scoreMap, category);
      return '- ' + category + ': center ' + center + ', slope ' + slope;
    }),
    '- ' + output.scoreMap.reason,
    ...(output.replayIntercept ? ['- replay intercept: ' + output.replayIntercept + ' added to every built score'] : [])
  ].join('\n');
}

// Fit values carry six decimals: Math.log and Math.exp differ in the last bits between platforms (macOS on ARM),
// and the checked-in file must build byte for byte everywhere.
function sorted(value, roundNumbers = true) {
  if (Array.isArray(value)) return value.map(item => sorted(item, roundNumbers));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort(compare).map(key => [key, sorted(value[key], roundNumbers && key !== 'catalog')]));
  }
  if (roundNumbers && typeof value === 'number' && !Number.isInteger(value)) return round(value, 6);
  return value;
}

function main(argv = process.argv.slice(2)) {
  let root = path.resolve(__dirname, '..');
  let today = new Date().toISOString().slice(0, 10);
  let out;
  let fitMap = false;
  let printReport = false;
  try {
    for (let index = 0; index < argv.length; index++) {
      const flag = argv[index];
      if (flag === '--fit-map') fitMap = true;
      else if (flag === '--report') printReport = true;
      else {
        const value = argv[++index];
        if (!value || value.startsWith('--')) throw new Error('Expected a value for ' + flag);
        if (flag === '--root') root = path.resolve(value);
        else if (flag === '--out') out = path.resolve(value);
        else if (flag === '--today') today = value;
        else throw new Error('Unknown option: ' + flag);
      }
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(today) || !Number.isFinite(Date.parse(today)) ||
        new Date(today).toISOString().slice(0, 10) !== today) throw new Error('--today must be a real YYYY-MM-DD date');
    const { input, sha256 } = readInput(root);
    const result = build(input, { today, sha256, fitMap });
    if (fitMap) console.log(JSON.stringify(result));
    else {
      fs.writeFileSync(out ?? path.join(root, 'data/scores.generated.json'), JSON.stringify(sorted(result), null, 2) + '\n');
      if (printReport) console.log(report(result, input.table));
    }
    return 0;
  } catch (failure) {
    for (const message of failure.message.split('\n')) console.error('error: ' + message);
    return 1;
  }
}

module.exports = {
  activeRows, bootstrap, build, categoriesFor, collectUnits, confidenceFor, costFor, curveAt, effortCostFor,
  fitFactors, fitScoreMap, main, readInput, report, traitsFor, transform, weight
};
if (require.main === module) process.exitCode = main();
