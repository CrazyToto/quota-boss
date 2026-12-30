'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { validate, appendOnly, main } = require('../tools/evidence');
const { readInput } = require('../tools/build-scores');
const { policy: scorePolicy } = require('./fixtures/build-scores/fixture');

const today = '2026-03-01';
const website = 'https://example.com/results';
const repo = path.resolve(__dirname, '..');
const jsonl = (...rows) => rows.map(row => JSON.stringify(row) + '\n').join('');
const evidence = {
  id: 'suite-2/model/site/2026-02-01', model: 'model', benchmark: 'suite', version: '2', value: 0.5,
  n: 1, effort: 'high', harness: 'cli', runner: 'independent', source: 'site', url: website,
  date: '2026-02-01', checked: '2026-02-28', costPerTask: 0, note: 'Measured'
};
const trait = {
  id: 'frontend/model/2026-02-28', model: 'model', trait: 'frontend', direction: '+', level: 'specialty',
  sources: [{ url: website, date: '2026-02-01' }, { url: 'https://other.example/result', date: '2026-02-28' }],
  checked: '2026-02-28', expires: '2026-03-02'
};

function fixture() {
  const policy = scorePolicy();
  policy.referenceModels.models = ['model'];
  policy.costReference.pools = {};
  policy.planFactor.factors = {};
  return {
    catalog: {
      $comment: 'Catalog', harnesses: { cli: 'CLI' },
      models: { model: { vendor: 'vendor', released: '2024-02-29', snapshot: 'model-1', routes: { route: 'cli' }, aliases: { site: ['name'] } } },
      unrated: { auto: 'Changes model' }
    },
    benchmarks: {
      $comment: 'Benchmarks',
      policy: { ...policy, staleDays: 28 },
      sources: { site: { name: 'Site', url: website, license: 'Attribution' } },
      groups: { group: { cap: 1, reason: 'Shared tasks' } },
      benchmarks: { suite: {
        name: 'Suite', measures: 'Coding', scale: 'fraction', versions: ['1', '2'], trust: 'tests',
        contamination: 'low', group: 'group', categories: { code: { weight: 1, reason: 'Measures coding' } }
      } },
      traits: { frontend: { description: 'Builds interfaces', categories: [] } }
    },
    evidenceText: jsonl(evidence), traitsText: jsonl(trait),
    table: { categories: ['code'], models: { route: {}, auto: {} } }
  };
}

const check = input => validate(input, { today });
const clean = { errors: [], warnings: [] };
function invalid(input, pattern) {
  const { errors } = check(input);
  assert.match(errors.join('\n'), pattern);
}

test('valid fixtures, empty files, and CRLF JSONL pass', () => {
  const input = fixture();
  assert.deepEqual(check(input), clean);
  input.evidenceText = input.evidenceText.replace(/\n/g, '\r\n');
  input.traitsText = input.traitsText.replace(/\n/g, '\r\n');
  assert.deepEqual(check(input), clean);
  input.evidenceText = '';
  input.traitsText = '';
  assert.deepEqual(check(input), clean);
});

test('generated catalogs accept a list price and only known benchmarks and versions', () => {
  const input = fixture();
  input.catalog.models.model.price = { input: 0.4, output: 2 };
  const deep = { ...evidence, costPerTask: 1.73 };
  input.evidenceText = jsonl(deep);
  assert.deepEqual(check(input), clean);
  input.catalog.models.model.price.input = '0.4';
  invalid(input, /price must be/);
  input.catalog.models.model.price = { input: 0, output: 0 };
  invalid(input, /price must be/);
  input.catalog.models.model.price = { input: 1e100, output: 1 };
  invalid(input, /price must be/);
  input.evidenceText = jsonl({ ...deep, version: '999', value: 100 });
  invalid(input, /unknown version "999"/);
  invalid(input, /value must be in/);
});

