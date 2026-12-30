#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { validate, benchmarkFor, validPrice, reserved, date, MAX_PRICE } = require('./evidence');
const { strictJson } = require('../scripts/catalog');

const root = path.resolve(__dirname, '..');
const MAX_BYTES = 50 * 1024 * 1024;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const get = (value, key) => object(value) && Object.hasOwn(value, key) ? value[key] : undefined;
const key = value => typeof value === 'string' ? value.trim().toLowerCase().replace(/[._ ]/g, '-') : '';
const tail = value => value.slice(value.lastIndexOf('/') + 1);
const slug = /^[a-z0-9][a-z0-9.-]{0,127}$/;
const qualified = /^[a-z0-9][a-z0-9.-]{0,127}\/[a-z0-9][a-z0-9._:-]{0,127}$/;
const special = /:(batch|tee|free)(?:$|:)/;
const effortSuffix = /_(minimal|low|medium|high|xhigh|max|ultra|unknown)$/i;
const vendorAt = provider => provider === 'x-ai' ? 'xai' : provider === 'qwen' ? 'alibaba' : provider;
const AA = [
  ['intelligence_index', 'aa-intelligence-index', '5.1', 'https://artificialanalysis.ai/leaderboards/models'],
  ['coding_agent_index', 'aa-coding-agent-index', '2.1', 'https://artificialanalysis.ai/agents/coding-agents']
];
const BOARDS = {
  // The ECI date column is the model's release date. The index is recomputed after release.
  'eci_scores.csv': { benchmark: 'epoch-eci', version: '1', name: 'Model', score: 'eci', dates: [], url: 'https://epoch.ai/eci' },
  // Epoch copies the boards of Cognition and Arena, so these rows belong to them: a second source would count twice.
  // Epoch's FrontierCode file holds revision 1.1 only (epoch.ai/benchmarks/frontiercode); 2.0 scores are much lower.
  'frontiercode_external.csv': { benchmark: 'frontiercode', version: '1.1', source: 'cognition', runBy: 'Cognition', score: 'Main score', dates: ['Run date', 'Last updated'] },
  'webdev_arena_external.csv': { benchmark: 'arena-webdev', version: '1', source: 'arena', harness: 'own', score: 'Arena Score', dates: ['Last updated'] },
  'terminalbench_external.csv': { benchmark: 'terminal-bench', version: '2.0', score: 'Accuracy mean', dates: ['Run date', 'Created'] },
  'deepswe_external.csv': { benchmark: 'deepswe', version: '1.1', score: 'Pass@1', dates: ['Run date', 'Last updated'], cost: 'Mean cost (USD)' }
};

function read(file, limit = MAX_BYTES) {
  const stat = fs.statSync(file);
  if (!stat.isFile() || stat.size > limit) throw new Error('Invalid file or size for ' + path.basename(file));
  const bytes = fs.readFileSync(file);
  if (bytes.length > limit) throw new Error('File is too large: ' + path.basename(file));
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

// RFC 4180 quoting, with either CRLF or LF records and an optional UTF-8 BOM.
function parseCsv(text) {
  if (typeof text !== 'string') throw new Error('Expected CSV text');
  const records = [];
  let record = [], field = '', quoted = false, closed = false;
  const finishField = () => { record.push(field); field = ''; closed = false; };
  for (let i = text.charCodeAt(0) === 0xfeff ? 1 : 0; i < text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') { field += char; i++; }
      else if (char === '"') { quoted = false; closed = true; }
      else field += char;
    } else if (char === ',') finishField();
    else if (char === '\n' || char === '\r') {
      if (char === '\r' && text[i + 1] === '\n') i++;
      finishField();
      records.push(record);
      record = [];
    } else if (char === '"' && !field && !closed) quoted = true;
    else if (char === '"' || closed) throw new Error('Invalid CSV quoting at record ' + (records.length + 1));
    else field += char;
  }
  if (quoted) throw new Error('Unclosed CSV quote at record ' + (records.length + 1));
  if (record.length || field || closed) { finishField(); records.push(record); }
  const headers = records.shift();
  if (!headers?.length || new Set(headers).size !== headers.length || headers.some(name => !name || reserved(name))) {
    throw new Error('Invalid CSV headers');
  }
  return records.map((fields, i) => {
    if (fields.length !== headers.length) throw new Error('Wrong CSV field count at record ' + (i + 2));
    return Object.fromEntries(headers.map((name, j) => [name, fields[j]]));
  });
}

