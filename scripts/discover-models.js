'use strict';
// Asks a provider's own CLI which models the signed-in account offers and compares them with the routing table.
// refresh() stores the result, and loadConfig turns the plan's models on and the ones the account lacks off, so a paid
// plan routes its normal models without any switch, as Codex or Claude do. A manual use switch still wins.

const fs = require('node:fs');
const path = require('node:path');
const child = require('node:child_process');
const lib = require('./lib');
const plans = require('./plans');
const apiAccounts = require('./api-accounts');

const SLUG = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const MAX_BYTES = 4 * 1024 * 1024;

/** `devin models list --format json`: families with variants; a price means per-token billing, none means included. */
function parseDevin(text) {
  const data = JSON.parse(text);
  const listed = [];
  for (const family of Array.isArray(data?.families) ? data.families : []) {
    for (const variant of Array.isArray(family?.variants) ? family.variants : []) {
      if (typeof variant?.model_uid !== 'string' || !SLUG.test(variant.model_uid)) continue;
      // A price in any shape other than text counts as a price, so a changed CLI never makes a priced model look included.
      const raw = variant.cost_summary;
      const cost = raw == null ? '' : typeof raw === 'string' ? raw.trim() : 'priced';
      listed.push({ id: variant.model_uid, billing: !cost || /^free\b/i.test(cost) ? 'included' : 'per-token' });
    }
  }
  return listed;
}
/** `agy models`: one `<slug>\t<label>` line per model after a status line. */
function parseTabList(text) {
  return String(text).split(/\r?\n/).map(line => line.split('\t')[0].trim()).filter(id => SLUG.test(id) && !/\s/.test(id))
    .filter((id, index, all) => all.indexOf(id) === index && String(text).includes(id + '\t'))
    .map(id => ({ id, billing: 'unknown' }));
}
// A zero price alone is not enough: routers such as kilo-auto/frontier show 0 and bill the model they pick, so only an id
// marked free counts as included.
const KILO_FREE = /(?::free|[/-]free)$/i;
function kiloBilling(model, id) {
  if (!KILO_FREE.test(id)) return [model.cost?.input, model.cost?.output].some(price => price !== undefined && (typeof price !== 'number' || price > 0)) ? 'per-token' : 'unknown';
  if (!Object.hasOwn(model, 'cost')) return 'included';
  const { input, output } = model.cost ?? {};
  if ([input, output].some(price => price !== undefined && (typeof price !== 'number' || price !== 0))) return 'per-token';
  return input === 0 && output === 0 ? 'included' : 'unknown';
}
// Kiro takes credits for every model. A cheap one fits the free plan's 50 credits a month; a dearer one would empty it.
// A paid plan has 1,000 credits or more and stops when they are used up, so there every model with a credit rate counts.
const KIRO_CHEAP = 0.3;
/** `kiro-cli chat --list-models --format json`: the models of the account's plan with their credit multipliers. */
function parseKiro(text) {
  const data = JSON.parse(text);
  return (Array.isArray(data?.models) ? data.models : []).filter(model => typeof model?.model_id === 'string' && SLUG.test(model.model_id))
    .map(model => ({ id: model.model_id, billing: typeof model.rate_multiplier === 'number' && model.rate_multiplier <= KIRO_CHEAP ? 'included' : 'per-token',
      ...(Number.isFinite(model.rate_multiplier) && model.rate_multiplier > 0 ? { rate: model.rate_multiplier } : {}) }));
}
/** `/usage`: "Estimated Usage | resets on 2027-01-01 | KIRO FREE" and "Credits (0.07 of 50 covered in plan), 0.1%". Returns
 *  { plan, credits }; a plan name this does not know is null and treated like the free one. */
