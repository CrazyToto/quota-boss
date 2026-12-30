'use strict';

const { CATEGORIES, TIERS, EFFORT_ORDER, sanitizeLabel, normalizeProject, computeModes, historySettings,
  recentOutcomes, unavailableModels, cooldowns, activeProbe, providerContext, QUOTA_WINDOWS, validProviderId, validCliModel, cliArgsForModel, BUILTIN_PROVIDERS, tightenCaps, bossScore, pickBoss, newerFirst, familyKey } = require('./lib');
const { medianSeconds, speedFactor, SIZE_UNITS } = require('./latency');
const lib = require('./lib');
const { validSelfTest } = require('./self-test');
const INPUTS = ['text', 'image', 'pdf', 'video', 'audio'];
// Abilities beyond reading input: making an image file, and a live web search tool in the worker's session.
const TOOLS = ['image-gen', 'web-search'];
const CAPABILITIES = [...INPUTS, ...TOOLS];
const DIFFICULTY = { critical: 8.5, normal: 6.5, trivial: 4.5 };
const MIN_P = { critical: 0.75, normal: 0.55, trivial: 0.4 };
const ALPHA = { critical: { quality: 8, balanced: 6, frugal: 4 },
  normal: { quality: 3, balanced: 2, frugal: 1.5 }, trivial: { quality: 1.5, balanced: 1, frugal: 0.7 } };
// Claude usage of the Haiku relay that launches an external CLI, in model cost units for one job.
// A relay costs about the same on every run, so it weighs most on small jobs.
const RELAY_COST = { critical: 0.03, normal: 0.06, trivial: 0.25 };
// `claude -p` for a Codex boss: each job starts a fresh session and re-reads its whole startup context.
// Extra cost as a share of the job, so it also weighs most on small jobs.
const FRESH_CLI_COST = { critical: 0.1, normal: 0.25, trivial: 0.6 };
// `max` and `ultra` are never picked automatically: both vendors say most work does not need them.
const EFFORTS = ['low', 'medium', 'high', 'xhigh'];
const MIN_EFFORT = { architecture: 'medium' };
const AVERAGE_TRUST_MINUTES = 1440;
const LIVE_QUOTA = ['claude-statusline', 'codex-logs'];
// A Codex model without metadata gets the three levels every Codex model supports.
const BASIC_EFFORTS = ['low', 'medium', 'high'];
// Relative usage per level. No vendor publishes this, so these are estimates (docs/MODELS.md).
const EFFORT_COST = { low: 0.85, medium: 1, high: 1.25, xhigh: 1.6 };
// Measured with a hard fixed task. Every other model keeps the estimate until it is measured.
// Measured with bench/effort.js or benchmark task costs, see "Effort" in docs/MODELS.md.
const EFFORT_COST_BY_MODEL = {
  'claude-fable-5-2': { low: 0.8, high: 1.7, xhigh: 3.6 },
  'claude-opus-5-6': { low: 0.89, high: 1.36, xhigh: 2.15 },
  'claude-sonnet-5-6': { low: 0.76, high: 1.92, xhigh: 3.84 },
  'claude-opus-5-5': { low: 0.85, high: 1.35, xhigh: 3.5 },
  'claude-sonnet-5-5': { low: 1, high: 1.1, xhigh: 1.75 },
  'claude-haiku-5-5': { low: 0.9, high: 1.4, xhigh: 2.65 },
  'gpt-6.1-sol': { high: 1.65, xhigh: 3.4 },
  'gpt-6.1-terra': { low: 0.95, high: 1, xhigh: 1.45 },
  'gpt-6-luna': { low: 0.9, high: 1.4, xhigh: 1.6 },
};
// Prior strength in outcomes per score confidence (data/scores.generated.json, applied by tools/apply-scores.js).
const N0_BY_CONFIDENCE = { high: 6, medium: 3, low: 1 };
const finite = (value, fallback) => typeof value === 'number' && Number.isFinite(value) ? value : fallback;
const positive = (value, fallback) => Math.max(0.000001, finite(value, fallback));
const micro = value => Math.round(value * 1e6) / 1e6;
const clamp = (value, low, high) => Math.max(low, Math.min(high, value));

/** The model the boss runs on. When the host does not say, assume the model a boss would sensibly use. */
function bossModelId(bossModel, registry, pool) {
  if (!pool) return null;
  let own = registry.filter(model => model.pool === pool);
  if (bossModel && registry.some(model => model.id === bossModel)) return own.some(model => model.id === bossModel) ? bossModel : null;
  // Provisional and self-only models are the boss only for an exact session id, never by family or pick.
  own = own.filter(model => model.provisional !== true && model.selfOnly !== true);
  const families = pool === 'claude' ? ['fable', 'opus', 'sonnet', 'haiku'] : ['astra', 'sol', 'terra', 'luna'];
  const family = families.find(word => String(bossModel).toLowerCase().split(/[^a-z0-9]+/).includes(word));
  if (family) {
    const matches = own.filter(model => model.id.toLowerCase().split(/[^a-z0-9]+/).includes(family));
    matches.sort((a, b) => newerFirst(a.id, b.id) || a.id.localeCompare(b.id));
    if (matches.length) return matches[0].id;
  }
  const able = pool === 'claude' ? own.filter(model => !['sonnet', 'haiku'].includes(model.agentModel) && !/^claude-(sonnet|haiku)/.test(model.id)) : own;
  return pickBoss(able.map(model => ({ id: model.id, cost: model.cost, score: bossScore(model) })))?.id ?? null;
}

function bossModelNote(bossModel, registry, pool) {
  if (!bossModel || !pool || registry.some(model => model.id === bossModel)) return null;
  const assumed = bossModelId(bossModel, registry, pool);
  const label = sanitizeLabel(registry.find(model => model.id === assumed)?.label || assumed || 'no available boss model');
  return 'Note: boss model ' + sanitizeLabel(bossModel) + ' is not in the registry; routing assumes ' + label
    + '. Add it to config/models.json to route exactly.';
}

function via(model, category, provider, host, boss) {
  if (model.id === boss) return 'self';
  if (host === 'codex' && model.pool === 'codex') return 'codex-subagent';
  if (host === 'codex' && model.pool === 'claude') return model.agentModel === 'fable' ? null : 'claude-worker';
  if (host === 'generic' && provider.worker !== 'cli-worker') return null;
  if (provider.worker === 'cli-worker') return 'cli-worker:' + model.pool;
  if (model.pool !== 'claude' && model.pool !== 'codex') return provider.worker === 'researcher' ? 'researcher (manual)' : null;
  if (model.pool === 'codex') return ['review', 'research', 'architecture'].includes(category) ? 'gpt-advisor' : 'codex-worker';
  if (model.agentModel === 'sonnet' || model.id.startsWith('claude-sonnet')) return category === 'review' ? 'reviewer' : 'sonnet-worker';
  if (model.agentModel === 'haiku' || model.id.startsWith('claude-haiku')) return category === 'research' ? 'researcher' : 'haiku-worker';
  return model.agentModel === 'opus' || model.id.startsWith('claude-opus') ? 'opus-worker' : null;
}

const usesRelay = (method, host) => host === 'claude-code'
  && (method === 'codex-worker' || method === 'gpt-advisor' || Boolean(method?.startsWith('cli-worker:')));

/** What a route can take and do: the model must declare it and the worker must pass it on. Claude workers have no
 *  web tool except the researcher and the boss itself; codex-run passes `--search live`, and only a writing Codex
 *  session can save a generated image into the project. */
