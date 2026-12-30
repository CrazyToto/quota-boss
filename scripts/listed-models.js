'use strict';
// Models a provider's own CLI lists for the user's plan although the table does not name them. When public benchmarks rate such a
// model (scripts/ratings.js), it joins the table with those scores, so a new model or a bigger plan needs no release.
// The CLI decides what the plan includes, the ratings only bring numbers, and everything that runs comes from the provider's entry.
// `quota-boss use <id> off` turns one off like any other model.

const lib = require('./lib');
const ratings = require('./ratings');

const FRESH_MS = 8 * 86400000, DAY_MS = 86400000;
const EFFORT = /-(low|medium|high|xhigh)$/;
const FREE = /(?::free|[/-]free)$/;
// Antigravity marks its Claude models that way; it is the same model.
const THINKING = /-thinking$/;
// Pools with a table of their own rules: Codex reads its own model cache, and the free auto pick of Kilo has no fixed model.
const SKIP = new Set(['claude', 'codex']);
// What one credit of a plan is worth at list price, so a model costs what the plan really charges for it. Kiro: Claude Opus 5.5
// takes 2 credits where the list price blends to 8 USD per million tokens (data/benchmarks.json, routeCost).
const CREDIT_PRICE = { kiro: 4 };

const own = (object, key) => object !== null && typeof object === 'object' && Object.hasOwn(object, key) ? object[key] : undefined;

/** Groups listed slugs into models. Antigravity and Devin put the effort into the slug: `<model>-high`. */
function grouped(ids) {
  const models = new Map();
  for (const id of ids) {
    const effort = EFFORT.exec(id)?.[1] ?? null, base = effort ? id.slice(0, -effort.length - 1) : id;
    if (!models.has(base)) models.set(base, { base, bare: false, efforts: [] });
    const model = models.get(base);
    if (effort) model.efforts.push(effort); else model.bare = true;
  }
  return [...models.values()];
}

/** How the provider's command names one model: its cliModel and the effort levels it may pass, or null when it cannot select one.
 *  efforts: the levels the CLI names for the model, for a command that passes them in an argument of their own. */
function selection(cli, model, efforts = []) {
  const args = Array.isArray(cli?.args) ? cli.args : [];
  const takesModel = args.some(arg => arg.includes('{model}')), slugEffort = args.some(arg => /\{model\}[-_.]?\{effort\}/.test(arg));
  if (!takesModel && !args.some(arg => arg === '--model' || arg === '-m')) return null;
  // The template joins model and effort itself, so only slugs with an effort fit.
  if (slugEffort) return model.efforts.length ? { cliModel: model.base, efforts: lib.EFFORT_ORDER.filter(level => model.efforts.includes(level)) } : null;
  if (model.bare) return { cliModel: model.base, efforts: args.some(arg => arg.includes('{effort}')) ? efforts : [] };
  // One fixed slug per model: medium is what the costs are measured at.
  const effort = ['medium', 'high', 'low', 'xhigh'].find(level => model.efforts.includes(level));
  return { cliModel: model.base + '-' + effort, efforts: [] };
}

/**
 * The entries to add. registry: the table so far; plans: readPlanModels(); providers: the merged providers.
 * Only a list younger than eight days counts, and only models it marks as included in the plan.
 */
function entries(registry, { plans, providers, providersOff = [], payload = ratings.current().payload, now = Date.now() }) {
  const added = {};
  for (const [pool, listing] of Object.entries(plans.providers)) {
    const provider = own(providers, pool), ids = listing.newIds ?? [];
    if (!ids.length || SKIP.has(pool) || provider?.worker !== 'cli-worker' || provider.enabled === false || providersOff.includes(pool)) continue;
    if (!(listing.listedAt > now - FRESH_MS && listing.listedAt <= now + DAY_MS)) continue;
    // A free account's list also shows models it cannot run (Devin), so where the plan is known only a paid one adds models.
    if (listing.plan === 'free') continue;
    for (const model of grouped(ids)) {
      const free = FREE.test(model.base), rating = ratings.find(model.base.replace(free ? FREE : THINKING, ''), payload);
      const chosen = rating && selection(provider.cli, model, own(listing.efforts, model.base));
      if (!chosen || !lib.validCliModel(chosen.cliModel)) continue;
      const id = pool + '-' + ratings.key(model.base).replace(/[^a-z0-9-]/g, '-');
      const known = Object.values({ ...registry, ...added }).some(entry => entry?.pool === pool && entry.cliModel === chosen.cliModel);
      if (known || Object.hasOwn(registry, id) || Object.hasOwn(added, id) || !lib.validUseModelId(id)) continue;
      const rate = own(listing.rates, model.base) ?? own(listing.rates, chosen.cliModel), credit = own(CREDIT_PRICE, pool);
      const price = rate && credit ? { input: rate * credit, output: rate * credit } : rating.price;
      added[id] = { pool, label: lib.sanitizeLabel((provider.label ?? pool).replace(/ \(.*\)$/, '') + ' ' + rating.id), cliModel: chosen.cliModel,
        cost: free || rate === 0 ? 0 : ratings.costAt(rating, price), efforts: chosen.efforts, scores: rating.scores, confidence: rating.confidence, listed: true };
    }
  }
  return added;
}

/** loadConfig: adds them to the table. Never throws; any failure keeps the table as it is. */
function mergeInto(registry, options) {
  try {
    // Reading and checking the ratings costs a few milliseconds, so only when a CLI listed something new.
    if (!Object.values(options.plans.providers).some(listing => listing.newIds?.length)) return {};
    const added = entries(registry, options);
    Object.assign(registry, added);
    return added;
  } catch { return {}; }
}

module.exports = { entries, mergeInto, grouped, selection, CREDIT_PRICE };
