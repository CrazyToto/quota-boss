# Routing algorithm

Paid providers with `evidence: "docs"` need a passing self-test for the model and current CLI
(`quota-boss providers test <pool>`). They need three verified passes for normal work (`probationPasses`).
Free and local routes skip the self-test and need one pass (`freeProbationPasses`).
For critical work, docs-only providers and pools other than Claude and Codex need public evidence and three
normal or critical passes. A low-confidence worker needs three such passes in that category before critical
work or a critical second opinion there. A provisional worker cannot take critical work.
Log verified results with `feedback`. A self-test does not end probation.

Goal: for every sub-task pick the model that gives the **best chance of a correct result per unit of
*scarce* quota**, where "scarce" depends on how fast each subscription is being burned and when it resets.
The algorithm is deterministic, explainable (`quota-boss route --explain`) and learns from verified outcomes.

Ideas borrowed from cascade routing research (FrugalGPT) and OpenRouter's Auto Code router: score by
*cost per solved task*, penalise failures asymmetrically, prefer raising reasoning effort over switching models,
and escalate through a ladder instead of always starting with the most expensive model.

## 1. Inputs

| Input | Source |
|---|---|
| task `tier` (critical / normal / trivial) and `category` | classified by the boss (see templates/RULES.md) |
| model registry `scores[cat]` (1-10), `cost`, `pool` | `config/models.json` (+ user override) |
| profile (quality / balanced / frugal) | user-owned `QUOTA_BOSS_HOME/defaults.json` with overrides from the nearest real-path registration in `projects.json` |
| quota per pool and window: `used` (0-100), `resets_at`, `window_minutes` | status line (Claude), Codex logs, provider counters |
| usage history samples per pool | state.json `history[pool]` = last 48 samples `{t, u5, uw}` (deduplicated, >= 5 min apart) |
| job needs (`--needs`, `--context`) | inputs, tools and context size; routes that cannot take them are dropped before scoring, and specialist models only enter when a need asks for them (PROVIDERS.md, Capabilities) |
| verified outcomes | `QUOTA_BOSS_HOME/outcomes.jsonl` lines `{t, model, category, tier, result: pass|fail|unavailable|limited, kind?, effort?}` |

## 2. Success probability `P(model, category, tier)`

1. Prior from the registry score: `d = difficulty[tier]` (critical 8.5, normal 6.5, trivial 4.5),
   `prior = 1 / (1 + exp(-1.1 * (score - d)))`.
2. Learned posterior (Beta-Bernoulli): over outcomes for (model, category) of the last 90 days,
   with weights `w = 1` for tier match and `0.5` otherwise, and failures weighted extra while evidence is thin:
   `P = (prior * n0 + wins) / (n0 + wins + fw*fails)`, `n0 = 6`,
   `fw = 1 + (failWeight - 1) * n0 / (n0 + wins + fails)` with `failWeight = 2`.
   A score with a `confidence` from the evidence build weighs like 6, 3 or 1 outcomes for high, medium or low
   (`n0ByConfidence`), so logged results correct a guess fast and leave a well-measured score alone. A score
   inherited from a predecessor counts as low. A model without `confidence` keeps `n0`.
   A new model's first failure counts nearly twice; with many outcomes `fw` nears 1, so a proven model's P
   nears its real pass rate. A fixed `2x` (`failWeightDecay: false`) would hold a 90% model at 82% for good and
   rank it below untried models that keep their prior. `failWeight` is clamped to 1..10.
3. `unavailable` outcomes in the last 24 h => model excluded (e.g. "model not supported for this plan" or
   "requires newer CLI"). Shown by `quota-boss route --explain`.

## 3. Quota price `price(pool)` (pace-aware, "use it or lose it")

Provider caps rescale each window's usage and history before mode and price calculation:
`effectiveUsed = used / cap * 100`. A reached cap excludes delegated work; see PROVIDERS.md.