function supportedInputs(model, method, provider) {
  const cli = method?.startsWith('cli-worker:');
  const worker = cli ? provider.cli?.inputs
    : method === 'self' || model.pool === 'claude' && method ? ['image', 'pdf']
      : ['codex-worker', 'gpt-advisor', 'codex-subagent'].includes(method) ? ['image'] : [];
  const tools = cli ? provider.cli?.tools
    : method === 'self' ? (model.pool === 'codex' ? TOOLS : ['web-search'])
      : ['researcher', 'gpt-advisor'].includes(method) ? ['web-search']
        : ['codex-worker', 'codex-subagent'].includes(method) ? TOOLS : [];
  const declared = name => INPUTS.includes(name) ? model.inputs : model.tools;
  const passed = name => INPUTS.includes(name) ? worker : tools;
  return CAPABILITIES.filter(name => name === 'text' || Array.isArray(declared(name)) && declared(name).includes(name)
    && Array.isArray(passed(name)) && passed(name).includes(name));
}

/** A failure at a lower level says little about a higher one; a pass at a higher level says little about a lower one. */
function effortWeight(outcome, effort) {
  const done = EFFORT_ORDER.indexOf(outcome.effort), wanted = EFFORT_ORDER.indexOf(effort);
  if (done < 0 || wanted < 0 || done === wanted) return 1;
  return lib.qualityFailure(outcome) === (done < wanted) ? 0.5 : 1;
}

/** Registry prior plus a tier-weighted posterior. Failures count failWeight times while evidence is thin; with
 * failWeightDecay that extra weight fades as outcomes pile up, so a proven model converges to its real pass rate
 * instead of p/(p+2(1-p)) and no longer ranks below untried models that keep their optimistic prior. */
function successProbability(model, category, tier, outcomes = [], thresholds = {}, now = 0, effort = null) {
  const score = clamp(finite(model.scores?.[category], 0), 0, 10);
  const difficulty = finite(thresholds.difficulty?.[tier], DIFFICULTY[tier]);
  const prior = 1 / (1 + Math.exp(-1.1 * (score - difficulty)));
  // A well-measured score weighs like six outcomes, a guess like one, so logged results correct guesses fast.
  const level = model.confidence?.[category];
  const n0 = typeof level === 'string' && Object.hasOwn(N0_BY_CONFIDENCE, level)
    ? positive(thresholds.n0ByConfidence?.[level], N0_BY_CONFIDENCE[level]) : positive(thresholds.n0, 6);
  let wins = 0;
  let fails = 0;
  for (const outcome of recentOutcomes(outcomes, now, thresholds)) {
    if (outcome.model !== model.id || outcome.category !== category) continue;
    const weight = (outcome.tier === tier ? 1 : 0.5) * effortWeight(outcome, effort);
    if (outcome.result === 'pass') wins += weight;
    if (lib.qualityFailure(outcome)) fails += weight;
  }
  const failWeight = clamp(finite(thresholds.failWeight, 2), 1, 10);
  const weight = thresholds.failWeightDecay === true ? 1 + (failWeight - 1) * n0 / (n0 + wins + fails) : failWeight;
  return (prior * n0 + wins) / (n0 + wins + weight * fails);
}

/** Project one quota window, discarding history across a counter reset. */
function projectWindow(window, key, history = [], sampleKey, now = 0, minutes = 300, thresholds = {}) {
  if (typeof window?.[key] !== 'number' || !Number.isFinite(window[key])) return null;
  const reset = finite(window.resets_at, null);
  const used = reset !== null && reset * 1000 <= now ? 0 : clamp(window[key], 0, 100);
  const W = positive(window.window_minutes, minutes);
  if (reset === null) return { used, rate: null, projected: null, pressure: used / 100, discounted: false, minutes: positive(window.window_minutes, minutes) };
  const L = clamp((reset * 1000 - now) / 60000, 0, W);
  const elapsed = clamp(1 - L / W, 0.02, 1);
  const samples = (Array.isArray(history) ? history : []).filter(s => s && Number.isFinite(s.t)
    && s.t <= now && s.t >= now - historySettings(thresholds).paceMinutes * 60000
    && typeof s[sampleKey] === 'number' && Number.isFinite(s[sampleKey]) && s[sampleKey] >= 0 && s[sampleKey] <= 100)
    .sort((a, b) => a.t - b.t);
  let segment = [];
  for (const sample of samples) {
    if (segment.length && sample[sampleKey] < segment[segment.length - 1][sampleKey]) segment = [];
    if (!segment.length || sample.t > segment[segment.length - 1].t) segment.push(sample);
  }
  // A current counter drop indicates a reset after the last historical sample.
  if (segment.length && used < segment[segment.length - 1][sampleKey]) segment = [];
  const first = segment[0];
  const last = segment[segment.length - 1];
  const rate = segment.length >= 2 ? (last[sampleKey] - first[sampleKey]) / ((last.t - first.t) / 60000)
    : used / (elapsed * W);
  // Trust the projection only as much as we have observed: a burst in the first minutes of a
  // window must not be extrapolated over hours. Full confidence after `paceMinutes` of data.
  const observedMinutes = segment.length >= 2 ? (last.t - first.t) / 60000 : elapsed * W;
  const confidence = clamp(observedMinutes / historySettings(thresholds).paceMinutes, 0, 1);
  const horizon = Math.min(L, historySettings(thresholds).paceHorizonMinutes);
  const elapsedMinutes = elapsed * W;
  const average = used / elapsedMinutes;
  const trust = clamp(elapsedMinutes / AVERAGE_TRUST_MINUTES, 0, 1);
  const projected = clamp(used + Math.max(0, rate) * horizon * confidence + average * (L - horizon) * trust, used, 200);
  // Using a window fully by its reset is ideal; only the projected overshoot (running dry
  // before the reset) adds pressure on top of what is already used.
  let pressure = clamp((used + Math.max(0, projected - 100)) / 100, 0, 1.5);
  const discounted = projected < 50 && L / W < 0.25;
  if (discounted) pressure *= 0.5;
  return { used, rate, projected, pressure, discounted, left: L / W, minutes: W, ...(reset * 1000 <= now ? { expired: true } : {}) };
}

/** Scarcity price is independent of model cost and quality. */
function poolPrice(pool, limits = {}, history = {}, thresholds = {}, now = 0, modes = computeModes(limits, thresholds, now)) {
  if (pool === 'claude' && modes.claudeMode === 'emergency'
    || pool === 'codex' && modes.codexMode === 'exhausted') return Infinity;
  const projections = poolProjections(pool, limits, history, thresholds, now);
  return projections.length ? (1 + 3 * Math.max(...projections.map(w => w.pressure)) ** 2)
    * (1 - idleShare(projections, thresholds)) : 1.3;
}

/** Every known quota window of a pool, projected to its own reset. */
function poolProjections(pool, limits = {}, history = {}, thresholds = {}, now = 0) {
  const source = limits[pool];
  const windows = pool === 'claude' ? [['five_hour', 'used_percentage', 'u5', 300], ['seven_day', 'used_percentage', 'uw', 10080]]
    : pool === 'codex' ? [['primary', 'used_percent', 'u5', 300], ['secondary', 'used_percent', 'uw', 10080]]
      : Object.entries(QUOTA_WINDOWS).map(([name, minutes]) => [name, 'used_percent', name, minutes]);
  return windows.map(([name, key, sampleKey, minutes]) =>
    projectWindow((pool === 'claude' || pool === 'codex' ? source : source?.windows)?.[name], key, history?.[pool], sampleKey, now, minutes, thresholds)).filter(Boolean);
}
const longestWindow = projections => projections.reduce((a, b) => b.minutes > a.minutes ? b : a);

/** Percent of its longest window a pool will have used when that window resets, as { low, high }: early in a window
 * one busy day says little, so low extends the average pace at most as far ahead as it was observed, high to the reset.
 * Null while unknown or without a window of at least a day. A window already past its reset is empty again. */
function projectedUse(pool, limits = {}, history = {}, thresholds = {}, now = 0) {
  const projections = poolProjections(pool, limits, history, thresholds, now);
  const longest = projections.length ? longestWindow(projections) : null;
  if (!longest || longest.projected === null || longest.minutes < 1440) return null;
  if (longest.expired) return { low: 0, high: 0, expired: true };
  const elapsed = Math.max(0.02, 1 - longest.left);
  const pace = clamp(longest.used / elapsed, longest.used, 200);
  const observed = clamp(longest.used * (1 + Math.min(1, longest.left / elapsed)), longest.used, 200);
  return { low: Math.min(longest.projected, observed), high: Math.max(longest.projected, pace) };
}