function numeric(value, allowString = false) {
  if (allowString && typeof value === 'string' && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim())) {
    return Number(value);
  }
  return typeof value === 'number' ? value : NaN;
}

function dayOf(value) {
  if (typeof value !== 'string') return undefined;
  if (date(value)) return value;
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(value) && date(value.slice(0, 10)) && Number.isFinite(Date.parse(value))) {
    return value.slice(0, 10);
  }
}

function releasedAt(entry) {
  if (Number.isSafeInteger(entry.created) && entry.created >= 0 && entry.created < 253402300800) {
    return new Date(entry.created * 1000).toISOString().slice(0, 10);
  }
}

function active(entry, today) {
  const expiry = entry.expiration_date;
  const status = typeof entry.status === 'string' ? entry.status.toLowerCase() : entry.status;
  return !['deprecated', 'retired', 'expired'].includes(status) && entry.deprecated !== true
    && (expiry == null || (dayOf(expiry) && dayOf(expiry) > today));
}

function startOfWindow(today) {
  const year = +today.slice(0, 4) - 1;
  const candidate = String(year).padStart(4, '0') + today.slice(4);
  return date(candidate) ? candidate : candidate.slice(0, 8) + '28';
}

function indexNames(models, sources = [], routerNames = new Map()) {
  const lookup = new Map();
  for (const [id, model] of Object.entries(models)) {
    const aliases = sources.flatMap(source => get(model.aliases, source) ?? []);
    for (const name of [id, ...aliases, ...(routerNames.get(id) ?? [])]) {
      for (const normalized of [key(name), key(tail(name))]) {
        if (!normalized || reserved(normalized) || special.test(normalized)) continue;
        if (!lookup.has(normalized)) lookup.set(normalized, new Set());
        lookup.get(normalized).add(id);
      }
    }
  }
  return (names, vendor) => {
    const matches = new Set(names.flatMap(name => [...(lookup.get(key(name)) ?? [])])
      .filter(id => !vendor || models[id].vendor === vendor));
    return matches.size === 1 ? matches.values().next().value : undefined;
  };
}

function addAlias(model, source, name) {
  model.aliases ??= {};
  const names = model.aliases[source] ??= [];
  if (!names.includes(name)) names.push(name);
}

function exactAliases(models, source) {
  return new Map(Object.entries(models).flatMap(([id, model]) =>
    (get(model.aliases, source) ?? []).map(name => [name, id])));
}

function measurements(definitions, index, prefix = '') {
  return AA.flatMap(([field, benchmark, version, url]) => {
    const value = get(index, prefix + field);
    const suppliedVersion = get(index, field + '_version');
    const v = suppliedVersion === undefined ? version : String(suppliedVersion);
    const spec = benchmarkFor(definitions, benchmark);
    return spec?.versions.includes(v) && Number.isFinite(value) && value >= spec.range[0] && value <= spec.range[1]
      ? [{ benchmark, version: v, value, url }] : [];
  });
}

function routerPrice(entry) {
  const perMillion = field => Number((numeric(get(entry.pricing, field), true) * 1e6).toPrecision(15));
  const price = { input: perMillion('prompt'), output: perMillion('completion') };
  if (validPrice(price)) return price;
}

