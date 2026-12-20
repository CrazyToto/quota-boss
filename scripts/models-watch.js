'use strict';

const fs = require('node:fs');
const { familyKey, newerFirst } = require('./lib');
const catalog = require('../data/catalog.json');
const { models: table } = require('../config/models.json');
const { benchmarks } = require('../data/benchmarks.json');

const USAGE = 'Usage: node tools/models-watch.js <models-dev.json> <openrouter.json> [--aa <aa.json>] [--today YYYY-MM-DD]';
const providers = { openai: 'openai', anthropic: 'anthropic', google: 'google', xai: 'xai', cognition: 'cognition' };
const day = 86400000;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const safe = value => String(value).replace(/[^A-Za-z0-9._:/@+-]/g, '?').slice(0, 120);
const normalize = id => id.toLowerCase().replace(/[. ]/g, '-');
const family = id => familyKey(normalize(id).replace(/(?<=\d)-(?=\d)/g, '.'));
const date = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
  && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;

function modelsAt(dev, provider) {
  return object(dev[provider]?.models) ? dev[provider].models : {};
}

/** Compare the free API's Intelligence Index against the newest evidence. */
function aaCandidates(models, aa, evidence, today) {
  const benchmark = 'aa-intelligence-index';
  const { versions, range } = benchmarks[benchmark];
  const version = versions.find(item => Number(item) === aa.intelligence_index_version);
  if (!version) return [];
  const latest = new Map(), ids = new Set(evidence.map(row => row.id));
  for (const row of evidence) {
    if (row.benchmark !== benchmark) continue;
    const previous = latest.get(row.model);
    if (!previous || row.date > previous.date || (row.date === previous.date && row.checked >= previous.checked)) {
      latest.set(row.model, row);
    }
  }
  const scores = new Map();
  for (const entry of aa.data) {
    const value = entry?.evaluations?.artificial_analysis_intelligence_index;
    if (!Number.isFinite(value) || value < range[0] || value > range[1]) continue;
    for (const alias of [entry.name, entry.slug, entry.id]) {
      if (typeof alias === 'string' && !scores.has(normalize(alias))) scores.set(normalize(alias), value);
    }
  }
  const rows = [];
  for (const [model, item] of Object.entries(models)) {
    const alias = (item.aliases?.['artificial-analysis'] || []).map(normalize).find(name => scores.has(name));
    if (alias === undefined) continue;
    const value = scores.get(alias), previous = latest.get(model);
    const id = benchmark + '-' + version + '/' + model + '/artificial-analysis/' + today;
    if (ids.has(id) || (previous?.version === version && previous.value === value)) continue;
    rows.push({ id, model, benchmark, version, value, harness: 'unknown', runner: 'independent',
      source: 'artificial-analysis', url: 'https://artificialanalysis.ai/leaderboards/models', date: today, checked: today });
  }
  return rows;
}

/** Find recent releases, family upgrades, missing aliases and optional AA changes. */
function check({ dev, aa, models = catalog.models, routing = table, evidence = [], today = new Date().toISOString().slice(0, 10) }) {
  const known = new Set(), ratedProviders = new Set(), families = new Map();
  const recent = [], newer = [], retired = [];
  for (const [id, model] of Object.entries(models)) {
    const provider = providers[model.vendor];
    if (provider) ratedProviders.add(provider);
    for (const alias of [id, ...Object.values(model.aliases || {}).flat()]) known.add(normalize(alias));
    for (const alias of model.aliases?.['models.dev'] || []) {
      const slash = alias.indexOf('/');
      const key = slash === -1 ? alias : alias.slice(slash + 1);
      const listed = modelsAt(dev, slash === -1 ? provider : alias.slice(0, slash));
      if (!Object.hasOwn(listed, key) || !object(listed[key]) || listed[key].status === 'deprecated') {
        retired.push({ id, alias });
      }
    }
  }
  for (const id of [...Object.keys(models), ...Object.values(routing).map(model => model.cliModel), ...Object.keys(routing)]) {
    if (typeof id !== 'string') continue;
    const key = family(id);
    if (!families.has(key) || newerFirst(id, families.get(key)) < 0) families.set(key, id);
  }
  const now = Date.parse(today);
  for (const provider of ratedProviders) {
    for (const [id, model] of Object.entries(modelsAt(dev, provider))) {
      if (!object(model) || model.status === 'deprecated' || [id, provider + '/' + id, model.name]
        .some(alias => typeof alias === 'string' && known.has(normalize(alias)))) continue;
      const released = model.release_date;
      if (!date(released) || Date.parse(released) < now - 120 * day || released > today) continue;
      const name = provider + '/' + id;
      recent.push({ name, date: released });
      const previous = families.get(family(id));
      if (previous && newerFirst(id, previous) < 0) newer.push({ name, previous });
    }
  }
  recent.sort((a, b) => b.date.localeCompare(a.date) || a.name.localeCompare(b.name));
  return { recent, newer, retired, aa: aa ? aaCandidates(models, aa, evidence, today) : undefined };
}

function format(result) {
  const sections = [
    ['New', result.recent.map(row => safe(row.name) + '  ' + row.date)],
    ['Newer in a family', result.newer.map(row => safe(row.name) + ' > ' + safe(row.previous))],
    ['Retired', result.retired.map(row => safe(row.id) + '  ' + safe(row.alias))]
  ];
  if (result.aa) sections.push(['AA candidate evidence (Artificial Analysis, https://artificialanalysis.ai/)', result.aa.map(row => JSON.stringify(row))]);
  const count = sections.reduce((total, [, rows]) => total + rows.length, 0);
  return ['Models watch: ' + count + ' findings', ...sections.flatMap(([title, rows]) => ['', title, ...(rows.length ? rows : ['  none'])])].join('\n');
}

function read(file) {
  const stat = fs.statSync(file);
  if (!stat.isFile() || stat.size > 50 * 1024 * 1024) throw new Error('size');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function command(args) {
  const [devFile, routerFile, ...flags] = args;
  const options = new Map();
  for (let i = 0; i < flags.length; i += 2) {
    const [flag, value] = flags.slice(i, i + 2);
    if (!['--aa', '--today'].includes(flag) || !value || value.startsWith('--') || options.has(flag)) return { text: USAGE, code: 2 };
    options.set(flag, value);
  }
  const today = options.get('--today');
  if (!devFile || !routerFile || devFile.startsWith('--') || routerFile.startsWith('--')
    || (today !== undefined && !date(today))) return { text: USAGE, code: 2 };
  try {
    const dev = read(devFile), router = read(routerFile), aa = options.has('--aa') ? read(options.get('--aa')) : undefined;
    if (!object(dev) || !Object.values(dev).every(provider => object(provider?.models))
      || !Array.isArray(router?.data) || (options.has('--aa') && (!Array.isArray(aa?.data)
        || !Number.isFinite(aa.intelligence_index_version)))) {
      return { text: 'Invalid model list shape.', code: 2 };
    }
    const evidence = aa ? fs.readFileSync(require.resolve('../data/evidence.jsonl'), 'utf8').split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line)) : [];
    return { text: format(check({ dev, aa, evidence, today })), code: 0 };
  } catch {
    return { text: 'Cannot read model lists: use local JSON files no larger than 50 MB.', code: 2 };
  }
}

module.exports = { check, format, command };
