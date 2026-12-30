#!/usr/bin/env node
'use strict';

// Adopts data/scores.generated.json into the shipped table: scores, confidence and benchmark cost into
// config/models.json, measured effort cost levels into config/thresholds.json effortCostByModel.
// A dry run by default: it prints every change. --write changes config/ in place, only after the owner has
// reviewed the old-vs-new comparison. --out <dir> writes both files to another folder instead, e.g. for a replay.
// A rebuild after --write is stable: build-scores keeps and fits only the frozen hand scores in data/hand-scores.json,
// and converts prices with the measured effort curves first, the ones --write adopts.

const fs = require('node:fs');
const path = require('node:path');
const { CATEGORIES } = require('../scripts/lib');
const { readInput } = require('./build-scores');

const LEVELS = ['high', 'medium', 'low'];
// effortCost() in scripts/route.js reads max as xhigh and medium is 1 by definition.
const EFFORTS = ['low', 'high', 'xhigh'];
// Evidence weights decay with the build date, so a build older than this is rebuilt before it is adopted.
const MAX_BUILD_AGE_DAYS = 7;
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const positive = value => typeof value === 'number' && Number.isFinite(value) && value > 0;

/** Pure: returns the new models and thresholds objects and a readable list of changes. */
function apply(generated, models, thresholds) {
  if (!generated?.models || typeof generated.models !== 'object') throw new Error('scores.generated.json has no models');
  const nextModels = structuredClone(models);
  const nextThresholds = structuredClone(thresholds);
  const changes = [];
  for (const id of Object.keys(generated.models).sort()) {
    const entry = generated.models[id];
    const model = nextModels.models?.[id];
    if (!model) { changes.push(id + ': not in config/models.json, skipped'); continue; }
    const scores = { ...model.scores };
    const confidence = {};
    for (const category of CATEGORIES) {
      const score = entry.scores?.[category];
      if (score === undefined || score === null) continue;
      if (typeof score !== 'number' || !Number.isFinite(score) || score < 0 || score > 10) throw new Error(id + ': invalid score for ' + category);
      if (!LEVELS.includes(entry.confidence?.[category])) throw new Error(id + ': invalid confidence for ' + category);
      if (scores[category] !== score) changes.push(id + ' ' + category + ': ' + (scores[category] ?? '-') + ' -> ' + score + ' (' + entry.confidence[category] + ')');
      scores[category] = score;
      confidence[category] = entry.confidence[category];
    }
    // Confidence moves routing too (prior strength, critical gate), so every added, changed or dropped level is listed.
    for (const category of CATEGORIES) {
      const before = model.confidence?.[category], after = confidence[category];
      if (before !== after) changes.push(id + ' ' + category + ' confidence: ' + (before ?? '-') + ' -> ' + (after ?? '-'));
    }
    // Keep the key order of the entry: confidence goes right after scores.
    const rebuilt = {};
    for (const [key, value] of Object.entries(model)) {
      if (key === 'confidence') continue;
      rebuilt[key] = key === 'scores' ? scores : value;
      if (key === 'scores' && Object.keys(confidence).length) rebuilt.confidence = confidence;
    }
    // A free route (cost 0) stays free; the benchmark cost is a ratio inside a paid pool.
    if (positive(entry.cost?.value) && model.cost !== 0 && model.cost !== entry.cost.value) {
      changes.push(id + ' cost: ' + model.cost + ' -> ' + entry.cost.value + ' (' + (entry.cost.from ? entry.cost.from + ' x ' + entry.cost.factor : entry.cost.pairs + ' pairs') + ')');
      rebuilt.cost = entry.cost.value;
    }
    nextModels.models[id] = rebuilt;
    const curve = entry.effortCost;
    if (curve && typeof curve === 'object') {
      for (const effort of EFFORTS) {
        if (!positive(curve[effort])) continue;
        nextThresholds.effortCostByModel ??= {};
        const old = nextThresholds.effortCostByModel[id]?.[effort];
        if (old === curve[effort]) continue;
        changes.push(id + ' effort ' + effort + ': ' + (old ?? '-') + ' -> ' + curve[effort]);
        nextThresholds.effortCostByModel[id] = { ...nextThresholds.effortCostByModel[id], [effort]: curve[effort] };
      }
    }
  }
  return { models: nextModels, thresholds: nextThresholds, changes };
}

function main(argv = process.argv.slice(2)) {
  let root = path.resolve(__dirname, '..');
  let out;
  let write = false;
  let today = new Date().toISOString().slice(0, 10);
  try {
    for (let index = 0; index < argv.length; index++) {
      const flag = argv[index];
      if (flag === '--write') write = true;
      else {
        const value = argv[++index];
        if (!value || value.startsWith('--')) throw new Error('Expected a value for ' + flag);
        if (flag === '--root') root = path.resolve(value);
        else if (flag === '--out') out = path.resolve(value);
        else if (flag === '--today') today = value;
        else throw new Error('Unknown option: ' + flag);
      }
    }
    if (write && out) throw new Error('Use --write or --out, not both');
    // The real date decides what goes into config/; --today is only for dry runs, --out replays and tests.
    if (write && today !== new Date().toISOString().slice(0, 10)) throw new Error('--today cannot be used with --write');
    const generated = readJson(path.join(root, 'data/scores.generated.json'));
    // Never adopt scores built from other inputs than the ones in the repo now.
    if (generated.inputs?.sha256 !== readInput(root).sha256) throw new Error('data/scores.generated.json is stale: run node tools/build-scores.js first');
    const age = (Date.parse(today) - Date.parse(generated.today)) / 86400000;
    if (!(age >= 0 && age <= MAX_BUILD_AGE_DAYS)) {
      throw new Error('data/scores.generated.json was built for ' + generated.today + ', not within ' + MAX_BUILD_AGE_DAYS +
        ' days before ' + today + ': run node tools/build-scores.js first');
    }
    const result = apply(generated, readJson(path.join(root, 'config/models.json')), readJson(path.join(root, 'config/thresholds.json')));
    for (const line of result.changes) console.log(line);
    const target = write ? path.join(root, 'config') : out;
    if (!target) {
      console.log('Dry run: ' + result.changes.length + ' changes, nothing written. Use --write after review, or --out <dir>.');
      return 0;
    }
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, 'models.json'), JSON.stringify(result.models, null, 2) + '\n');
    fs.writeFileSync(path.join(target, 'thresholds.json'), JSON.stringify(result.thresholds, null, 2) + '\n');
    console.log('Wrote ' + path.join(target, 'models.json') + ' and thresholds.json');
    return 0;
  } catch (failure) {
    console.error('error: ' + failure.message);
    return 1;
  }
}

module.exports = { apply, main };
if (require.main === module) process.exitCode = main();
