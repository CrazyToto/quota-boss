'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { route, formatTable, successProbability, projectWindow, poolPrice, poolIdle } = require('../scripts/route');
const thresholds = require('../config/thresholds.json');
const now = Date.UTC(2026, 10, 8, 12);
const model = (pool, cost, score, extra = {}) => ({ pool, cost, label: pool + score, scores: { implementation: score }, ...extra });
const models = { categories: ['implementation'], models: {
  cheap: model('codex', 1, 7), strong: model('claude', 3, 9)
} };
const select = (input = {}, tier = 'normal') => route({ models, thresholds, now, ...input }).rows.find(r => r.tier === tier);
const outcome = (result, extra = {}) => ({ t: now - 1000, model: 'cheap', category: 'implementation', tier: 'normal', result, ...extra });

test('verified failures shift the choice; passes and off-tier evidence use the specified posterior', () => {
  assert.equal(select().model, 'cheap');
  assert.equal(select({ outcomes: [outcome('fail'), outcome('fail')] }).model, 'strong');
  const candidate = { ...models.models.cheap, id: 'cheap' };
  const prior = successProbability(candidate, 'implementation', 'normal', [], thresholds, now);
  const P = successProbability(candidate, 'implementation', 'normal', [outcome('pass'), outcome('fail', { tier: 'critical' })], thresholds, now);
  const failWeight = 1 + (thresholds.failWeight - 1) * thresholds.n0 / (thresholds.n0 + 1.5);
  assert.ok(Math.abs(P - (prior * thresholds.n0 + 1) / (thresholds.n0 + 1 + failWeight * 0.5)) < 1e-12);
  assert.equal(successProbability(candidate, 'implementation', 'normal', [outcome('fail', { t: now - 91 * 86400000 })], thresholds, now), prior);
});

test('the extra failure weight fades with evidence, so a proven model nears its real pass rate', () => {
  const candidate = { ...models.models.cheap, id: 'cheap' };
  const many = [...Array(90).fill(0).map(() => outcome('pass')), ...Array(10).fill(0).map(() => outcome('fail'))];
  const P = settings => successProbability(candidate, 'implementation', 'normal', many, { ...thresholds, ...settings }, now);
  const prior = successProbability(candidate, 'implementation', 'normal', [], thresholds, now);
  assert.equal(successProbability(candidate, 'implementation', 'normal', [], { ...thresholds, failWeightDecay: false }, now), prior);
  assert.ok(Math.abs(P({ failWeightDecay: false }) - (prior * 6 + 90) / (6 + 90 + 20)) < 1e-12);
  const fade = 1 + 6 / 106;
  assert.ok(Math.abs(P({}) - (prior * 6 + 90) / (6 + 90 + fade * 10)) < 1e-12);
  assert.ok(P({}) > 0.88 && P({ failWeightDecay: false }) < 0.83);
  assert.ok(Math.abs(P({ failWeight: 0.2, failWeightDecay: false }) - (prior * 6 + 90) / 106) < 1e-12);
  assert.ok(Math.abs(P({ failWeight: 'x', failWeightDecay: 'false' }) - (prior * 6 + 90) / 116) < 1e-12);
  assert.ok(Math.abs(P({ failWeight: 1e308, failWeightDecay: false }) - (prior * 6 + 90) / 196) < 1e-12);
  assert.equal(successProbability(candidate, 'implementation', 'normal', [], { ...thresholds, failWeight: 1e308 }, now), prior);
  const bare = successProbability(candidate, 'implementation', 'normal', many, { n0: 6 }, now);
  assert.ok(Math.abs(bare - (prior * 6 + 90) / 116) < 1e-12);
  const one = successProbability(candidate, 'implementation', 'normal', [outcome('fail')], thresholds, now);
  assert.ok(Math.abs(one - prior * 6 / (6 + 1 + 6 / 7)) < 1e-12);
});

