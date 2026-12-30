'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { parseCsv, importEvidence } = require('../tools/import-evidence');
const { readInput } = require('../tools/build-scores');
const { appendOnly, validate } = require('../tools/evidence');

const TODAY = '2026-12-30';
// The shipped data without anything an import added, so a new import of the shipped files never changes these tests.
const SAMPLE = readInput(path.join(__dirname, '..')).input;
SAMPLE.evidenceText = SAMPLE.evidenceText.split('\n').filter(line => line && JSON.parse(line).checked < '2026-12-30').join('\n') + '\n';
for (const model of Object.values(SAMPLE.catalog.models)) { delete model.price; delete model.aliases?.['models.dev']; }
const routerModel = (id, fields = {}) => ({
  id, created: Date.parse('2026-10-22') / 1000, supported_parameters: ['tools'],
  pricing: { prompt: '0.000002', completion: '6e-6' },
  benchmarks: { artificial_analysis: { intelligence_index: 41, coding_agent_index: 39 } },
  ...fields
});

function fixture() {
  return {
    input: SAMPLE, today: TODAY,
    epoch: {
      'eci_scores.csv': 'Model,eci,date\nClaude Opus 5.5,169,2026-09-22\nUnknown Frontier,160,2026-12-30',
      'frontiercode_external.csv': 'Model version,Name,Main score,Harness,Reasoning effort\nclaude-opus-5-5_high,Claude Opus 5.5,0.59,claude-code,medium',
      'webdev_arena_external.csv': 'Model version,Arena Score\nclaude-opus-5-5_high,1800',
      'terminalbench_external.csv': 'Model version,Agent,Accuracy mean,Run date\nclaude-opus-5-5_high,Codex CLI,0.6,2026-12-29',
      'deepswe_external.csv': 'Model version,Pass@1,Mean cost (USD),Harness\nexample-new_high,0.65,1.25,mini-swe-agent'
    },
    openrouter: { data: [routerModel('anthropic/claude-opus-5.5'), routerModel('example/example-new')] },
    modelsDev: {
      anthropic: { models: { 'claude-opus-5-5': { name: 'Claude Opus 5.5' } } },
      openrouter: { models: { 'example/example-new': {} } }
    }
  };
}

test('CSV supports quoted commas, escaped quotes, CRLF and physical newlines inside fields', () => {
  assert.deepEqual(parseCsv('\ufeffModel,Score,Note\r\n"One, Inc.",2,"said ""yes""\r\nthen left"\r\nSecond,3,'), [
    { Model: 'One, Inc.', Score: '2', Note: 'said "yes"\r\nthen left' },
    { Model: 'Second', Score: '3', Note: '' }
  ]);
  for (const text of ['A,A\nx,y', '__proto__,B\nx,y', 'constructor\nx', 'A,B\nx', 'A\n"not closed', 'A\nx"y', 'A\n"x"y']) {
    assert.throws(() => parseCsv(text), /CSV/i);
  }
});

test('imports five Epoch boards, matches known aliases, keeps effort and DeepSWE costs, and adds priced models', () => {
  const args = fixture();
  const out = importEvidence(args);
  assert.deepEqual(out.newModels, ['example-new']);
  assert.deepEqual(out.catalog.models['example-new'], {
    vendor: 'example', released: '2026-10-22',
    aliases: { openrouter: ['example/example-new'], 'models.dev': ['openrouter/example/example-new'] },
    routes: {}, price: { input: 2, output: 6 }
  });
  assert.deepEqual(out.catalog.models['claude-opus-5-5'].aliases['models.dev'], ['anthropic/claude-opus-5-5']);
  assert.equal(SAMPLE.catalog.models['example-new'], undefined);
  assert.equal(SAMPLE.catalog.models['claude-opus-5-5'].price, undefined);
  assert.deepEqual(out.unmatched['eci_scores.csv'], ['Unknown Frontier']);
  assert.equal(out.rows.find(row => row.benchmark === 'epoch-eci').date, TODAY);
  // Epoch copies these two boards: the rows carry the board's own source and the revision Epoch really holds.
  const frontier = out.rows.find(row => row.benchmark === 'frontiercode');
  assert.deepEqual([frontier.effort, frontier.version, frontier.source, frontier.runner], ['medium', '1.1', 'cognition', 'community']);
  const arena = out.rows.find(row => row.benchmark === 'arena-webdev');
  assert.deepEqual([arena.effort, arena.source, arena.harness], ['high', 'arena', 'own']);
  const terminal = out.rows.find(row => row.benchmark === 'terminal-bench');
  assert.equal(terminal.version, '2.0');
  assert.equal(terminal.harness, 'codex-cli');
  assert.equal(terminal.date, '2026-12-29');
  const deep = out.rows.find(row => row.benchmark === 'deepswe');
  assert.equal(deep.version, '1.1');
  assert.equal(deep.source, 'epoch');
  assert.equal(deep.costPerTask, 1.25);
  assert.equal(deep.model, 'example-new');
  assert.equal(deep.effort, 'high');
  assert.equal(deep.checked, TODAY);
  assert.equal(new Set(out.rows.map(row => row.id)).size, out.rows.length);
  assert.deepEqual(appendOnly(SAMPLE.evidenceText, out.evidenceText, 'evidence'), []);
  assert.deepEqual(validate({ ...SAMPLE, ...out }, { today: TODAY }).errors, []);
});

