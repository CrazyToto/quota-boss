'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const lib = require('../scripts/lib');
const { discover, parseDevin, parseKiro, parseKiroPlan, parseTabList, parseKilo, parseCodex, parseCopilot, parseJunie, parseGrok, selectedModel, matches } = require('../scripts/discover-models');
const { refresh, refreshIfStale, planState, parseDevinPlan, changeLines } = require('../scripts/discover-models');

const config = () => ({
  providers: { providers: {
    devin: { cli: { command: 'devin', args: ['--model', 'swe-2-flash-medium', '-p', '{prompt}'] } },
    antigravity: { cli: { command: 'agy', args: ['-p', '{prompt}', '--model', '{model}-{effort}'] } },
    copilot: { cli: { command: 'copilot', args: ['-p', '{prompt}'] } },
    'kilo-free': { cli: { command: 'kilo', args: ['-m', 'kilo/kilo-auto/free'] } },
    codex: {}, acme: { cli: { command: 'acme', args: ['-p', '{prompt}'] } },
    grok: { enabled: false, cli: { command: 'grok', args: ['-p', '{prompt}', '-m', '{model}', '--effort', '{effort}'] } },
    jetbrains: { cli: { command: 'junie', args: ['--model={model}', '--effort={effort}'] } },
  } },
  models: { models: {
    flash: { pool: 'devin' },
    swe21: { pool: 'devin', cliModel: 'swe-2-1-medium', enabled: false },
    gone: { pool: 'devin', cliModel: 'swe-9' },
    goneOff: { pool: 'devin', cliModel: 'swe-8', enabled: false },
    argon: { pool: 'antigravity', cliModel: 'gemini-4-argon' },
    hydrogen: { pool: 'antigravity', cliModel: 'gemini-4-hydrogen', enabled: false },
    'kilo-free': { pool: 'kilo-free' },
    'gpt-6.2-sol': { pool: 'codex', enabled: false },
    'gpt-6.2-astra': { pool: 'codex' },
    'copilot-default': { pool: 'copilot' },
    'copilot-sol': { pool: 'copilot', cliModel: 'gpt-6.1-sol', enabled: false },
    'copilot-luna': { pool: 'copilot', cliModel: 'gpt-6-luna', enabled: false },
    'jet-luna': { pool: 'jetbrains', cliModel: 'gpt-6-luna' },
    'grok-old': { pool: 'grok', cliModel: 'grok-build-0.1' },
    'grok-new': { pool: 'grok', cliModel: 'grok-4.7' },
  } },
});
const devinJson = JSON.stringify({ families: [
  { variants: [{ model_uid: 'swe-2-flash-medium', cost_summary: '' }, { model_uid: 'swe-2-flash-max-lightning', cost_summary: '$1 / 1M Input' }] },
  { variants: [{ model_uid: 'swe-2-1-medium', cost_summary: '$2 / 1M Input' }, { model_uid: 'swe-2-1-high', cost_summary: '$2 / 1M Input' }] },
  { variants: [{ model_uid: 'kimi-k3-1-pro-high', cost_summary: 'Free' }, { model_uid: '../bad id' }, null] },
] });
const run = stdout => () => ({ status: 0, stdout });
const kiloText = `kilo/amazon/nova-pro
{
  "id": "amazon/nova-pro",
  "status": "active",
  "cost": {
    "input": 0.7999999999999999,
    "output": 3.1999999999999997
  }
}
kilo/kilo-auto/free
{
  "id": "kilo-auto/free",
  "status": "active",
  "cost": {
    "input": 0,
    "output": 0
  }
}
kilo/old
{
  "status": "deprecated"
}
kilo/future
{
  "cost": { "input": 0 }
}
`.replace(/\n/g, '\r\n');
const codexJson = '{"models":[{"slug":"gpt-6.2-sol","visibility":"list"},{"slug":"gpt-6.2-astra","visibility":"hide"},{"slug":"bad id","visibility":"list"}]}';

test('Kilo parses verbose CRLF blocks and uses the full slug for table matching', () => {
  assert.deepEqual(parseKilo(kiloText), [
    { id: 'kilo/amazon/nova-pro', billing: 'per-token' },
    { id: 'kilo/kilo-auto/free', billing: 'included' },
    { id: 'kilo/future', billing: 'unknown' },
  ]);
  assert.deepEqual(parseKilo('x/free\n{\n}\npriced\n{\n  "cost": {"input":"0","output":0}\n}\nkilo/kilo-auto/frontier\n{\n  "cost": {"input":0,"output":0}\n}\n').map(m => m.billing),
    ['included', 'per-token', 'unknown'], 'a zero-price router is not free');
  const { rows, text } = discover('kilo-free', { config: config(), find: c => c, run: (exe, args) => {
    assert.equal(exe, 'kilo');
    assert.deepEqual(args, ['models', 'kilo', '--verbose']);
    return { status: 0, stdout: kiloText };
  } });
  assert.deepEqual(rows.routed.map(r => r.id), ['kilo-free']);
  assert.deepEqual(rows.unknown, ['kilo/amazon/nova-pro', 'kilo/future']);
  assert.deepEqual(rows.unknownIncluded, []);
  assert.match(text, /new, priced \(needs your OK and a table entry\): 1 models$/m);
});

