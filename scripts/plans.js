'use strict';
// Plans the user names in setup, for providers whose CLI does not tell which plan the account has: which models the plan
// includes and how many credits it holds. The CLI's own model list says what exists, this says what of it is paid for.

const lib = require('./lib');

// Copilot Pro has no Opus, Fable, GPT Sol, GPT Astra, Gemini Carbon or Neon; every larger plan has every model. A model that
// is new since this list stays off on Pro until a release names it, and joins by itself on the larger plans.
// docs.github.com/en/copilot/reference/ai-models/supported-models and .../copilot-billing/models-and-pricing, 2026-12-30.
const COPILOT_PRO = ['claude-haiku-5.5', 'claude-sonnet-5', 'claude-sonnet-5.5', 'claude-sonnet-5.6', 'gemini-4-hydrogen', 'gemini-helium',
  'gpt-5.3-codex', 'gpt-5.6-luna', 'gpt-6-luna', 'gpt-6.1-terra', 'grok-4.5', 'grok-4.7', 'kimi-k3.1-pro', 'mai-code-2', 'mai-code-2-flash'];
const COPILOT_PLUS = ['claude-fable-5.2', 'claude-opus-5.5', 'claude-opus-5.6', 'gemini-4-carbon', 'gemini-4-neon', 'gpt-6-astra', 'gpt-6-sol',
  'gpt-6.1-sol', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.3-astra'];

// Models GitHub retired or serves only to old annual plans; an older CLI still names them.
const COPILOT_GONE = /^(?:claude-(?:opus|sonnet|haiku)-4\b|claude-fable-5$|gemini-3|gemini-4-argon$|gpt-5\.4|grok-4\.6$|kimi-k3$|mai-code-1\b)|-fast$/;

const PLANS = {
  copilot: {
    names: { free: 'Free or Student', pro: 'Pro', 'pro-plus': 'Pro+', max: 'Max', business: 'Business', enterprise: 'Enterprise' },
    // AI credits a month (base and flex) and the parallel runs a plan of that size carries. More credits only come with a
    // budget the user sets at GitHub.
    credits: { pro: 1500, 'pro-plus': 7000, max: 20000, business: 1900, enterprise: 3900 },
    parallel: { pro: 4, 'pro-plus': 4, max: 8, business: 4, enterprise: 4 },
    includes: (plan, model) => !COPILOT_GONE.test(model) && (plan !== 'pro' || COPILOT_PRO.includes(model)),
  },
  jetbrains: {
    names: { free: 'AI Free', pro: 'AI Pro', ultimate: 'AI Ultimate' },
    includes: () => true,
  },
};
const own = (object, key) => object !== null && typeof object === 'object' && Object.hasOwn(object, key) ? object[key] : undefined;

/** The plan chosen in setup, or null when the provider has none to choose or none was chosen. */
function chosen(id, state = lib.readState()) {
  const plan = own(state?.plans, id);
  return typeof plan === 'string' && own(own(PLANS, id)?.names, plan) ? plan : null;
}
const paid = plan => plan !== null && plan !== 'free';
/** Whether the plan pays for this CLI model. Without a known paid plan nothing counts as paid for. */
function includes(id, plan, model) { return Object.hasOwn(PLANS, id) && paid(plan) && PLANS[id].includes(plan, model); }

/**
 * loadConfig: a paid plan brings its own credits and parallel runs. A number the user set in providers.json stays, which shows
 * in that it differs from the shipped one.
 */
function applyCredits(providers, shipped = lib.BUILTIN_PROVIDERS.providers, readState = lib.readState) {
  for (const [id, { credits, parallel }] of Object.entries(PLANS)) {
    const provider = own(providers, id), monthly = provider?.quota?.windows?.monthly;
    if (!credits || provider?.enabled === false || !monthly) continue;
    const plan = chosen(id, readState()), budget = own(credits, plan), base = own(shipped, id);
    if (!budget) continue;
    providers[id] = { ...provider,
      ...(provider.maxParallel === base?.maxParallel ? { maxParallel: parallel[plan] } : {}),
      ...(monthly.unit === 'credits' && monthly.budget === base?.quota?.windows?.monthly?.budget
        ? { quota: { ...provider.quota, windows: { ...provider.quota.windows, monthly: { ...monthly, budget } } } } : {}) };
  }
}

module.exports = { PLANS, COPILOT_PRO, COPILOT_PLUS, chosen, paid, includes, applyCredits };
