'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { categories } = require('../config/models.json');
const { buildRatings, limitChanges, validateRatings, main, key } = require('../tools/build-ratings');

const now = Date.parse('2026-12-30T16:24:59.999Z');
const cells = value => Object.fromEntries(categories.map(category => [category, value]));
const model = value => ({
  scores: cells(value), confidence: cells('medium'), cost: 10, price: { input: 4, output: 20 }, costFrom: 'price'
});
const route = value => ({ scores: cells(value), confidence: cells('high'), cost: { value: 3 } });

function fixture() {
  const scores = {
    catalog: { 'first-model': model(5.24), 'second-model': model(5.66), unpriced: { ...model(4.5), price: undefined } },
    models: { cli: route(7.86), other: { ...route(4.5), cost: null }, 'hand-kept': { ...route(6.1), provisional: true } }
  };
  const catalog = { models: {
    'first-model': { aliases: { openrouter: ['vendor/First_Model', 'vendor/Model.1', 'vendor/model.1:batch'],
      epoch: ['Unclear Name'] } },
    'second-model': { aliases: { epoch: ['Unclear Name', 'vendor/First Model', 'Name Plus+'],
      openrouter: ['vendor/Second.Model:free', 'vendor/second:tee'] } },
    unpriced: {}
  } };
  return { scores, catalog };
}

test('builds the contract with UTC-minute metadata, unique keys, and only evidence-scored routes', () => {
  const { scores, catalog } = fixture();
  const result = buildRatings(scores, catalog, { now });
  assert.deepEqual(Object.keys(result), ['format', 'sequence', 'issued', 'expires', 'models', 'routes']);
  assert.equal(result.sequence, Math.floor(now / 60000));
  assert.equal(result.issued, '2026-12-30');
  assert.equal(result.expires, '2027-02-03');
  assert.deepEqual(Object.keys(result.models), ['first-model', 'second-model']);
  assert.deepEqual(result.models['first-model'], {
    names: ['first-model', 'model-1'], scores: cells(5.2), confidence: cells('medium'),
    cost: 10, price: { input: 4, output: 20 }
  });
  assert.deepEqual(result.models['second-model'].names, ['name-plus+', 'second-model']);
  assert.deepEqual(result.routes, {
    cli: { scores: cells(7.9), confidence: cells('high'), cost: 3 },
    other: { scores: cells(4.5), confidence: cells('high') }
  });
  assert.equal(key('a/vendor/First Model_1.2'), 'first-model-1-2');
});

test('checks both directions of cost drift, the score boundary, model loss, and coverage', () => {
  const { scores, catalog } = fixture();
  const previous = buildRatings(scores, catalog, { now });
  const next = structuredClone(previous);
  next.routes.cli.scores.implementation = 6.4;
  next.routes.cli.cost = 7.5;
  next.models['first-model'].cost = 4;
  assert.deepEqual(limitChanges(next, previous), { payload: next, notes: [], reasons: [] });
  next.routes.cli.scores.implementation = 6.3;
  next.routes.cli.cost = 7.51;
  next.models['first-model'].cost = 3.99;
  delete next.models['second-model'];
  const limited = limitChanges(next, previous);
  assert.deepEqual(limited.notes, [
    'Model first-model cost would move from 10 to 3.99, limited to 4',
    'Rated model disappeared: second-model',
    'Route cli implementation would move from 7.9 to 6.3, limited to 6.4',
    'Route cli cost would move from 3 to 7.51, limited to 7.5'
  ]);
  assert.deepEqual(limited.reasons, ['Only 1 of 2 previous models remain (minimum 80%)']);
  assert.deepEqual([limited.payload.routes.cli.scores.implementation, limited.payload.routes.cli.cost, limited.payload.models['first-model'].cost], [6.4, 7.5, 4]);
  assert.equal(next.routes.cli.scores.implementation, 6.3, 'the input stays as it was');
  // The next publication continues from the limited value, so a true jump arrives by itself.
  assert.deepEqual(limitChanges(next, limited.payload).notes, []);
});

test('many ratings that jump at once stop the publication', () => {
  const many = value => ({ scores: { catalog: Object.fromEntries(Array.from({ length: 10 }, (_, i) => ['model-' + i, model(i < 6 ? value : 5)])), models: {} },
    catalog: { models: Object.fromEntries(Array.from({ length: 10 }, (_, i) => ['model-' + i, {}])) } });
  const build = value => { const { scores, catalog } = many(value); return buildRatings(scores, catalog, { now }); };
  assert.deepEqual(limitChanges(build(8), build(5)).reasons, ['6 of 10 ratings jumped at once (maximum 20%)']);
  assert.deepEqual(limitChanges(build(6.5), build(5)).reasons, []);
});

test('ratings validation rejects prototype keys, duplicate names, oversized numbers and wrong field types', () => {
  const { scores, catalog } = fixture();
  const good = buildRatings(scores, catalog, { now });
  const mutations = [
    data => { data.models = JSON.parse('{"__proto__":{}}'); },
    data => { data.routes.constructor = route(6); },
    data => { data.models['first-model'].names.push('second-model'); },
    data => { data.models['first-model'].names = 'first-model'; },
    data => { data.models['first-model'].price.input = 1e100; },
    data => { data.models['first-model'].cost = 0; },
    data => { data.models['first-model'].cost = 1e300; },
    data => { data.routes.cli.cost = '3'; },
    data => { data.routes.cli.scores.review = 8.243; },
    data => { data.routes.cli.confidence.review = 'maybe'; },
    data => { data.sequence = 2 ** 54; },
    data => { data.issued = '2026-02-31'; }
  ];
  for (const mutate of mutations) {
    const data = structuredClone(good);
    mutate(data);
    assert.throws(() => validateRatings(data), /Invalid|Duplicate/);
  }
  assert.equal({}.polluted, undefined);
  scores.catalog['first.model'] = model(6.2);
  catalog.models['first.model'] = {};
  assert.throws(() => buildRatings(scores, catalog, { now }), /Duplicate canonical/);
});

test('CLI preflights existing ratings and returns 3 without overwriting the output on drift', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-boss-ratings-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { scores, catalog } = fixture();
  const put = (name, value) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, JSON.stringify(value));
    return file;
  };
  const previous = buildRatings(scores, catalog, { now });
  const previousFile = put('previous.json', previous);
  const scoresFile = put('scores.json', scores);
  const catalogFile = put('catalog.json', catalog);
  const output = path.join(dir, 'ratings.json');
  const args = ['--scores', scoresFile, '--catalog', catalogFile, '--out', output, '--check', previousFile];
  assert.equal(main(args), 0);
  assert.equal(main(['--validate', output]), 0);
  const bytes = fs.readFileSync(output, 'utf8');
  scores.models.cli.scores.review = 10;
  put('scores.json', scores);
  const errors = [];
  t.mock.method(console, 'error', line => errors.push(line));
  const before = JSON.parse(bytes).routes.cli.scores.review;
  assert.equal(main(args), 0);
  assert.match(errors.join('\n'), /Route cli review would move/);
  assert.equal(JSON.parse(fs.readFileSync(output, 'utf8')).routes.cli.scores.review, Math.round((before + 1.5) * 10) / 10);
  // Too many models gone: nothing is written.
  fs.writeFileSync(output, bytes);
  scores.catalog = {};
  put('scores.json', scores);
  assert.equal(main(args), 3);
  assert.equal(fs.readFileSync(output, 'utf8'), bytes);
  fs.writeFileSync(previousFile, '{"format":1,"format":1}');
  assert.equal(main(args), 1);
  assert.match(errors.at(-1), /duplicate key/);
});
