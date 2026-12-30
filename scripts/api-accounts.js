'use strict';
// OpenCode lists credential types and model metadata. Keep only the fields needed to route and count a run.
const path = require('node:path');
const lib = require('./lib');

const DAY = 86400000;
const FILE = 'api-accounts.json';
const MAX_BYTES = 4 * 1024 * 1024;
const RUN = { encoding: 'utf8', timeout: 60000, maxBuffer: 32 * 1024 * 1024, windowsHide: true };
const PLAN = /^(?:opencode-go|.+-(?:coding|token|step)-plan|kimi-code-plan-.+)$/;
const EXCLUDED = /(?:^|[^a-z0-9])(?:free|contributor|batch|tee|preview)(?=$|[^a-z0-9])/i;
const PRIVATE = new Set(['openrouter', 'opencode', 'opencode-go', 'openai', 'anthropic', 'google']);
// These also hand out keys that cost nothing, so a stored key says nothing about paid credit: they are listed by
// `quota-boss accounts`, but never offered in setup, settings or a suggestion.
const FREE_KEYS = new Set(['openrouter', 'opencode', 'google', 'groq', 'mistral', 'cohere', 'nvidia', 'sambanova', 'cerebras', 'cloudflare-workers-ai',
  'cloudflare-ai-gateway', 'zai', 'zhipuai', 'huggingface', 'github-models', 'modelscope', 'siliconflow']);
const EFFORTS = ['low', 'medium', 'high', 'xhigh'];
const LABELS = { openrouter: 'OpenRouter', opencode: 'OpenCode Zen', 'opencode-go': 'OpenCode Go' };
const CREDIT = 'A key alone is not enough. Turn this on only if you have paid credit there.';
const WELL_KNOWN_NAMES = { opencodezen: 'opencode', zen: 'opencode', googleai: 'google', googleaistudio: 'google', googlegenerativeai: 'google',
  zaicodingplan: 'zai-coding-plan', mistralai: 'mistral', minimaxcodingplan: 'minimax-coding-plan' };

const fileAt = () => path.join(lib.getPaths().quotaBossHome, FILE);
const labelOf = id => Object.hasOwn(LABELS, id) ? LABELS[id] : id;
const normalizedName = name => name.toLowerCase().replace(/[^a-z0-9]/g, '');
const trains = id => !PRIVATE.has(id);
const kindOf = id => PLAN.test(id) ? 'plan' : 'metered';
const number = value => Number.isFinite(value) && value >= 0;
const time = value => number(value) ? value : 0;
const validBudget = value => number(value) && value >= 1 && value <= 10000;
const parseBudget = value => /^(?:\d+(?:\.\d+)?|\.\d+)$/.test(value) && validBudget(Number(value)) ? Number(value) : null;

/** Accept the credential row, including the tree marker used by OpenCode's terminal output. */
function parseProviders(text) {
  const credentials = new Map();
  for (const raw of String(text).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').split(/\r?\n/)) {
    const line = raw.trim().replace(/^(?:[│┃●◆◇○•├└─\s]|[i*]\s{2,})+/, '');
    const row = /^([a-z0-9][a-z0-9 ._()&+-]{0,80}?)(?:\s*[:|]\s*|\s+)(?:\((api|oauth|wellknown)\)|(api|oauth|wellknown))$/i.exec(line);
    if (!row) continue;
    const name = normalizedName(row[1]), type = (row[2] || row[3]).toLowerCase();
    const id = Object.hasOwn(WELL_KNOWN_NAMES, name) ? normalizedName(WELL_KNOWN_NAMES[name]) : name;
    if (type !== 'api' || !credentials.has(id)) credentials.set(id, type);
  }
  return credentials;
}

function modelInfo(id, price, contextTokens, efforts) {
  if (!lib.validCliModel(id) || !id.includes('/') || EXCLUDED.test(id)) return null;
  const input = number(price?.input) ? price.input : 0, output = number(price?.output) ? price.output : 0;
  return { id, price: { input, output },
    ...(Number.isSafeInteger(contextTokens) && contextTokens > 0 ? { contextTokens } : {}),
    efforts: EFFORTS.filter(effort => Array.isArray(efforts) && efforts.includes(effort)) };
}