test('bad JSONL and non-object lines carry their physical locations', () => {
  const input = fixture();
  input.evidenceText += '\n{\nnull\n42\n[]\n';
  const { errors } = check(input);
  assert.equal(errors.length, 5);
  for (const [index, error] of errors.entries()) assert.match(error, new RegExp('^data/evidence\\.jsonl:' + (index + 2) + ':'));
});

test('malformed sections and top-level types return errors', () => {
  for (const value of [undefined, null, [], {}, 0, 'bad']) {
    assert.ok(check(value).errors.length);
    assert.ok(check({ catalog: value, benchmarks: value, table: value, evidenceText: value, traitsText: value }).errors.length);
  }
  const input = fixture();
  input.benchmarks.benchmarks.suite = [];
  input.benchmarks.policy = null;
  input.catalog.models.model.routes = 'cli';
  input.traitsText = jsonl({ ...trait, sources: [null, 1, []] });
  assert.ok(check(input).errors.length >= 6);
});

test('unknown fields are checked at each record level', () => {
  const input = fixture();
  const b = input.benchmarks;
  for (const record of [input.catalog, input.catalog.models.model, b, b.policy, b.policy.runnerWeights, b.sources.site,
    b.groups.group, b.benchmarks.suite, b.benchmarks.suite.categories.code, b.traits.frontend]) record.typo = true;
  input.evidenceText = jsonl({ ...evidence, typo: true });
  input.traitsText = jsonl({ ...trait, typo: true, sources: [{ ...trait.sources[0], typo: true }, trait.sources[1]] });
  assert.equal(check(input).errors.filter(error => error.includes('unknown field "typo"')).length, 13);
});

test('catalog ids, alias ownership and source references', () => {
  const input = fixture();
  input.catalog.models['Bad_id'] = { vendor: '', released: '2026-02-30', routes: {}, aliases: { site: ['name'], absent: ['x'] } };
  for (const pattern of [/lowercase id/, /vendor must/, /released must/, /already belongs/, /unknown alias source "absent"/]) invalid(input, pattern);
  input.catalog.models['Bad_id'].aliases.site = [false];
  invalid(input, /aliases must/);
});

test('table entries are assigned exactly once and routes name known harnesses', () => {
  const input = fixture();
  input.catalog.models.other = { vendor: 'vendor', routes: { route: 'bad', absent: 'cli' } };
  input.catalog.unrated.route = 'also unrated';
  delete input.catalog.unrated.auto;
  for (const pattern of [/missing table entry "auto"/, /unknown table entry "absent"/, /unknown harness "bad"/]) invalid(input, pattern);
  assert.equal(check(input).errors.filter(error => error.includes('duplicate table entry "route"')).length, 2);
});

test('policy, source and group constraints', () => {
  const input = fixture();
  const b = input.benchmarks;
  delete b.policy.runnerWeights.independent;
  b.policy.runnerWeights.vendor = 1.01;
  b.policy.runnerWeights.community = '0.5';
  b.policy.halfLifeDays = 1.5;
  b.policy.staleDays = 0;
  b.sources.site.url = 'http://example.com';
  delete b.sources.site.license;
  b.groups.group = { cap: -1, reason: ' ' };
  for (const pattern of [/missing field "independent"/, /vendor must/, /community must/, /halfLifeDays must/, /staleDays must/,
    /HTTPS URL/, /missing field "license"/, /cap must/, /reason must/]) invalid(input, pattern);
});