test('deduplicates evidence across effort and repeated weekly imports, then appends changed measurements', () => {
  const args = fixture();
  const existing = JSON.parse(SAMPLE.evidenceText.split(/\r?\n/).find(line => {
    const row = JSON.parse(line);
    return row.model === 'claude-opus-5-5' && row.benchmark === 'aa-coding-agent-index' && row.effort;
  }));
  args.openrouter.data[0].benchmarks.artificial_analysis.coding_agent_index = existing.value;
  const first = importEvidence(args);
  assert.ok(!first.rows.some(row => row.model === existing.model && row.benchmark === existing.benchmark));
  args.previous = first;
  args.today = '2027-01-06';
  const second = importEvidence(args);
  assert.deepEqual(second.rows, []);
  assert.equal(second.evidenceText, first.evidenceText);
  assert.deepEqual(second.catalog, first.catalog);
  args.openrouter.data[1].benchmarks.artificial_analysis.coding_agent_index = 45;
  const third = importEvidence(args);
  assert.equal(third.rows.length, 1);
  assert.equal(third.rows[0].checked, args.today);
  assert.equal(third.rows[0].value, 45);
  assert.deepEqual(appendOnly(first.evidenceText, third.evidenceText, 'evidence'), []);
});

test('ignores ineligible variants, expired or unqualified entries, huge prices, and wrong score types', () => {
  const args = fixture();
  args.openrouter.data.push(
    routerModel('example/old', { created: Date.parse('2025-12-29') / 1000 }),
    routerModel('example/future', { created: Date.parse('2026-12-31') / 1000 }),
    routerModel('example/expired', { expiration_date: TODAY }),
    routerModel('example/deprecated', { status: 'deprecated' }),
    routerModel('example/without-tools', { supported_parameters: 'tools' }),
    routerModel('example/free:free'), routerModel('example/batch:batch'), routerModel('example/tee:tee'),
    routerModel('example/bad-score', { benchmarks: { artificial_analysis: { intelligence_index: '41', coding_agent_index: 1e300 } } }),
    routerModel('example/constructor'), routerModel('prototype/example'),
    routerModel('example/bad-price', { pricing: { prompt: '1e100', completion: [] } })
  );
  args.modelsDev.openrouter.models['example/bad-price'] = { cost: { input: {}, output: '3' } };
  args.epoch['deepswe_external.csv'] += '\nexample-new_low,0.55,1e100,mini-swe-agent\nexample-new_max,6e20,1,mini-swe-agent';
  const out = importEvidence(args);
  assert.deepEqual(out.newModels, ['example-new', 'bad-price']);
  assert.equal(out.catalog.models['bad-price'].price, undefined);
  assert.equal(out.rows.find(row => row.benchmark === 'deepswe' && row.effort === 'low').costPerTask, undefined);
  assert.ok(!out.rows.some(row => row.benchmark === 'deepswe' && row.effort === 'max'));
  args.openrouter.data.push(routerModel('example/example-new'));
  assert.throws(() => importEvidence(args), /Duplicate OpenRouter model id/);
});

test('a site that corrects a value back to an earlier one is followed', () => {
  const args = fixture();
  let previous;
  const values = [45, 50, 45].map((value, i) => {
    args.aa = { intelligence_index_version: 5.1, data: [{ slug: 'example-new', evaluations: { artificial_analysis_intelligence_index: value } }] };
    const out = importEvidence({ ...args, today: '2027-01-0' + (i + 1), ...(previous ? { previous } : {}) });
    previous = out;
    return out.rows.filter(row => row.model === 'example-new' && row.benchmark === 'aa-intelligence-index').map(row => row.value);
  });
  assert.deepEqual(values, [[45], [50], [45]]);
  // OpenRouter shows 41 all the time: only the site's own number counts while there is one.
  assert.ok(!previous.rows.some(row => row.model === 'example-new' && row.value === 41 && row.benchmark === 'aa-intelligence-index'));
});