/** OpenCode prints a full slug and a pretty-printed JSON object for every model. Keeps the ones that can call tools. */
function modelBlocks(text) {
  const lines = String(text).split(/\r?\n/), models = [];
  for (let i = 0; i < lines.length; i++) {
    const id = lines[i].trim();
    if (!lib.validCliModel(id) || !id.includes('/') || lines[i + 1]?.trim() !== '{') continue;
    const start = ++i;
    // The top-level close is at column one, even when nested objects contain their own closing braces.
    while (i < lines.length && lines[i] !== '}') i++;
    const model = JSON.parse(lines.slice(start, i + 1).join('\n'));
    if (model?.status === 'deprecated' || model?.capabilities?.toolcall !== true) continue;
    models.push({ id, model });
  }
  return models;
}
function parseModels(text) {
  return modelBlocks(text).map(({ id, model }) => modelInfo(id, model.cost, model.limit?.context, Object.keys(lib.object(model.variants)))).filter(Boolean);
}

function classifyAccounts(credentials, models) {
  const accounts = Object.create(null);
  const ids = new Map(), ambiguous = new Set();
  for (const model of models) {
    const id = model.id.split('/')[0], name = normalizedName(id);
    if (ids.has(name) && ids.get(name) !== id) ambiguous.add(name);
    ids.set(name, id);
  }
  for (const model of models) {
    const id = model.id.split('/')[0], kind = kindOf(id), name = normalizedName(id);
    if (!lib.validProviderId(id) || id === 'github-copilot' || ambiguous.has(name) || credentials.get(name) !== 'api') continue;
    if (kind === 'metered' && !(model.price.input > 0 || model.price.output > 0)) continue;
    (accounts[id] ??= { kind, models: [] }).models.push(model);
  }
  return accounts;
}

function read(file = fileAt()) {
  const raw = lib.object(lib.readJson(file, {}, MAX_BYTES)), choices = Object.create(null);
  for (const [id, value] of Object.entries(lib.object(raw.choices))) {
    if (!lib.validProviderId(id)) continue;
    if (value === 'off' || kindOf(id) === 'plan' && value === 'on' || kindOf(id) === 'metered' && validBudget(value)) choices[id] = value;
  }
  const models = [];
  for (const [id, account] of Object.entries(lib.object(raw.accounts))) {
    for (const entry of Array.isArray(account?.models) ? account.models : []) {
      const model = modelInfo(entry?.id, entry?.price, entry?.contextTokens, entry?.efforts);
      if (model && model.id.startsWith(id + '/')) models.push(model);
    }
  }
  const credentials = new Map(Object.keys(lib.object(raw.accounts)).map(id => [normalizedName(id), 'api']));
  return { checkedAt: time(raw.checkedAt), accounts: classifyAccounts(credentials, models), choices };
}

function update(file, change) {
  const result = lib.withLock(file, verify => {
    const state = read(file), next = change(state);
    if (next !== state) {
      const encoded = JSON.stringify(next) + '\n';
      if (Buffer.byteLength(encoded) > MAX_BYTES) throw new Error('The OpenCode account list is too large.');
      lib.atomicWrite(file, encoded, verify);
    }
    return next;
  }, 2000);
  if (result === null) throw new Error('The OpenCode account file is busy. Try again.');
  return result;
}