test('Codex lists only visible slugs and matches table IDs without a CLI model', () => {
  assert.deepEqual(parseCodex(codexJson), [{ id: 'gpt-6.2-sol', billing: 'included' }]);
  const { rows } = discover('codex', { config: config(), find: c => c, run: (exe, args) => {
    assert.equal(exe, 'codex');
    assert.deepEqual(args, ['debug', 'models']);
    return { status: 0, stdout: codexJson };
  } });
  assert.deepEqual(rows.off.map(r => r.id), ['gpt-6.2-sol']);
  assert.deepEqual(rows.missing.map(r => r.id), ['gpt-6.2-astra']);
  assert.deepEqual(rows.unknown, []);
});

test('Kiro JSON: only cheap credit multipliers count as included', () => {
  const list = (...models) => parseKiro(JSON.stringify({ models })).map(m => m.id + ':' + m.billing);
  assert.deepEqual(list({ model_id: 'qwen3-coder-next', rate_multiplier: 0.05 }, { model_id: 'claude-sonnet-4.5', rate_multiplier: 1.3 },
    { model_id: 'no-rate' }, { model_id: 'text-rate', rate_multiplier: '0.1' }, { model_id: 'bad id', rate_multiplier: 0.1 }, null),
  ['qwen3-coder-next:included', 'claude-sonnet-4.5:per-token', 'no-rate:per-token', 'text-rate:per-token']);
  assert.deepEqual(parseKiro('{}'), []);
  assert.throws(() => parseKiro('not json'));
});

const DAY = 86400000, kiroNow = Date.parse('2026-12-30T12:00:00Z');
const kiroUsage = (plan, used, budget, day = '2027-01-01') => '\u001b[1mEstimated Usage\u001b[0m | resets on ' + day + ' | KIRO ' + plan
  + '\nCredits (' + used + ' of ' + budget + ' covered in plan), 0.1%\nManage your plan at https://app.kiro.dev/account/usage\n';

test('Kiro usage: plan, budget, used credits and reset day come from /usage', () => {
  const resetsAt = Date.parse('2027-01-01');
  assert.deepEqual(parseKiroPlan(kiroUsage('FREE', '0.07', '50'), kiroNow), { plan: 'free', credits: { budget: 50, used: 0.07, at: kiroNow, resetsAt } });
  for (const [name, budget] of [['PRO', '1,000'], ['PRO+', '2,000'], ['PRO MAX', '5000'], ['POWER', '10,000']]) {
    const read = parseKiroPlan(kiroUsage(name, '1,234.5', budget), kiroNow);
    assert.equal(read.plan, 'paid', name);
    assert.deepEqual([read.credits.budget, read.credits.used], [Number(budget.replace(',', '')), 1234.5]);
  }
  // A plan nobody knows, a trial or a missing line is never taken for a paid plan.
  for (const name of ['GOLD', 'PRO TRIAL', 'PRO EXPIRED', '']) assert.equal(parseKiroPlan(kiroUsage(name, '1', '50'), kiroNow).plan, null, name);
  assert.deepEqual(parseKiroPlan('', kiroNow), { plan: null, credits: null });
  // A day that is over or far away is no monthly reset, and a budget of 0 is no budget.
  for (const text of [kiroUsage('PRO', '1', '1000', '2026-12-01'), kiroUsage('PRO', '1', '1000', '2027-06-01'), kiroUsage('PRO', '1', '0')])
    assert.equal(parseKiroPlan(text, kiroNow).credits, null);
  assert.equal(parseKiroPlan('KIRO PRO\nCredits (3 of 1000 covered in plan)', kiroNow).credits.resetsAt, Date.parse('2027-01-01'), 'no day named: the 1st');
});