/** Even use: how many times its normal price an emptier pool may cost when it takes a job from a fuller one. Only the
 * certain part of the gap counts, and maxPremium bounds it. Old numbers of the fuller pool say nothing about its new
 * window. */
function balancePremium(fromUse, toUse, thresholds = {}) {
  if (!fromUse || !toUse || fromUse.expired) return 1;
  const rule = thresholds.balance ?? {};
  const gap = Math.max(0, fromUse.low - toUse.high);
  return clamp(finite(rule.maxPremium, 3), 1, 10) ** clamp(gap / Math.max(1, finite(rule.fullGap, 50)), 0, 1);
}

/** Use it or lose it: quota the longest window will leave unused at its reset is nearly free, more so the closer the
 * reset. Shorter windows under pressure take the discount back, so a full 5h window is never pushed further. */
function idleShare(projections, thresholds = {}) {
  if (!projections.length) return 0;
  // Only the longest window decides; one without a reset time, or a stale reset already past, gives no discount.
  const longest = longestWindow(projections);
  if (longest.projected === null || longest.expired) return 0;
  // Squared closeness: six days before a weekly reset the quota can still be used later, one day before most cannot.
  const waste = clamp((100 - longest.projected) / 100, 0, 1) * clamp(1 - longest.left, 0, 1) ** 2;
  const shortPressure = Math.max(0, ...projections.filter(w => w !== longest).map(w => w.pressure));
  return clamp(finite(thresholds.idleDiscount, 0.8), 0, 0.95) * waste * clamp(1 - shortPressure, 0, 1) ** 2;
}

/** The idle discount of one pool, 0 when its quota is unknown or the pool is excluded. */
function poolIdle(pool, limits = {}, history = {}, thresholds = {}, now = 0, modes = computeModes(limits, thresholds, now)) {
  const price = poolPrice(pool, limits, history, { ...thresholds, idleDiscount: 0 }, now, modes);
  const discounted = poolPrice(pool, limits, history, thresholds, now, modes);
  return Number.isFinite(price) && Number.isFinite(discounted) && price > 0 ? 1 - discounted / price : 0;
}

function effortLevels(model) {
  if (Array.isArray(model.efforts)) return EFFORTS.filter(level => model.efforts.includes(level));
  return model.pool === 'codex' ? BASIC_EFFORTS : [];
}

/** The further a model is above the job, the less effort it gets. The boss's own effort is a session setting. */
function effortFor(model, category, tier, thresholds, method, provider, learned = []) {
  const levels = effortLevels(model);
  if (!levels.length || method === 'self') return null;
  // A CLI whose template cannot take a level would ignore it, so do not charge for or promise one.
  if (provider?.worker === 'cli-worker' && !provider.cli?.args?.some(arg => arg.includes('{effort}'))) return null;
  const margin = finite(model.scores?.[category], 0) - finite(thresholds.difficulty?.[tier], DIFFICULTY[tier]);
  const wanted = tier === 'critical' ? 'high' : margin >= 2 ? 'low' : margin >= 0.5 ? 'medium' : 'high';
  const floor = Math.max(EFFORTS.indexOf(wanted), EFFORTS.indexOf(model.minEffort),
    EFFORTS.indexOf(thresholds.minEffort?.[category] ?? MIN_EFFORT[category]));
  let index = levels.indexOf(levels.find(level => EFFORTS.indexOf(level) >= floor) ?? levels[levels.length - 1]);
  while (index < levels.length - 1) {
    const outcomes = learned.filter(e => e.model === model.id && e.category === category && e.tier === tier && e.effort === levels[index]);
    const fails = outcomes.filter(lib.qualityFailure).length;
    if (fails < 2 || fails <= outcomes.filter(e => e.result === 'pass').length) break;
    index++;
  }
  return levels[index];
}

function effortCost(model, effort, thresholds) {
  if (!effort || !Array.isArray(model.efforts)) return 1;
  if (effort === 'max') effort = 'xhigh';
  const measured = thresholds.effortCostByModel?.[model.id]?.[effort] ?? EFFORT_COST_BY_MODEL[model.id]?.[effort];
  return positive(measured ?? thresholds.effortCost?.[effort], EFFORT_COST[effort]);
}

function probabilityOrder(a, b, previousPool) {
  return b.P - a.P || Number(b.pool === previousPool) - Number(a.pool === previousPool)
    // On a full tie the newer model of the same family wins, so a new release is used before its predecessor.
    || (a.pool === b.pool && familyKey(a.model) === familyKey(b.model) ? newerFirst(a.model, b.model) : 0) || a.model.localeCompare(b.model);
}

// A model without a score for a category takes the score of its newest rated predecessor in the same pool and family.
// Unrated models would otherwise never be routed and never earn a score; logged failures and a benched score still decide.
function inheritScores(id, model, all = {}) {
  const older = Object.entries(all).filter(([other, m]) => other !== id && m?.pool === model.pool && familyKey(other) === familyKey(id)
    && newerFirst(id, other) < 0).sort(([a], [b]) => newerFirst(a, b));
  const scores = { ...model.scores };
  for (const category of CATEGORIES) {
    if (Number.isFinite(scores[category])) continue;
    const source = older.find(([, m]) => Number.isFinite(m.scores?.[category]));
    if (source) scores[category] = source[1].scores[category];
  }
  return scores;
}

// Confidence of each score from the evidence build. An inherited score is a guess, so it counts as low.
// No entry (a hand-scored model) keeps the old behaviour: prior strength n0 and no confidence gate.
function confidenceOf(model, scores) {
  const own = model.confidence && typeof model.confidence === 'object' ? model.confidence : {};
  const levels = {};
  for (const category of CATEGORIES) {
    if (!Number.isFinite(model.scores?.[category])) { if (Number.isFinite(scores[category])) levels[category] = 'low'; }
    else if (Object.hasOwn(N0_BY_CONFIDENCE, own[category])) levels[category] = own[category];
  }
  return levels;
}

/** Pure, deterministic v2 routing. Callers supply the observation clock and session's previous pool.
 * Even use across subscriptions is a second look at the usual result: a job moves only when a model that got the
 * emptier pool's better price wins it. In every other case the usual row stays exactly as it was. */
function route(params = {}) {
  // Both passes must see the same models, also when Codex rewrites its cache in between.
  params = { ...params, codexModels: Array.isArray(params.codexModels) ? params.codexModels : lib.readCodexModels(true).map(item => item.slug) };
  const shared = { fingerprints: new Map() };
  const usual = routeOnce(params, shared);
  if (!shared.uneven) return usual;
  const balanced = routeOnce(params, { ...shared, usualRows: usual.rows });
  const key = item => item.tier + ' ' + item.category;
  const moved = new Map(balanced.rows.filter(row => row.balance).map(row => [key(row), row]));
  if (!moved.size) return usual;
  // A moved job brings its own candidates, so the explanation always belongs to the row it explains.
  return { ...usual, rows: usual.rows.map(row => moved.get(key(row)) ?? row),
    candidates: [...new Set(usual.candidates.map(key))].flatMap(job => (moved.has(job) ? balanced : usual).candidates.filter(c => key(c) === job)) };
}

/** One pass. `usualRows` are the winners without even use: models of emptier pools then get a better price for those jobs.
 * `shared` also keeps the CLI fingerprints, so a second pass reads no file again, and tells whether one is needed. */