test('pace projects usage to reset and prices an impending quota shortage', () => {
  const history = [{ t: now - 60 * 60000, u5: 10 }, { t: now, u5: 40 }];
  const window = { used_percent: 40, window_minutes: 300, resets_at: now / 1000 + 180 * 60 };
  const projection = projectWindow(window, 'used_percent', history, 'u5', now);
  assert.equal(projection.rate, 0.5);
  const confidence = Math.min(1, 60 / thresholds.history.paceMinutes);
  const projected = Math.min(200, 40 + 0.5 * 180 * confidence);
  const pressure = Math.min(1.5, (40 + Math.max(0, projected - 100)) / 100);
  assert.equal(projection.projected, projected);
  assert.equal(projection.pressure, pressure);
  assert.ok(Math.abs(poolPrice('codex', { codex: { primary: window } }, { codex: history }, { ...thresholds, idleDiscount: 0 }, now) - (1 + 3 * pressure ** 2)) < 1e-12);
  // A full observation interval can project overshoot; pressure stays bounded.
  const sustained = [{ t: now - 120 * 60000, u5: 0 }, { t: now, u5: 90 }];
  const shortage = projectWindow({ ...window, used_percent: 90 }, 'used_percent', sustained, 'u5', now);
  assert.equal(shortage.projected, 200);
  assert.equal(shortage.pressure, 1.5);
});

test('idle quota near reset receives the use-it-or-lose-it pressure discount', () => {
  const history = [{ t: now - 30 * 60000, u5: 20 }, { t: now, u5: 20 }];
  const soon = { used_percent: 20, window_minutes: 300, resets_at: now / 1000 + 30 * 60 };
  const later = { ...soon, resets_at: now / 1000 + 90 * 60 };
  const discounted = projectWindow(soon, 'used_percent', history, 'u5', now);
  assert.equal(discounted.discounted, true);
  assert.equal(discounted.pressure, 0.1);
  assert.equal(projectWindow(later, 'used_percent', history, 'u5', now).pressure, 0.2);
  assert.ok(Math.abs(poolPrice('codex', { codex: { primary: soon } }, { codex: history }, { ...thresholds, idleDiscount: 0 }, now) - 1.03) < 1e-12);
});

test('quota the longest window leaves unused by a near reset is nearly free, unless a shorter window is under pressure', () => {
  const free = { idleDiscount: 0.8 };
  const fiveHour = used => ({ used_percent: used, window_minutes: 300, resets_at: now / 1000 + 3600 });
  const week = (used, days) => ({ used_percent: used, window_minutes: 10080, resets_at: now / 1000 + days * 86400 });
  const price = (used5, usedWeek, days, t = free) => poolPrice('codex', { codex: { primary: fiveHour(used5), secondary: week(usedWeek, days) } }, {}, t, now);
  // 10% used, one day to the reset: most of the week would go unused, so the price drops well below 1.
  assert.ok(price(5, 10, 1) < 0.6);
  // Six days to the reset: the quota can still be used later, so almost no discount.
  assert.ok(price(5, 10, 6) > 0.97 * price(5, 10, 6, { idleDiscount: 0 }));
  // The closer the reset and the more is left, the cheaper.
  assert.ok(price(5, 10, 1) < price(5, 10, 3));
  assert.ok(price(5, 10, 1) < price(5, 60, 1));
  // A nearly full 5h window takes the discount back.
  assert.ok(price(90, 10, 1) > 0.9 * price(90, 10, 1, { idleDiscount: 0 }));
  // The discount never exceeds 0.95.
  assert.ok(price(0, 0, 0.001, { idleDiscount: 5 }) >= 0.05 - 1e-9);
  assert.equal(poolIdle('codex', {}, {}, free, now), 0);
  const idle = poolIdle('codex', { codex: { primary: fiveHour(5), secondary: week(10, 1) } }, {}, free, now);
  assert.ok(idle > 0.35 && idle <= 0.8);
  // A stale reset already past means the window just restarted: no discount.
  assert.equal(poolIdle('codex', { codex: { primary: fiveHour(5), secondary: { ...week(10, 1), resets_at: now / 1000 - 60 } } }, {}, free, now), 0);
  // A weekly window without a reset time decides alone, so a soon 5h reset gives no discount.
  const noWeekReset = { primary: { used_percent: 10, window_minutes: 300, resets_at: now / 1000 + 600 }, secondary: { used_percent: 60, window_minutes: 10080 } };
  assert.equal(poolIdle('codex', { codex: noWeekReset }, {}, free, now), 0);
  // A half-full 5h window keeps a quarter of the discount (idle above has 5h pressure 0.025).
  const half = poolIdle('codex', { codex: { primary: fiveHour(50), secondary: week(10, 1) } }, {}, free, now);
  assert.ok(Math.abs(half - idle * 0.25 / 0.975 ** 2) < 1e-9);
  // An exhausted pool stays excluded and has no idle share.
  assert.equal(poolIdle('codex', { codex: { primary: fiveHour(100), secondary: week(100, 1) } }, {}, free, now), 0);
});