test('Kiro: a paid plan turns its models on, a free one keeps only the cheap model, a failed /usage changes nothing', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'qb-kiro-plan-')), 'plan-models.json'), use = lib.normalizeUse({});
  const cfg = { providers: { providers: { kiro: { cli: { command: 'kiro-cli', args: ['--model', '{model}'] } } } }, models: { models: {
    qwen: { pool: 'kiro', cliModel: 'qwen3-coder-next' }, opus: { pool: 'kiro', cliModel: 'claude-opus-5.5', plans: ['paid'], enabled: false },
    haiku: { pool: 'kiro', cliModel: 'claude-haiku-5.5', plans: ['paid'], enabled: false }, astra: { pool: 'kiro', cliModel: 'gpt-6.2-astra', plans: ['paid'], enabled: false } } } };
  const models = JSON.stringify({ models: [['qwen3-coder-next', 0.05], ['claude-opus-5.5', 2], ['claude-haiku-5.5', 0.06]].map(([model_id, rate_multiplier]) => ({ model_id, rate_multiplier })) });
  // /usage may answer on stderr.
  const ask = (usage, now) => refresh({ config: cfg, file, use, now, find: c => c, run: (exe, args) => args.includes('/usage')
    ? usage === null ? { status: 1, stdout: '' } : { status: 0, stdout: '', stderr: usage } : { status: 0, stdout: models } });
  const stored = () => lib.readPlanModels(file).providers.kiro;
  ask(kiroUsage('FREE', '1', '50', new Date(Date.now() + 5 * DAY).toISOString().slice(0, 10)), 1000);
  assert.deepEqual([stored().plan, stored().on, stored().off], ['free', ['qwen'], ['astra', 'haiku', 'opus']]);
  const upgraded = ask(kiroUsage('PRO', '1', '1,000', new Date(Date.now() + 5 * DAY).toISOString().slice(0, 10)), 2000);
  assert.deepEqual(changeLines(upgraded.changes), ['kiro (paid plan): on haiku, opus']);
  assert.deepEqual([stored().plan, stored().on, stored().off, stored().credits.budget], ['paid', ['haiku', 'opus', 'qwen'], ['astra'], 1000]);
  const failed = ask(null, 3000);
  assert.deepEqual(failed.changes, []);
  assert.deepEqual([stored().plan, stored().on, stored().credits.budget], ['paid', ['haiku', 'opus', 'qwen'], 1000]);
});

test('a detected Kiro plan sets the budget, counts use outside Quota Boss and routes as a subscription', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'qb-kiro-home-')), before = process.env.QUOTA_BOSS_HOME;
  process.env.QUOTA_BOSS_HOME = home;
  t.after(() => { if (before === undefined) delete process.env.QUOTA_BOSS_HOME; else process.env.QUOTA_BOSS_HOME = before; });
  const now = kiroNow, at = now - 3600000, resetsAt = Date.parse('2027-01-15');
  const plans = (plan, credits) => ({ providers: { kiro: { plan, on: [], off: [], credits } } });
  const providers = () => ({ caps: {}, providers: { kiro: { ...lib.BUILTIN_PROVIDERS.providers.kiro, enabled: true } } });
  const monthly = config => lib.readProviderLimits(config, {}, now).kiro.windows.monthly;
  const free = providers();
  lib.applyPlanCredits(free.providers, plans('free', { budget: 50, used: 5, at, resetsAt }));
  assert.equal(free.providers.kiro.kind, 'free');
  const paid = providers();
  lib.applyPlanCredits(paid.providers, plans('paid', { budget: 1000, used: 200, at, resetsAt }));
  assert.equal(paid.providers.kiro.kind, 'subscription');
  assert.equal(lib.BUILTIN_PROVIDERS.providers.kiro.quota.windows.monthly.budget, 50, 'the shipped provider stays as it is');
  // One run before the balance was read (already in it) and one after it.
  lib.appendUsage('kiro', 30, 'credits', paid, at - 60000);
  lib.appendUsage('kiro', 50, 'credits', paid, at + 60000);
  assert.deepEqual([monthly(paid).counted, monthly(paid).used_percent, monthly(paid).resets_at], [250, 25, resetsAt / 1000]);
  // After the plan's own reset only runs since then count, with the plan's budget.
  const reset = providers();
  lib.applyPlanCredits(reset.providers, plans('paid', { budget: 1000, used: 900, at: at - 5 * DAY, resetsAt: at }));
  assert.equal(monthly(reset).counted, 50);
  // Without a balance the shipped budget and the calendar month stay.
  const plain = providers();
  lib.applyPlanCredits(plain.providers, plans('paid', undefined));
  assert.deepEqual([plain.providers.kiro.kind, monthly(plain).counted], ['free', 80]);
});

test('every shipped Kiro model beyond the free one is for paid plans, off, and rated like the same model elsewhere', () => {
  const table = require('../config/models.json').models, catalog = require('../data/catalog.json').models;
  const mine = Object.entries(table).filter(([id, model]) => model.pool === 'kiro' && id !== 'kiro-qwen3-coder-next');
  assert.ok(mine.length >= 10);
  for (const [id, model] of mine) {
    assert.deepEqual([model.plans, model.enabled], [['paid'], false], id);
    const twin = Object.keys(Object.values(catalog).find(entry => Object.hasOwn(entry.routes, id)).routes).find(route => !route.startsWith('kiro-'));
    assert.deepEqual(model.scores, table[twin].scores, id);
    const priced = require('../data/benchmarks.json').policy.routeCost.factors[id];
    assert.equal(model.cost, priced ? Math.round(table[priced.from].cost * priced.factor * 100) / 100 : 13.5, id);
  }
});