function routeOnce({ models = {}, thresholds = {}, profile = 'balanced', limits = {},
  host = 'claude-code', allowTrainingProviders = false, history = {}, selfTests = {}, trials = {}, probes = {}, outcomes = [], runs = [], now = 0, previousPool = null, providers = BUILTIN_PROVIDERS, caps, bossModel = null, size = null, bossEffort = null, needs = [], context: contextTokens = null, findExecutable = lib.findExecutable, codexModels = null } = {}, shared = {}) {
  if (!['small', 'medium', 'large'].includes(size)) size = null;
  // Run times are compared per medium job, with the same work units the handover gate scales them by.
  // A missing, zero or negative unit falls back to the default for that size.
  const sizeUnits = Object.fromEntries(Object.keys(SIZE_UNITS).map(key => [key, finite(thresholds.gate?.size?.[key], 0) > 0 ? finite(thresholds.gate.size[key], 0) : SIZE_UNITS[key]]));
  if (!['low', 'medium', 'high', 'xhigh', 'max'].includes(bossEffort)) bossEffort = null;
  if (caps) providers = { ...providers, caps: tightenCaps(providers.caps ?? {}, caps) };
  const context = providerContext(providers, limits, history);
  const modes = computeModes(limits, thresholds, now, providers);
  const rawModes = computeModes(limits, thresholds, now);
  limits = context.limits;
  history = context.history;
  const settings = normalizeProject({ profile, host, allowTrainingProviders });
  const bossPool = settings.host === 'codex' ? 'codex' : settings.host === 'claude-code' ? 'claude' : null;
  const hostSaving = bossPool === 'claude' ? modes.claudeMode !== 'normal' : bossPool === 'codex' && modes.codexMode !== 'normal';
  const learned = recentOutcomes(outcomes, now, thresholds);
  const fingerprints = shared.fingerprints ?? new Map();
  const usualRows = shared.usualRows ?? null;
  const fingerprint = pool => {
    if (!fingerprints.has(pool)) fingerprints.set(pool, lib.cliFingerprint(providers.providers[pool].cli?.command, findExecutable));
    return fingerprints.get(pool);
  };
  const unavailable = unavailableModels(learned, now, thresholds);
  const breakers = cooldowns(learned, now, thresholds, models.models || {});
  const pausedUntil = until => new Date(until).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
  const categories = CATEGORIES.filter(c => !Array.isArray(models.categories) || models.categories.includes(c));
  const codexKnown = new Set(Array.isArray(codexModels) ? codexModels : lib.readCodexModels(true).map(item => item.slug));
  const codexFamilies = new Set([...codexKnown].map(familyKey)), codexMissing = slug => !codexKnown.has(slug) && codexFamilies.has(familyKey(slug));
  const registry = Object.entries(models.models || {}).filter(([id, m]) => m && Object.hasOwn(providers.providers, m.pool) && providers.providers[m.pool].enabled !== false
    && m.enabled !== false && typeof m.cost === 'number' && Number.isFinite(m.cost) && m.cost >= 0
    && (m.cliModel === undefined || validCliModel(m.cliModel))
    // An older Codex CLI does not offer a newer release: a model missing from its cache while the cache lists others of its family is skipped.
    && (m.pool !== 'codex' || (host === 'codex' && id === bossModel) || !codexMissing(m.cliModel || id)))
    .map(([id, model]) => [id, model, inheritScores(id, model, models.models)])
    .map(([id, model, scores]) => ({ ...model, id, scores, confidence: confidenceOf(model, scores), passes: learned.filter(e => e.model === id && e.result === 'pass').length,
      normalPasses: learned.filter(e => e.model === id && e.result === 'pass' && ['normal', 'critical'].includes(e.tier)).length }));
  const categoryPasses = (id, category) => learned.filter(e => e.model === id && e.category === category && e.result === 'pass'
    && ['normal', 'critical'].includes(e.tier)).length;
  const boss = bossModelId(bossModel, registry, bossPool);
  const rows = [];
  const options = [];
  const candidates = [];
  const samePoolRatio = clamp(finite(thresholds.samePoolRatio, 0.5), 0, 1);
  // Relays use the boss's context, which idle weekly quota does not make cheaper.
  const relayPrice = poolPrice('claude', limits, history, { ...thresholds, idleDiscount: 0 }, now, modes) * positive(thresholds.bossFactor, 1.2);
  // Only pools whose real use is known: a counter sees Quota Boss jobs only and would look empty.
  const uses = new Map();
  const useOf = pool => {
    if (!uses.has(pool)) uses.set(pool, LIVE_QUOTA.includes(providers.providers[pool]?.quota?.source) ? projectedUse(pool, limits, history, thresholds, now) : null);
    return uses.get(pool);
  };
  // The idle discount already covers part of the same gap, so the larger of the two counts, not both.
  const premiumOf = (from, to) => Math.max(1, balancePremium(useOf(from), useOf(to), thresholds) * (1 - poolIdle(to, limits, history, thresholds, now, modes)));
  if (!usualRows) {
    const live = Object.keys(providers.providers).filter(pool => useOf(pool));
    shared.uneven = live.some(from => live.some(to => balancePremium(useOf(from), useOf(to), thresholds) > 1));
  }
  const balanceGap = clamp(finite(thresholds.balance?.maxPGap, 0.1), 0, 1);
  const balanceRatio = clamp(finite(thresholds.balance?.maxCostRatio, 2), 0, 10);
  for (const tier of TIERS) {
    const relayCost = Number.isFinite(relayPrice) ? positive(thresholds.relayCost?.[tier], RELAY_COST[tier]) * relayPrice : 0;
    const freshCli = 1 + positive(thresholds.freshCliCost?.[tier], FRESH_CLI_COST[tier]);
    const minimum = clamp(finite(thresholds.minP?.[tier], MIN_P[tier]), 0, 1);
    const alpha = positive(thresholds.alpha?.[tier]?.[settings.profile], ALPHA[tier][settings.profile]);
    for (const category of categories) {
      const usual = tier === 'critical' ? null : usualRows?.find(row => row.tier === tier && row.category === category && row.model) ?? null;
      // Retired worker aliases remain available only to an exact boss session on that model.
      const evaluated = registry.filter(model => model.selfOnly !== true || model.id === boss).map(model => {
        const provider = providers.providers[model.pool];
        const method = via(model, category, provider, settings.host, boss);
        const effort = effortFor(model, category, tier, thresholds, method, provider, learned);
        const capped = context.usage[model.pool]?.capped;
        const self = model.pool === bossPool && method === 'self';
        const P = successProbability(model, category, tier, learned, thresholds, now, effort);
        const jobCost = Math.max(model.cost, 0.2) * effortCost(model, self ? bossEffort : effort, thresholds) * (method === 'claude-worker' ? freshCli : 1);
        // Even use: a model of an emptier pool gets a better price for the job of the usual winner, unless it costs far
        // more or is clearly weaker than that winner. Plain job costs, so no other discount can hide a dear model.
        const manual = model.manual === true || provider.kind === 'manual';
        const premium = usual && !manual && model.pool !== usual.pool && jobCost <= balanceRatio * usual.jobCost && P >= usual.P - balanceGap
          ? premiumOf(usual.pool, model.pool) : 1;
        const price = capped && !self ? Infinity : poolPrice(model.pool, limits, history, thresholds, now,
          self ? { ...modes, [bossPool === 'codex' ? 'codexMode' : 'claudeMode']: bossPool === 'codex' ? rawModes.codexMode : rawModes.claudeMode } : modes)
          * (settings.host === 'claude-code' && model.pool === 'claude' && method !== 'self' ? positive(thresholds.bossFactor, 1.2) : 1) / premium;
        const inputs = supportedInputs(model, method, provider);
        const missing = needs.find(input => !inputs.includes(input));
        const capabilityReason = missing ? 'lacks ' + missing
          : contextTokens !== null && (!Number.isInteger(model.contextTokens) || model.contextTokens < contextTokens)
            ? 'context unknown or too small' : '';
        const probation = positive(thresholds.probationPasses, 3);
        // A free route proves itself with real work: no self-test first, and one verified pass opens normal work.
        const isFree = model.cost === 0 && ['free', 'local'].includes(provider.kind) && !manual && model.pool !== bossPool;
        const normalProbation = isFree ? positive(thresholds.freeProbationPasses, 1) : probation;
        const rated = CATEGORIES.some(category => Number.isFinite(model.scores?.[category]));
        let reason = '';
        if (capabilityReason) reason = capabilityReason;
        // A specialist (one-shot media analysis, no file edits) only takes jobs that need what it is there for.
        else if (model.specialist === true && !needs.some(name => name !== 'text' && inputs.includes(name))) reason = 'specialist: only with route --needs';
        else if (provider.worker === 'cli-worker' && !provider.cli?.command) reason = 'no CLI configured';
        else if ((provider.evidence === 'docs' || provider.worker === 'cli-worker') && !fingerprint(model.pool)) reason = 'CLI not installed';
        else if (provider.evidence === 'docs' && !isFree && selfTests?.[model.id]?.result !== 'pass') reason = 'self-test needed: quota-boss providers test ' + model.pool;
        else if (provider.evidence === 'docs' && !isFree && !validSelfTest(selfTests?.[model.id], fingerprint(model.pool)))
          reason = 'self-test needed (CLI changed): quota-boss providers test ' + model.pool;
        else if (provider.trainsOnData === true && !settings.allowTrainingProviders) reason = 'training provider blocked (allowTrainingProviders is off)';
        // A Codex boss reaches Claude only through the Claude CLI; `quota-boss on` checks it once, this catches a later uninstall.
        else if (method === 'claude-worker' && !lib.cliFingerprint(providers.providers.claude?.cli?.command || 'claude', findExecutable)) reason = 'CLI not installed';
        else if (unavailable.has(model.id)) reason = 'unavailable (24h exclusion)';
        else if (breakers.pools.has(model.pool) && !self)
          reason = 'cooling down: ' + model.pool + ' quota until ' + pausedUntil(breakers.pools.get(model.pool).until);
        else if (breakers.models.has(model.id) && !breakers.models.get(model.id).halfOpen)
          reason = 'cooling down: ' + breakers.models.get(model.id).kind + ' until ' + pausedUntil(breakers.models.get(model.id).until);
        else if (breakers.models.has(model.id) && activeProbe(probes, model.id, breakers.models.get(model.id), now))
          reason = 'cooling down: probe running';
        else if (model.pool === 'perplexity' && category !== 'research') reason = 'manual worker disabled for category';
        else if (capped && !self) reason = 'provider capped:' + model.pool;
        else if (!method) reason = 'worker unavailable';
        else if (model.cliModel && provider.worker === 'cli-worker') {
          try { cliArgsForModel(provider.cli || { args: [] }, model.cliModel); }
          catch { reason = 'worker unavailable'; }
        }
        if (!reason) {
          // Manual suggestions never receive routed work.
          if (manual) reason = 'manual option only';
          // A provisional entry is rated from public benchmarks only: it never takes critical work, until a release rates it.
          else if (tier === 'critical' && model.provisional === true && !self) reason = 'provisional: no critical work until a Quota Boss update rates it';
          else if (tier === 'critical' && (provider.evidence === 'docs' || !['claude', 'codex'].includes(model.pool)) && !rated)
            reason = 'probation: unrated, no public evidence for critical';
          else if (tier === 'critical' && (provider.evidence === 'docs' || !['claude', 'codex'].includes(model.pool)) && model.normalPasses < probation)
            reason = 'probation: ' + (probation - model.normalPasses) + ' more verified normal passes needed for critical';
          // No critical job on a guessed score: low confidence needs verified normal passes in this category first,
          // since passes elsewhere say nothing about the guess. The boss's own work stays.
          else if (tier === 'critical' && !self && model.confidence[category] === 'low' && categoryPasses(model.id, category) < probation)
            reason = 'low confidence: ' + (probation - categoryPasses(model.id, category)) + ' more verified normal passes in ' + category + ' needed for critical';
          // Docs-only providers and free or local routes earn normal work with verified passes, never on registry scores alone.
          else if ((provider.evidence === 'docs' || model.cost === 0 && ['free', 'local'].includes(provider.kind) && model.pool !== bossPool)
            && tier === 'normal' && model.passes < normalProbation)
            reason = 'probation: ' + (normalProbation - model.passes) + ' more verified trivial+ passes needed for normal';
          else if (provider.tos === 'avoid') reason = 'provider tos avoid';
          else if (model.pool === bossPool && !self && hostSaving) reason = 'host pool saving';
          else if (!Number.isFinite(price)) reason = model.pool === 'claude' ? 'pool emergency' : 'pool exhausted';
        }
        const thinEvidence = !['claude', 'codex'].includes(model.pool) && model.passes < normalProbation;
        const seconds = medianSeconds(runs, model.id, category, tier, sizeUnits);
        return { tier, category, model: model.id, cliModel: model.cliModel || null, label: sanitizeLabel(model.label), pool: model.pool, via: method,
          inputs, capabilityReason, effort, confidence: model.confidence[category] || null, ...(self ? { chargedEffort: bossEffort } : {}), P, ...(premium > 1 ? { balance: premium } : {}), prior: successProbability(model, category, tier, [], thresholds, now, effort), price, thinEvidence, jobCost,
          tried: learned.filter(e => e.model === model.id && e.category === category && (e.result === 'pass' || lib.failedHere(e))),
          ledger: (v => v && typeof v === 'object' && !Array.isArray(v) ? v : {})(trials && typeof trials === 'object' && Object.hasOwn(trials, model.id + '|' + category) ? trials[model.id + '|' + category] : null),
          free: model.cost === 0 && ['free', 'local'].includes(provider.kind) && !manual && model.pool !== bossPool,
          paidPlan: provider.kind === 'subscription' && !manual && model.pool !== bossPool && !['claude', 'codex'].includes(model.pool),
          utility: Number.isFinite(price) ? P ** alpha / (jobCost * price + (usesRelay(method, settings.host) ? relayCost : 0))
            * speedFactor(seconds, tier, thresholds) * (thinEvidence ? clamp(finite(thresholds.thinEvidenceFactor, 0.75), 0.1, 1) : 1) : 0,
          seconds, ...(breakers.models.get(model.id)?.halfOpen ? { probe: true } : {}), ...(model.provisional === true ? { provisional: true } : {}),
          belowThreshold: P < minimum, ladder: [], reason, won: false };
      });
      for (const option of evaluated.filter(c => c.reason === 'manual option only')) options.push({ ...option });
      // Handing work to another model of the boss's own pool adds handover, rereading and review to the same quota,
      // so such a worker only wins when it costs at most samePoolRatio of the boss doing the job itself.
      const own = evaluated.find(c => c.via === 'self' && c.pool === bossPool && !c.reason && c.P >= minimum);
      if (own) for (const candidate of evaluated) {
        if (!candidate.reason && candidate.pool === bossPool && candidate.via !== 'self' && candidate.jobCost > samePoolRatio * own.jobCost)
          candidate.reason = 'lost: same pool, costs more than ' + samePoolRatio + ' of the boss';
      }
      if (own && size) {
        const gate = thresholds.gate ?? {};
        const s = sizeUnits[size];
        const margin = clamp(finite(gate.margin, 0.8), 0, 1);
        const maxTotalRatio = Math.max(1, finite(gate.maxTotalRatio, 1.3));
        // Only normal implementation was measured in the Claude Code saving-mode benchmark (docs/BENCHMARKS.md).
        const defaults = { 'claude-code': { fixed: 0.2, perSize: 0.35, jobs: { 'normal.implementation': { fixed: 0.5 } } },
          codex: { fixed: 1.5, perSize: 0.4 }, generic: { fixed: 0.5, perSize: 0.35 } };
        const h = gate.handover?.[settings.host] ?? defaults[settings.host];
        const job = h.jobs?.[tier + '.' + category];
        const fixed = finite(job?.fixed, -1) >= 0 ? job.fixed : Math.max(0, finite(h.fixed, defaults[settings.host].fixed));
        const perSize = finite(job?.perSize, -1) >= 0 ? job.perSize : Math.max(0, finite(h.perSize, defaults[settings.host].perSize));
        const reread = Math.max(0, finite(gate.reread, 0.3));
        // The boss's own speed per medium job. Measured 2026-11-16: an Opus boss did a 3-unit job in about 150 s.
        // A worker without measured latency is assumed as fast as the boss unless workSeconds says otherwise.
        const bossSeconds = positive(gate.bossSeconds?.[settings.host], { 'claude-code': 50, codex: 150, generic: 150 }[settings.host]);
        const workSeconds = positive(gate.workSeconds, bossSeconds);
        const handoverSeconds = Math.max(0, finite(gate.handoverSeconds?.[settings.host], { 'claude-code': 50, codex: 90, generic: 60 }[settings.host]));
        // With quota to spare, speed wins; while the boss pool is saving, a slower worker may still be worth its wait.
        const maxExtraSeconds = Math.max(0, finite((hostSaving ? gate.maxExtraSecondsSaving : gate.maxExtraSeconds)?.[size],
          (hostSaving ? { small: 60, medium: 180, large: 600 } : { small: 30, medium: 90, large: 300 })[size]));
        const B = own.jobCost * own.price;
        // Quota another pool would leave unused by its reset makes a handover worth less saving and more waiting,
        // as far as that pool is idler than the boss's own.
        const maxIdle = clamp(finite(thresholds.idleDiscount, 0.8), 0, 0.95);
        const idleMargin = clamp(finite(gate.idleMargin, 0.95), margin, 1);
        const ownIdle = poolIdle(bossPool, limits, history, thresholds, now, modes);
        const idleCache = new Map();
        // Relief never trades quality: the worker must be about as likely to pass as the boss doing it.
        const idleGap = clamp(finite(gate.idleMaxPGap, 0.02), 0, 1);
        const relief = c => {
          if (c.pool === bossPool || !maxIdle || c.P < own.P - idleGap) return 0;
          if (!idleCache.has(c.pool)) idleCache.set(c.pool, poolIdle(c.pool, limits, history, thresholds, now, modes));
          return clamp((idleCache.get(c.pool) - ownIdle) / maxIdle, 0, 1);
        };
        const savingSeconds = Math.max(maxExtraSeconds, finite(gate.maxExtraSecondsSaving?.[size], { small: 60, medium: 180, large: 600 }[size]));
        const selfCost = s * B * (1 + (1 - own.P));
        own.gate = { size, selfCost };
        for (const c of evaluated) {
          if (c === own || c.reason || !Number.isFinite(c.price)) continue;
          // A handover within the boss's pool spends that one quota, so it has to pay without the even use premium.
          const plain = c.pool === bossPool ? own.balance ?? 1 : 1;
          const b = B * plain, self = selfCost * plain;
          const rework = (1 - c.P) * s * b;
          const worker = (s + reread) * c.jobCost * c.price * (c.pool === bossPool ? c.balance ?? 1 : 1);
          const bossSide = (fixed + perSize * s) * b + rework
            + (usesRelay(c.via, settings.host) ? relayCost : 0) + (c.pool === bossPool ? worker : 0);
          const total = bossSide + (c.pool === bossPool ? 0 : worker);
          // Time and limit are rounded to a microsecond so floating-point noise cannot cross the limit.
          const extraSeconds = micro(handoverSeconds + s * (c.seconds ?? workSeconds) - s * (own.seconds ?? bossSeconds));
          const r = relief(c);
          const cMargin = margin + (idleMargin - margin) * r;
          const cSeconds = micro(maxExtraSeconds + (savingSeconds - maxExtraSeconds) * Math.min(1, 2 * r));
          c.gate = { size, bossSide, total, selfCost: self, extraSeconds, ...(r ? { idle: r } : {}) };
          if (bossSide > cMargin * self || total > (c.pool === bossPool ? cMargin : maxTotalRatio) * self)
            c.reason = 'lost: handover costs more than it saves (' + size + ')';
          else if (extraSeconds > cSeconds)
            c.reason = 'lost: handover too slow (' + size + ')';
        }
      }
      // A newer model of the same family rated at least as high replaces its predecessor, even when the predecessor has
      // more logged passes. The boss's own model stays: handing work to its successor would cost a handover.
      const rated = c => registry.find(model => model.id === c.model)?.scores?.[category] ?? 0;
      // A successor in the same pool replaces it unless its own logged failures pulled it below its registry prior while
      // the predecessor is likelier; passes of the predecessor alone never keep it. A successor below minP does not push
      // out a predecessor above it. Only a successor that is not replaced itself counts, so 6.3 cannot remove 6.1 through
      // 6.2. The second opinion has no minP and passes floor 0.
      const replacements = (list, floor = minimum) => {
        const replaced = new Map();
        for (const c of [...list].sort((a, b) => newerFirst(a.model, b.model))) {
          // A provisional entry gets trial work next to the rated models of its family; it never pushes one out.
          const newer = c.via !== 'self' && list.find(o => o !== c && !replaced.has(o) && o.pool === c.pool && o.provisional !== true
            && familyKey(o.model) === familyKey(c.model) && newerFirst(o.model, c.model) < 0 && rated(o) >= rated(c)
            && (o.P >= c.P || o.P >= o.prior) && (o.P >= floor || c.P < floor));
          if (newer) replaced.set(c, newer);
        }
        return replaced;
      };
      for (const [c, newer] of replacements(evaluated.filter(c => !c.reason))) c.reason = 'lost: replaced by ' + newer.label;
      const metered = evaluated.filter(c => !c.reason && providers.providers[c.pool].apiAccount && providers.providers[c.pool].kind === 'api');
      if (metered.length) {
        const prepaid = evaluated.filter(c => !c.reason && c.P >= minimum
          && ['subscription', 'free', 'local'].includes(providers.providers[c.pool].kind))
          .sort((a, b) => b.utility - a.utility || probabilityOrder(a, b, previousPool))[0];
        if (prepaid && poolPrice(prepaid.pool, limits, history, { ...thresholds, idleDiscount: 0 }, now, modes) < positive(thresholds.api?.fromPrice, 2)) {
          for (const candidate of metered) candidate.reason = 'costs real money: used when your plans run low';
        }
      }
      let usable = evaluated.filter(c => !c.reason);
      let qualified = usable.filter(c => c.P >= minimum);
      // Only the boss's own critical work may consume an emergency pool, and only as a last resort.
      if (!qualified.length && tier === 'critical') {
        const boss = evaluated.filter(c => c.pool === bossPool && c.via === 'self' && ['pool emergency', 'pool exhausted'].includes(c.reason));
        if (boss.length) {
          usable = [...usable, ...boss];
          qualified = usable.filter(c => c.P >= minimum);
        }
      }
      const belowThreshold = !qualified.length;
      const eligible = qualified.length ? qualified : usable;
      let winner;
      if (belowThreshold) winner = [...eligible].sort((a, b) => b.P - a.P || b.utility - a.utility || probabilityOrder(a, b, previousPool))[0];
      else if (eligible.length) {
        const bestUtility = Math.max(...eligible.map(c => c.utility));
        // Sticky last-good route: on a near tie the model that last passed this job keeps it, so routing does not flap
        // between equals and a half-open model only probes when it is clearly better.
        const lastGood = learned.filter(e => e.result === 'pass' && e.category === category && e.tier === tier).sort((a, b) => b.t - a.t)[0]?.model;
        const sticky = c => Number(c.model === lastGood && !c.probe);
        winner = eligible.filter(c => c.utility >= bestUtility * 0.98).sort((a, b) => sticky(b) - sticky(a) || Number(!!a.probe) - Number(!!b.probe) || probabilityOrder(a, b, previousPool))[0];
      }
      // Free first: outside critical work a free route about as likely to succeed as a paid worker takes the job, so paid
      // limits last longer. The margin grows while that worker's pool is tight (raw scarcity, without the boss surcharge).
      // The boss doing a job itself stays: that already beat every handover. minP and every filter above still apply.
      // Normal work goes free only after verified passes (no thin evidence), so trivial passes earn it. Among free routes
      // the likelier wins; within 0.01 utility (which includes speed) decides. The paid winner stays next on the ladder.
      let displaced = null, trialRun = false;
      const rule = thresholds.freeFirst ?? {};
      const original = winner;
      if (winner && !belowThreshold && tier !== 'critical' && !winner.free && winner.via !== 'self') {
        const scarcity = poolPrice(winner.pool, limits, history, { ...thresholds, idleDiscount: 0 }, now, modes);
        const tight = Number.isFinite(scarcity) && scarcity > positive(rule.tightPrice, 2);
        const margin = clamp(finite(tight ? rule.tightMargin : rule.margin, tight ? 0.05 : 0.02), 0, 0.2);
        // A free route that failed in this category without a pass here never wins by free first, even when it has
        // passes elsewhere: it has to win a trial again, which the ledger keeps closed.
        const failedHere = c => !c.tried.some(e => e.result === 'pass')
          && (c.tried.some(lib.failedHere) || Number.isFinite(c.ledger.failed));
        const free = eligible.filter(c => c.free && !failedHere(c) && (tier === 'trivial' || !c.thinEvidence) && c.P >= winner.P - margin)
          .sort((a, b) => (Math.abs(b.P - a.P) > 0.01 ? b.P - a.P : 0) || b.utility - a.utility || probabilityOrder(a, b, previousPool))[0];
        if (free) { displaced = winner; winner = free; }
      }
      // Trial: a free route can only prove itself with work. On trivial work an untested free route takes the job when it
      // is within trialMargin of the route that would win without free first, unless that is the boss itself or a free
      // route with verified passes. In each category a route gets at most probationPasses trial jobs and no trial after
      // a logged fail there; the least tried goes first, so free routes take turns. A failed trial costs one step: the
      // route that would have won is next on the ladder, with no extra effort step for the trial.
      // Paid plans the user already pays for take the same trials, see paidTrials below.
      const trialMargin = clamp(finite(rule.trialMargin, 0.15), 0, 0.3);
      const settled = winner && winner.free && !winner.thinEvidence;
      if (original && !belowThreshold && tier === 'trivial' && trialMargin > 0 && original.via !== 'self' && !settled) {
        // The cap also covers a higher freeProbationPasses, so a trial route can earn normal work.
        const probation = Math.max(positive(thresholds.probationPasses, 3), positive(thresholds.freeProbationPasses, 1));
        const count = c => Math.max(c.tried.length, Number.isInteger(c.ledger.n) ? c.ledger.n : 0);
        const failedAt = c => Number.isFinite(c.ledger.failed) ? c.ledger.failed : null;
        // A free route that failed in this category within the hour means a retry may be under way: it goes to the
        // route that would have won, not to the next trial. New trials open again after that.
        // A specialist that cannot take this job (no matching --needs) is not the one being retried.
        // A plan the user already pays for gets trials too, or it never earns passes while Codex or a Claude worker
        // wins every job and its quota expires unused. Only while that pool is not tight; free routes go first on a tie.
        const paidTrials = rule.paidTrials !== false;
        const tryable = c => c.free || paidTrials && c.paidPlan && c.thinEvidence && !(poolPrice(c.pool, limits, history,
          { ...thresholds, idleDiscount: 0 }, now, modes) > positive(rule.tightPrice, 2));
        // The guard reads only facts a failed trial cannot change: no quota, price, P or cooldown, so a trial whose call
        // made its pool tight or lowered its P still sends the retry to the original, never to a second trial. Only a
        // route kept out by settings, setup, its terms or this job's needs runs no retry; any other reason (cooldown,
        // cap, gate, replaced by a newer model) still counts, so a new reason errs toward the original. A paid plan counts
        // while it still takes trials and is not the route that would win anyway, and only for a fail after `route`
        // offered it a trial (ledger trialFailed): a plan the boss used off the table holds no free trial.
        const kept = c => /^(lacks |context unknown|specialist|no CLI configured|CLI not installed|self-test needed|training provider blocked|manual |worker unavailable|probation|provider tos avoid|lost: same pool)/.test(c.reason || '');
        const retriedAt = c => c.free ? failedAt(c) : paidTrials && c.paidPlan && c.thinEvidence && c !== original
          && Number.isFinite(c.ledger.trialFailed) ? c.ledger.trialFailed : null;
        // A specialist without a matching --needs is kept out by its reason; minP is not checked, the fail lowers P.
        const retry = evaluated.some(c => !kept(c) && retriedAt(c) !== null && retriedAt(c) > now - 3600000);
        // A paid plan that wins anyway needs no trial slot, so a free trial behind it still runs.
        const open = c => tryable(c) && (c.free || c !== original) && c.P >= minimum && c.P >= original.P - trialMargin
          && count(c) < probation && !c.tried.some(lib.failedHere) && failedAt(c) === null;
        // During that hour an unproven free winner from free first is no fallback either: the retry goes to the original.
        if (retry && winner !== original && winner.thinEvidence) { winner = original; displaced = null; }
        // One model per paid plan: the best value for this job. Its dearer models would burn the plan on trivial work.
        const value = c => c.free || !eligible.some(o => o.pool === c.pool && o.utility > c.utility && o.P >= minimum
          && o.P >= original.P - trialMargin && !o.tried.some(lib.failedHere) && failedAt(o) === null);
        const trial = retry ? null : eligible.filter(c => open(c) && value(c))
          .sort((a, b) => count(a) - count(b) || Number(b.free) - Number(a.free) || b.P - a.P || b.utility - a.utility || probabilityOrder(a, b, previousPool))[0];
        if (trial && trial !== original && trial !== winner) {
          displaced = original;
          winner = trial; trialRun = true;
        }
      }
      const freeFirst = !!displaced || trialRun;
      for (const candidate of evaluated) {
        if (candidate === winner) {
          candidate.won = true;
          candidate.reason = !Number.isFinite(candidate.price) ? 'won: critical self emergency fallback'
            : belowThreshold ? 'won: best P below minP' : trialRun ? 'won: ' + (candidate.free ? 'free' : 'paid plan') + ' trial, its own results decide next time'
              : freeFirst ? 'won: free and about as likely to succeed'
              : 'won: highest utility (2% ties: P, then previous pool)';
        } else if (!candidate.reason) {
          candidate.reason = trialRun && candidate === displaced ? 'lost: a ' + (winner.free ? 'free' : 'paid plan') + ' trial took the job, this is the next step'
            : candidate.P < minimum && !belowThreshold ? 'lost: below minP'
            : !eligible.includes(candidate) ? 'lost: critical self fallback required'
              : belowThreshold ? 'lost: lower P in threshold fallback' : 'lost: lower utility or tie-break';
        }
      }
      if (winner) {
        const step = c => ({ model: c.model, cliModel: c.cliModel, label: c.label, pool: c.pool, via: c.via, effort: c.effort });
        const ladder = [step(winner)];
        const levels = effortLevels(registry.find(model => model.id === winner.model));
        const index = levels.indexOf(winner.effort);
        if (!trialRun && index >= 0 && index < levels.length - 1) ladder.push({ ...step(winner), effort: levels[index + 1] });
        const alternatives = eligible.filter(c => c !== winner);
        // Escalate one step at a time: the cheapest model about as likely to succeed, preferably from another pool.
        // The margin keeps equally rated models in play after a few logged passes nudge the winner's P up.
        const stronger = alternatives.filter(c => c.P >= winner.P - 0.05);
        const steps = stronger.length ? stronger : alternatives;
        const different = steps.filter(c => c.pool !== winner.pool);
        const next = [...(different.length ? different : steps)].sort((a, b) =>
          (stronger.length ? b.utility - a.utility : 0) || probabilityOrder(a, b, previousPool))[0];
        if (displaced) ladder.push(step(displaced));
        else if (next) ladder.push(step(next));
        // The consensus agent runs the codex binary even when Codex itself works as codex-worker.
        const advisors = tier === 'critical' && category === 'architecture' && lib.cliFingerprint(providers.providers.codex.cli?.command || 'codex', findExecutable)
          ? evaluated.filter(c => c.pool === 'codex' && c.provisional !== true
            && !c.capabilityReason && !['CLI not installed', 'no CLI configured'].includes(c.reason)
            && !context.usage.codex?.capped && modes.codexMode !== 'exhausted' && !String(c.reason).startsWith('low confidence')
            && providers.providers.codex.tos !== 'avoid' && !unavailable.has(c.model) && !String(c.reason).startsWith('cooling down')
            && (providers.providers.codex.trainsOnData !== true || settings.allowTrainingProviders)
            && settings.host !== 'generic') : [];
        const outdated = replacements(advisors, 0);
        const advisor = advisors.length ? advisors.filter(c => !outdated.has(c)).sort((a, b) => b.P - a.P || b.utility - a.utility || probabilityOrder(a, b, previousPool))[0] : null;
        rows.push({ ...winner, belowThreshold, ...(trialRun ? { trial: true } : {}), ladder, options: advisor ? ['consensus'] : [],
          ...(advisor ? { consensus: { model: advisor.model, label: advisor.label, effort: 'high' } } : {}) });
      } else if (needs.length || contextTokens !== null) {
        const requirement = needs.length ? 'takes ' + needs.join(',') + (contextTokens !== null ? ' with context ' + contextTokens : '')
          : 'has context ' + contextTokens;
        rows.push({ tier, category, model: null, reason: 'no enabled route ' + requirement });
      }
      candidates.push(...evaluated);
    }
  }
  // Only the Gemini media route takes video and audio, and it is off by default, so an empty row says how to get one.
  const media = needs.some(name => ['video', 'audio'].includes(name)) && rows.some(row => row.model === null)
    && providers.providers['gemini-media'] && !providers.providers['gemini-media'].enabled
    ? 'Note: no route takes video or audio; turn on the free Gemini media route with: quota-boss use gemini-media on' : '';
  // How to hand a tool or a media file to the worker; shown only when a job needs it.
  const handover = [
    needs.includes('web-search') && 'Note: for web search a Codex route (codex-worker, gpt-advisor) needs codex-run --search live.',
    needs.includes('image-gen') && 'Note: for image generation put $imagegen in the Codex prompt (it counts 3-5 times a normal turn).',
    needs.some(name => ['video', 'audio'].includes(name)) && rows.some(row => row.pool === 'gemini-media') && 'Note: hand the file or YouTube URL to cli-run with --input.',
  ];
  const note = [bossModelNote(bossModel, registry, bossPool), media, ...handover].filter(Boolean).join('\n') || null;
  return { mode: modes.mode, rows, options, candidates, note };
}

