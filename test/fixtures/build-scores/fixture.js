'use strict';

const today = '2026-03-01';
const website = 'https://example.com/results';
const jsonl = rows => rows.map(row => JSON.stringify(row) + '\n').join('');
const reason = 'Synthetic policy';
const setting = value => ({ value, reason });

function policy() {
  return {
    runnerWeights: { 'independent-our-harness': 1, independent: 0.5, vendor: 0.25, community: 0.25 },
    halfLifeDays: 180, staleDays: 60,
    referenceModels: { models: ['alpha', 'beta', 'gamma'], reason },
    oldVersionFactor: setting(0.5), effortPreference: { order: ['high', 'medium', 'low'], reason },
    thetaRidge: setting(0.25), lambdaK: setting(3), bootstrap: { samples: 30, seed: 1, reason },
    confidence: { high: { maxSd: 0.5, minIndependent: 2 }, medium: { maxSd: 1 }, reason },
    scoreMap: { default: { center: 5, slope: 2 }, categories: {}, reason }, traitBonus: { specialty: 0.3, cap: 0.5, reason },
    costReference: { pools: { primary: 'alpha' }, minPairs: 2, maxFallbackSpread: 4, reason },
    planFactor: { factors: { beta: 2 }, reason }
  };
}

function row(model, benchmark, value, fields = {}) {
  return {
    id: benchmark + '/' + model, model, benchmark, version: '2', value, harness: 'cli', runner: 'independent',
    source: 'site', url: website, checked: today, date: today, ...fields
  };
}

function fixture() {
  const ids = ['alpha', 'beta', 'gamma'];
  const categories = ['architecture', 'debugging', 'implementation', 'review', 'research', 'mechanical'];
  const models = Object.fromEntries(ids.map((id, index) => [id, {
    pool: index === 2 ? 'other' : 'primary', cost: 10 - index,
    scores: Object.fromEntries(categories.map(category => [category, 10 - index * 3]))
  }]));
  const suite = {
    name: 'Suite', measures: 'Coding', scale: 'fraction', versions: ['1', '2'], trust: 'tests',
    contamination: 'low', categories: { implementation: { weight: 1, reason } }
  };
  return {
    catalog: {
      harnesses: { cli: 'CLI', alternate: 'Alternate' }, unrated: { auto: 'Changes model' },
      models: Object.fromEntries(ids.map(id => [id, { vendor: 'vendor', routes: { [id]: 'cli' } }]))
    },
    benchmarks: {
      policy: policy(), sources: { site: { name: 'Site', url: website, license: 'Attribution' } },
      groups: { shared: { cap: 0.75, reason } },
      benchmarks: { one: structuredClone(suite), two: structuredClone(suite), three: structuredClone(suite) },
      traits: { frontend: { description: 'Builds interfaces', categories: ['implementation'] } }
    },
    evidenceText: jsonl(['one', 'two'].flatMap((benchmark, index) =>
      ids.map((id, model) => row(id, benchmark, [0.85, 0.5, 0.15][model] - index * 0.05)))),
    traitsText: '',
    table: { categories, models: { ...models, auto: { ...models.gamma } } },
    handScores: { reason, routes: Object.fromEntries(Object.entries(models).map(([id, model]) => [id, { ...model.scores }])) },
    thresholds: {}
  };
}

module.exports = { fixture, jsonl, policy, row, today, website };
