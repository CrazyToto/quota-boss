#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const catalogFile = 'data/catalog.json';
const benchmarksFile = 'data/benchmarks.json';
const evidenceFile = 'data/evidence.jsonl';
const traitsFile = 'data/traits.jsonl';
const tableFile = 'config/models.json';
const keyId = /^[a-z0-9][a-z0-9.-]*$/;
const lineId = /^[a-z0-9][a-z0-9._/-]*$/;
const runners = ['independent', 'vendor', 'community'];
const weightedRunners = ['independent-our-harness', ...runners];
const day = 86400000;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const own = (value, key) => Object.hasOwn(value, key);
const nonempty = value => typeof value === 'string' && value.trim().length > 0;
const matches = (value, pattern) => typeof value === 'string' && pattern.test(value) && value === value.trim();
const unit = value => Number.isFinite(value) && value >= 0 && value <= 1;
const positiveInteger = value => Number.isInteger(value) && value > 0;
const date = value => matches(value, /^\d{4}-\d{2}-\d{2}$/) &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
const reserved = value => ['__proto__', 'constructor', 'prototype'].includes(value);
const MAX_PRICE = 1000000;
const validPrice = value => object(value) && Object.keys(value).length === 2 && ['input', 'output'].every(key =>
  own(value, key) && Number.isFinite(value[key]) && value[key] >= 0 && value[key] <= MAX_PRICE)
  && (3 * value.input + value.output) / 4 > 0;

const benchmarkFor = (definitions, id) => own(definitions, id) ? definitions[id] : undefined;

function hostname(value) {
  if (!nonempty(value)) return '';
  try {
    const url = new URL(value);
    return url.protocol === 'https:' ? url.hostname : '';
  } catch {
    return '';
  }
}

function lines(value) {
  const result = value.replace(/\r/g, '').split('\n');
  if (result.at(-1) === '') result.pop();
  return result;
}