/** A failed command keeps the last successful listing, like the other plan checks. */
function refresh({ file = fileAt(), run = lib.runExecutable, find = lib.findExecutable, now = Date.now() } = {}) {
  try {
    const executable = find('opencode');
    let accounts = {};
    if (executable) {
      const listed = run(executable, ['providers', 'list'], RUN);
      if (listed.error || listed.status !== 0) return read(file);
      const credentials = parseProviders((listed.stdout ?? '') + '\n' + (listed.stderr ?? ''));
      if ([...credentials.values()].includes('api')) {
        const models = run(executable, ['models', '--verbose'], RUN);
        if (models.error || models.status !== 0) return read(file);
        accounts = classifyAccounts(credentials, parseModels(models.stdout ?? ''));
      }
    } else if (!read(file).checkedAt) return read(file);
    return update(file, latest => latest.checkedAt > now ? latest : { ...latest, checkedAt: now, accounts });
  } catch { return read(file); }
}

function refreshIfDue({ file = fileAt(), now = Date.now(), ...options } = {}) {
  const state = read(file);
  return state.checkedAt && now - state.checkedAt < DAY ? state : refresh({ file, now, ...options });
}

function isOn(account, choice) {
  return account?.kind === 'plan' ? choice === 'on' : account?.kind === 'metered' && validBudget(choice);
}

function rows({ accounts, choices }) {
  return Object.entries(accounts ?? {}).sort(([a], [b]) => a.localeCompare(b)).map(([id, account]) => {
    const value = choices?.[id], on = isOn(account, value);
    const note = account.kind === 'plan' ? 'flat plan' : on ? '$' + value + ' a month' : 'monthly budget required';
    const help = [note, trains(id) ? 'May train on your data.' : '', FREE_KEYS.has(id) ? CREDIT : ''].filter(Boolean).join(' ');
    return { id, label: labelOf(id), kind: account.kind, on, value, note, help, trains: trains(id), credit: FREE_KEYS.has(id) };
  });
}
/** What setup and the settings show: accounts that surely cost money, and the ones the user switched on. */
const offered = state => rows(state).filter(row => row.on || !row.credit);

function choiceArgs(row, value) {
  return !value ? ['off'] : row.kind === 'plan' ? ['on'] : [String(value), 'monthly'];
}

async function askBudget(io, row, onQuit) {
  for (;;) {
    const answer = await io.line(row.label + ' monthly budget in USD (1 to 10000' + (row.on ? ', or off' : '') + '): ', onQuit);
    if (!answer) return null;
    if (row.on && answer.toLowerCase() === 'off') return false;
    const budget = parseBudget(answer);
    if (budget !== null) return budget;
    io.write('Enter a monthly budget from 1 to 10000 USD.');
  }
}

function command(args, { file = fileAt(), refreshAccounts = refresh } = {}) {
  const [id, action, period] = args;
  if (!args.length) {
    const found = rows(refreshAccounts({ file }));
    return found.length ? found.map(row => row.id + ' | ' + row.label + ' | ' + (row.on ? 'on' : 'off') + ' | ' + row.note
      + (row.credit ? '\n  ' + CREDIT : '')
      + '\n  quota-boss accounts ' + row.id + (row.kind === 'plan' ? ' on' : ' <usd> monthly')
      + (row.value !== 'off' ? '  or  quota-boss accounts ' + row.id + ' off' : '')).join('\n')
      : 'No paid OpenCode accounts found.';
  }
  if (!lib.validProviderId(id) || ![2, 3].includes(args.length)) throw new Error('Use quota-boss accounts to list the accounts on this machine.');
  if (!Object.hasOwn(read(file).accounts, id)) refreshAccounts({ file });
  let choice;
  update(file, state => {
    const account = Object.hasOwn(state.accounts, id) ? state.accounts[id] : null;
    if (!account) throw new Error('No OpenCode account found for ' + id + '.');
    if (args.length === 2 && action === 'off') choice = 'off';
    else if (account.kind === 'plan') {
      if (args.length !== 2 || action !== 'on') throw new Error('Use quota-boss accounts ' + id + ' on or off.');
      choice = 'on';
    } else {
      choice = args.length === 3 && period === 'monthly' ? parseBudget(action) : null;
      if (choice === null) throw new Error('Set a monthly budget from 1 to 10000 USD with quota-boss accounts ' + id + ' <usd> monthly.');
    }
    return { ...state, choices: { ...state.choices, [id]: choice } };
  });
  return labelOf(id) + (choice === 'on' ? ' is on.' : choice === 'off' ? ' is off.' : ' is on with a $' + choice + ' monthly budget.');
}