test('Devin JSON: a price means per-token, none or Free means included, bad ids are dropped', () => {
  assert.deepEqual(parseDevin(devinJson).map(m => m.id + ':' + m.billing), ['swe-2-flash-medium:included', 'swe-2-flash-max-lightning:per-token',
    'swe-2-1-medium:per-token', 'swe-2-1-high:per-token', 'kimi-k3-1-pro-high:included']);
  assert.deepEqual(parseDevin('{}'), []);
  assert.throws(() => parseDevin('not json'));
  const priced = { families: [{ variants: [{ model_uid: 'a', cost_summary: { per_token: 1 } }, { model_uid: 'b', cost_summary: null }] }] };
  assert.deepEqual(parseDevin(JSON.stringify(priced)).map(m => m.billing), ['per-token', 'included'], 'a price in another shape still counts');
});

test('Antigravity tab list skips the status line and duplicates', () => {
  const text = 'Fetching available models...\r\ngemini-4-hydrogen-high\tGemini 4 Hydrogen (High)\ngemini-4-hydrogen-high\tdup\nclaude-opus-4-6-thinking\tClaude\n';
  assert.deepEqual(parseTabList(text).map(m => m.id), ['gemini-4-hydrogen-high', 'claude-opus-4-6-thinking']);
});

test('the CLI model of an entry comes from cliModel or a fixed --model argument, never a template', () => {
  assert.equal(selectedModel({ cliModel: 'x' }, {}), 'x');
  assert.equal(selectedModel({}, { args: ['--model', 'swe-2-flash-medium'] }), 'swe-2-flash-medium');
  assert.equal(selectedModel({}, { args: ['--model={model}'] }), null);
  assert.equal(selectedModel({}, { args: ['--model=fixed'] }), 'fixed');
  assert.equal(matches('gemini-4-hydrogen-xhigh', 'gemini-4-hydrogen'), true);
  assert.equal(matches('gemini-4-hydrogen-lite', 'gemini-4-hydrogen'), false);
});

test('the report sorts table models into routed, off and missing and names the rest by family', () => {
  const { rows, text } = discover('devin', { config: config(), run: run(devinJson), find: () => 'devin' });
  assert.deepEqual(rows.routed.map(r => r.id + ':' + r.billing), ['flash:included']);
  assert.deepEqual(rows.off.map(r => r.id + ':' + r.billing), ['swe21:per-token']);
  assert.deepEqual(rows.missing.map(r => r.id), ['gone', 'goneOff']);
  assert.match(text, /missing +goneOff \(swe-8\): not offered to this account$/m);
  assert.match(text, /off +swe21 \(swe-2-1-medium, priced per token\): quota-boss use swe21 on, if your plan includes it/);
  assert.match(text, /missing +gone .*quota-boss use gone off/);
  assert.deepEqual(rows.unknown, ['kimi-k3-1-pro-high']);
  assert.deepEqual(rows.unknownIncluded, ['kimi-k3-1-pro-high']);
  assert.match(text, /new, included in your plan: kimi-k3-1-pro$/m);
  const agy = discover('antigravity', { config: config(), run: run('gemini-4-hydrogen-high\tH\n'), find: () => 'agy' });
  assert.deepEqual([agy.rows.off.map(r => r.id), agy.rows.missing.map(r => r.id)], [['hydrogen'], ['argon']]);
});

test('a provider without a list command, a failed run or unreadable output gives a short error', () => {
  assert.throws(() => discover('acme', { config: config(), run: run(''), find: () => 'acme' }), /no command that lists/);
  assert.throws(() => discover('devin', { config: config(), run: () => ({ status: 1, stdout: '' }), find: () => 'devin' }), /devin models list failed \(exit 1\)\. Is the CLI installed and signed in\?/);
  assert.throws(() => discover('devin', { config: config(), run: () => ({ status: null, error: new Error('ENOENT') }), find: () => null }), /failed: ENOENT/);
  assert.throws(() => discover('devin', { config: config(), run: run('<html>'), find: () => 'devin' }), /cannot read/);
  for (const [id, bad] of [['kilo-free', 'kilo/bad\n{\n  invalid\n}\n'], ['codex', '{"models":']]) {
    assert.throws(() => discover(id, { config: config(), run: run(bad), find: c => c }), /printed something Quota Boss cannot read/);
  }
  assert.match(discover('devin', { config: config(), run: run('{}'), find: () => 'devin' }).text, /missing/);
});

test('cli-run never runs an off model and picks the single on model without --model', () => {
  const { selection } = require('../scripts/cli-run');
  const cfg = { providers: { providers: { devin: { cli: { command: 'devin', args: ['--model', 'swe-2-flash-medium', '-p', '{prompt}'] } } } },
    models: { models: { flash: { pool: 'devin' }, paid: { pool: 'devin', cliModel: 'swe-2-1-medium', enabled: false } } } };
  assert.throws(() => selection({ provider: 'devin', model: 'paid' }, cfg, {}), /Model paid is off\. Turn it on with quota-boss use paid on/);
  assert.doesNotThrow(() => selection({ provider: 'devin' }, cfg, {}));
});

const tempFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'qb-plans-')), 'plan-models.json');
const status = plan => 'Logged in (via Devin).\n\nUser:\n  Email:             someone@example.com\n\nAccount:\n  Tier:              Devin ' + plan + '\n  Plan:              ' + plan + '\n';
const devinRun = plan => (exe, args) => ({ status: 0, stdout: args[0] === 'auth' ? status(plan) : devinJson });

test('the Devin plan comes only from the Plan line', () => {
  assert.equal(parseDevinPlan(status('Free')), 'free');
  assert.equal(parseDevinPlan(status('Pro')), 'paid');
  assert.equal(parseDevinPlan(status('Teams')), 'paid');
  for (const plan of ['Trial', 'Pro Trial', 'Expired', 'None', '-', 'Pro (cancelled)']) assert.equal(parseDevinPlan(status(plan)), null, plan);
  assert.equal(parseDevinPlan('Email: plan@x.com\nTier: Free'), null);
  assert.equal(parseDevinPlan(''), null);
});

test('every plan turns on only the listed models without a price', () => {
  const cfg = config();
  const listed = JSON.parse(JSON.stringify(require('../scripts/discover-models').parseDevin(devinJson)));
  assert.deepEqual(planState('devin', listed, 'free', cfg), { plan: 'free', on: ['flash'], off: ['gone', 'goneOff', 'swe21'] });
  assert.deepEqual(planState('devin', listed, null, cfg), { on: ['flash'], off: ['gone', 'goneOff', 'swe21'] });
  assert.deepEqual(planState('devin', listed, 'paid', cfg), { plan: 'paid', on: ['flash'], off: ['gone', 'goneOff', 'swe21'] });
  assert.equal(planState('devin', [{ id: 'other-model', billing: 'included' }], 'paid', cfg), null);
  // A model marked for paid plans stays off on a free or unknown plan, even when the list shows no price.
  cfg.models.models.flash.plans = ['paid'];
  assert.deepEqual(planState('devin', listed, 'free', cfg).on, []);
  assert.deepEqual(planState('devin', listed, null, cfg).on, []);
  assert.deepEqual(planState('devin', listed, 'paid', cfg).on, ['flash']);
  delete cfg.models.models.flash.plans;
  // Unknown billing stays off for any lister that does not vouch that its list holds only the plan's models.
  assert.deepEqual(planState('devin', [{ id: 'swe-2-flash-medium', billing: 'unknown' }], 'paid', cfg).on, []);
});

test('refresh stores each provider, reports what changed and keeps the old state when a CLI fails', () => {
  const file = tempFile(), use = lib.normalizeUse({});
  const agyRun = (exe, args) => ({ status: 0, stdout: 'gemini-4-hydrogen-high\tH\n' });
  const run = (exe, args) => exe === 'agy' ? agyRun(exe, args) : devinRun('Pro')(exe, args);
  const first = refresh({ config: config(), run, find: command => ['devin', 'agy'].includes(command) ? command : null, file, use, now: 1000 });
  assert.deepEqual(first.changes.map(c => c.provider + ':' + c.plan + ':' + c.on.join(',') + ':' + c.off.join(',')),
    ['devin:paid:flash,swe21:gone,goneOff', 'antigravity:null:hydrogen:argon']);
  assert.deepEqual(changeLines(first.changes), ['devin (paid plan): on flash, swe21; off gone, goneOff; new in your plan, routed once public benchmarks rate them: kimi-k3-1-pro', 'antigravity: on hydrogen; off argon']);
  const saved = lib.readPlanModels(file);
  assert.equal(saved.checkedAt, 1000);
  assert.deepEqual(saved.providers.devin, { plan: 'paid', on: ['flash', 'swe21'], off: ['gone', 'goneOff'], listedAt: 1000, new: ['kimi-k3-1-pro'], newIds: ['kimi-k3-1-pro-high'],
    rates: { 'kimi-k3-1-pro-high': 0 } }, 'the quota of a paid plan pays for priced models, and a model without a price is free');
  const failing = refresh({ config: config(), run: (exe, args) => exe === 'agy' ? { status: 1, stdout: '' } : devinRun('Pro')(exe, args), find: c => c, file, use, now: 2000 });
  assert.deepEqual(failing.changes, []);
  assert.match(failing.errors.antigravity, /agy models failed/);
  assert.deepEqual(lib.readPlanModels(file).providers.antigravity, { on: ['hydrogen'], off: ['argon'], listedAt: 1000, new: [], newIds: [] },
    'a failed listing keeps the old lists and their age, while the whole check moves on');
  assert.equal(lib.readPlanModels(file).checkedAt, 2000);
  assert.equal(lib.readPlanModels(file).providers.devin.listedAt, 2000);
  const off = config(); off.providers.providers.devin.enabled = false;
  const downgraded = refresh({ config: off, run: devinRun('Free'), find: c => c, file, use, now: 3000 });
  assert.deepEqual(downgraded.changes, []);
  assert.equal(lib.readPlanModels(file).providers.devin.plan, 'paid', 'an off provider is not asked');
  const free = refresh({ config: config(), run: devinRun('Free'), find: c => c === 'agy' ? null : c, file, use, now: 4000 });
  assert.deepEqual(changeLines(free.changes), ['devin (free plan): off swe21']);
});

