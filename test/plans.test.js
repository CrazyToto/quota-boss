'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const plans = require('../scripts/plans');
const { providers: shipped } = require('../config/providers.json');

const apply = (plan, change = provider => provider) => {
  const providers = { copilot: change({ ...structuredClone(shipped.copilot), enabled: true }) };
  plans.applyCredits(providers, shipped, () => ({ plans: plan === undefined ? {} : { copilot: plan } }));
  return [providers.copilot.quota.windows.monthly?.budget, providers.copilot.maxParallel];
};
const base = [shipped.copilot.quota.windows.monthly.budget, shipped.copilot.maxParallel];

test('a paid Copilot plan brings its own credits and parallel runs', () => {
  assert.deepEqual(apply('pro'), [1500, 4]);
  assert.deepEqual(apply('pro-plus'), [7000, 4]);
  assert.deepEqual(apply('max'), [20000, 8]);
  assert.deepEqual(apply('business'), [1900, 4]);
  assert.deepEqual(apply('enterprise'), [3900, 4]);
});

test('without a paid plan, or with a number of the user, nothing changes', () => {
  for (const plan of [undefined, 'free', 'unknown', 42, '__proto__']) assert.deepEqual(apply(plan), base);
  assert.deepEqual(apply('max', p => { p.quota.windows.monthly.budget = 333; return p; }), [333, 8]);
  assert.deepEqual(apply('max', p => ({ ...p, maxParallel: 1 })), [20000, 1]);
  assert.deepEqual(apply('max', p => ({ ...p, enabled: false })), base);
  assert.doesNotThrow(() => plans.applyCredits({}, shipped, () => null));
});

test('plans decide which models they pay for', () => {
  assert.equal(plans.includes('copilot', 'pro', 'claude-sonnet-5.6'), true);
  assert.equal(plans.includes('copilot', 'pro', 'claude-opus-5.6'), false);
  assert.equal(plans.includes('copilot', 'max', 'claude-opus-5.6'), true);
  for (const plan of [null, 'free']) assert.equal(plans.includes('copilot', plan, 'claude-sonnet-5.6'), false);
  assert.equal(plans.includes('jetbrains', 'pro', 'anything'), true);
  assert.equal(plans.includes('constructor', 'pro', 'x'), false);
});