For each window `w` of a pool with usage `u` clamped to 0..100, time left `L` and window length `W`
(all times in minutes; defaults 300 for 5h and 10080 for weekly):
- expired windows use `u = 0`; clamp `L` to 0..W
- elapsed fraction `e = clamp(1 - L/W, 0.02, 1)`
- burn rate comes from the first and last valid samples within `history.paceMinutes` (default 120),
  after discarding samples before a counter drop/reset; fallback `rate = u / (e*W)`
- observed minutes = time between those samples when at least two exist, otherwise `e*W`
- confidence `c = clamp(observedMinutes / paceMinutes, 0, 1)`
- recent pace horizon `h = min(L, history.paceHorizonMinutes)` (default 300, bounded 5..1440)
- window average `a = u / (e*W)`, trusted by `t = clamp(e*W / 1440, 0, 1)`
- projected usage at reset `proj = clamp(u + max(0, rate) * h * c + a * (L - h) * t, u, 200)`; five-hour windows keep their previous projection with the default horizon
- pressure `p_w = clamp((u + max(0, proj - 100)) / 100, 0, 1.5)`:
  using a window fully by reset is ideal; only projected overshoot adds pressure to current usage
- slack discount: if `proj < 50` and `L/W < 0.25`, multiply pressure by `0.5`
- without a reset time, projection and rate are unknown, pressure is `u/100`, with no discount

Pool price `price = (1 + 3 * (max_w p_w)^2) * (1 - idle)`; unknown data => `1.3`; mode `emergency`/`exhausted` => `+inf`
(excluded) except for the boss's own CRITICAL work when nothing else qualifies.
Use it or lose it: subscription quota left unused at a reset is gone, so `idle` makes it nearly free. For the longest
window with a reset time, `waste = clamp((100 - proj) / 100, 0, 1) * clamp(1 - L/W, 0, 1)^2`, and
`idle = idleDiscount * waste * clamp(1 - max p_w of the shorter windows, 0, 1)^2` with `thresholds.idleDiscount`
(default `0.8`, clamped to 0..0.95, `0` turns it off). Example: Codex at 10% of its week with one day to the reset
costs about `0.55`; six days before the reset the discount is almost zero; a 5h window under pressure takes it back. A longest window without a reset time, or with a reset already past, gives no discount. Relay costs, the free-first `tightPrice` check and the `cap` text use the price without it.

Even use: subscriptions should end their windows about equally used, so a job moves from the plan that will end fuller to
the one that will end emptier. This is a second look: routing first picks its usual winner. Then models of an emptier
pool compete again with their price divided by a premium, and the job moves only when one of them wins with it. Otherwise
the usual row stays exactly as it was.

`use` is the projected use of a pool's longest window (at least a day) at its own reset, as a range, so one busy day early
in a week does not count as a trend: `high` is the higher of `proj` above and the average pace so far, extended to the
reset; `low` extends that pace at most as far ahead as it was observed and never exceeds `proj`.
`gap = max(0, low_winner - high_other)`, and `premium = maxPremium ^ clamp(gap / fullGap, 0, 1)` with
`thresholds.balance` (`maxPremium` `3`, `fullGap` `50` percentage points). Example: with Claude heading for 60% and Codex
for 30%, a Codex model's price may be `3 ^ 0.6 = 1.9` times as high and still win. Each pool is measured in percent of its
own plan, so a small plan catches up after a few jobs and the premium fades.