test('ambiguous display names remain unmatched while direct AA aliases and ids resolve', () => {
  const args = fixture();
  args.openrouter.data[1].name = 'Example: Same Display';
  args.openrouter.data.push(routerModel('another/other-new', { name: 'Another: Same Display' }));
  args.epoch['eci_scores.csv'] += '\nSame Display,151,2026-12-20';
  args.aa = { intelligence_index_version: 5.1, data: [
    { slug: 'example-new', evaluations: { artificial_analysis_intelligence_index: 42 } },
    { name: 'Same Display', evaluations: { artificial_analysis_intelligence_index: 48 } },
    { slug: 'other-new', evaluations: { artificial_analysis_intelligence_index: '44' } }
  ] };
  const out = importEvidence(args);
  assert.ok(out.unmatched['eci_scores.csv'].includes('Same Display'));
  assert.deepEqual(out.unmatched['artificial-analysis'], ['Same Display']);
  assert.ok(out.rows.some(row => row.model === 'example-new' && row.value === 42));
  assert.ok(!out.rows.some(row => row.value === 48 || row.value === 44));
  args.aa.intelligence_index_version = 999;
  assert.throws(() => importEvidence(args), /unsupported Artificial Analysis/);
});

test('a provider alias cannot turn a different OpenRouter model into evidence for a new snapshot', () => {
  const args = fixture();
  args.openrouter.data.push(routerModel('example/legacy', { benchmarks: {}, created: Date.parse('2024-10-22') / 1000 }));
  args.modelsDev.openrouter.models['example/legacy'] = { canonical_model_id: 'example/example-new' };
  args.epoch['eci_scores.csv'] += '\nLegacy,151,2026-10-10';
  const first = importEvidence(args);
  assert.ok(first.unmatched['eci_scores.csv'].includes('Legacy'));
  assert.ok(!first.catalog.models['example-new'].aliases['models.dev'].includes('openrouter/example/legacy'));
  const second = importEvidence({ ...args, previous: first, today: '2027-01-06' });
  assert.deepEqual(second.rows, []);
  assert.deepEqual(second.catalog, first.catalog);
});

test('a recent model joins when any public board has measured it, also without an Artificial Analysis result', () => {
  const args = fixture();
  args.openrouter.data.push(routerModel('example/other-board', { benchmarks: {} }), routerModel('example/unmeasured', { benchmarks: {} }),
    routerModel('cognition/vendor-one', { benchmarks: {} }));
  args.epoch['deepswe_external.csv'] += '\nother-board_max,0.41,2,mini-swe-agent';
  args.epoch['frontiercode_external.csv'] = 'Model version,Main score,Harness,Reasoning effort,Organization\nvendor-one_max,0.5,devin,max,Cognition';
  const out = importEvidence(args);
  assert.deepEqual(out.newModels, ['example-new', 'other-board', 'vendor-one']);
  assert.equal(out.rows.find(row => row.model === 'other-board').value, 0.41);
  assert.equal(out.rows.find(row => row.model === 'vendor-one').runner, 'vendor', 'the makers of a board do not count as independent');
});

test('a board that lists one series several times gives one row, and the same files never add another', () => {
  const args = fixture();
  args.epoch['webdev_arena_external.csv'] += '\nclaude-opus-5-5_high,1700\nclaude-opus-5-5_high,1810';
  args.epoch['terminalbench_external.csv'] += '\nclaude-opus-5-5_high,Codex CLI,0.9,2026-11-01\nclaude-opus-5-5_high,Codex CLI,0.55,2026-12-29';
  const first = importEvidence(args);
  assert.deepEqual(first.rows.filter(row => ['arena-webdev', 'terminal-bench'].includes(row.benchmark)).map(row => row.value).sort(), [0.6, 1810]);
  for (const today of [TODAY, '2027-01-06']) assert.deepEqual(importEvidence({ ...args, today, previous: first }).rows, []);
});

test('models.dev spellings count only for the model itself, not for changed versions of it', () => {
  const args = fixture();
  const canonical = { canonical_model_id: 'example/example-new' };
  args.modelsDev.somewhere = { models: { 'somewhere-example-new': canonical, 'example-new-20261022': canonical, 'example-new-latest': canonical,
    'example-new-uncensored': canonical, 'example-new-fast': canonical, 'house-coder': canonical, 'mini-example-new': canonical } };
  assert.deepEqual(importEvidence(args).catalog.models['example-new'].aliases['models.dev'],
    ['openrouter/example/example-new', 'somewhere/somewhere-example-new', 'somewhere/example-new-20261022', 'somewhere/example-new-latest']);
});

test('a malformed source fails the import without changing its input', () => {
  const args = fixture();
  args.epoch['terminalbench_external.csv'] = 'Model version,Accuracy mean\n"example-new,0.5';
  assert.throws(() => importEvidence(args), /Unclosed CSV quote/);
  args.epoch = fixture().epoch;
  args.openrouter.data = [42, {}, { id: [] }];
  assert.throws(() => importEvidence(args), /no usable ids/);
  assert.equal(SAMPLE.catalog.models['example-new'], undefined);
});