function importRouter(models, entries, definitions, measured, today, unmatched) {
  const resolve = indexNames(models);
  const exact = exactAliases(models, 'openrouter');
  const routerNames = new Map(), rows = [];
  const ids = new Set();
  const slugs = new Map();
  const newModels = [];
  const freshPrices = new Set();
  for (const entry of entries) {
    const name = get(entry, 'id');
    if (typeof name !== 'string' || !qualified.test(name) || special.test(name)) continue;
    const [provider, local] = name.split('/');
    const normalized = key(local);
    if (reserved(provider) || reserved(normalized) || !slug.test(normalized)) continue;
    if (ids.has(name)) throw new Error('Duplicate OpenRouter model id: ' + name);
    ids.add(name);
    if (!slugs.has(normalized)) slugs.set(normalized, new Set());
    const owners = slugs.get(normalized);
    owners.add(name);
    if (!active(entry, today)) continue;
    const vendor = vendorAt(provider);
    const results = measurements(definitions, get(entry.benchmarks, 'artificial_analysis'));
    const released = releasedAt(entry);
    const eligible = Array.isArray(entry.supported_parameters) && entry.supported_parameters.includes('tools') &&
      (results.length > 0 || measured.has(normalized)) && released >= startOfWindow(today) && released <= today;
    const canonical = entry.canonical_slug;
    const qualifiedCanonical = typeof canonical === 'string' && qualified.test(canonical) &&
      canonical.startsWith(provider + '/') && !special.test(canonical);
    let id = exact.get(name) ?? (qualifiedCanonical ? exact.get(canonical) : undefined) ?? resolve([local], vendor);
    if (!id && eligible) {
      if (Object.hasOwn(models, normalized) || resolve([local])) {
        unmatched('openrouter', name);
        continue;
      }
      id = normalized;
      models[id] = { vendor, released, aliases: {}, routes: {} };
      newModels.push(id);
    }
    if (!id) {
      if (results.length) unmatched('openrouter', name);
      continue;
    }
    addAlias(models[id], 'openrouter', name);
    if (qualifiedCanonical && (!exact.has(canonical) || exact.get(canonical) === id)) {
      addAlias(models[id], 'openrouter', canonical);
      exact.set(canonical, id);
    }
    exact.set(name, id);
    if (typeof entry.name === 'string' && entry.name.length <= 160) {
      if (!routerNames.has(id)) routerNames.set(id, new Set());
      routerNames.get(id).add(entry.name.replace(/^[^:]+: /, ''));
    }
    const price = routerPrice(entry);
    if (price && !freshPrices.has(id)) {
      models[id].price = price;
      freshPrices.add(id);
    }
    rows.push(...results.map(row => ({ ...row, model: id, date: today, harness: 'unknown', runner: 'independent', source: 'artificial-analysis' })));
  }
  if (!ids.size) throw new Error('OpenRouter model list has no usable ids');
  return { rows, routerNames, newModels, freshPrices, slugs };
}

/**
 * Whether a site's spelling is the model itself: its own name, maybe with the site or vendor in front and a date, version
 * or "latest" behind. Sites also file changed models (fast, uncensored, fine-tuned) under the original: those are others.
 */
function sameModel(name, known, prefixes) {
  const spelled = key(tail(name));
  return known.some(own => ['', ...prefixes.map(prefix => key(prefix) + '-')].some(prefix => spelled.startsWith(prefix + own) &&
    /^(?:-(?:\d{4,8}|latest|v\d+))?$/.test(spelled.slice(prefix.length + own.length))));
}