test('Codex refresh stores new families and reports only additions without model switches', () => {
  const file = tempFile(), use = lib.normalizeUse({});
  const find = cmd => cmd === 'codex' ? cmd : null;
  const refreshCodex = (slugs, prefs = use) => refresh({ config: config(), find, file, use: prefs, now: 7000,
    run: run(JSON.stringify({ models: ['gpt-6.2-sol', ...slugs].map(slug => ({ slug, visibility: 'list' })) })) });
  assert.deepEqual(refreshCodex(['new-a'], lib.normalizeUse({ providersOff: ['codex'] })).listings, {});
  const first = refreshCodex(['new-b-high', 'new-a', 'new-b-low']);
  assert.deepEqual(first.changes, [{ provider: 'codex', plan: null, on: [], off: [], new: ['new-a', 'new-b'] }]);
  assert.deepEqual(changeLines(first.changes), ['codex: new in your plan, not routed yet: new-a, new-b']);
  assert.deepEqual(lib.readPlanModels(file).providers.codex, { on: [], off: [], listedAt: 7000, new: ['new-a', 'new-b'], newIds: ['new-a', 'new-b-high', 'new-b-low'] });
  assert.deepEqual(refreshCodex(['new-a', 'new-b']).changes, []);
  assert.deepEqual(refreshCodex(['new-b', 'new-c']).changes, [{ provider: 'codex', plan: null, on: [], off: [], new: ['new-c'] }]);
  assert.deepEqual(lib.readPlanModels(file).providers.codex, { on: [], off: [], listedAt: 7000, new: ['new-b', 'new-c'], newIds: ['new-b', 'new-c'] });
  const many = Array.from({ length: 51 }, (_, i) => 'extra-' + (100 + i));
  assert.deepEqual(refreshCodex([...many].reverse()).changes[0].new, many.slice(0, 50));
  assert.deepEqual(lib.readPlanModels(file).providers.codex.new, many.slice(0, 50));
});

test('refresh records a newly included family even when no table model matches', () => {
  const file = tempFile(), use = lib.normalizeUse({});
  const result = refresh({ config: config(), file, use, find: () => 'agy', only: 'antigravity', now: 9000,
    run: run('unrouted-high\tUnrouted\n') });
  assert.deepEqual(result.changes, [{ provider: 'antigravity', plan: null, on: [], off: [], new: ['unrouted'] }]);
  assert.deepEqual(lib.readPlanModels(file).providers.antigravity, { on: [], off: [], listedAt: 9000, new: ['unrouted'], newIds: ['unrouted-high'] });
});

test('detected plan models switch shipped values, and a manual on or off still wins', () => {
  const registry = () => ({ a: { pool: 'devin', enabled: false }, b: { pool: 'devin' }, c: { pool: 'devin', enabled: false }, d: { pool: 'other', enabled: false }, e: { pool: 'devin' } });
  const plans = { providers: { devin: { on: ['a', 'c', 'd'], off: ['b', 'e'], new: ['f'] } } };
  const one = registry();
  one.f = { pool: 'devin', enabled: false };
  lib.applyPlanModels(one, plans, new Set(['e']), new Set(['c']));
  assert.deepEqual(Object.fromEntries(Object.entries(one).map(([id, m]) => [id, m.enabled !== false])), { a: true, b: false, c: false, d: false, e: true, f: false });
  assert.deepEqual(lib.readPlanModels(tempFile()).providers, Object.create(null));
  const file = tempFile();
  fs.writeFileSync(file, JSON.stringify({ checkedAt: 'x', providers: {
    devin: { plan: 'gold', on: ['ok', '../bad', 5], off: 'x', new: ['kilo/kilo-auto/free', '../bad', 5, 'bad id', 'a'.repeat(129)] },
    'bad id': { on: ['a'] },
  } }));
  const read = lib.readPlanModels(file);
  assert.equal(read.checkedAt, 0);
  assert.deepEqual({ ...read.providers }, { devin: { on: ['ok'], off: [], new: ['kilo/kilo-auto/free'] } });
});