/** Ratings is supplied by the caller so an empty or switched-off account list needs no ratings module. */
function accountEntries(accounts, choices, ratings) {
  const providers = {}, models = {};
  for (const row of rows({ accounts, choices })) {
    if (!row.on) continue;
    const { id, kind, value, label } = row, metered = kind === 'metered';
    const cli = { command: 'opencode', args: ['run', '--format', 'json', '-m', '{model}', '--variant', '{effort}', '{prompt}'] };
    providers[id] = { label, kind: metered ? 'api' : 'subscription', enabled: true, apiAccount: id, worker: 'cli-worker', tos: 'api', trainsOnData: row.trains,
      quota: metered ? { source: 'counter', windows: { monthly: { unit: 'usd', budget: value } } } : { source: 'none' }, cli };
    for (const model of accounts[id].models) {
      const match = ratings?.find(model.id);
      if (!match) continue;
      const modelId = id + '-' + ratings.key(model.id);
      if (!lib.validUseModelId(modelId)) continue;
      const price = !metered && model.price.input === 0 && model.price.output === 0 ? match.price : model.price;
      const cost = ratings.costAt(match, price);
      const current = Object.hasOwn(models, modelId) ? models[modelId] : null;
      if (!Number.isFinite(cost) || cost <= 0 || current && (current.pool !== id || current.cost <= cost)) continue;
      models[modelId] = { pool: id, label: ratings.key(model.id), cliModel: model.id, efforts: model.efforts,
        contextTokens: model.contextTokens, scores: match.scores, confidence: match.confidence, cost, apiPrice: price };
    }
    const offered = Object.values(models).filter(model => model.pool === id);
    if (offered.length === 1) cli.defaultModel = offered[0].cliModel;
  }
  return { providers, models };
}

function entries(state, override) {
  if (override) return accountEntries(state.accounts, state.choices, override);
  let ratings, payload;
  if (rows(state).some(row => row.on)) {
    try { ratings = require('./ratings'); payload = ratings.current().payload; } catch { ratings = null; }
  }
  return accountEntries(state.accounts, state.choices, ratings && { ...ratings, find: id => ratings.find(id, payload) });
}

// Who bought credit at OpenRouter once gets 1,000 free requests a day instead of 50 (openrouter.ai/docs/api/reference/limits),
// about 200 runs. A paid account that is switched on says so; a number the user set stays.
function raiseFree(providers, state, shipped = require('./add-api').PRESETS['openrouter-free'].windows.daily) {
  const free = Object.hasOwn(providers, 'openrouter-free') ? providers['openrouter-free'] : null, daily = free?.quota?.windows?.daily;
  if (!daily || daily.unit !== shipped.unit || daily.budget !== shipped.budget || !validBudget(state.choices?.openrouter)) return;
  providers['openrouter-free'] = { ...free, quota: { ...free.quota, windows: { ...free.quota.windows, daily: { ...daily, budget: 200 } } } };
}

function suggestions(state) {
  return offered(state).filter(row => row.value === undefined).map(row => {
    const use = 'accounts ' + row.id, enable = use + (row.kind === 'plan' ? ' on' : ' <usd> monthly');
    const note = row.kind === 'plan' ? '' : ' Ask for a monthly budget from 1 to 10000 USD.';
    return { id: 'api-account:' + row.id, text: 'OpenCode found ' + row.label + '.' + ' Ask if the user wants it on.' + note
      + ' If yes, run ' + lib.selfCommand(enable) + '. If no, run ' + lib.selfCommand(use + ' off') + '.' };
  });
}

module.exports = { fileAt, read, refresh, refreshIfDue, parseProviders, parseModels, classifyAccounts, accountEntries, entries, rows, offered, raiseFree, modelBlocks, parseBudget, choiceArgs, askBudget, command, suggestions };