function importDev(models, providers, { freshPrices, slugs }, today) {
  const resolve = indexNames(models);
  const router = exactAliases(models, 'openrouter');
  const aliases = exactAliases(models, 'models.dev');
  const prices = new Map();
  for (const [provider, entry] of Object.entries(providers)) {
    if (!slug.test(provider) || reserved(provider)) continue;
    for (const [local, model] of Object.entries(get(entry, 'models') ?? {})) {
      if (local.length > 255) continue;
      const qualifiedId = provider + '/' + local;
      const native = qualified.test(local) ? local : qualifiedId;
      if (!object(model) || !qualified.test(native) || special.test(native) || reserved(key(tail(native))) || !active(model, today)) continue;
      const vendor = vendorAt(qualified.test(local) ? local.split('/')[0] : provider);
      const byName = router.get(native) ?? resolve([tail(native)], vendor);
      const byCanonical = router.get(model.canonical_model_id);
      if (byName && byCanonical && byName !== byCanonical) continue;
      const id = aliases.get(qualifiedId) ?? byName ?? byCanonical;
      if (!id || !sameModel(native, [key(id), ...(models[id].aliases?.openrouter ?? []).map(name => key(tail(name)))], [provider, models[id].vendor])) continue;
      // The client matches the last segment, so an alias cannot claim another OpenRouter model's name.
      if ([...(slugs.get(key(tail(native))) ?? [])].some(name => router.get(name) !== id)) continue;
      addAlias(models[id], 'models.dev', qualifiedId);
      const price = { input: get(model.cost, 'input'), output: get(model.cost, 'output') };
      if (!freshPrices.has(id) && validPrice(price) && (vendorAt(provider) === models[id].vendor || provider === 'openrouter') &&
          (!prices.has(id) || provider === models[id].vendor)) prices.set(id, price);
    }
  }
  for (const [id, price] of prices) models[id].price = price;
}

// The names an Epoch row can be found under: its version without the effort, its label and its display name.
function boardNames(record, board) {
  const rawName = record[board.name ?? 'Model version']?.trim() || record.Name?.trim();
  const label = record.Name?.trim().replace(/ \((?:minimal|low|medium|high|xhigh|max|ultra|unknown)\)$/i, '');
  return { rawName, names: rawName ? [rawName.replace(effortSuffix, ''), label, record['Display name']] : [] };
}

/** Normalized names of every model with a score on one of the Epoch boards. */
function measuredNames(tables) {
  return new Set(Object.entries(BOARDS).flatMap(([file, board]) => tables[file]
    .filter(record => Number.isFinite(numeric(record[board.score], true)))
    .flatMap(record => boardNames(record, board).names.map(key).filter(Boolean))));
}

function epochRows(tables, catalog, definitions, resolve, today, unmatched) {
  const rows = [];
  for (const [file, board] of Object.entries(BOARDS)) {
    const records = tables[file];
    if (!records.length || !Object.hasOwn(records[0], board.score) ||
        !(board.name ? Object.hasOwn(records[0], board.name) : ['Model version', 'Name'].some(name => Object.hasOwn(records[0], name))) ||
        (board.cost && !Object.hasOwn(records[0], board.cost))) throw new Error('Missing Epoch rows or columns: ' + file);
    const spec = benchmarkFor(definitions, board.benchmark);
    if (!spec?.versions.includes(board.version)) throw new Error('Unknown benchmark version for ' + file);
    const [min, max] = spec.range ?? (spec.scale === 'fraction' ? [0, 1] : [1, 10000]);
    let validScores = 0;
    for (const record of records) {
      const value = numeric(record[board.score], true);
      if (!Number.isFinite(value) || value < min || value > max) continue;
      validScores++;
      const { rawName, names } = boardNames(record, board);
      if (!rawName) continue;
      const suffix = effortSuffix.exec(rawName);
      const model = resolve(names);
      if (!model) { unmatched(file, rawName); continue; }
      const measured = board.dates.map(field => dayOf(record[field])).find(Boolean) ?? today;
      if (measured > today) continue;
      const effort = (record['Reasoning effort']?.trim() || record.Effort?.trim() || suffix?.[1])?.toLowerCase();
      const agent = (record.Harness || record.Agent || '').trim().toLowerCase();
      const canonical = ['codex', 'codex cli'].includes(agent) ? 'codex-cli' : agent;
      const harness = Object.hasOwn(catalog.harnesses, canonical) ? canonical :
        agent && Object.hasOwn(catalog.harnesses, 'other-agent') ? 'other-agent' : board.harness ?? 'unknown';
      const cost = board.cost ? numeric(record[board.cost], true) : NaN;
      const runner = board.runBy ? (record.Organization === board.runBy ? 'vendor' : 'community') :
        record['Agent Org'] && record['Agent Org'] === record['Model Org'] ? 'vendor' : 'independent';
      rows.push({ model, benchmark: board.benchmark, version: board.version, value, harness, runner, source: board.source ?? 'epoch',
        url: board.url ?? 'https://epoch.ai/benchmarks', date: measured,
        ...(effort && /^[a-z][a-z0-9 -]{0,39}$/.test(effort) && effort !== 'unknown' ? { effort } : {}),
        ...(Number.isFinite(cost) && cost > 0 && cost <= MAX_PRICE ? { costPerTask: cost } : {}),
        ...(harness === 'other-agent' ? { note: agent.replace(/[^ -~]/g, '?').slice(0, 120) } : {}) });
    }
    if (!validScores) throw new Error('No valid Epoch scores in ' + file);
  }
  return rows;
}