test('score policies require reasons and validate their values', () => {
  const input = fixture();
  const policy = input.benchmarks.policy;
  for (const [field, record] of Object.entries(scorePolicy())) {
    if (!Object.hasOwn(record, 'reason')) continue;
    const saved = policy[field].reason;
    delete policy[field].reason;
    invalid(input, new RegExp('policy\\.' + field + ': missing field "reason"'));
    policy[field].reason = saved;
  }
  delete policy.scoreMap;
  assert.deepEqual(check(input), clean);
  const bad = {
    referenceModels: { models: ['absent'] }, oldVersionFactor: { value: '0.5' }, effortPreference: { order: ['high', 'high'] },
    thetaRidge: { value: -1 }, lambdaK: { value: 0 }, bootstrap: { samples: 1.5, seed: -1 },
    confidence: { high: { maxSd: -1, minIndependent: 0 }, medium: { maxSd: '1' } },
    scoreMap: { default: { center: Infinity, slope: '2' }, categories: {}, reason: 'Fit' }, traitBonus: { cap: null },
    costReference: { pools: { pool: 'model' }, minPairs: 0, maxFallbackSpread: 0.5 }, planFactor: { factors: { route: -1 } }
  };
  for (const [field, fields] of Object.entries(bad)) {
    policy[field] = { ...policy[field], ...fields };
    invalid(input, new RegExp('policy\\.' + field));
  }
});

test('routeCost names another route of the same model that has a cost of its own', () => {
  const input = structuredClone(readInput(path.resolve(__dirname, '..')).input);
  const { factors } = input.benchmarks.policy.routeCost;
  assert.deepEqual(validate(input, { today: '2026-12-30' }).errors, []);
  const id = 'kiro-claude-haiku-5-5', good = factors[id];
  for (const [value, message] of [[{ ...good, from: 'claude-opus-5-5' }, /another route of the same model/], [{ ...good, from: id }, /another route of the same model/],
    [{ ...good, from: 'missing' }, /another route of the same model/], [{ ...good, factor: 0 }, /factor must be positive/], [{ from: good.from }, /missing field "factor"/]]) {
    factors[id] = value;
    assert.match(validate(input, { today: '2026-12-30' }).errors.join('\n'), message);
  }
});

test('maxFallbackSpread must be a finite number of at least 1', () => {
  for (const value of [0.5, Infinity, '4', undefined]) {
    const input = fixture();
    input.benchmarks.policy.costReference.maxFallbackSpread = value;
    invalid(input, /costReference: maxFallbackSpread must be a number of at least 1/);
  }
});

test('category score maps validate coefficients, category names and fit diagnostics', () => {
  const input = fixture();
  const map = input.benchmarks.policy.scoreMap;
  map.categories.code = { center: 7, slope: 1, n: 5, rmse: 0.4 };
  assert.deepEqual(check(input), clean);
  map.categories.code = { center: 7, slope: 1, n: 0, rmse: null };
  assert.deepEqual(check(input), clean);
  map.categories.code.n = -1;
  map.categories.bad = { center: '7', slope: Infinity, n: 5, rmse: null };
  for (const pattern of [/scoreMap\.categories\.code: n must/, /unknown category "bad"/, /bad: center must/,
    /bad: slope must/, /bad: rmse must/]) invalid(input, pattern);
});

test('benchmark metadata and trait category constraints', () => {
  const input = fixture();
  const benchmark = input.benchmarks.benchmarks.suite;
  Object.assign(benchmark, {
    direction: 'sideways', versions: ['2', '2', ''], trust: 'guess', contamination: 'guess', group: 'absent',
    categories: { absent: { weight: 2, reason: '' } }
  });
  input.benchmarks.traits.frontend.categories = ['absent'];
  for (const pattern of [/direction must/, /versions must/, /trust must/, /contamination must/, /unknown group/,
    /unknown category/, /weight must/, /reason must/, /traits.frontend: categories must/]) invalid(input, pattern);
  benchmark.categories = {};
  invalid(input, /at least one category/);
  benchmark.scale = 'other';
  invalid(input, /scale must/);
});

test('evidence scales enforce finite values and score range bounds', () => {
  const input = fixture();
  const benchmark = input.benchmarks.benchmarks.suite;
  for (const [scale, range, value, pattern] of [
    ['fraction', undefined, 0, null], ['fraction', undefined, 1, null], ['fraction', undefined, 1.1, /value must/],
    ['elo', undefined, -400, null], ['elo', undefined, '400', /finite number/],
    ['log', undefined, 0.1, null], ['log', undefined, 0, /positive for log/],
    ['score', [1, 2], 1, null], ['score', [1, 2], 2, null], ['score', [1, 2], 3, /benchmark range/],
    ['score', undefined, 1, /range must/], ['score', [2, 2], 2, /range must/]
  ]) {
    benchmark.scale = scale;
    if (range) benchmark.range = range;
    else delete benchmark.range;
    input.evidenceText = jsonl({ ...evidence, value });
    if (pattern) invalid(input, pattern);
    else assert.deepEqual(check(input), clean);
  }
  input.evidenceText = jsonl(evidence).replace('"value":0.5', '"value":1e999');
  invalid(input, /finite number/);
});