function parseKiroPlan(text, now = Date.now()) {
  const clean = String(text).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
  const name = /\bKIRO[ \t]+([A-Z][A-Z+ ]{0,30})/.exec(clean)?.[1].trim() ?? '';
  const plan = /^FREE\b/.test(name) ? 'free' : /^(?:PRO|POWER|TEAMS?|BUSINESS|ENTERPRISE)\b(?!.*\b(?:TRIAL|EXPIRED|CANCELL?ED)\b)/.test(name) ? 'paid' : null;
  const amounts = /Credits \(([\d.,]+) of ([\d.,]+) covered in plan\)/i.exec(clean)?.slice(1).map(value => Number(value.replaceAll(',', '')));
  const day = /resets on (\d{4}-\d{2}-\d{2})\b/.exec(clean)?.[1];
  const credits = amounts && { used: amounts[0], budget: amounts[1], at: now, resetsAt: day ? Date.parse(day) : lib.counterWindow('monthly', now).end };
  return { plan, credits: lib.planCredits(credits) };
}
/** `kilo models kilo --verbose`: a full slug followed by a pretty-printed JSON object. */
function parseKilo(text) {
  const lines = text.split(/\r?\n/), listed = [];
  for (let i = 0; i < lines.length;) {
    const id = lines[i++];
    if (!id.trim()) continue;
    const start = i;
    if (lines[i] !== '{') throw new Error('Expected a model object');
    while (i < lines.length && lines[i] !== '}') i++;
    const model = JSON.parse(lines.slice(start, ++i).join('\n'));
    if (SLUG.test(id) && model.status !== 'deprecated') listed.push({ id, billing: kiloBilling(model, id) });
  }
  return listed;
}
function parseCodex(text) {
  const data = JSON.parse(text);
  return (Array.isArray(data?.models) ? data.models : [])
    .filter(model => model?.visibility === 'list' && typeof model.slug === 'string' && SLUG.test(model.slug))
    .map(model => ({ id: model.slug, billing: 'included' }));
}
/** `devin auth status`: only the Plan line is read, never the name or email next to it. Only a known paid plan counts as
 *  paid; a trial, an expired or an unknown plan is treated like the free one, so no priced model goes on by guess. */
function parseDevinPlan(text) {
  const match = /^[ \t]*Plan:[ \t]*(\S[^\r\n]*)$/m.exec(String(text));
  if (!match) return null;
  const plan = match[1].trim();
  return /^free\b/i.test(plan) ? 'free' : /^(?:pro|max|core|plus|teams?|business|enterprise)\b(?!.*\b(?:trial|expired|cancel\w*|inactive)\b)/i.test(plan) ? 'paid' : null;
}
/** The effort levels a listed model takes, as far as Quota Boss passes them on. */
const levels = value => lib.EFFORT_ORDER.filter(level => Array.isArray(value) && value.includes(level));
const FOUR = ['low', 'medium', 'high', 'xhigh'], THREE = FOUR.slice(0, 3);
/** `copilot help config`: the `model` setting with one `- "<id>"` line per model. The help of an older CLI misses models GitHub
 *  already serves, so the ids GitHub documents count too. It names no effort levels: these are the ones models.dev lists. */