function apiRows(aa, definitions, resolve, today, unmatched) {
  if (!aa) return [];
  const version = aa.intelligence_index_version;
  if (!Array.isArray(aa.data) || !aa.data.length || !Number.isFinite(version) ||
      !benchmarkFor(definitions, 'aa-intelligence-index')?.versions.includes(String(version))) {
    throw new Error('Invalid or unsupported Artificial Analysis model list');
  }
  return aa.data.flatMap(entry => {
    if (!object(entry)) return [];
    const model = resolve([entry.name, entry.slug, entry.id]);
    if (!model) { unmatched('artificial-analysis', entry.name ?? entry.slug); return []; }
    return measurements(definitions, { ...entry.evaluations, intelligence_index_version: version,
      coding_agent_index_version: aa.coding_agent_index_version ?? get(entry.evaluations, 'coding_agent_index_version') }, 'artificial_analysis_')
      .map(row => ({ ...row, model, date: today, harness: 'unknown', runner: 'independent', source: 'artificial-analysis' }));
  });
}

function parseRows(text) {
  return text.split(/\r?\n/).filter(Boolean).map(line => strictJson(line));
}

const appendText = (text, lines) => !lines.length ? text :
  text + (text && !text.endsWith('\n') ? '\n' : '') + lines.join('\n') + '\n';

function mergePrevious(input, previous) {
  const catalog = structuredClone(input.catalog);
  if (!previous) return { ...input, catalog };
  const prior = new Map(parseRows(previous.evidenceText).map(row => [row.id, row]));
  const current = new Map(parseRows(input.evidenceText).map(row => [row.id, row]));
  const repoLines = input.evidenceText.split(/\r?\n/).filter(Boolean);
  for (const row of current.values()) {
    const old = prior.get(row.id);
    if (old && JSON.stringify(old) !== JSON.stringify(row)) throw new Error('Conflicting evidence id: ' + row.id);
  }
  const extra = repoLines.filter(line => !prior.has(strictJson(line).id));
  for (const [id, old] of Object.entries(previous.catalog.models)) {
    if (!Object.hasOwn(catalog.models, id)) {
      Object.defineProperty(catalog.models, id, { value: { ...structuredClone(old), routes: {} }, enumerable: true, writable: true });
      continue;
    }
    const currentModel = catalog.models[id];
    if (old.price && !currentModel.price) currentModel.price = old.price;
    for (const [source, names] of Object.entries(old.aliases ?? {})) {
      if (!Object.hasOwn(input.benchmarks.sources, source)) continue;
      for (const name of names) addAlias(currentModel, source, name);
    }
  }
  return { ...input, catalog, evidenceText: appendText(previous.evidenceText, extra) };
}