Limits, all against the usual winner: the job never moves within one pool, to a model whose plain job cost (cost x effort,
before any discount) is more than `maxCostRatio` (`2`) times as high, or whose `P` is more than `maxPGap` (`0.1`) lower.
The idle discount covers part of the same gap, so the larger of the two counts, not both. Critical work is left out. So
are pools without live numbers: counters see only jobs Quota Boss sent, so today this evens out Claude and Codex (on a
Codex host only while Claude's numbers are under 30 minutes old; after that Claude is a counter there). A window past its
reset is empty (`0`) for the pool that would take the job; old numbers of the pool that would give it up are ignored. The
gate still applies: small jobs stay with the boss, because handing them over saves nothing; so do nearly all sized jobs of
a Codex boss, whose handovers cost more; and a handover within the boss's own plan has to pay without the premium.
`maxPremium` `1` turns it off; `route --explain` shows `balance x<premium>` on jobs that moved.

On a Claude Code host, Claude gets an extra configurable `bossFactor` (currently `1.5`) for delegated (non-self) work
because the boss context is the scarcest resource. Caps never exclude the boss's own self work.

A worker from the boss's own pool (Codex subagents under a Codex boss, Claude workers under a Claude boss) is only
eligible when its job cost (model cost x effort cost x fresh CLI charge) is at most `samePoolRatio` (default `0.5`,
clamped to 0..1) of the boss's own job cost; otherwise it loses with `lost: same pool, costs more than 0.5 of the boss`
and another pool can still win. Handover, rereading and review land on the same quota, so a worker that is only a bit cheaper
costs more in total (Codex boss benchmark, 2026-11-10). The rule applies only when the boss itself is usable and
reaches `minP`; other pools are never affected.

### Delegation gate

After the same-pool guardrail, a usable boss reaching `minP` compares delegation with doing the job itself.
The table assumes a medium job (`thresholds.gate.defaultSize`); `route --size small|large` re-checks a job of another size.
With size units `s = { small: 0.3, medium: 1, large: 3 }`, let `B = own.jobCost * own.price`:

```text
selfCost = s * B * (1 + (1 - own.P))
rework = (1 - worker.P) * s * B
workerCost = (s + reread) * worker.jobCost * worker.price
bossSide = (handover.fixed + handover.perSize * s) * B + rework + relay
```

For the same pool, add `workerCost` to `bossSide`; `total = bossSide` must be at most `margin * selfCost`.
For another pool, `total = bossSide + workerCost`: require `bossSide <= margin * selfCost` and
`total <= maxTotalRatio * selfCost`. Relay is the existing relay charge, counted once, or zero for direct workers.
Defaults are `margin = 0.8`, `maxTotalRatio = 1.3`, and `reread = 0.3` medium worker jobs.
Handover `(fixed, perSize)` in medium boss jobs is Claude Code `(0.2, 0.35)`, Codex `(1.5, 0.4)`, generic `(0.5, 0.35)`. Claude Code uses a fixed cost of `0.5` for normal-tier implementation.

Time must also pass: `extraSeconds = handoverSeconds + s * workerSeconds - s * ownSeconds`.
Missing worker latency uses `workSeconds` (default: the boss speed, so an unmeasured worker is assumed as fast as the boss); the boss's own time per medium job is `bossSeconds` (Claude Code `50`, measured with an Opus boss on the large bench task; Codex and generic `150`); handover seconds are Claude Code `50`, Codex `90`, generic `60`.
The default extra time limits for small, medium and large jobs are 30, 90 and 300 seconds.
While the boss pool is saving quota they are 60, 180 and 600 seconds. Cost failures take precedence over time failures.
Idle quota of another pool relaxes the gate: with `relief = clamp((idle_worker - idle_boss) / idleDiscount, 0, 1)`,
the margin moves from `margin` toward `gate.idleMargin` (default `0.95`) by `relief`, and the time limit moves toward the
saving-mode limit by `min(1, 2 * relief)`. Relief is `0` when the worker's `P` is more than `gate.idleMaxPGap`
(default `0.02`) below the boss's, so idle quota never buys a weaker result. A boss pool just as idle gives no relief, since then both pools are free.
`route --explain` shows `idle=<relief>`.
All defaults are overridable in `thresholds.gate` (`size` holds the size units). `route --explain` prints the costs and extra time.
See [BENCHMARKS.md](BENCHMARKS.md) for the handover measurements.

The boss's own effort is charged in `jobCost`, while self rows keep effort hidden in the compact table.
Unknown effort counts as medium (factor `1`); `max` costs the same as `xhigh`.
`QUOTA_BOSS_BOSS_EFFORT` overrides detection. Codex reads the newest interactive session's last turn context for this project,
then the top-level `model_reasoning_effort` in `config.toml`. Claude Code reads `CLAUDE_CODE_EFFORT_LEVEL`,
then `modelSettings[bossModel].effortLevel` or top-level `effortLevel` in its config directory's `settings.json`.
Only low, medium, high, xhigh and max are accepted; detected values are lowercased.

On a Claude Code host, every route through a CLI relay (`codex-worker`, `gpt-advisor`, `cli-worker:*`) also pays `relayCost[tier]` (`0.03`, `0.06`, `0.25` for critical, normal, trivial) times the delegated Claude price, because the relay itself runs on Haiku. A relay costs about the same on every run, so it weighs most on small jobs.

On a Codex host, a `claude-worker` job starts a fresh Claude session and re-reads its whole startup context, so its cost is multiplied by `1 + freshCliCost[tier]` (`0.1`, `0.25`, `0.6` for critical, normal, trivial). Native Codex subagents pay neither charge.

## 4. Objective

`utility = P^alpha / (max(cost, 0.2) * effortCost * price * freshCli + relay)`
`relay` is the charge described above, and `0` for direct routes. `freshCli` is `1` except on `claude-worker` routes. `effortCost` is `1` for models that declare no `efforts`.
See [MODELS.md](MODELS.md) for where cost, scores and effort factors come from.

Pools other than `claude` and `codex` use estimated scores: until the passes that open normal work (`probationPasses`, default 3; `freeProbationPasses`, default 1, for free and local routes) across any category or tier, multiply utility by `thinEvidenceFactor` (default 0.75, clamped 0.1..1). Only passes count; `route --explain` marks these candidates with `thin evidence`.

Zero-cost free/local models keep conservative priors and the same probability floors. Training-data providers require global or project consent even for fallback, manual options and escalation.
On Claude Code and Codex, critical architecture rows can also carry a `consensus` option with an eligible Codex model and high effort. This requires the Codex CLI. The consensus agent hides the boss’s draft until an independent read-only answer returns.

`alpha` controls how much quality matters vs quota:

| tier | quality | balanced | frugal |
|---|---|---|---|
| critical | 8 | 6 | 4 |
| normal | 3 | 2 | 1.5 |
| trivial | 1.5 | 1 | 0.7 |

Hard floor: candidates with `P < minP[tier]` (critical 0.75, normal 0.55, trivial 0.4) are dropped unless no
candidate remains (then best P wins and the row is flagged `[below threshold]`).
Within 2% of the best utility, the last model to pass this category and tier wins if it needs no probe.
Next prefer models that need no probe, then higher P, then the previous pool.

### Free first and trial jobs

Free routes are free or local providers at cost 0 (`freeFirst` in `config/thresholds.json`). Critical work never changes, and
neither does a job the boss does itself.

- **Free first.** A free route takes a job from a paid worker when its `P` is at least the paid worker's `P` minus
  `margin` (0.02), or `tightMargin` (0.05) while that worker's pool is tight. Normal work needs a free route with
  `freeProbationPasses` (1) verified passes.
- **Free trial.** A free route can only prove itself with work. On trivial work a free route with fewer than `probationPasses` jobs in that category takes
  the job when its `P` is within `trialMargin` (0.15) of the route that would win otherwise, unless that route is a free route
  with verified passes. Per category a route gets at most `probationPasses` trial jobs and none after a logged fail there.
  The least tried goes first, so free routes take turns. A failed trial costs one step: the route that would have won is
  next on the ladder, and for an hour after a free route fails in a category no new trial starts there, so the retry
  goes to that route. Trial counts and fails are kept in `state.json` apart from the rolling history, so they never expire;
  a new model id starts over. Tables mark a trial row `[trial: run route first]`, so a table from the session start is never used for it.
  A `trialMargin` of 0 turns trials off.
- **Paid plan trial.** A plan the user already pays for (provider kind `subscription`, not Claude or Codex) gets the same
  trivial trials until it has `probationPasses` verified passes, or it would never earn its first pass while Codex or a
  Claude worker wins every job and its quota would expire unused. No trial while that plan's pool price is above
  `tightPrice`, none for a pay-per-token API (kind `api`), and on an equal count a free route goes first.
  For an hour after an untested paid plan fails a trial in a category, the retry goes to the route that would have won,
  as after a free trial; this hold reads only facts the fail cannot change, so it errs toward that route. A fail counts
  as a trial fail only when it is trivial work and the first trivial result within a day after `route` showed that trial (`offered` and
  `trialFailed` in the ledger in state.json), so a plan the boss used off the table holds back no free trial. A proven plan,
  the would-be winner itself, or a plan kept out by settings, setup or its terms holds back nothing. On Claude Code a
  CLI trial runs through the Haiku relay, so a failed trial costs that relay plus the fallback job, as a free trial does;
  a passed one replaces a Claude worker job with the cheaper relay. `paidTrials: false` turns these off.

## 5. Effort and escalation ladder

Only the model the boss actually runs on is `self`. Every other model is a worker, so an overqualified boss hands work down:
a Codex boss through `codex-subagent` (a native subagent with its own model and effort), a Claude boss through `sonnet-worker` or `haiku-worker`, and a boss on a weaker Claude model up through `opus-worker`.
The boss model comes from the status line on Claude Code, and from the newest interactive session log of the project or `config.toml` on Codex. For headless Codex runs, a valid `QUOTA_BOSS_BOSS_MODEL` overrides detection. When neither says, the router assumes the cheapest model within 0.5 of the pool's best boss score. A reported boss from another pool owns no row. A reported boss that the registry does not know is mapped to the newest registered model of the same pool and family (for example `gpt-99-sol` to the newest Sol), or to the default boss pick when no family matches, and `route`, the session table and `doctor` print a note. Its cost and quality are then those of the substitute. On Claude Code the status line remembers the boss model per project, so a session on another model elsewhere does not change this project's table.

Effort applies to every worker whose model declares `efforts`, from the margin `m = score - d`: `m >= 2` -> low, `m >= 0.5` -> medium, else high;
critical never below `high`. A model's `minEffort` and category `thresholds.minEffort` are floors (architecture defaults to `medium`; `minEffort.architecture: "low"` removes that category floor), and the result stays within its declared levels. `self` rows carry no effort, because the boss's effort is a session setting. A CLI provider gets a level only when its template has an `{effort}` placeholder.
Retained outcomes at the exact model, category, tier and effort raise the chosen level while there are at least two failures and more failures than passes, stopping at the highest routable level. The router never tries cheaper levels automatically. In the posterior, a failure below the candidate effort or a pass above it has half weight; missing or unknown effort keeps full weight.

Each route row returns a **ladder** of up to 3 steps:
1. primary model @ effort
2. same model at the next effort level, if available and outside a trial
3. the highest-utility alternative within `0.05` of the winner’s `P` or better, preferring another pool. If none qualify, use probability instead of utility. Trials go straight to the displaced route.

The boss escalates one step on a verified failure and logs the outcome:
`quota-boss feedback <model> <category> <tier> pass|fail|unavailable|limited [--kind <kind>] [--effort <level>] [--until <ISO time>]`. For fail outcomes, kind is quota, outage, structural, timeout, context, check-fail (the default) or not-run. Only check-fail lowers quality. not-run means the job never reached the model, for example because the relay's runner command was denied; it changes nothing about the model and only stays in the log; structural and context still end a failed trial, while quota, outage, and timeout pause the model briefly. Flags can appear in either order. Pass the level the worker ran at when known. The model can be an id or a label from the table, such as `Opus 5.6`.
When a test run decides the result, `verify --log <model> <category> <tier> [--effort <level>] -- <command>` logs pass or fail in the same call.
`unavailable` (missing key or model) skips the model for 24 hours. Neither it nor a pause counts as a failure.

**Cooldowns.** A quota, outage or timeout failure (or `limited`) pauses the model. The pause starts at 15 minutes for quota
and timeouts and 5 minutes for outages, doubles with each new quota or outage failure after a pause ends (timeouts do not double) and stops growing at 6 hours
(`thresholds.cooldownMinutes.<kind>`, `thresholds.cooldownMaxMinutes`). When the provider names its reset time, the pause
lasts until then instead: OpenRouter's free daily limit (`free-models-per-day`) resets at 00:00 UTC, and `X-RateLimit-Reset`,
`Retry-After`, "try again in 2h 5m" and "resets at <ISO time>" are read too. `cli-run` records them itself; for Codex, pass
the time with `--until`. A quota failure whose reset is at least an hour away is an account limit, so it pauses every model of that
pool except the boss's own work, until the reset or until another model of the pool passes. A run that never got a
slot records nothing. After a pause the model is half-open: one run probes it while other routes wait, a pass ends the pause
and another failure starts a longer one.

## 6. Output

Run `quota-boss route` for the current table. It follows the data. A ladder looks like `A>A+>B`.
A plus means more effort. A `[large:…]` hint shows a different choice for a large job.
Use `quota-boss route --host codex` to check another host without changing settings.

`quota-boss route --explain [category] [tier]` prints each candidate with P, price, utility and the reason it
won or lost. For example, run `quota-boss route --explain implementation normal`.

## 7. Latency

The router needs three successful runs in the last 30 days for a model and tier. It uses just the matching category
when that has three runs. Workers log size with `--size small|medium|large`. Times are divided by the size units
before taking the median. A large job counts as a third of its time. Missing size counts as medium. A model
only losesA model
only loses utility once its median passes the tolerance for that difficulty: 120s for trivial, 600s for normal,
and 1800s for critical. The default latency penalty is zero for critical work. The delegation time limit still applies. These values are assumptions and can be overridden with
`thresholds.latency`. Latency appears only in `savings --details` and `route --explain` output, never in the status line.

## Savings report

`quota-boss savings [--days N] [--project] [--details]` reads local Claude main/subagent transcripts, Codex rollouts, usage counters and successful timing records. The default is 30 days across every project of the account; `--project` narrows it to the registered project root (otherwise cwd). Claude transcripts, Codex rollouts and the journals each have their own scan budget, so a long Claude history cannot hide Codex work. It prints aggregates only and never writes or calls a provider. The default view leads with the pool the boss draws from (for a Claude boss: "about X% less Claude usage than doing everything with <boss model>", and the work per limit that gives), then each other pool and the all-pools total, the boss and worker shares and the top five worker models. The header names the real start ("since <date>") when the data begins inside the window; `--details` adds per pool, per worker agent, Codex window, other provider and time per job tables, plus Claude boss sessions that kept large work (5+ files written whole or 200+ changed lines) without a worker and whether `route` was checked.

Cost units are weighted tokens per million times the exact model registry cost, with unknown models priced at 1 and listed. `thresholds.savings` overrides the default Claude weights (input 1, cache creation 1.25, cache read 0.1, output 5) and Codex weights (uncached input 1, cached input 0.1, output 8). Codex reasoning is already included in output. The boss comparison reprices worker weighted tokens using the model with the most boss units; the estimated total includes the existing boss work. This assumes the same token count, not equivalent work or a bill.

Claude messages are deduplicated by message id within each file, keeping the last usage and timestamp. Codex uses the final cumulative token count and latest model, including the whole session when its final count falls in the window; it cannot apportion sessions crossing the cutoff or model changes. Job duration spans the first and last timestamps (including idle time); multi-model Claude jobs appear once under each model. Quota deltas are omitted per window when reset times change or counters are missing. Runs that overlap in time within one window, such as a Codex auto-review inside a worker run or parallel workers, are merged and counted once; other Codex use on the account at the same time is still included.

Counters and timing journals have no project identity, so those sections are global even with `--project`. Missing logs, duplicate exports and retained history can make totals incomplete.

## Tuning

- `~/.claude/quota-boss/config/models.json`: quality scores and cost per model.
- `~/.claude/quota-boss/config/thresholds.json`: mode thresholds, difficulty, alpha, floors.
- Log outcomes to make routing learn: `quota-boss feedback gpt-6.2-sol implementation normal pass`
  (the boss does this automatically after verifying worker results).