function parseCopilot(text) {
  const block = /^[ \t]*`model`:[^\n]*\n((?:[ \t]*- "[^"\n]+"[ \t]*\r?\n)+)/m.exec(String(text));
  if (!block) throw new Error('Expected the model list');
  const ids = [...block[1].matchAll(/"([^"]+)"/g)].map(match => match[1]).filter(id => SLUG.test(id));
  const efforts = id => /^kimi-/.test(id) ? ['low', 'high'] : /^(?:claude-(?:sonnet|haiku)-4|gemini-(?:3|4-(?:argon|carbon))|grok-4\.5)/.test(id) ? THREE : FOUR;
  return [...new Set([...ids, ...plans.COPILOT_PRO, ...plans.COPILOT_PLUS])].map(id => ({ id, billing: 'unknown', efforts: efforts(id) }));
}
/** `junie list-models`: every model Junie knows, with its effort levels, whatever the account may use. */
function parseJunie(text) {
  const data = JSON.parse(text);
  return (Array.isArray(data?.models) ? data.models : []).filter(model => typeof model?.id === 'string' && SLUG.test(model.id))
    .map(model => ({ id: model.id, billing: 'unknown', efforts: levels(model.efforts) }));
}
/** `grok models`: `  * <id> (default)` and `  - <id>` after "Available models:". Only xAI's own models draw from the plan's weekly
 *  pool; the ones of other makers always cost credit. */
function parseGrok(text) {
  const list = String(text).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').split(/^Available models:[ \t]*$/m)[1];
  if (list === undefined) throw new Error('Expected the model list');
  return [...list.matchAll(/^[ \t]*[*-][ \t]+(\S+)/gm)].map(match => match[1]).filter(id => SLUG.test(id))
    .map(id => ({ id, billing: /^(?:grok|composer)-/.test(id) ? 'included' : 'per-token', efforts: /^grok-4\.[67]$/.test(id) ? FOUR : /^grok-4\.5$/.test(id) ? THREE : [] }));
}
/** `opencode models <provider> --verbose`: only a variant named free with a price of zero is free. */
function parseOpenCode(text) {
  return apiAccounts.modelBlocks(text).filter(({ id }) => SLUG.test(id)).map(({ id, model }) => ({ id,
    billing: KILO_FREE.test(id) && model.cost?.input === 0 && model.cost?.output === 0 ? 'included' : 'per-token' }));
}
// Keyed by the CLI command, so a renamed or copied provider with the same CLI is covered too.
const LISTERS = {
  devin: { args: ['models', 'list', '--format', 'json'], parse: parseDevin, source: 'devin models list', plan: { args: ['auth', 'status'], parse: parseDevinPlan },
    // The quota of a paid plan pays for every model, and Devin stops when it is used up unless the user bought extra usage.
    pricedOnPaid: true },
  // `agy models` lists only what the account's plan includes, so a listed model counts as included.
  agy: { args: ['models'], parse: parseTabList, source: 'agy models', listedIsIncluded: true },
  'kiro-cli': { args: ['chat', '--list-models', '--format', 'json'], parse: parseKiro, source: 'kiro-cli chat --list-models',
    plan: { args: ['chat', '--no-interactive', '/usage'], parse: parseKiroPlan }, creditsOnPaid: true },
  kilo: { args: ['models', 'kilo', '--verbose'], parse: parseKilo, source: 'kilo models kilo --verbose' },
  grok: { args: ['models'], parse: parseGrok, source: 'grok models' },
  // These two print what the program knows, not what the account has: the plan chosen in setup decides (scripts/plans.js).
  copilot: { args: ['help', 'config'], parse: parseCopilot, source: 'copilot help config', chosenPlan: true },
  junie: { args: ['list-models'], parse: parseJunie, source: 'junie list-models', chosenPlan: true },
};
const BUILTIN_LISTERS = {
  codex: { command: 'codex', args: ['debug', 'models'], parse: parseCodex, source: 'codex debug models', reportOnly: true },
};

/** The CLI model a table entry selects: its cliModel, else the fixed `--model` value in the provider's arguments. */
function selectedModel(model, cli) {
  if (model.cliModel) return model.cliModel;
  const args = Array.isArray(cli?.args) ? cli.args : [];
  const flag = args.findIndex(arg => arg === '--model' || arg === '-m');
  const value = flag >= 0 ? args[flag + 1] : args.find(arg => /^--model=/.test(arg))?.slice(8);
  return typeof value === 'string' && !value.includes('{') ? value : null;
}
/** A listed id matches a CLI model exactly or as `<model>-<effort>` (Antigravity and Devin name efforts in the slug). */
function matches(listedId, cliModel) {
  return listedId === cliModel || listedId.startsWith(cliModel + '-') && lib.EFFORT_ORDER.includes(listedId.slice(cliModel.length + 1));
}

// Effort and speed variants of one model, so a list of hundreds of slugs reads as a few model names.
const VARIANT = /-(?:none|minimal|low|medium|high|xhigh|max|lightning|fast|priority|thinking|1m)$/;
function family(id) {
  let base = id;
  while (VARIANT.test(base)) base = base.replace(VARIANT, '');
  return base || id;
}
function families(ids) { return [...new Set(ids.map(family))]; }
// Dearer or odd variants of a model that is listed anyway; Devin alone has hundreds of them.
const SPARE = /-(?:none|minimal|max|lightning|fast|priority|1m)$/;
function newIdsOf(rows) {
  const ids = [...new Set(rows.unknownIncluded)], plain = new Set(ids.filter(id => !SPARE.test(id)).map(family));
  return ids.filter(id => !SPARE.test(id) || !plain.has(family(id))).sort().slice(0, lib.NEW_IDS_MAX);
}

function compare(providerId, listed, config) {
  const provider = config.providers.providers[providerId];
  const { reportOnly } = listerOf(provider, providerId) ?? {};
  const rows = { routed: [], off: [], missing: [] };
  const used = new Set(), knownFamilies = new Set();
  for (const [id, model] of Object.entries(config.models.models)) {
    if (model?.pool !== providerId) continue;
    const cliModel = reportOnly ? model.cliModel ?? id : selectedModel(model, provider.cli);
    if (!cliModel) continue;
    knownFamilies.add(family(cliModel));
    const hits = listed.filter(item => reportOnly ? item.id === cliModel : matches(item.id, cliModel));
    for (const hit of hits) used.add(hit.id);
    if (!hits.length) { rows.missing.push({ id, cliModel, off: model.enabled === false }); continue; }
    const billing = hits.every(hit => hit.billing === 'per-token') ? 'per-token' : hits.some(hit => hit.billing === 'included') ? 'included' : 'unknown';
    const rate = hits.find(hit => hit.rate)?.rate;
    rows[model.enabled === false ? 'off' : 'routed'].push({ id, cliModel, billing, ...(rate ? { rate } : {}) });
  }
  const unknown = listed.filter(item => !used.has(item.id) && !knownFamilies.has(family(item.id)));
  rows.unknown = unknown.map(item => item.id);
  rows.unknownIncluded = unknown.filter(item => item.billing === 'included').map(item => item.id);
  rows.unknownEfforts = Object.fromEntries(unknown.filter(item => item.billing === 'included' && item.efforts?.length).map(item => [item.id, item.efforts]));
  rows.unknownRates = Object.fromEntries(unknown.filter(item => item.billing === 'included' && Number.isFinite(item.rate)).map(item => [item.id, item.rate]));
  rows.unknownPriced = families(unknown.filter(item => item.billing === 'per-token').map(item => item.id)).length;
  return rows;
}

function report(providerId, rows, source, providerOff = false) {
  const note = ({ billing, rate }) => rate ? ', ' + rate + 'x credits' : billing === 'per-token' ? ', priced per token' : billing === 'included' ? ', no price shown' : '';
  const lines = ['Models your ' + providerId + ' account offers (' + source + ')'];
  if (providerOff) lines.push('  ' + providerId + ' itself is off, so nothing here is routed yet: quota-boss use ' + providerId + ' on');
  for (const row of rows.routed) lines.push('  routed   ' + row.id + ' (' + row.cliModel + note(row) + ')');
  for (const row of rows.off) lines.push('  off      ' + row.id + ' (' + row.cliModel + note(row) + '): quota-boss use ' + row.id + ' on, if your plan includes it');
  for (const row of rows.missing) lines.push('  missing  ' + row.id + ' (' + row.cliModel + '): not offered to this account' + (row.off ? '' : '; quota-boss use ' + row.id + ' off'));
  if (rows.unknownIncluded.length) {
    const names = families(rows.unknownIncluded);
    lines.push('  new, included in your plan: ' + names.slice(0, 12).join(', ') + (names.length > 12 ? ' and ' + (names.length - 12) + ' more' : ''));
  }
  if (rows.unknownPriced) lines.push('  new, priced (needs your OK and a table entry): ' + rows.unknownPriced + ' models');
  if (!rows.routed.length && !rows.off.length && !rows.missing.length && !rows.unknown.length) lines.push('  The CLI listed no models.');
  return lines.join('\n');
}

function listerOf(provider, id) {
  if (Object.hasOwn(BUILTIN_LISTERS, id)) return BUILTIN_LISTERS[id];
  const command = provider?.cli?.command;
  const name = typeof command === 'string' ? path.basename(command).replace(/\.(cmd|exe|bat)$/i, '').toLowerCase() : '';
  // Free offers added through OpenCode name their models `openrouter/...:free` or `opencode/...-free`; other free keys have a
  // free tier for every model and mark none.
  if (name === 'opencode') {
    const source = provider.kind === 'free' && /^(openrouter|opencode)\//.exec(provider.cli.defaultModel ?? '')?.[1];
    return source ? { args: ['models', source, '--verbose'], parse: parseOpenCode, source: 'opencode models ' + source } : null;
  }
  return Object.hasOwn(LISTERS, name) ? LISTERS[name] : null;
}
const RUN = { encoding: 'utf8', timeout: 60 * 1000, maxBuffer: MAX_BYTES, windowsHide: true };
/** Runs the provider's list command (and its plan command, if any). Returns { listed, plan, credits, lister } or throws a short
 *  reason. knownPlan: the plan stored before; one failed `/usage` must not turn the models of a paid Kiro plan off. */
function list(providerId, config, run, find, knownPlan = null) {
  const provider = config.providers.providers[providerId];
  const lister = listerOf(provider, providerId);
  if (!lister) throw new Error(providerId + ' has no command that lists the models of your account.');
  const executable = find(lister.command ?? provider.cli.command);
  const result = run(executable, lister.args, RUN);
  if (result.error || result.status !== 0) {
    throw new Error(lister.source + ' failed' + (result.error ? ': ' + lib.sanitizeLabel(result.error.message) : ' (exit ' + result.status + ')') + '. Is the CLI installed and signed in?');
  }
  let listed;
  try { listed = lister.parse(result.stdout ?? ''); } catch { throw new Error(lister.source + ' printed something Quota Boss cannot read.'); }
  // Unknown billing is included only where the lister says its list holds just the plan's models; anywhere else it
  // stays off, so a future provider can never bill beyond its plan without the user's own use <model> on.
  if (lister.listedIsIncluded) listed = listed.map(row => row.billing === 'unknown' ? { ...row, billing: 'included' } : row);
  let plan = null, credits = null;
  if (lister.chosenPlan) {
    const chosen = plans.chosen(providerId);
    plan = plans.paid(chosen) ? 'paid' : 'free';
    listed = listed.map(row => plans.includes(providerId, chosen, row.id) ? { ...row, billing: 'included' } : row);
  }
  if (lister.plan) {
    try {
      const status = run(executable, lister.plan.args, RUN);
      if (!status.error && status.status === 0) plan = lister.plan.parse((status.stdout ?? '') + '\n' + (status.stderr ?? ''));
      if (plan && typeof plan === 'object') ({ plan, credits } = plan);
    } catch { plan = null; }
    if (lister.creditsOnPaid) {
      plan ??= knownPlan;
      if (plan === 'paid') listed = listed.map(row => row.rate ? { ...row, billing: 'included' } : row);
    }
    // What such a list shows without a price is free on top of the quota: rate 0.
    if (lister.pricedOnPaid && plan === 'paid') listed = listed.map(row => row.billing === 'per-token' ? { ...row, billing: 'included' } : { ...row, rate: 0 });
  }
  return { listed, plan, credits, lister };
}

/** Which table models of a provider its account has. Every listed model the plan includes goes on; a priced or unknown one stays
 *  off, because no usage is visible to stop it before billing beyond the allowance starts: only `use <model> on` turns it on. null when nothing in the list matches the table: that is a changed CLI, not a plan. */
function planState(providerId, listed, plan, config, rows = compare(providerId, listed, config)) {
  const found = [...rows.routed, ...rows.off];
  if (!found.length) return null;
  // `plans: ["paid"]` marks a model a free account cannot run although the list shows it without a price (Devin SWE-2).
  const paidOnly = id => Array.isArray(config.models.models[id]?.plans) && !config.models.models[id].plans.includes('free');
  const included = row => row.billing === 'included' && (plan === 'paid' || !paidOnly(row.id));
  return { ...(plan ? { plan } : {}), on: found.filter(included).map(row => row.id).sort(),
    off: [...found.filter(row => !included(row)).map(row => row.id), ...rows.missing.map(row => row.id)].sort() };
}

const DAY_MS = 24 * 3600 * 1000, CLAIM_MS = 15 * 60 * 1000;
/** The package version, or for an installed copy without package.json the time its scripts were copied. */
function version() {
  const value = String(lib.readJson(path.join(__dirname, '..', 'package.json'), {})?.version ?? '').slice(0, 40);
  if (value) return value;
  try { return 'copied-' + Math.round(fs.statSync(__filename).mtimeMs); } catch { return ''; }
}
/** Writes under a lock onto the file as it is now, so a slower run never drops what a faster one stored meanwhile. */
function save(file, { updates = {}, checkedAt, claimedAt, wait = 2000 } = {}) {
  const saved = lib.withLock(file, verify => {
    const latest = lib.readPlanModels(file);
    if (claimedAt && (claimedAt - latest.claimedAt < CLAIM_MS
      || claimedAt - latest.checkedAt < DAY_MS && latest.version === version())) return false;
    const providers = Object.assign(Object.create(null), latest.providers, updates);
    const value = { version: checkedAt ? version() : latest.version, checkedAt: checkedAt ?? latest.checkedAt, claimedAt: claimedAt ?? latest.claimedAt, providers };
    lib.atomicWrite(file, JSON.stringify(value, null, 2) + '\n', verify);
    return true;
  }, wait);
  if (saved === null) throw new Error('The plan model file is busy; retry.');
  return saved;
}

/**
 * Asks every provider with a list command what the account has and stores it. A provider that is off, not installed or
 * fails keeps what was stored before. Returns { changes: [{ provider, plan, on, off, new }], listings, errors }.
 */
function refresh({ config = lib.loadConfig(undefined, { use: false, tolerant: true }), run = lib.runExecutable, find = lib.findExecutable,
  now = Date.now(), only = null, file = lib.planModelsFile(), use = lib.readUse(),
  accountFile = file === lib.planModelsFile() ? apiAccounts.fileAt() : null } = {}) {
  const old = lib.readPlanModels(file), next = Object.create(null), changes = [], listings = {}, errors = {};
  for (const [id, provider] of Object.entries(config.providers.providers)) {
    if (only ? id !== only : provider.enabled === false || use.providersOff.includes(id)) continue;
    const lister = listerOf(provider, id);
    if (!lister || !only && !find(lister.command ?? provider.cli.command)) continue;
    try {
      const before = old.providers[id] ?? { on: [], off: [] };
      const { listed, plan, credits } = list(id, config, run, find, before.plan);
      listings[id] = { listed, source: lister.source };
      // Without a paid plan from setup such a list says nothing about the account: the table stays as it ships.
      if (lister.chosenPlan && plan !== 'paid') {
        if (Object.hasOwn(old.providers, id)) next[id] = { on: [], off: [], new: [], newIds: [], listedAt: now };
        continue;
      }
      const rows = compare(id, listed, config);
      const detected = lister.reportOnly ? { on: [], off: [] } : planState(id, listed, plan, config, rows);
      const names = families(rows.unknownIncluded).sort().slice(0, 50);
      if (!detected && !names.length && !before.new?.length) {
        // Nothing new to keep, but a stored entry records that this listing succeeded and lists no new model now.
        if (Object.hasOwn(old.providers, id)) next[id] = { ...before, newIds: [], listedAt: now };
        continue;
      }
      const balance = credits ?? before.credits;
      const state = { ...(detected ?? before), ...(balance ? { credits: balance } : {}), new: names, newIds: newIdsOf(rows), rates: rows.unknownRates, efforts: rows.unknownEfforts, listedAt: now };
      const on = state.on.filter(model => !before.on.includes(model)), off = state.off.filter(model => !before.off.includes(model));
      const added = names.filter(name => !before.new?.includes(name));
      if (on.length || off.length || added.length || !lister.reportOnly && before.plan !== state.plan)
        changes.push({ provider: id, plan: state.plan ?? null, on, off, new: added });
      next[id] = state;
    } catch (error) { errors[id] = String(error?.message ?? error); }
  }
  if (!only && accountFile) apiAccounts.refresh({ file: accountFile, run, find, now });
  save(file, { updates: next, ...(only ? {} : { checkedAt: now }) });
  return { changes, listings, errors };
}

/** Session start: refresh in the background once a day and after an update, never twice at once. */
function refreshIfStale({ config, now = Date.now(), spawn = child.spawn, file = lib.planModelsFile(), use = lib.readUse(),
  find = lib.findExecutable, accountFile = file === lib.planModelsFile() ? apiAccounts.fileAt() : null } = {}) {
  // The test runner's children never ask the real programs and accounts of the machine they run on.
  if (spawn === child.spawn && process.env.NODE_TEST_CONTEXT) return false;
  try {
    // Nothing to ask when no provider whose list can switch models is on: a report-only list (Codex) alone is not worth
    // a background process at every start; it is checked along with the others and in `providers models codex`.
    if (!Object.entries(config.providers.providers).some(([id, provider]) => provider.enabled !== false && !use.providersOff.includes(id) && listerOf(provider, id) && !listerOf(provider, id).reportOnly)
      && !(accountFile && (find('opencode') || apiAccounts.read(accountFile).checkedAt))) return false;
    const state = lib.readPlanModels(file);
    if (now - state.checkedAt < DAY_MS && state.version === version()) return false;
    if (now - state.claimedAt < CLAIM_MS) return false;
    // A short wait: the session start must not hang on a running refresh, which is fresh work anyway.
    if (!save(file, { claimedAt: now, wait: 100 })) return false;
    const proc = spawn(process.execPath, [__filename, '--refresh'], { cwd: __dirname, detached: true, stdio: 'ignore', windowsHide: true, shell: false });
    proc.on('error', () => {});
    proc.unref();
    return true;
  } catch { return false; }
}

/** One line per provider whose models changed, for setup and the models report. */
function changeLines(changes) {
  return changes.map(change => {
    const parts = [];
    if (change.on.length) parts.push('on ' + change.on.join(', '));
    if (change.off.length) parts.push('off ' + change.off.join(', '));
    if (change.new?.length) parts.push('new in your plan, ' + (Object.hasOwn(BUILTIN_LISTERS, change.provider) ? 'not routed yet: ' : 'routed once public benchmarks rate them: ') + change.new.join(', '));
    return change.provider + (change.plan ? ' (' + change.plan + ' plan)' : '') + ': ' + (parts.join('; ') || 'no model changed');
  });
}

/** quota-boss providers models <id>: with store, refreshes that provider first and reports with the result applied. */
function discover(providerId, { config = lib.loadConfig(), run = lib.runExecutable, find = lib.findExecutable, store = false, file } = {}) {
  let listed, source, changes = [];
  if (store) {
    const result = refresh({ only: providerId, run, find, ...(file ? { file } : {}) });
    if (!result.listings[providerId]) throw new Error(result.errors[providerId] ?? providerId + ' has no command that lists the models of your account.');
    ({ listed, source } = result.listings[providerId]);
    changes = result.changes;
    config = lib.loadConfig();
  } else ({ listed, lister: { source } } = list(providerId, config, run, find));
  const rows = compare(providerId, listed, config);
  const text = report(providerId, rows, source, config.providers.providers[providerId].enabled === false);
  return { rows, text: changes.length ? text + '\n  Changed for your plan: ' + changeLines(changes).join('; ') : text };
}

if (require.main === module && process.argv[2] === '--refresh') {
  try { refresh(); } catch { /* the next session start tries again */ }
}

module.exports = { discover, refresh, refreshIfStale, planState, changeLines, compare, parseDevin, parseDevinPlan, parseTabList, parseKiro, parseKiroPlan, parseKilo, parseCodex, parseCopilot, parseJunie, parseGrok, selectedModel, matches, LISTERS };