// One series: the same model on the same board from the same source, with the same agent and effort.
const stream = row => JSON.stringify([row.model, row.benchmark, row.source, row.harness, row.effort,
  row.harness === 'other-agent' && row.source === 'epoch' ? row.note : undefined]);

/** A board can list a series several times (old runs, snapshots). The newest counts, on one day the best: the same files
 *  then always give the same rows, and a repeated import adds nothing. */
function newestOf(candidates) {
  const newest = new Map();
  for (const row of candidates) {
    const old = newest.get(stream(row));
    if (!old || row.date > old.date || row.date === old.date && row.value > old.value) newest.set(stream(row), row);
  }
  return [...newest.values()];
}

function appendRows(evidenceText, candidates, today) {
  const existing = parseRows(evidenceText);
  const replaced = new Set(existing.map(row => row.replaces));
  const ids = new Set(existing.map(row => row.id)), latest = new Map(), measurements = new Set();
  const measurement = row => JSON.stringify([row.model, row.benchmark, row.version, row.value]);
  const remember = row => {
    measurements.add(measurement(row));
    const key = stream(row), old = latest.get(key);
    if (!old || row.date > old.date || row.date === old.date && row.checked >= old.checked) latest.set(key, row);
  };
  existing.filter(row => !replaced.has(row.id)).forEach(remember);
  const rows = [];
  for (const candidate of candidates) {
    const old = latest.get(stream(candidate));
    // Its first row only when nobody has that value yet. Later ones follow the site, also back to an earlier value.
    if (!old && candidate.source === 'artificial-analysis' && !candidate.effort && measurements.has(measurement(candidate))) continue;
    if (old && (old.date > candidate.date || old.version === candidate.version && old.value === candidate.value)) continue;
    const base = candidate.benchmark + '-' + candidate.version + '/' + candidate.model + '/' + candidate.source + '/' + candidate.date;
    let id = base;
    for (let n = 2; ids.has(id); n++) id = base + '/' + n;
    const row = { id, ...candidate, checked: today };
    rows.push(row);
    ids.add(id);
    remember(row);
  }
  return { rows, evidenceText: appendText(evidenceText, rows.map(row => JSON.stringify(row))) };
}

function importEvidence({ input, previous, epoch, openrouter, modelsDev, aa, today }) {
  if (!date(today)) throw new Error('Expected a real YYYY-MM-DD date');
  if (!Array.isArray(openrouter?.data) || !openrouter.data.length ||
      !object(modelsDev) || !Object.values(modelsDev).some(entry =>
        object(get(entry, 'models')) && Object.keys(entry.models).length)) {
    throw new Error('Invalid OpenRouter or models.dev model list');
  }
  const base = mergePrevious(input, previous);
  const errors = validate(base, { today }).errors;
  if (errors.length) throw new Error(errors.join('\n'));
  const { catalog, benchmarks } = base;
  const unmatchedNames = new Map();
  const unmatched = (source, name) => {
    if (typeof name !== 'string' || !name.trim()) return;
    if (!unmatchedNames.has(source)) unmatchedNames.set(source, new Set());
    unmatchedNames.get(source).add(name.replace(/[^ -~]/g, '?').slice(0, 160));
  };
  const tables = Object.fromEntries(Object.keys(BOARDS).map(file => [file, parseCsv(epoch[file])]));
  const router = importRouter(catalog.models, openrouter.data, benchmarks.benchmarks, measuredNames(tables), today, unmatched);
  importDev(catalog.models, modelsDev, router, today);
  const epochAliases = indexNames(catalog.models, ['epoch', 'arena', 'cognition', 'openrouter'], router.routerNames);
  const aaAliases = indexNames(catalog.models, ['artificial-analysis', 'openrouter'], router.routerNames);
  const fromEpoch = epochRows(tables, catalog, benchmarks.benchmarks, epochAliases, today, unmatched);
  const fromAA = apiRows(aa, benchmarks.benchmarks, aaAliases, today, unmatched);
  // OpenRouter repeats Artificial Analysis, sometimes with an older value. The site's own number wins.
  const direct = new Set(fromAA.map(row => row.model + ' ' + row.benchmark));
  const mirrored = router.rows.filter(row => row.source !== 'artificial-analysis' || !direct.has(row.model + ' ' + row.benchmark));
  const candidates = [...fromEpoch, ...fromAA, ...mirrored];
  const ordered = newestOf(candidates).sort((a, b) => a.date.localeCompare(b.date));
  const result = appendRows(base.evidenceText, ordered, today);
  const invalid = validate({ ...base, evidenceText: result.evidenceText }, { today }).errors;
  if (invalid.length) throw new Error(invalid.join('\n'));
  const counts = {};
  for (const row of result.rows) counts[row.benchmark] = (counts[row.benchmark] ?? 0) + 1;
  return { ...result, catalog, newModels: router.newModels, counts,
    unmatched: Object.fromEntries([...unmatchedNames].map(([source, names]) => [source, [...names].sort()])) };
}