/** Add large-job alternatives to medium self rows without changing ordinary routing. */
function routeTable(params = {}) {
  const result = route(params);
  if (params.size !== 'medium') return result;
  const large = route({ ...params, size: 'large' });
  for (const row of result.rows) {
    if (row.via !== 'self') continue;
    const alternative = large.rows.find(item => item.tier === row.tier && item.category === row.category);
    if (alternative?.model && alternative.via !== row.via) row.large = alternative;
  }
  return result;
}

/** Compact context contains only registry labels, validated enums and fixed punctuation. */
/** Session hooks pass { ladder: false }: the ladder matters only after a failure, and the rules send the boss to `route` then. */
function formatTable(result, { ladder: withLadder = true } = {}) {
  const lines = result.note ? [result.note] : [];
  const valid = item => item && TIERS.includes(item.tier) && CATEGORIES.includes(item.category)
    && (['self', 'reviewer', 'opus-worker', 'sonnet-worker', 'researcher', 'haiku-worker', 'codex-worker', 'codex-subagent', 'claude-worker', 'gpt-advisor', 'researcher (manual)'].includes(item.via)
      || typeof item.via === 'string' && item.via.startsWith('cli-worker:') && validProviderId(item.via.slice(11)))
    && (item.effort === null || EFFORTS.includes(item.effort))
    && lib.validUseModelId(item.model);
  // A large hint is a nested format: it keeps the row's consensus option on the row only.
  const format = (item, showLadder = withLadder, nested = false) => {
    const ladder = showLadder && Array.isArray(item.ladder) ? item.ladder.slice(0, 3) : [];
    const chain = ladder.map((s, i) => sanitizeLabel(s.label) + (i && s.model === ladder[i - 1].model ? '+' : '')).join('>');
    return sanitizeLabel(item.label) + '(' + item.via + (item.effort ? ',' + item.effort : '')
      + (item.cliModel && item.via.startsWith('cli-worker:') || ['codex-subagent', 'codex-worker', 'gpt-advisor', 'claude-worker'].includes(item.via) ? ',model=' + item.model : '') + ')'
      + (chain ? '[' + chain + ']' : '')
      + (!nested && item.tier === 'critical' && item.category === 'architecture' && item.options?.includes('consensus') && item.consensus
        ? '[option:consensus=' + sanitizeLabel(item.consensus.label) + ',high]' : '') + (item.belowThreshold ? '[below threshold]' : '') + (item.trial === true ? '[trial: run route first]' : '');
  };
  const empty = item => item && item.model === null && TIERS.includes(item.tier) && CATEGORIES.includes(item.category) && typeof item.reason === 'string';
  const row = item => item.category + '=' + (empty(item) ? 'none (' + sanitizeLabel(item.reason) + ')'
    : format(item) + (valid(item.large) ? '[large:' + format(item.large, false, true) + ']' : ''));
  for (const tier of TIERS) {
    const primary = (result.rows || []).filter(item => item.tier === tier && (valid(item) || empty(item)));
    if (primary.length) lines.push(tier + ': ' + primary.map(row).join(' '));
    const optional = (result.options || []).filter(item => item.tier === tier && valid(item));
    if (optional.length) lines.push(tier + ' options: ' + optional.map(row).join(' '));
  }
  return lines.join('\n');
}