test('evidence ids, references, runner and optional fields', () => {
  const input = fixture();
  input.evidenceText = jsonl({ ...evidence, id: 'Upper', benchmark: 'missing', model: 'missing', harness: 'missing',
    runner: 'independent-our-harness', source: 'missing', url: 'https://', n: 1.5, effort: 5, costPerTask: -1, note: 'a'.repeat(301) });
  for (const pattern of [/id must/, /data\/evidence.jsonl:1: unknown benchmark "missing"/, /unknown model/, /unknown harness/,
    /runner must/, /unknown source/, /HTTPS URL/, /n must/, /effort must/, /costPerTask must/, /note must/]) invalid(input, pattern);
  input.evidenceText = jsonl({ ...evidence, harness: 'unknown', version: '3' });
  invalid(input, /unknown version/);
  input.evidenceText = jsonl({ ...evidence, harness: 'unknown', note: 'a'.repeat(300) });
  assert.deepEqual(check(input), clean);
});

test('calendar dates, ordering and checked cutoff', () => {
  const input = fixture();
  for (const [fields, pattern] of [
    [{ date: '2026-02-30' }, /date must/], [{ date: '2026-2-01' }, /date must/],
    [{ checked: '2026-02-29' }, /checked must/], [{ checked: '2026-03-02' }, /checked is after today/],
    [{ checked: '2026-01-31' }, /checked is before date/]
  ]) {
    input.evidenceText = jsonl({ ...evidence, ...fields });
    invalid(input, pattern);
  }
  input.evidenceText = jsonl({ ...evidence, date: today, checked: today });
  assert.deepEqual(check(input), clean);
});

test('sameAs and replaces must name earlier ids, with matching sameAs and one replacement', () => {
  const input = fixture();
  const second = { ...evidence, id: 'second' };
  const third = { ...evidence, id: 'third' };
  input.evidenceText = jsonl(evidence, { ...second, sameAs: evidence.id, replaces: evidence.id });
  assert.deepEqual(check(input), clean);
  input.evidenceText = jsonl({ ...evidence, replaces: second.id, sameAs: second.id }, second);
  invalid(input, /replaces must point to an earlier line/);
  invalid(input, /sameAs must point to an earlier line/);
  input.evidenceText = jsonl(evidence, { ...second, version: '1', sameAs: evidence.id, replaces: evidence.id },
    { ...third, replaces: evidence.id }, second);
  invalid(input, /sameAs must match/);
  invalid(input, /replaced more than once/);
  invalid(input, /duplicate id "second"/);
});

test('trait fields, source hosts, expiry and corrections', () => {
  const input = fixture();
  input.traitsText = jsonl({ ...trait, trait: 'missing', direction: 'up', expires: trait.checked, checked: '2026-03-02',
    sources: [trait.sources[0], { url: 'https://EXAMPLE.COM:443/other', date: '2026-02-30' }] });
  for (const pattern of [/unknown trait/, /direction must/, /expires must be later/, /checked is after today/,
    /different hostnames/, /sources\[1\]: date must/]) invalid(input, pattern);
  input.traitsText = jsonl({ ...trait, sources: [{ url: 'https://www.example.com/a', date: '2026-02-01' },
    { url: 'https://example.com/b', date: '2026-02-01' }] });
  invalid(input, /different hostnames/);
  input.traitsText = jsonl({ ...trait, level: 'unknown', sources: 'bad' });
  invalid(input, /level must/);
  invalid(input, /sources must/);
  input.traitsText = jsonl(trait, { ...trait, id: evidence.id, replaces: trait.id });
  assert.deepEqual(check(input), clean);
  input.traitsText += jsonl({ ...trait, replaces: trait.id });
  invalid(input, /duplicate id/);
  invalid(input, /replaced more than once/);
});