test('reset counters discard the previous burn segment and unknown quota has a neutral price', () => {
  const window = { used_percent: 2, resets_at: now / 1000 + 150 * 60, window_minutes: 300 };
  const history = [{ t: now - 90 * 60000, u5: 80 }, { t: now - 60 * 60000, u5: 95 },
    { t: now - 30 * 60000, u5: 1 }, { t: now, u5: 2 }];
  assert.equal(projectWindow(window, 'used_percent', history, 'u5', now).rate, 1 / 30);
  assert.equal(poolPrice('codex', {}, {}, thresholds, now), 1.3);
  const expired = projectWindow({ ...window, resets_at: now / 1000 - 1 }, 'used_percent', history, 'u5', now);
  assert.equal(expired.used, 0);
});

test('profile alpha changes the normal-tier choice without changing probability or price', () => {
  const quality = select({ profile: 'quality' });
  const frugal = select({ profile: 'frugal' });
  assert.equal(quality.model, 'strong');
  assert.equal(frugal.model, 'cheap');
  const a = route({ models, thresholds, now, profile: 'quality' }).candidates;
  const b = route({ models, thresholds, now, profile: 'frugal' }).candidates;
  assert.deepEqual(a.map(c => [c.P, c.price]), b.map(c => [c.P, c.price]));
});

test('ladder raises effort on the primary before switching to a different pool', () => {
  const row = select();
  assert.equal(row.effort, 'medium');
  assert.deepEqual(row.ladder.map(s => [s.model, s.effort]), [['cheap', 'medium'], ['cheap', 'high'], ['strong', null]]);
  assert.match(formatTable({ rows: [row], options: [] }), /codex7>codex7\+>claude9/);
  const strongCodex = { categories: ['implementation'], models: { x: model('codex', 1, 9), y: model('claude', 2, 10) } };
  assert.equal(select({ models: strongCodex }).effort, 'low');
  const critical = select({ models: strongCodex, workers: { codex: true }, outcomes: [outcome('unavailable', { model: 'y' })] }, 'critical');
  assert.equal(critical.effort, 'high');
  assert.ok(critical.ladder.length <= 2);
});

test('unavailable is global across tasks for 24 hours and never appears in a ladder', () => {
  const unavailable = outcome('unavailable', { category: 'research', tier: 'trivial' });
  const result = route({ models, thresholds, now, outcomes: [unavailable] });
  assert.ok(result.rows.every(r => r.model !== 'cheap' && r.ladder.every(s => s.model !== 'cheap')));
  assert.ok(result.candidates.filter(c => c.model === 'cheap').every(c => /24h exclusion/.test(c.reason)));
  assert.equal(select({ outcomes: [{ ...unavailable, t: now - 24 * 3600000 }] }).model, 'cheap');
});

