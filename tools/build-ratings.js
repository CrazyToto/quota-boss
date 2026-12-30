#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { categories } = require('../config/models.json');
const { strictJson } = require('../scripts/catalog');
const { date, reserved, validPrice } = require('./evidence');
const { validatePayload, MAX_NAMES } = require('../scripts/ratings');

const root = path.resolve(__dirname, '..');
const DAY = 86400000;
const MAX_BYTES = 2 * 1024 * 1024;
const ID = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const validId = id => typeof id === 'string' && ID.test(id) && !reserved(id);
// A name with a colon is a variant (:free, :thinking, :low-cost) with its own price, so it never stands for the model.
const validName = name => typeof name === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(name) && !reserved(name);
const key = id => typeof id === 'string' ? id.slice(id.lastIndexOf('/') + 1).toLowerCase().replace(/[._ ]/g, '-') : '';
const plain = value => value !== null && typeof value === 'object' &&
  [null, Object.prototype].includes(Object.getPrototypeOf(value));
const cost = value => Number.isFinite(value) && value > 0 && value <= Number.MAX_SAFE_INTEGER;
const round = value => Number(value.toFixed(1));
const has = (obj, field) => Object.hasOwn(obj, field);

function fields(value, required, optional = []) {
  return plain(value) && required.every(field => has(value, field)) &&
    Object.keys(value).every(field => required.includes(field) || optional.includes(field));
}

function metadata(now) {
  const issued = new Date(now).toISOString().slice(0, 10);
  const expires = new Date(Date.parse(issued) + 35 * DAY).toISOString().slice(0, 10);
  return { sequence: Math.floor(now / 60000), issued, expires };
}

function validateRatings(payload) {
  if (!fields(payload, ['format', 'sequence', 'issued', 'expires', 'models', 'routes'], ['minClient']) ||
      payload.format !== 1 || !Number.isSafeInteger(payload.sequence) || payload.sequence < 1 ||
      !date(payload.issued) || !date(payload.expires) || payload.expires <= payload.issued ||
      (has(payload, 'minClient') && (typeof payload.minClient !== 'string' || !/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(payload.minClient))) ||
      !plain(payload.models) || !plain(payload.routes)) throw new Error('Invalid ratings metadata or maps');
  const names = new Set();
  const scores = rating => fields(rating.scores, categories) && fields(rating.confidence, categories) &&
    categories.every(category => {
      const score = rating.scores[category];
      return Number.isFinite(score) && score >= 0 && score <= 10 && score === round(score) &&
        ['high', 'medium', 'low'].includes(rating.confidence[category]);
    });
  for (const [id, model] of Object.entries(payload.models)) {
    if (!validId(id) || !fields(model, ['names', 'scores', 'confidence', 'cost', 'price']) ||
        !scores(model) || !cost(model.cost) || !validPrice(model.price) ||
        !Array.isArray(model.names) || !model.names.length || !model.names.every(validName)) {
      throw new Error('Invalid model rating for ' + (validId(id) ? id : 'invalid id'));
    }
    for (const name of model.names) {
      if (names.has(name)) throw new Error('Duplicate rating name: ' + name);
      names.add(name);
    }
  }
  for (const [id, route] of Object.entries(payload.routes)) {
    if (!validId(id) || !fields(route, ['scores', 'confidence'], ['cost']) ||
        !scores(route) || has(route, 'cost') && !cost(route.cost)) {
      throw new Error('Invalid route rating for ' + (validId(id) ? id : 'invalid id'));
    }
  }
  // The clients' own check has the last word: what it rejects would leave every installation on its old ratings.
  return validatePayload(payload, { remote: true });
}

function buildRatings(scores, catalog, { now = Date.now() } = {}) {
  if (!plain(scores?.catalog) || !plain(scores?.models) || !plain(catalog?.models)) {
    throw new Error('Invalid generated scores or catalog');
  }
  const canonical = new Map(), owners = new Map(), namesByModel = new Map(), uses = new Map();
  const ratings = Object.entries(scores.catalog).filter(([, model]) => {
    if (!plain(model)) throw new Error('Invalid generated model score');
    return model.price !== undefined && model.cost !== undefined;
  });
  for (const [id] of ratings) {
    if (!validId(id) || !has(catalog.models, id) || !plain(catalog.models[id])) throw new Error('Unknown catalog id in generated scores');
    const name = key(id);
    if (canonical.has(name)) throw new Error('Duplicate canonical rating name: ' + name);
    canonical.set(name, id);
    const aliasMap = catalog.models[id].aliases ?? {};
    if (!plain(aliasMap)) throw new Error('Invalid catalog aliases');
    const aliases = Object.values(aliasMap);
    if (aliases.some(list => !Array.isArray(list) || list.some(alias => typeof alias !== 'string'))) throw new Error('Invalid catalog aliases');
    const spelled = aliases.flat().map(key).filter(validName);
    for (const alias of spelled) uses.set(alias, (uses.get(alias) ?? 0) + 1);
    const names = new Set([name, ...spelled]);
    namesByModel.set(id, names);
    for (const name of names) {
      if (!owners.has(name)) owners.set(name, new Set());
      owners.get(name).add(id);
    }
  }
  const buildCells = rating => ({
    scores: Object.fromEntries(Object.entries(rating.scores).map(([category, value]) => [category, round(value)])),
    confidence: rating.confidence
  });
  const models = Object.fromEntries(ratings.map(([id, model]) => [id, {
    // The model's own name, then the spellings most sites use.
    names: [...namesByModel.get(id)].filter(name => canonical.has(name) ? canonical.get(name) === id : owners.get(name).size === 1)
      .sort((a, b) => (canonical.get(b) === id) - (canonical.get(a) === id) || (uses.get(b) ?? 0) - (uses.get(a) ?? 0) || (a < b ? -1 : 1)).slice(0, MAX_NAMES).sort(),
    ...buildCells(model), cost: Math.max(0.01, model.cost), price: model.price
  }]));
  const routes = Object.fromEntries(Object.entries(scores.models).flatMap(([id, route]) => {
    if (!plain(route) || has(route, 'provisional') && typeof route.provisional !== 'boolean' ||
        route.cost != null && (!plain(route.cost) || !Number.isFinite(route.cost.value) || route.cost.value < 0)) {
      throw new Error('Invalid generated route score');
    }
    if (route.provisional) return [];
    return [[id, { ...buildCells(route), ...(route.cost?.value > 0 ? { cost: route.cost.value } : {}) }]];
  }));
  return validateRatings({ format: 1, ...metadata(now), models, routes });
}