test('only stale active evidence, old versions and expired traits warn', () => {
  const input = fixture();
  const old = { ...evidence, date: '2026-01-31', checked: '2026-01-31', version: '1' };
  input.evidenceText = jsonl(old, { ...evidence, id: 'boundary', checked: '2026-02-01' });
  input.traitsText = jsonl({ ...trait, expires: '2026-02-28', checked: '2026-02-27' },
    { ...trait, id: 'expires-today', expires: today });
  const result = check(input);
  assert.deepEqual(result.errors, []);
  assert.equal(result.warnings.length, 3);
  assert.ok(result.warnings.some(warning => warning.includes('not current')));
  assert.ok(result.warnings.some(warning => warning.includes('older than')));
  assert.ok(result.warnings.some(warning => warning.includes('expired')));
  input.evidenceText += jsonl({ ...evidence, id: 'replacement', replaces: old.id });
  assert.equal(check(input).warnings.filter(warning => warning.includes('older than')).length, 0);
});

test('append-only checks the original non-empty lines as an exact prefix', () => {
  const file = 'data/evidence.jsonl';
  const old = 'a\r\n\r\nb\r\n';
  for (const text of ['a\nb', 'a\nb\nc\n', old]) assert.deepEqual(appendOnly(old, text, file), []);
  assert.deepEqual(appendOnly('', 'new\n', file), []);
  for (const text of ['a\nB\n', 'a\n', 'b\na\n', 'a\nc\nb\n', 'a\nb \n']) {
    const errors = appendOnly(old, text, file);
    assert.ok(errors.length);
    assert.ok(errors.some(error => error.startsWith(file + ':3:')));
  }
});

test('CLI validates a custom root and reports read, parse and validation errors', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'evidence-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const input = fixture();
  const write = (file, value) => fs.writeFileSync(path.join(root, file), value);
  for (const dir of ['data', 'config']) fs.mkdirSync(path.join(root, dir));
  for (const [file, value] of Object.entries({
    'data/catalog.json': input.catalog, 'data/benchmarks.json': input.benchmarks, 'config/models.json': input.table
  })) write(file, JSON.stringify(value));
  write('data/evidence.jsonl', '');
  write('data/traits.jsonl', '');
  const run = (...args) => {
    const stdout = [];
    const stderr = [];
    const log = t.mock.method(console, 'log', message => stdout.push(message));
    const error = t.mock.method(console, 'error', message => stderr.push(message));
    try {
      return { status: main(['--root', root, ...args]), stdout: stdout.join('\n'), stderr: stderr.join('\n') };
    } finally {
      log.mock.restore();
      error.mock.restore();
    }
  };
  assert.equal(run().status, 0);
  assert.match(run().stdout, /0 error\(s\), 0 warning\(s\)/);
  assert.equal(run('--base').status, 1);
  write('data/evidence.jsonl', 'null\n');
  let result = run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /error: data\/evidence.jsonl:1:/);
  write('data/catalog.json', '{');
  fs.unlinkSync(path.join(root, 'data/traits.jsonl'));
  result = run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /error: data\/catalog.json:/);
  assert.match(result.stderr, /error: data\/traits.jsonl:/);
});

test('real repository data validates with zero errors', () => {
  const read = file => fs.readFileSync(path.join(repo, file), 'utf8');
  assert.deepEqual(validate({
    catalog: JSON.parse(read('data/catalog.json')),
    benchmarks: JSON.parse(read('data/benchmarks.json')),
    table: JSON.parse(read('config/models.json')),
    evidenceText: read('data/evidence.jsonl'),
    traitsText: read('data/traits.jsonl')
  }).errors, []);
});