test('emergency excludes delegated work; only critical self can fall back when no alternative qualifies', () => {
  const registry = { categories: ['implementation'], models: {
    boss: model('claude', 10, 10, { agentModel: 'opus' }),
    helper: model('claude', 1, 10, { agentModel: 'haiku' }), x: model('codex', 1, 7)
  } };
  const limits = { claude: { five_hour: { used_percentage: 90 } } };
  const result = route({ models: registry, thresholds, now, limits });
  assert.equal(result.rows.find(r => r.tier === 'critical').model, 'boss');
  assert.ok(result.rows.filter(r => r.tier !== 'critical').every(r => r.pool === 'codex'));
  const blocked = route({ models: registry, thresholds, now, limits: { ...limits, codex: { primary: { used_percent: 99 } } } });
  assert.deepEqual(blocked.rows.map(r => [r.tier, r.model]), [['critical', 'boss']]);
  const weakBoss = { categories: ['implementation'], models: {
    boss: model('claude', 10, 8), x: model('codex', 1, 9)
  } };
  const fallback = select({ models: weakBoss, limits }, 'critical');
  assert.equal(fallback.model, 'x');
  assert.equal(fallback.belowThreshold, true);
});

test('minP fallback chooses best probability and utility ties prefer P then previous pool', () => {
  const low = { categories: ['implementation'], models: { a: model('codex', 1, 3), b: model('claude', 10, 4) } };
  assert.equal(select({ models: low }).model, 'b');
  assert.equal(select({ models: low }).belowThreshold, true);
  const tie = { categories: ['implementation'], models: { a: model('codex', 1, 8), b: model('claude', 1.01, 8) } };
  assert.equal(select({ models: tie, previousPool: 'claude' }).model, 'b');
  const highP = { categories: ['implementation'], models: { a: model('codex', 1, 7), b: model('claude', 1, 8) } };
  const cheapP = 1 / (1 + Math.exp(-0.55));
  const strongP = 1 / (1 + Math.exp(-1.65));
  highP.models.b.cost = (strongP / cheapP) ** 2 * 1.01;
  assert.equal(select({ models: highP, previousPool: 'codex' }).model, 'b');
});

test('bossFactor applies only to delegated Claude work and tunables alter scoring', () => {
  const registry = { categories: ['implementation'], models: {
    boss: model('claude', 1, 8, { agentModel: 'opus' }), helper: model('claude', 1, 8, { agentModel: 'sonnet' })
  } };
  const candidates = route({ models: registry, thresholds, now }).candidates.filter(c => c.tier === 'normal');
  assert.equal(candidates[1].price / candidates[0].price, thresholds.bossFactor);
  assert.ok(select({ thresholds: { ...thresholds, minP: { normal: 0.99 } } }).belowThreshold);
});