const MAX_STEP = 1.5;
const MAX_COST_FACTOR = 2.5;

/**
 * One publication moves a score by at most 1.5 points and a cost by at most 2.5 times, so a slip in a source does little
 * harm, and a true jump arrives over the next weeks without anybody having to step in. Many jumps at once, or many models
 * gone, mean a broken source: the reasons say so and nothing is published. Returns { payload, notes, reasons }.
 */
function limitChanges(next, previous) {
  const payload = structuredClone(validateRatings(next));
  validateRatings(previous);
  const notes = [], reasons = [];
  let shared = 0, held = 0;
  const limit = (label, before, after) => {
    const found = notes.length;
    for (const category of categories) {
      const step = Math.round(after.scores[category] * 10) - Math.round(before.scores[category] * 10);
      if (Math.abs(step) <= MAX_STEP * 10) continue;
      const value = round(before.scores[category] + Math.sign(step) * MAX_STEP);
      notes.push(label + ' ' + category + ' would move from ' + before.scores[category] + ' to ' + after.scores[category] + ', limited to ' + value);
      after.scores[category] = value;
    }
    if (before.cost !== undefined && after.cost !== undefined && Math.max(after.cost, before.cost) / Math.min(after.cost, before.cost) > MAX_COST_FACTOR) {
      const value = after.cost > before.cost ? before.cost * MAX_COST_FACTOR : before.cost / MAX_COST_FACTOR;
      notes.push(label + ' cost would move from ' + before.cost + ' to ' + after.cost + ', limited to ' + value);
      after.cost = value;
    }
    shared++;
    if (notes.length > found) held++;
  };
  const count = Object.keys(previous.models).length;
  let retained = 0;
  for (const [id, before] of Object.entries(previous.models)) {
    if (!has(payload.models, id)) { notes.push('Rated model disappeared: ' + id); continue; }
    retained++;
    limit('Model ' + id, before, payload.models[id]);
  }
  for (const [id, before] of Object.entries(previous.routes)) if (has(payload.routes, id)) limit('Route ' + id, before, payload.routes[id]);
  if (retained * 5 < count * 4) reasons.push('Only ' + retained + ' of ' + count + ' previous models remain (minimum 80%)');
  if (held > 5 && held * 5 > shared) reasons.push(held + ' of ' + shared + ' ratings jumped at once (maximum 20%)');
  return { payload: validateRatings(payload), notes, reasons };
}

function readJson(file, limit = MAX_BYTES) {
  const stat = fs.statSync(file);
  if (!stat.isFile() || stat.size > limit) throw new Error('Invalid file or size for ' + path.basename(file));
  const bytes = fs.readFileSync(file);
  if (bytes.length > limit) throw new Error('File is too large: ' + path.basename(file));
  return strictJson(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
}

function main(argv = process.argv.slice(2)) {
  try {
    const options = new Map();
    for (let i = 0; i < argv.length; i += 2) {
      const [flag, value] = argv.slice(i, i + 2);
      if (!['--scores', '--catalog', '--out', '--check', '--validate'].includes(flag) || options.has(flag) || !value || value.startsWith('--')) {
        throw new Error('Usage: node tools/build-ratings.js [--scores <json>] [--catalog <json>] [--out <json>] [--check <previous.json>] | --validate <ratings.json>');
      }
      options.set(flag, value);
    }
    if (options.has('--validate') && options.size !== 1) throw new Error('--validate takes only a ratings file');
    let payload = options.has('--validate') ? validateRatings(readJson(options.get('--validate'))) :
      buildRatings(readJson(options.get('--scores') ?? path.join(root, 'data/scores.generated.json')),
        readJson(options.get('--catalog') ?? path.join(root, 'data/catalog.json')));
    if (options.has('--check')) {
      const limited = limitChanges(payload, readJson(options.get('--check')));
      for (const line of [...limited.notes, ...limited.reasons]) console.error(line);
      if (limited.reasons.length) return 3;
      payload = limited.payload;
    }
    if (!options.has('--validate')) {
      const text = JSON.stringify(payload, null, 2) + '\n';
      if (options.has('--out')) fs.writeFileSync(options.get('--out'), text);
      else process.stdout.write(text);
    }
    return 0;
  } catch (failure) {
    console.error('error: ' + failure.message);
    return 1;
  }
}

module.exports = { buildRatings, limitChanges, validateRatings, metadata, readJson, main, key, DAY, MAX_BYTES };
if (require.main === module) process.exitCode = main();