function validate(input, options) {
  const { catalog, benchmarks, evidenceText, traitsText, table } = input || {};
  const { today = new Date().toISOString().slice(0, 10) } = options || {};
  const errors = [];
  const warnings = [];
  const error = (at, message) => errors.push(at + ': ' + message);
  const warn = (at, message) => warnings.push(at + ': ' + message);
  const check = (at, field, valid, expected) => {
    if (!valid) error(at, field + ' must be ' + expected);
  };
  const record = (value, at, required = [], optional = []) => {
    if (!object(value)) {
      error(at, 'expected an object');
      return {};
    }
    for (const field of Object.keys(value)) {
      if (!required.includes(field) && !optional.includes(field)) error(at, 'unknown field ' + JSON.stringify(field));
    }
    for (const field of required) {
      if (!own(value, field)) error(at, 'missing field ' + JSON.stringify(field));
    }
    return value;
  };
  const map = (value, at) => {
    if (object(value)) return value;
    error(at, 'expected an object');
    return {};
  };
  const entries = (value, at, visit, ids = false) => {
    for (const [key, item] of Object.entries(map(value, at))) {
      const location = at + '.' + key;
      if (ids) check(location, 'id', matches(key, keyId) && !reserved(key), 'a lowercase id');
      visit(item, location, key);
    }
  };
  const reference = (at, label, value, keys) => {
    if (typeof value !== 'string' || !own(keys, value)) {
      error(at, 'unknown ' + label + ' ' + (typeof value === 'string' ? JSON.stringify(value) : '(expected a string)'));
      return false;
    }
    return true;
  };
  const string = (at, field, value) => check(at, field, nonempty(value), 'a non-empty string');
  const enumValue = (at, field, value, allowed) => check(at, field, allowed.includes(value), allowed.join(' or '));
  const checkDate = (at, field, value) => {
    check(at, field, date(value), 'a real YYYY-MM-DD date');
    return date(value);
  };

  check(tableFile, 'categories', Array.isArray(table?.categories) && table.categories.every(nonempty), 'an array of category names');
  const categories = new Set(Array.isArray(table?.categories) ? table.categories.filter(nonempty) : []);
  const tableModels = map(table?.models, tableFile + ': models');
  const config = record(benchmarks, benchmarksFile, ['policy', 'sources', 'groups', 'benchmarks', 'traits'], ['$comment']);
  const policyAt = benchmarksFile + ': policy';
  const scoreFields = {
    referenceModels: ['models'], oldVersionFactor: ['value'], effortPreference: ['order'], thetaRidge: ['value'],
    lambdaK: ['value'], bootstrap: ['samples', 'seed'], confidence: ['high', 'medium'], traitBonus: ['specialty', 'cap'],
    costReference: ['pools', 'minPairs', 'maxFallbackSpread'], planFactor: ['factors']
  };
  const policy = record(config.policy, policyAt, ['runnerWeights', 'halfLifeDays', 'staleDays', ...Object.keys(scoreFields)], ['scoreMap', 'replayIntercept', 'routeCost']);
  const weights = record(policy.runnerWeights, policyAt + '.runnerWeights', weightedRunners);
  for (const runner of weightedRunners) check(policyAt + '.runnerWeights', runner, unit(weights[runner]), 'in [0,1]');
  for (const field of ['halfLifeDays', 'staleDays']) check(policyAt, field, positiveInteger(policy[field]), 'a positive integer');

  const catalogModels = object(catalog?.models) ? catalog.models : {};
  const nonnegative = value => Number.isFinite(value) && value >= 0;
  const positive = value => Number.isFinite(value) && value > 0;
  const uniqueStrings = value => Array.isArray(value) && value.length > 0 && value.every(nonempty) &&
    new Set(value).size === value.length;
  const scorePolicy = {};
  if (own(policy, 'scoreMap')) scoreFields.scoreMap = ['default', 'categories'];
  if (own(policy, 'replayIntercept')) scoreFields.replayIntercept = ['value'];
  if (own(policy, 'routeCost')) scoreFields.routeCost = ['factors'];
  for (const [field, keys] of Object.entries(scoreFields)) {
    const at = policyAt + '.' + field;
    scorePolicy[field] = record(policy[field], at, [...keys, 'reason'], field === 'routeCost' ? ['listPrice'] : []);
    string(at, 'reason', scorePolicy[field].reason);
  }
  const at = field => policyAt + '.' + field;
  check(at('referenceModels'), 'models', uniqueStrings(scorePolicy.referenceModels.models), 'a non-empty array of unique model ids');
  if (Array.isArray(scorePolicy.referenceModels.models)) {
    for (const id of scorePolicy.referenceModels.models) reference(at('referenceModels'), 'catalog model', id, catalogModels);
  }
  check(at('effortPreference'), 'order', uniqueStrings(scorePolicy.effortPreference.order), 'a non-empty array of unique efforts');
  check(at('oldVersionFactor'), 'value', unit(scorePolicy.oldVersionFactor.value), 'in [0,1]');
  for (const field of ['thetaRidge', 'lambdaK']) check(at(field), 'value', positive(scorePolicy[field].value), 'positive');
  check(at('bootstrap'), 'samples', positiveInteger(scorePolicy.bootstrap.samples), 'a positive integer');
  check(at('bootstrap'), 'seed', Number.isInteger(scorePolicy.bootstrap.seed) && scorePolicy.bootstrap.seed >= 0 &&
    scorePolicy.bootstrap.seed <= 0xffffffff, 'an unsigned 32-bit integer');
  for (const level of ['high', 'medium']) {
    const location = at('confidence.' + level);
    const limit = record(scorePolicy.confidence[level], location, level === 'high' ? ['maxSd', 'minIndependent'] : ['maxSd'], level === 'medium' ? ['handBelow', 'minBenchmarks'] : []);
    check(location, 'maxSd', nonnegative(limit.maxSd), 'a non-negative number');
    for (const key of ['handBelow', 'minBenchmarks']) if (own(limit, key)) check(location, key, positiveInteger(limit[key]), 'a positive integer');
    if (level === 'high') check(location, 'minIndependent', positiveInteger(limit.minIndependent), 'a positive integer');
  }
  if (scorePolicy.scoreMap) {
    const checkLine = (line, location) => {
      check(location, 'center', Number.isFinite(line.center), 'a finite number');
      check(location, 'slope', Number.isFinite(line.slope), 'a finite number');
    };
    const location = at('scoreMap.default');
    checkLine(record(scorePolicy.scoreMap.default, location, ['center', 'slope']), location);
    entries(scorePolicy.scoreMap.categories, at('scoreMap.categories'), (value, location, category) => {
      if (!categories.has(category)) error(location, 'unknown category ' + JSON.stringify(category));
      const line = record(value, location, ['center', 'slope', 'n', 'rmse']);
      checkLine(line, location);
      check(location, 'n', Number.isSafeInteger(line.n) && line.n >= 0, 'a non-negative integer');
      check(location, 'rmse', line.n === 0 ? line.rmse === null : nonnegative(line.rmse),
        line.n === 0 ? 'null when n is zero' : 'a non-negative number');
    });
  }
  if (scorePolicy.replayIntercept) {
    check(at('replayIntercept'), 'value', Number.isFinite(scorePolicy.replayIntercept.value) &&
      Math.abs(scorePolicy.replayIntercept.value) <= 2, 'a number in [-2,2]');
  }
  for (const key of ['specialty', 'cap']) check(at('traitBonus'), key, nonnegative(scorePolicy.traitBonus[key]), 'a non-negative number');
  check(at('costReference'), 'minPairs', positiveInteger(scorePolicy.costReference.minPairs), 'a positive integer');
  check(at('costReference'), 'maxFallbackSpread', Number.isFinite(scorePolicy.costReference.maxFallbackSpread) && scorePolicy.costReference.maxFallbackSpread >= 1, 'a number of at least 1');
  entries(scorePolicy.costReference.pools, at('costReference.pools'), (id, location, pool) => {
    if (reference(location, 'catalog model', id, catalogModels)) {
      const routes = catalogModels[id]?.routes;
      check(location, 'reference model', object(routes) && Object.keys(routes).some(route => tableModels[route]?.pool === pool),
        'a model with a route in this pool');
    }
  }, true);
  entries(scorePolicy.planFactor.factors, at('planFactor.factors'), (factor, location, route) => {
    reference(location, 'table entry', route, tableModels);
    check(location, 'factor', positive(factor), 'positive');
  });
  if (scorePolicy.routeCost && own(scorePolicy.routeCost, 'listPrice')) {
    const pools = new Set(Object.values(tableModels).map(model => model?.pool));
    check(at('routeCost'), 'listPrice', uniqueStrings(scorePolicy.routeCost.listPrice) && scorePolicy.routeCost.listPrice.every(pool => pools.has(pool)), 'an array of unique provider ids of the table');
  }
  if (scorePolicy.routeCost) entries(scorePolicy.routeCost.factors, at('routeCost.factors'), (value, location, route) => {
    const item = record(value, location, ['from', 'factor']);
    reference(location, 'table entry', route, tableModels);
    check(location, 'factor', positive(item.factor), 'positive');
    const sameModel = Object.values(catalogModels).some(model => object(model?.routes) && own(model.routes, route) && own(model.routes, item.from));
    check(location, 'from', item.from !== route && sameModel && !own(scorePolicy.routeCost.factors, item.from), 'another route of the same model with a cost of its own');
  });

  entries(config.sources, benchmarksFile + ': sources', (value, at) => {
    const source = record(value, at, ['name', 'url', 'license']);
    string(at, 'name', source.name);
    string(at, 'license', source.license);
    check(at, 'url', hostname(source.url), 'an HTTPS URL');
  }, true);
  entries(config.groups, benchmarksFile + ': groups', (value, at) => {
    const group = record(value, at, ['cap', 'reason']);
    check(at, 'cap', unit(group.cap), 'in [0,1]');
    string(at, 'reason', group.reason);
  }, true);
  const benchmarkDefs = new Map();
  entries(config.benchmarks, benchmarksFile + ': benchmarks', (value, at, key) => {
    const benchmark = record(value, at, ['name', 'measures', 'scale', 'versions', 'trust', 'contamination', 'categories'],
      ['direction', 'range', 'group']);
    benchmarkDefs.set(key, benchmark);
    string(at, 'name', benchmark.name);
    string(at, 'measures', benchmark.measures);
    enumValue(at, 'scale', benchmark.scale, ['fraction', 'elo', 'score', 'log']);
    if (benchmark.scale === 'score' || own(benchmark, 'range')) {
      const range = benchmark.range;
      check(at, 'range', Array.isArray(range) && range.length === 2 && range.every(Number.isFinite) && range[0] < range[1],
        '[min, max] with finite min < max');
    }
    if (own(benchmark, 'direction')) enumValue(at, 'direction', benchmark.direction, ['higher', 'lower']);
    const versions = benchmark.versions;
    check(at, 'versions', Array.isArray(versions) && versions.length && versions.every(nonempty) &&
      new Set(versions).size === versions.length, 'a non-empty array of unique non-empty strings');
    enumValue(at, 'trust', benchmark.trust, ['tests', 'llm-judge', 'human-vote', 'exact']);
    enumValue(at, 'contamination', benchmark.contamination, ['low', 'medium', 'high']);
    if (own(benchmark, 'group')) reference(at, 'group', benchmark.group, object(config.groups) ? config.groups : {});
    if (object(benchmark.categories) && !Object.keys(benchmark.categories).length) error(at, 'categories must contain at least one category');
    entries(benchmark.categories, at + '.categories', (item, location, category) => {
      if (!categories.has(category)) error(location, 'unknown category ' + JSON.stringify(category));
      const weight = record(item, location, ['weight', 'reason']);
      check(location, 'weight', unit(weight.weight), 'in [0,1]');
      check(location, 'reason', nonempty(weight.reason) && !/[\r\n]/.test(weight.reason), 'a non-empty one-line string');
    });
  }, true);
  entries(config.traits, benchmarksFile + ': traits', (value, at) => {
    const trait = record(value, at, ['description', 'categories']);
    string(at, 'description', trait.description);
    check(at, 'categories', Array.isArray(trait.categories) && trait.categories.every(category => categories.has(category)),
      'an array of table categories');
  }, true);

  const inventory = record(catalog, catalogFile, ['harnesses', 'models', 'unrated'], ['$comment']);
  const harnesses = map(inventory.harnesses, catalogFile + ': harnesses');
  const models = map(inventory.models, catalogFile + ': models');
  const sources = object(config.sources) ? config.sources : {};
  const traits = object(config.traits) ? config.traits : {};
  const assignments = new Map();
  const aliases = new Map();
  const assign = (key, at) => {
    reference(at, 'table entry', key, tableModels);
    if (assignments.has(key)) error(at, 'duplicate table entry ' + JSON.stringify(key) + ' (also at ' + assignments.get(key) + ')');
    else assignments.set(key, at);
  };
  entries(harnesses, catalogFile + ': harnesses', (value, at) => string(at, 'description', value), true);
  entries(models, catalogFile + ': models', (value, at, modelId) => {
    const model = record(value, at, ['vendor', 'routes'], ['aliases', 'released', 'snapshot', 'price']);
    string(at, 'vendor', model.vendor);
    if (own(model, 'price')) check(at, 'price', validPrice(model.price), 'input and output USD per million tokens with a positive blend');
    if (own(model, 'released')) checkDate(at, 'released', model.released);
    if (own(model, 'snapshot')) string(at, 'snapshot', model.snapshot);
    entries(own(model, 'aliases') ? model.aliases : {}, at + '.aliases', (names, location, source) => {
      reference(location, 'alias source', source, sources);
      check(location, 'aliases', Array.isArray(names) && names.every(nonempty), 'an array of non-empty strings');
      if (!Array.isArray(names)) return;
      if (!aliases.has(source)) aliases.set(source, new Map());
      const owners = aliases.get(source);
      for (const name of names.filter(nonempty)) {
        if (owners.has(name) && owners.get(name) !== modelId) error(location, 'alias ' + JSON.stringify(name) + ' already belongs to ' + owners.get(name));
        else owners.set(name, modelId);
      }
    });
    entries(model.routes, at + '.routes', (harness, location, key) => {
      assign(key, location);
      reference(location, 'harness', harness, harnesses);
    });
  }, true);
  entries(inventory.unrated, catalogFile + ': unrated', (reason, at, key) => {
    assign(key, at);
    string(at, 'reason', reason);
  });
  for (const key of Object.keys(tableModels)) {
    if (!assignments.has(key)) error(catalogFile + ': models', 'missing table entry ' + JSON.stringify(key));
  }

  function readRows(text, file, required, optional, visit) {
    if (typeof text !== 'string') {
      error(file, 'expected JSONL text');
      return;
    }
    const seen = new Map();
    const replaced = new Set();
    const stale = [];
    for (const [index, raw] of lines(text).entries()) {
      const at = file + ':' + (index + 1);
      let value;
      try {
        value = JSON.parse(raw);
      } catch {
        error(at, 'invalid JSON');
        continue;
      }
      const row = record(value, at, ['id', 'model', 'checked', ...required], ['replaces', 'note', ...optional]);
      if (!object(value)) continue;
      const validId = matches(row.id, lineId);
      check(at, 'id', validId, 'a lowercase evidence or trait id');
      if (seen.has(row.id)) error(at, 'duplicate id ' + JSON.stringify(row.id));
      reference(at, 'model', row.model, models);
      if (checkDate(at, 'checked', row.checked) && row.checked > today) error(at, 'checked is after today');
      if (own(row, 'note')) check(at, 'note', typeof row.note === 'string' && [...row.note].length <= 300,
        'a string of at most 300 characters');
      if (own(row, 'replaces')) {
        if (!seen.has(row.replaces)) error(at, 'replaces must point to an earlier line');
        else if (replaced.has(row.replaces)) error(at, 'line ' + JSON.stringify(row.replaces) + ' is replaced more than once');
        else replaced.add(row.replaces);
      }
      visit(row, at, seen, stale);
      if (validId && !seen.has(row.id)) seen.set(row.id, row);
    }
    for (const { id, at } of stale) {
      if (!replaced.has(id)) warn(at, 'checked is older than ' + policy.staleDays + ' days');
    }
  }

  readRows(evidenceText, evidenceFile, ['benchmark', 'version', 'value', 'harness', 'runner', 'source', 'url', 'date'],
    ['n', 'effort', 'costPerTask', 'sameAs'], (row, at, seen, stale) => {
      const benchmark = benchmarkDefs.get(row.benchmark);
      if (!benchmark) error(at, 'unknown benchmark ' + JSON.stringify(row.benchmark));
      string(at, 'version', row.version);
      if (Array.isArray(benchmark?.versions)) {
        if (!benchmark.versions.includes(row.version)) error(at, 'unknown version ' + JSON.stringify(row.version));
        else if (row.version !== benchmark.versions.at(-1)) warn(at, 'version ' + JSON.stringify(row.version) + ' is not current');
      }
      check(at, 'value', Number.isFinite(row.value), 'a finite number');
      if (Number.isFinite(row.value)) {
        if (benchmark?.scale === 'fraction') check(at, 'value', unit(row.value), 'in [0,1]');
        if (benchmark?.scale === 'log') check(at, 'value', row.value > 0, 'positive for log scale');
        const range = benchmark?.range;
        if (benchmark?.scale === 'score' && Array.isArray(range) && range.length === 2 && range.every(Number.isFinite)) {
          check(at, 'value', row.value >= range[0] && row.value <= range[1], 'within the benchmark range');
        }
      }
      if (own(row, 'n')) check(at, 'n', positiveInteger(row.n), 'a positive integer');
      if (own(row, 'effort')) string(at, 'effort', row.effort);
      if (own(row, 'costPerTask')) check(at, 'costPerTask', Number.isFinite(row.costPerTask) && row.costPerTask >= 0, 'a non-negative number');
      if (row.harness !== 'unknown') reference(at, 'harness', row.harness, harnesses);
      enumValue(at, 'runner', row.runner, runners);
      reference(at, 'source', row.source, sources);
      check(at, 'url', hostname(row.url), 'an HTTPS URL');
      if (checkDate(at, 'date', row.date) && date(row.checked) && row.checked < row.date) error(at, 'checked is before date');
      if (own(row, 'sameAs')) {
        const target = seen.get(row.sameAs);
        if (!target) error(at, 'sameAs must point to an earlier line');
        else if (['model', 'benchmark', 'version'].some(field => row[field] !== target[field])) {
          error(at, 'sameAs must match the target model, benchmark and version');
        }
      }
      if (date(row.checked) && positiveInteger(policy.staleDays) &&
          Date.parse(today) - Date.parse(row.checked) > policy.staleDays * day) stale.push({ id: row.id, at });
    });

  readRows(traitsText, traitsFile, ['trait', 'direction', 'level', 'sources', 'expires'], [], (row, at) => {
    reference(at, 'trait', row.trait, traits);
    enumValue(at, 'direction', row.direction, ['+', '-']);
    enumValue(at, 'level', row.level, ['verified', 'specialty', 'anecdote']);
    check(at, 'sources', Array.isArray(row.sources) && row.sources.length > 0, 'a non-empty array');
    const hosts = new Set();
    if (Array.isArray(row.sources)) {
      for (const [index, value] of row.sources.entries()) {
        const location = at + ': sources[' + index + ']';
        const source = record(value, location, ['url', 'date']);
        const host = hostname(source.url);
        check(location, 'url', host, 'an HTTPS URL');
        if (host) hosts.add(host.replace(/^www\./, ''));
        checkDate(location, 'date', source.date);
      }
    }
    if (row.level === 'specialty' && hosts.size < 2) error(at, 'specialty needs sources with at least two different hostnames');
    if (checkDate(at, 'expires', row.expires)) {
      if (date(row.checked) && row.expires <= row.checked) error(at, 'expires must be later than checked');
      if (row.expires < today) warn(at, 'trait expired on ' + row.expires);
    }
  });
  return { errors, warnings };
}

