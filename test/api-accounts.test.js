'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const api = require('../scripts/api-accounts');
const lib = require('../scripts/lib');

const prices = (input, output) => ({ input, output });
const model = (id, price = prices(2, 8), { toolcall = true, status = 'active' } = {}) => id + '\n' + JSON.stringify({
  cost: price, limit: { context: 100000 }, capabilities: { toolcall }, status, variants: { high: {}, medium: {}, max: {} },
  headers: { authorization: 'key-must-never-be-stored' },
}, null, 2);
const creds = '\x1b[34m┌  Credentials\x1b[0m\r\n│\r\n●  OpenRouter api\r\n●  OpenCode Zen api\r\n●  OpenCode Go api\r\n'
  + '●  OpenAI oauth\n●  GitHub Copilot api\n●  DeepSeek api\n●  Unknown-Co api\n●  Z.ai Coding Plan api\n'
  + '●  MiniMax Token Plan api\n●  Kimi Code Plan (Global) api\n●  other-step-plan api\n└  12 credentials';
const listing = [
  model('openrouter/vendor/a.b'), model('openrouter/vendor/a.b:free'),
  model('openrouter/a-b-preview'), model('openrouter/a-b-contributor'), model('openrouter/a-b:batch'), model('openrouter/a-b:tee'),
  model('openrouter/b', prices(2, 8), { toolcall: false }), model('openrouter/c', prices(2, 8), { status: 'deprecated' }),
  model('openai/a.b'), model('github-copilot/a.b'), model('opencode/a.b', prices(0, 0)),
  model('opencode-go/a.b', prices(0, 0)), model('deepseek/a.b'), model('unknown-co/a.b'),
  model('zai-coding-plan/a.b', prices(0, 0)), model('minimax-token-plan/a.b', prices(0, 0)), model('kimi-code-plan-global/a.b', prices(0, 0)),
  model('other-step-plan/a.b', prices(0, 0)), model('env-only/a.b'),
].join('\r\n');

function detected() { return api.classifyAccounts(api.parseProviders(creds), api.parseModels(listing)); }
const score = { scores: { implementation: 8.5 }, confidence: { implementation: 'high' }, price: prices(4, 20), cost: 10 };
const key = id => id.split('/').at(-1).toLowerCase().replace(/[._ ]/g, '-');
const blend = price => (3 * price.input + price.output) / 4;
const ratings = { key, find: id => key(id) === 'a-b' ? score : null, costAt: (rating, price) => rating.cost * blend(price) / blend(rating.price) };