test.describe('same-pool delegation only when clearly cheaper', () => {
  const pool = (extra = {}) => ({ categories: ['implementation'], models: {
    boss: model('codex', 10, 9),
    half: model('codex', 5, 9),
    over: model('codex', 5.1, 9.5),
    ...extra
  } });
  const row = (input = {}) => route({ models: pool(), thresholds, now, host: 'codex', bossModel: 'boss', ...input }).rows.find(r => r.tier === 'normal');
  const reasons = (input = {}) => Object.fromEntries(route({ models: pool(), thresholds, now, host: 'codex', bossModel: 'boss', ...input })
    .candidates.filter(c => c.tier === 'normal').map(c => [c.model, c.reason]));

  test('a worker at exactly half the boss cost may win, one just above loses with a stated reason', () => {
    const r = reasons();
    assert.match(r.over, /^lost: same pool, costs more than 0\.5 of the boss$/);
    assert.doesNotMatch(r.half, /same pool/);
    assert.equal(row().model, 'half');
  });
  test('without a cheap enough worker the row stays with the boss', () => {
    const result = route({ models: { categories: ['implementation'], models: { boss: model('codex', 10, 9), sol: model('codex', 6, 9.5) } }, thresholds, now, host: 'codex', bossModel: 'boss' });
    const normal = result.rows.find(r => r.tier === 'normal');
    assert.equal(normal.via, 'self');
    assert.ok(normal.ladder.every(step => step.model !== 'sol'), 'a blocked worker is not an escalation step either');
  });
  test('effort counts toward the worker cost', () => {
    const efforts = { efforts: ['low', 'medium', 'high'] };
    const result = route({ models: { categories: ['implementation'], models: { boss: model('codex', 10, 9), w: model('codex', 4.5, 9, { ...efforts, minEffort: 'high' }) } },
      thresholds: { ...thresholds, effortCost: { low: 1, medium: 1, high: 1.25 } }, now, host: 'codex', bossModel: 'boss' });
    assert.match(result.candidates.find(c => c.tier === 'normal' && c.model === 'w').reason, /same pool/);
  });
  test('samePoolRatio is configurable and clamped to 0..1', () => {
    assert.doesNotMatch(reasons({ thresholds: { ...thresholds, samePoolRatio: 0.6 } }).over, /same pool/);
    assert.match(reasons({ thresholds: { ...thresholds, samePoolRatio: 0 } }).half, /same pool/);
    assert.match(reasons({ thresholds: { ...thresholds, samePoolRatio: -3 } }).half, /costs more than 0 of/);
    assert.doesNotMatch(reasons({ thresholds: { ...thresholds, samePoolRatio: 7 } }).over, /same pool/);
    assert.match(reasons({ thresholds: { ...thresholds, samePoolRatio: 'x' } }).over, /costs more than 0\.5 of/);
  });
  test('other pools are never blocked, however expensive', () => {
    const result = route({ models: pool({ c: model('claude', 50, 9.9, { agentModel: 'sonnet' }) }), thresholds, now, host: 'codex', bossModel: 'boss' });
    assert.doesNotMatch(result.candidates.find(c => c.tier === 'normal' && c.model === 'c').reason, /same pool/);
  });
  test('the rule needs a usable boss: below minP or unknown boss leaves workers alone', () => {
    const weak = route({ models: { categories: ['implementation'], models: { boss: model('codex', 10, 1), sol: model('codex', 9, 9) } }, thresholds, now, host: 'codex', bossModel: 'boss' });
    assert.equal(weak.rows.find(r => r.tier === 'normal').model, 'sol');
    const generic = route({ models: pool(), thresholds, now, host: 'generic' });
    assert.ok(generic.candidates.every(c => !/same pool/.test(c.reason)));
  });
  test('a Claude boss still hands normal work to Codex and keeps Haiku', () => {
    const mixed = { categories: ['implementation'], models: { opus: model('claude', 10, 9.5, { agentModel: 'opus' }),
      haiku: model('claude', 0.32, 9, { agentModel: 'haiku' }), sonnet: model('claude', 6, 9.5, { agentModel: 'sonnet' }), gpt: model('codex', 5, 9) } };
    const result = route({ models: mixed, thresholds, now, bossModel: 'opus' });
    const reason = id => result.candidates.find(c => c.tier === 'normal' && c.model === id).reason;
    assert.match(reason('sonnet'), /same pool/);
    assert.doesNotMatch(reason('haiku'), /same pool/);
    assert.doesNotMatch(reason('gpt'), /same pool/);
  });
});


test('only check failures lower quality, including legacy outcomes', () => {
  const candidate = { ...models.models.cheap, id: 'cheap' };
  const probability = rows => successProbability(candidate, 'implementation', 'normal', rows, thresholds, now);
  const prior = probability([]), legacy = probability([outcome('fail')]);
  assert.ok(legacy < prior);
  for (const kind of require('../scripts/lib').FAILURE_KINDS) {
    assert.equal(probability([outcome('fail', { kind })]), kind === 'check-fail' ? legacy : prior, kind);
  }
});