test('the background check runs once a day and after an update, never twice at once, and only for a listing provider', () => {
  const file = tempFile(), use = lib.normalizeUse({});
  let spawned = 0;
  const spawn = () => { spawned++; return { on() {}, unref() {} }; };
  const version = require('../package.json').version;
  const day = 24 * 3600 * 1000;
  assert.equal(refreshIfStale({ config: config(), now: day * 10, spawn, file, use }), true);
  assert.equal(refreshIfStale({ config: config(), now: day * 10 + 1000, spawn, file, use }), false, 'claimed a moment ago');
  fs.writeFileSync(file, JSON.stringify({ version, checkedAt: day * 10 }));
  assert.equal(refreshIfStale({ config: config(), now: day * 10.5, spawn, file, use }), false, 'fresh');
  fs.writeFileSync(file, JSON.stringify({ version: '0.0.1', checkedAt: day * 10 }));
  assert.equal(refreshIfStale({ config: config(), now: day * 10.5, spawn, file, use }), true, 'updated since');
  const none = config();
  for (const provider of Object.values(none.providers.providers)) provider.enabled = false;
  assert.equal(refreshIfStale({ config: none, now: day * 20, spawn, file, use }), false);
  none.providers.providers.codex = { enabled: true };
  assert.equal(refreshIfStale({ config: none, now: day * 20, spawn, file, use }), false, 'a report-only list alone starts nothing');
  assert.equal(spawned, 2);
});

test('a slower refresh keeps what another run stored meanwhile', () => {
  const file = tempFile(), use = lib.normalizeUse({});
  let once = true;
  const run = (exe, args) => {
    if (once) { once = false; refresh({ config: config(), only: 'antigravity', run: () => ({ status: 0, stdout: 'gemini-4-hydrogen-high\tH\n' }), find: c => c, file, use }); }
    return devinRun('Free')(exe, args);
  };
  refresh({ config: config(), run, find: c => c === 'devin' ? c : null, file, use, now: 5000 });
  const saved = lib.readPlanModels(file);
  assert.deepEqual(Object.keys(saved.providers).sort(), ['antigravity', 'devin']);
  assert.equal(saved.checkedAt, 5000);
});

const copilotHelp = `Configuration Settings:

  \`logLevel\`: log level for CLI
    - Change it in the dialog

  \`model\`: AI model to use for Copilot CLI; can be changed with /model command.
    - "gpt-6.1-sol"
    - "gpt-6-luna"
    - "claude-opus-4.8-fast"
    - "gemini-4-argon"
    - "bad id"
    - "nova-9"

  \`contextTier\`: context window tier
    - "default"
`;
const junieJson = JSON.stringify({ models: [{ id: 'gpt-6-luna', efforts: ['none', 'low', 'max'] }, { id: 'nova-9', efforts: ['low', 'high'] }, { id: 'junie-lite', efforts: ['high'] }, { id: 7 }, null] });
const grokText = 'You are logged in with grok.com.\n\nDefault model: grok-4.7\n\nAvailable models:\n  * grok-4.7 (default)\n  - composer-2.5\n  - claude-opus-9\n';

test('Copilot, Junie and Grok lists: ids and effort levels, never a plan', () => {
  const copilot = Object.fromEntries(parseCopilot(copilotHelp).map(row => [row.id, row]));
  assert.deepEqual(copilot['nova-9'], { id: 'nova-9', billing: 'unknown', efforts: ['low', 'medium', 'high', 'xhigh'] });
  assert.deepEqual(copilot['kimi-k3.1-pro'].efforts, ['low', 'high'], 'documented models count even when an older CLI misses them');
  assert.ok(!copilot['bad id'] && !copilot.default);
  assert.throws(() => parseCopilot('usage: copilot'), /model list/);
  assert.deepEqual(parseJunie(junieJson).slice(0, 2), [{ id: 'gpt-6-luna', billing: 'unknown', efforts: ['low', 'max'] }, { id: 'nova-9', billing: 'unknown', efforts: ['low', 'high'] }]);
  assert.equal(parseJunie(junieJson).length, 3);
  assert.deepEqual(parseGrok(grokText), [{ id: 'grok-4.7', billing: 'included', efforts: ['low', 'medium', 'high', 'xhigh'] },
    { id: 'composer-2.5', billing: 'included', efforts: [] }, { id: 'claude-opus-9', billing: 'per-token', efforts: [] }]);
  assert.throws(() => parseGrok('You are not authenticated.'), /model list/);
});