function readBase(dir) {
  return { catalog: strictJson(read(path.join(dir, 'catalog.json'))), evidenceText: read(path.join(dir, 'evidence.jsonl')) };
}

function main(argv = process.argv.slice(2)) {
  try {
    const options = new Map();
    for (let i = 0; i < argv.length; i++) {
      const flag = argv[i];
      if (options.has(flag) || !['--epoch', '--openrouter', '--models-dev', '--aa', '--today', '--out', '--write', '--previous'].includes(flag)) {
        throw new Error('Unknown or repeated import option');
      }
      const value = flag === '--write' ? true : argv[++i];
      if (!value || typeof value === 'string' && value.startsWith('--')) throw new Error('Missing value for ' + flag);
      options.set(flag, value);
    }
    if (!['--epoch', '--openrouter', '--models-dev', '--today'].every(flag => options.has(flag)) ||
        options.has('--out') === options.has('--write')) {
      throw new Error('Usage: node tools/import-evidence.js --epoch <dir> --openrouter <json> --models-dev <json> [--aa <json>] --today <date> (--out <dir> | --write)');
    }
    const data = path.join(root, 'data');
    const input = { ...readBase(data), benchmarks: strictJson(read(path.join(data, 'benchmarks.json'))),
      traitsText: read(path.join(data, 'traits.jsonl')), table: strictJson(read(path.join(root, 'config/models.json'))) };
    const dir = options.get('--epoch');
    const epoch = Object.fromEntries(Object.keys(BOARDS).map(file => {
      const flat = path.join(dir, file);
      const target = file === 'eci_scores.csv' && !fs.existsSync(flat) ? path.join(dir, 'epoch_capabilities_index', file) : flat;
      return [file, read(target)];
    }));
    const previous = options.has('--previous') ? readBase(options.get('--previous')) : undefined;
    const result = importEvidence({ input, previous, epoch, today: options.get('--today'),
      openrouter: strictJson(read(options.get('--openrouter'))), modelsDev: strictJson(read(options.get('--models-dev'))),
      aa: options.has('--aa') ? strictJson(read(options.get('--aa'))) : undefined });
    const out = options.get('--out') ?? data;
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, 'catalog.json'), JSON.stringify(result.catalog, null, 2) + '\n');
    fs.writeFileSync(path.join(out, 'evidence.jsonl'), result.evidenceText);
    console.log(JSON.stringify({ models: result.newModels.length, rows: result.rows.length, counts: result.counts, unmatched: result.unmatched }));
    return 0;
  } catch (failure) {
    for (const message of failure.message.split('\n')) console.error('error: ' + message);
    return 1;
  }
}

module.exports = { main, parseCsv, importEvidence };
if (require.main === module) process.exitCode = main();