test('score confidence sets the prior strength: a guess weighs like one outcome, a measured score like six', () => {
  const base = { ...models.models.cheap, id: 'cheap' };
  const at = level => ({ ...base, confidence: { implementation: level } });
  const prior = successProbability(base, 'implementation', 'normal', [], thresholds, now);
  const fail = [outcome('fail')];
  // One fail with failWeightDecay: P = prior * n0 / (n0 + fw), fw = 1 + n0 / (n0 + 1).
  const expected = n0 => prior * n0 / (n0 + 1 + n0 / (n0 + 1));
  for (const [level, n0] of [['high', 6], ['medium', 3], ['low', 1]]) {
    assert.equal(successProbability(at(level), 'implementation', 'normal', [], thresholds, now), prior);
    assert.ok(Math.abs(successProbability(at(level), 'implementation', 'normal', fail, thresholds, now) - expected(n0)) < 1e-12, level);
  }
  // No or unknown confidence keeps n0; the levels can be tuned leaf by leaf.
  for (const odd of [undefined, 'certain', 'toString', 3]) {
    assert.ok(Math.abs(successProbability(at(odd), 'implementation', 'normal', fail, thresholds, now) - expected(thresholds.n0)) < 1e-12, String(odd));
  }
  assert.ok(Math.abs(successProbability(at('low'), 'implementation', 'normal', fail, { ...thresholds, n0ByConfidence: { low: 2 } }, now) - expected(2)) < 1e-12);
  assert.ok(Math.abs(successProbability(at('medium'), 'implementation', 'normal', fail, { failWeightDecay: true, failWeight: 2 }, now) - expected(3)) < 1e-12);
});

test('critical work needs at least medium confidence or verified normal passes; the boss itself is never gated', () => {
  const guessed = { categories: ['implementation'], models: {
    cheap: model('codex', 1, 9.8, { confidence: { implementation: 'low' } }), strong: model('claude', 3, 9, { confidence: { implementation: 'low' } })
  } };
  const candidates = input => route({ models: guessed, thresholds, now, ...input }).candidates.filter(c => c.tier === 'critical');
  const cheap = input => candidates(input).find(c => c.model === 'cheap');
  assert.equal(cheap().reason, 'low confidence: 3 more verified normal passes in implementation needed for critical');
  assert.equal(cheap().confidence, 'low');
  assert.doesNotMatch(candidates().find(c => c.model === 'strong').reason, /low confidence/);
  assert.equal(cheap({ outcomes: [outcome('pass'), outcome('pass', { tier: 'critical' })] }).reason, 'low confidence: 1 more verified normal passes in implementation needed for critical');
  assert.doesNotMatch(cheap({ outcomes: [outcome('pass'), outcome('pass'), outcome('pass')] }).reason, /low confidence/);
  // Passes in another category say nothing about this guess.
  assert.match(cheap({ outcomes: [1, 2, 3].map(() => outcome('pass', { category: 'mechanical' })) }).reason, /^low confidence: 3 more/);
  assert.doesNotMatch(cheap({ thresholds: { ...thresholds, probationPasses: 1 }, outcomes: [outcome('pass')] }).reason, /low confidence/);
  guessed.models.cheap.confidence.implementation = 'medium';
  assert.doesNotMatch(cheap().reason, /low confidence/);
  assert.equal(cheap().confidence, 'medium');
  // Normal and trivial work are not gated by confidence.
  guessed.models.cheap.confidence.implementation = 'low';
  assert.doesNotMatch(route({ models: guessed, thresholds, now }).candidates.find(c => c.model === 'cheap' && c.tier === 'normal').reason, /low confidence/);
});