test('Copilot and JetBrains: the plan chosen in setup decides, without a paid one nothing changes', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'qb-chosen-')), before = process.env.QUOTA_BOSS_HOME;
  process.env.QUOTA_BOSS_HOME = home;
  t.after(() => { if (before === undefined) delete process.env.QUOTA_BOSS_HOME; else process.env.QUOTA_BOSS_HOME = before; fs.rmSync(home, { recursive: true, force: true }); });
  const file = tempFile(), use = lib.normalizeUse({}), find = command => ['copilot', 'junie'].includes(command) ? command : null;
  const outputs = { copilot: copilotHelp, junie: junieJson };
  const go = (plans, now) => { lib.writeState({ plans }); return refresh({ config: config(), run: exe => ({ status: 0, stdout: outputs[exe] }), find, file, use, now }); };
  assert.deepEqual(go({}, 1000).changes, []);
  assert.deepEqual({ ...lib.readPlanModels(file).providers }, {}, 'no chosen plan stores nothing');
  assert.deepEqual(go({ copilot: 'free', jetbrains: 'free' }, 1500).changes, []);
  go({ copilot: 'pro', jetbrains: 'ultimate' }, 2000);
  const pro = lib.readPlanModels(file).providers;
  assert.deepEqual([pro.copilot.plan, pro.copilot.on, pro.copilot.off], ['paid', ['copilot-luna'], ['copilot-sol']]);
  assert.ok(pro.copilot.newIds.includes('claude-sonnet-5.6') && !pro.copilot.newIds.includes('claude-opus-5.6') && !pro.copilot.newIds.includes('nova-9'), 'Pro gets only the models GitHub documents for it');
  assert.deepEqual([pro.jetbrains.on, pro.jetbrains.newIds, pro.jetbrains.efforts], [['jet-luna'], ['junie-lite', 'nova-9'], { 'junie-lite': ['high'], 'nova-9': ['low', 'high'] }]);
  go({ copilot: 'max' }, 3000);
  const max = lib.readPlanModels(file).providers;
  assert.deepEqual([max.copilot.on, max.copilot.off], [['copilot-luna', 'copilot-sol'], []]);
  assert.ok(['nova-9', 'claude-opus-5.6'].every(id => max.copilot.newIds.includes(id)));
  assert.ok(!['gemini-4-argon', 'claude-opus-4.8-fast'].some(id => max.copilot.newIds.includes(id)), 'retired models stay out');
  assert.deepEqual([max.jetbrains.on, max.jetbrains.off, max.jetbrains.newIds], [[], [], []], 'a plan that is gone leaves the table as it ships');
});

test('Grok: its own models are in the plan, the ones of other makers are not, and a retired one goes off', () => {
  const file = tempFile(), cfg = config();
  cfg.providers.providers.grok.enabled = true;
  refresh({ config: cfg, run: () => ({ status: 0, stdout: grokText }), find: command => command === 'grok' ? command : null, file, use: lib.normalizeUse({}), now: 1000 });
  assert.deepEqual(lib.readPlanModels(file).providers.grok, { on: ['grok-new'], off: ['grok-old'], listedAt: 1000, new: ['composer-2.5'], newIds: ['composer-2.5'] });
});

test('speed variants of a listed model are left out, a model whose name only ends that way stays', () => {
  const file = tempFile(), uids = ['opus-9-medium', 'opus-9-max', 'opus-9-high-fast', 'opus-9-high', 'qwen-9-max'];
  const run = (exe, args) => args[0] === 'auth' ? { status: 0, stdout: 'Plan: Max\n' }
    : { status: 0, stdout: JSON.stringify({ families: [{ variants: uids.map(model_uid => ({ model_uid, cost_summary: '$4 / 1M' })) }] }) };
  refresh({ config: config(), run, find: command => command === 'devin' ? command : null, file, use: lib.normalizeUse({}), now: 1000 });
  assert.deepEqual(lib.readPlanModels(file).providers.devin.newIds, ['opus-9-high', 'opus-9-medium', 'qwen-9-max']);
});

test('free models of OpenRouter and Zen through OpenCode: only free ones, and never for a provider that costs money', () => {
  const file = tempFile(), calls = [], find = command => command === 'opencode' ? command : null;
  const row = (id, input, output) => id + '\n' + JSON.stringify({ cost: { input, output }, capabilities: { toolcall: true }, limit: { context: 100000 } }, null, 2);
  const text = [row('openrouter/vendor/kept:free', 0, 0), row('openrouter/vendor/nova-9:free', 0, 0), row('openrouter/vendor/nova-9', 2, 8),
    row('openrouter/vendor/trap:free', 1, 0), row('openrouter/vendor/zero', 0, 0)].join('\n');
  const provider = (defaultModel, kind = 'free') => ({ kind, cli: { command: 'opencode', args: ['run', '-m', '{model}', '{prompt}'], defaultModel } });
  const cfg = { providers: { providers: { 'openrouter-free': provider('openrouter/vendor/kept:free'), mine: provider('openrouter/vendor/kept', 'api'), groq: provider('groq/x') } },
    models: { models: { kept: { pool: 'openrouter-free', cliModel: 'openrouter/vendor/kept:free' }, retired: { pool: 'openrouter-free', cliModel: 'openrouter/vendor/retired:free' },
      paid: { pool: 'mine', cliModel: 'openrouter/vendor/nova-9' } } } };
  refresh({ config: cfg, run: (command, args) => { calls.push(args); return { status: 0, stdout: text }; }, find, file, use: lib.normalizeUse({}), now: 1000 });
  assert.deepEqual(calls, [['models', 'openrouter', '--verbose']]);
  const saved = lib.readPlanModels(file).providers;
  assert.deepEqual(Object.keys(saved), ['openrouter-free']);
  assert.deepEqual([saved['openrouter-free'].newIds, saved['openrouter-free'].off], [['openrouter/vendor/nova-9:free'], ['retired']]);
});