function formatExplain(result) {
  const metric = value => Number.isFinite(value) ? value.toFixed(6) : 'Infinity';
  return (result.note ? result.note + '\n' : '') + result.candidates.map(c => c.tier + ' ' + c.category + ' ' + sanitizeLabel(c.label)
    + ' P=' + metric(c.P) + ' price=' + metric(c.price) + ' utility=' + metric(c.utility) + ' | latency=' + (c.seconds === null ? '?' : Math.round(c.seconds) + 's') + ' | ' + c.reason + (c.thinEvidence ? ' | thin evidence' : '') + (c.confidence ? ' | confidence ' + c.confidence : '')
    + ' | inputs=' + c.inputs.join(',')
    + (c.balance ? ' | balance x' + c.balance.toFixed(2) : '')
    + (c.chargedEffort ? ' | boss effort ' + c.chargedEffort : '')
    + (c.gate ? ' | gate ' + c.gate.size + ': ' + (c.via === 'self' ? 'self=' + c.gate.selfCost.toFixed(3)
      : 'boss=' + c.gate.bossSide.toFixed(3) + ' total=' + c.gate.total.toFixed(3) + ' self=' + c.gate.selfCost.toFixed(3) + ' extra=' + Math.round(c.gate.extraSeconds) + 's' + (c.gate.idle ? ' idle=' + c.gate.idle.toFixed(2) : '')) : '')).join('\n');
}

module.exports = { CAPABILITIES, bossModelId, bossModelNote, newerFirst, familyKey, effortCost, route, routeTable, formatTable, formatExplain, successProbability, projectWindow, projectedUse, balancePremium, poolPrice, poolIdle, inheritScores, confidenceOf };