test('an inherited score is a guess: low confidence, even when the predecessor is well measured', () => {
  const family = { categories: ['implementation'], models: {
    'gpt-6.3-astra': model('codex', 8, 9.8, { confidence: { implementation: 'high' } }),
    'gpt-6.4-astra': { pool: 'codex', cost: 8, label: 'new', scores: {} },
    strong: model('claude', 3, 9)
  } };
  const result = route({ models: family, thresholds, now, codexModels: ['gpt-6.3-astra', 'gpt-6.4-astra'] });
  const pick = (id, tier) => result.candidates.find(c => c.model === id && c.tier === tier);
  assert.equal(pick('gpt-6.4-astra', 'normal').confidence, 'low');
  assert.equal(pick('gpt-6.4-astra', 'critical').reason, 'low confidence: 3 more verified normal passes in implementation needed for critical');
  assert.equal(pick('gpt-6.3-astra', 'critical').confidence, 'high');
  assert.doesNotMatch(pick('gpt-6.3-astra', 'critical').reason, /low confidence/);
  // A hand-scored model without any confidence keeps the old behaviour.
  assert.equal(pick('strong', 'critical').confidence, null);
});

test('even use: the premium follows the projected gap, is bounded and can be turned off', () => {
  const { balancePremium, projectedUse } = require('../scripts/route');
  const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);
  const at = (low, high = low) => ({ low, high });
  near(balancePremium(at(30), at(30)), 1);
  near(balancePremium(at(50), at(0)), 3);
  near(balancePremium(at(200), at(0)), 3);
  near(balancePremium(at(0), at(50)), 1);
  near(balancePremium(at(25), at(0)), Math.sqrt(3));
  // Only the certain part of the gap counts, and only toward the emptier pool.
  near(balancePremium(at(40, 90), at(10, 60)), 1);
  near(balancePremium(at(85, 90), at(10, 60)), Math.sqrt(3));
  near(balancePremium(at(80), at(0), { balance: { maxPremium: 1 } }), 1);
  near(balancePremium(at(80), at(0), { balance: { maxPremium: 'x', fullGap: 0 } }), 3);
  near(balancePremium(null, at(0)), 1);
  near(balancePremium(at(80), null), 1);
  near(balancePremium({ ...at(0), expired: true }, at(60)), 1);
  const clock = Date.UTC(2026, 10, 10), week = (used, days) => ({ codex: { secondary: { used_percent: used, window_minutes: 10080, resets_at: clock / 1000 + days * 86400 } } });
  // The same 30% is on its way to 60% halfway through the week, and to about 33% shortly before the reset.
  const half = projectedUse('codex', week(30, 3.5), {}, {}, clock);
  near(half.low, 60); near(half.high, 60);
  assert.ok(projectedUse('codex', week(30, 0.6), {}, {}, clock).high < 35);
  // One busy day does not make a week: the certain part looks one more day ahead, no further.
  const day = projectedUse('codex', week(5, 6), {}, {}, clock);
  near(day.low, 10); near(day.high, 35);
  // An hour into the week 1% says little: the range is wide.
  const young = projectedUse('codex', week(1, 7 - 1 / 24), {}, {}, clock);
  assert.ok(young.low < 15 && young.high >= 50, JSON.stringify(young));
  // A window past its reset is empty again; without a reset time or any data the use is unknown.
  assert.deepEqual(projectedUse('codex', week(90, -1), {}, {}, clock), { low: 0, high: 0, expired: true });
  // A 5h window alone says nothing about the week.
  assert.equal(projectedUse('codex', { codex: { primary: { used_percent: 80, window_minutes: 300, resets_at: clock / 1000 + 9000 } } }, {}, {}, clock), null);
  assert.equal(projectedUse('codex', { codex: { secondary: { used_percent: 30 } } }, {}, {}, clock), null);
  assert.equal(projectedUse('codex', {}, {}, {}, clock), null);
});