function appendOnly(oldText, newText, file) {
  const current = lines(newText).filter(line => line !== '');
  const errors = [];
  let position = 0;
  for (const [index, line] of lines(oldText).entries()) {
    if (line === '') continue;
    if (current[position++] !== line) errors.push(file + ':' + (index + 1) + ': existing line changed, removed, or reordered');
  }
  return errors;
}

function main(argv = process.argv.slice(2)) {
  let root = path.resolve(__dirname, '..');
  let base;
  const errors = [];
  const warnings = [];
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (!['--root', '--base'].includes(flag) || !argv[i + 1] || argv[i + 1].startsWith('--')) {
      errors.push('CLI: expected --root <dir> or --base <git revision>, got ' + JSON.stringify(flag));
      break;
    }
    if (flag === '--root') root = path.resolve(argv[++i]);
    else base = argv[++i];
  }
  const read = (file, parse = false) => {
    try {
      const text = fs.readFileSync(path.join(root, file), 'utf8');
      return parse ? JSON.parse(text) : text;
    } catch (failure) {
      errors.push(file + ': ' + failure.message);
      return undefined;
    }
  };
  const git = args => spawnSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (!errors.length) {
    const input = {
      catalog: read(catalogFile, true), benchmarks: read(benchmarksFile, true),
      evidenceText: read(evidenceFile), traitsText: read(traitsFile), table: read(tableFile, true)
    };
    if (!errors.length) {
      const result = validate(input);
      errors.push(...result.errors);
      warnings.push(...result.warnings);
    }
    if (base !== undefined) {
      const revision = git(['rev-parse', '--verify', '--end-of-options', base + '^{tree}']);
      if (revision.status !== 0) errors.push('git: cannot resolve base ' + JSON.stringify(base) + ': ' +
        (revision.error?.message || revision.stderr?.trim() || 'git failed'));
      else {
        const tree = revision.stdout.trim();
        for (const [file, current] of [[evidenceFile, input.evidenceText], [traitsFile, input.traitsText]]) {
          if (current === undefined) continue;
          const previous = git(['show', tree + ':' + file]);
          if (previous.status === 0) errors.push(...appendOnly(previous.stdout, current, file));
          else {
            const entry = git(['ls-tree', tree, '--', file]);
            if (previous.error || entry.status !== 0 || entry.stdout.trim()) {
              errors.push(file + ': cannot read base: ' + (previous.error?.message || previous.stderr?.trim() || 'git failed'));
            }
          }
        }
      }
    }
  }
  for (const message of errors) console.error('error: ' + message);
  // One line per kind of warning: every old version of a board repeats the same one for each of its rows.
  const kinds = new Map();
  for (const message of warnings) {
    const [, at, text] = /^(.*?:\d+): (.*)$/s.exec(message) ?? [null, '', message];
    kinds.set(text, [...(kinds.get(text) ?? []), at]);
  }
  for (const [text, at] of kinds) console.warn('warning: ' + (at[0] ? at[0] + (at.length > 1 ? ' and ' + (at.length - 1) + ' more' : '') + ': ' : '') + text);
  console.log(errors.length + ' error(s), ' + warnings.length + ' warning(s)');
  return errors.length ? 1 : 0;
}

module.exports = { validate, appendOnly, main, benchmarkFor, validPrice, reserved, date, MAX_PRICE };
if (require.main === module) process.exitCode = main();