function isolated(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-boss-accounts-'));
  const previous = process.env.QUOTA_BOSS_HOME;
  process.env.QUOTA_BOSS_HOME = directory;
  t.after(() => {
    if (previous === undefined) delete process.env.QUOTA_BOSS_HOME;
    else process.env.QUOTA_BOSS_HOME = previous;
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return directory;
}

test('only API credentials with usable paid or plan models are recognized', () => {
  const accounts = detected();
  assert.deepEqual(Object.keys(accounts), ['openrouter', 'opencode-go', 'deepseek', 'unknown-co', 'zai-coding-plan', 'minimax-token-plan', 'kimi-code-plan-global', 'other-step-plan']);
  assert.equal(accounts.openrouter.kind, 'metered');
  assert.deepEqual(accounts.openrouter.models, [
    { id: 'openrouter/vendor/a.b', price: prices(2, 8), contextTokens: 100000, efforts: ['medium', 'high'] },
  ]);
  for (const id of ['opencode-go', 'zai-coding-plan', 'minimax-token-plan', 'kimi-code-plan-global', 'other-step-plan']) {
    assert.equal(accounts[id].kind, 'plan');
  }
  assert.deepEqual({ ...api.classifyAccounts(api.parseProviders('openrouter oauth\nopenrouter api'), api.parseModels(listing)) }, {});
});

test('entries stay off until chosen and use the registered price, scores, confidence and supported efforts', () => {
  const accounts = detected();
  assert.deepEqual(api.accountEntries(accounts, {}, ratings), { providers: {}, models: {} });
  const choices = { openrouter: 10, 'opencode-go': 'on', deepseek: 2, 'unknown-co': 3, openai: 99 };
  const { models, providers } = api.accountEntries(accounts, choices, ratings);
  const route = models['openrouter-a-b'];
  assert.equal(route.cliModel, 'openrouter/vendor/a.b');
  assert.equal(route.cost, 4.375);
  assert.deepEqual(route.scores, score.scores);
  assert.deepEqual(route.confidence, score.confidence);
  assert.deepEqual(route.efforts, ['medium', 'high']);
  assert.equal(models['opencode-go-a-b'].cost, 10);
  assert.deepEqual(providers.openrouter.quota.windows.monthly, { unit: 'usd', budget: 10 });
  assert.deepEqual(lib.cliArgsForModel(providers.openrouter.cli, route.cliModel, 'high', route.efforts),
    ['run', '--format', 'json', '-m', 'openrouter/vendor/a.b', '--variant', 'high', '{prompt}']);
  assert.equal(providers['opencode-go'].kind, 'subscription');
  assert.equal(providers['opencode-go'].trainsOnData, false);
  assert.equal(providers.openrouter.trainsOnData, false);
  assert.equal(providers.deepseek.trainsOnData, true);
  assert.equal(providers['unknown-co'].trainsOnData, true);
  assert.equal(providers.openai, undefined);
});

test('refresh stores only safe fields, preserves switches and removes a logged-out account from the table', t => {
  isolated(t);
  const calls = [];
  const run = (binary, args) => {
    assert.equal(binary, 'opencode');
    calls.push(args);
    return { status: 0, stdout: args[0] === 'providers' ? creds : listing };
  };
  const find = id => id;
  const refreshed = api.refresh({ run, find, now: 1 });
  assert.deepEqual(calls, [['providers', 'list'], ['models', '--verbose']]);
  assert.doesNotMatch(fs.readFileSync(api.fileAt(), 'utf8'), /authorization|key-must-never-be-stored|oauth/);
  assert.deepEqual({ ...refreshed.choices }, {});
  assert.equal(lib.loadConfig({}, { ratings }).providers.providers.openrouter, undefined);
  const cli = require('../scripts/quota-boss');
  assert.match(cli.run(['help']), /manage your paid OpenCode accounts/);
  assert.match(cli.run(['accounts', 'openrouter', '1', 'monthly']), /\$1 monthly budget/);
  assert.equal(lib.loadConfig({}, { ratings }).models.models['openrouter-a-b'].cost, 4.375);
  assert.match(api.command([], { refreshAccounts: api.read.bind(null, api.fileAt()) }), /key alone is not enough/);
  api.refresh({ find, run: () => ({ status: 1 }), now: 2 });
  assert.equal(api.read().choices.openrouter, 1);
  assert.ok(api.read().accounts.openrouter);
  api.refresh({ find, run: () => ({ status: 0, stdout: 'OpenRouter oauth' }), now: 3 });
  assert.equal(api.read().choices.openrouter, 1);
  assert.equal(api.read().accounts.openrouter, undefined);
  assert.equal(lib.loadConfig({}, { ratings }).providers.providers.openrouter, undefined);
  assert.doesNotMatch(cli.run(['help']), /manage your paid OpenCode accounts/);
});

test('a budget is required and bounded, and both kinds can be switched off', t => {
  isolated(t);
  lib.writeJson(api.fileAt(), { accounts: detected() });
  for (const value of ['0', '0.99', '10000.01', 'Infinity', 'NaN', '1e3', '0x10', '1,000']) {
    assert.throws(() => api.command(['openrouter', value, 'monthly']), /from 1 to 10000/);
  }
  assert.throws(() => api.command(['openrouter', 'on']), /monthly budget/);
  assert.throws(() => api.command(['openrouter', '5', 'weekly']), /monthly budget/);
  assert.throws(() => api.command(['opencode-go', '10', 'monthly']), /on or off/);
  assert.throws(() => api.command(['openai', 'on'], { refreshAccounts: () => api.read() }), /No OpenCode account/);
  for (const budget of ['1', '2.75', '10000']) {
    api.command(['openrouter', budget, 'monthly']);
    assert.equal(api.read().choices.openrouter, Number(budget));
  }
  api.command(['opencode-go', 'on']);
  assert.equal(api.read().choices['opencode-go'], 'on');
  for (const id of ['openrouter', 'opencode-go']) {
    api.command([id, 'off']);
    assert.equal(api.read().choices[id], 'off');
  }
  assert.deepEqual(api.entries(api.read(), ratings), { providers: {}, models: {} });
});

test('the scheduled plan check discovers accounts even with no other listing provider', t => {
  isolated(t);
  const { refresh, refreshIfStale } = require('../scripts/discover-models');
  const now = Date.UTC(2026, 11, 12), config = { providers: { providers: {} } };
  const find = id => id === 'opencode' ? id : null;
  const spawn = () => ({ on() {}, unref() {} });
  assert.equal(refreshIfStale({ config, now, find, spawn }), true);
  assert.equal(refreshIfStale({ config, now: now + 1000, find, spawn }), false);
  const run = (binary, args) => ({ status: 0, stdout: args[0] === 'providers' ? creds : listing });
  refresh({ config, now, find, run });
  assert.equal(api.read().checkedAt, now);
  assert.ok(api.read().accounts.openrouter);
  assert.equal(lib.readPlanModels().checkedAt, now);
  assert.equal(refreshIfStale({ config, now: now + 3600000, find, spawn }), false);
});

test('account settings appear only with a discovered account', async t => {
  isolated(t);
  const tui = require('../scripts/tui'), { config } = require('../scripts/config-screen');
  const project = { directory: process.cwd(), enabled: false };
  const show = async () => {
    const io = tui.scripted(['quit']);
    await config([], () => assert.fail('No command expected'), { io, readProject: () => project, loadConfig: lib.loadConfig });
    return io.screen;
  };
  assert.doesNotMatch(await show(), /Your OpenCode accounts|OpenRouter/);
  lib.writeJson(api.fileAt(), { accounts: { openrouter: detected().openrouter } });
  assert.doesNotMatch(await show(), /Your OpenCode accounts|OpenRouter/, 'a key that may be free is no offer');
  api.command(['openrouter', '5', 'monthly']);
  assert.match(await show(), /Your OpenCode accounts[\s\S]*OpenRouter/, 'switched on, it can be changed here');
  lib.writeJson(api.fileAt(), { accounts: { deepseek: detected().deepseek } });
  assert.match(await show(), /Your OpenCode accounts[\s\S]*deepseek/);
});

test('a manually added provider keeps its own models and spending, and the discovered account keeps its budget', t => {
  const home = isolated(t), now = Date.UTC(2026, 11, 12);
  const addApi = require('../scripts/add-api');
  lib.writeJson(api.fileAt(), { accounts: { openrouter: detected().openrouter }, choices: { openrouter: 1 } });
  let config = lib.loadConfig({}, { ratings });
  lib.appendUsage('openrouter', 0.1, 'usd', config.providers, now);
  lib.appendUsage('openrouter', 0.7, 'usd', config.providers, now);
  lib.appendUsage('openrouter', 0.2, 'usd', config.providers, now);

  addApi.add(['openrouter', 'openrouter/vendor/manual', '--trains', 'yes', '--budget', '5', 'usd', 'monthly']);
  config = lib.loadConfig({}, { ratings });
  assert.equal(config.providers.providers.openrouter.custom, true);
  assert.equal(config.models.models['openrouter-api'].cliModel, 'openrouter/vendor/manual');
  assert.equal(config.models.models['openrouter-a-b'].pool, 'api-openrouter');
  lib.appendUsage('openrouter', 1, 'usd', config.providers, now);
  const limits = lib.readProviderLimits(config.providers, {}, now);
  assert.equal(limits.openrouter.windows.monthly.used_percent, 20);
  assert.equal(limits['api-openrouter'].windows.monthly.used_percent, 100);
  const after = lib.readProviderLimits(config.providers, {}, Date.UTC(2027, 0, 1));
  assert.equal(after['api-openrouter'].windows.monthly.used_percent, 0);
  assert.ok(fs.existsSync(path.join(home, 'usage.jsonl')));
});

test('setup update can save a metered account without other provider rows', async t => {
  isolated(t);
  const tui = require('../scripts/tui'), { setup } = require('../scripts/setup-wizard');
  lib.writeJson(api.fileAt(), { accounts: { deepseek: detected().deepseek } });
  const project = { directory: process.cwd(), enabled: false, host: 'generic' };
  const io = tui.scripted(['enter', 'down', 'enter', 'enter', 'enter'], { lines: ['0.5', '3.50'] });
  const commands = [];
  await setup(['--update'], command => { commands.push(command); }, {
    io, project, config: lib.loadConfig(project, { ratings }), readState: () => ({ knownSetup: ['look'] }), pending: () => [],
    updateState: () => {}, refreshPlans: () => ({ changes: [] }), tools: { check: () => [], installable: () => [], storedKeys: () => '' },
  });
  assert.ok(io.frames.some(frame => /Your OpenCode accounts[\s\S]*deepseek/.test(frame)));
  assert.deepEqual(commands, [['accounts', 'deepseek', '3.5', 'monthly']]);
});

test('credit bought at OpenRouter raises the free offer, unless the user set a number', t => {
  isolated(t);
  const free = budget => ({ 'openrouter-free': { quota: { source: 'counter', windows: { daily: { budget, unit: 'calls' } } } } });
  const daily = (providers, choices) => { api.raiseFree(providers, { choices }); return providers['openrouter-free'].quota.windows.daily.budget; };
  assert.equal(daily(free(10), { openrouter: 5 }), 200);
  assert.equal(daily(free(10), { openrouter: 'off' }), 10);
  assert.equal(daily(free(10), {}), 10);
  assert.equal(daily(free(25), { openrouter: 5 }), 25);
  assert.doesNotThrow(() => api.raiseFree({}, { choices: { openrouter: 5 } }));
});
