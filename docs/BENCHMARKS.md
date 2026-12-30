# Benchmarks

These measurements compare boss mode costs, usage, time and results with working without it.
The harness is in [bench/](../bench/README.md). Model names and settings describe the runs at the time.
Claude Code 2.1.358 or later uses Opus 5.6 and Sonnet 5.6 for the `opus` and `sonnet` aliases.
The runner estimates Codex costs with GPT-6.1 Sol rates for unlisted models, including GPT-6.2 Sol.

## Does boss mode cost more than working without it?

Measured from real session transcripts (numeric usage fields only).

| Finding | Evidence | Consequence |
|---|---|---|
| The boss thread is the cost | About 99% of weighted Claude usage. Relay agents that only launch a CLI are about 1%. | Cheaper relays save little. Fewer boss turns in a large context save a lot. |
| The boss did nearly all the work itself | Over 3 days, 21 of about 1,270 tool calls went to agents (10 cli-worker, 4 codex-worker, 4 researcher, 2 gpt-advisor, 1 consensus). None went to Haiku or Sonnet as a working model. 397 Edit and 69 Write calls ran on Opus. | The 99% above is partly a result of this. |
| Context size drives it | Cache reads are 40-77% of cost, cache writes 7-34%, output 16-48%. Average context per turn is 80k-210k tokens, the maximum 382k. A fresh session starts near 45k. | Warn earlier and avoid extra turns. |
| Small delegations are risky | A delegation adds about three boss turns, each more expensive in a large context. A 13-line file sent to a free provider cost 14.4k Haiku tokens and 38 s, failed with HTTP 422, and the boss wrote it anyway. In a small fresh context the benchmark below shows no Claude loss, but 4x the time. | This led to a delegation gate and the size rule in templates/RULES.md. |

Using Codex or free quota instead of Claude is the purpose of the tool, so those pools are expected to go up. The goal is
that they are only spent on work that replaces more expensive work, and that Claude usage goes down without worse results.
No guarantee is possible, because the host does not report the cost of a single request. The benchmark below is the check.

### Benchmark

Headless `claude -p --model opus` on a fresh fixture, boss on versus off, with hidden acceptance tests.

| Run | Task | USD (Claude) | Turns | Seconds | Hidden tests | Codex uncached tokens |
|---|---|---|---|---|---|---|
| boss off | small (one function and tests) | 0.29 | 8 | 16 | 5/5 | 0 |
| boss on | small | 0.26 | 8 | 68 | 5/5 | 6,935 |
| boss off | medium (three modules and tests) | 0.64 | 16 | 136 | 18/18 | 0 |
| boss on | medium | 0.42 | 15 | 194 | 18/18 | 14,118 |

One sample per row, on a tiny fixture in a fresh session, so context stayed small. It shows direction only and cannot prove
that boss mode never costs more, least of all in long sessions with a large context. Boss on used less Claude usage in both
tasks (about 10% and 34%), at the price of Codex tokens and more time (52 s and 58 s longer). Hidden tests passed equally, but
the boss-off run wrote a more thorough test suite for the medium task (39 tests against 12), so "equal quality" holds only for
the hidden checks. Each run also had one to four denied commands from the harness permissions.

### Benchmark with Codex as the boss

Headless `codex exec -m gpt-6.1-sol` at medium effort, `-s workspace-write`, same fixtures and hidden tests, 2026-11-10, codex-cli 0.167.0.
USD is an estimate from token counts of every session in the run folder at list prices. `codex-auto-review` sessions are priced as GPT-6.1 Sol because their price is unknown.

| Run | Task | USD (estimate) | Seconds | Hidden tests | Own tests | Sessions |
|---|---|---|---|---|---|---|
| boss off | small | 0.107 | 85 | 5/5 | 7 | boss only |
| boss on | small | 0.074 | 82 | 5/5 | 7 | boss only, no delegation |
| boss on, boss model known | small | 0.093 | 86 | 5/5 | 7 | boss only, no delegation |
| boss off | medium | 0.140 | 99 | 18/18 | 9 | boss only |
| boss on | medium | 0.325 | 143 | 18/18 | 9 | boss, GPT-6.1 Sol low worker, GPT-6 Luna review |
| boss on, boss model known | medium | 0.379 | 213 | 18/18 | 11 | boss, GPT-6.1 Sol medium review; `route` never returned a table |
| boss on, `route` fixed (2 runs) | medium | 0.50, 0.52 | 234, 196 | 18/18 | 7, 10 | boss, GPT-6.1 Sol low worker, one GPT-6 Luna review; auto-review 0.13 to 0.16 |
| boss off, same conditions | medium | 0.113 | 127 | 18/18 | 12 | boss only |
| boss on, rerun 2026-11-11 | medium | 0.207 | 191 | 18/18 | 9 | boss only; pwsh launch refused, so it wrote files and ran tests through `node_repl` (15 tool calls) |
| boss off, rerun 2026-11-11 | medium | 0.100 | 90 | 18/18 | 9 | boss only; pwsh refused once, then `cmd.exe` (7 tool calls) |
| boss on, shell fallback rule | medium | 0.120 | 110 | 18/18 | 9 | boss only, `route` read through `cmd.exe`, no review agent |

Breakdown of one boss-on run: boss 0.21 (off: 0.07), worker 0.12, auto-review of all agents 0.17 (off: 0.04). The overhead of handing over (waiting turns in the boss context, the worker reading the project again, a review, approvals for every agent) costs more than the work. Shell launches were refused in boss on and boss off alike, so that does not explain the gap.

Small was even within noise. In this earlier benchmark, medium cost about 2.3 to 2.7 times boss off with no gain on the hidden tests. The last rerun fell within the boss-off range.
No Claude usage in any run. The six runs moved the Codex 5h window by about 5 points for the first four.

What the logs show:

- The first boss did not know its own model: `codex exec` sessions are ignored and `config.toml` named another one, so no row said `self` and GPT-6.1 Sol handed work to GPT-6.1 Sol at low. `QUOTA_BOSS_BOSS_MODEL` now covers headless runs.
- In the second medium run `route` could not write its lock file outside the workspace under the Codex sandbox, and launching `pwsh` from WindowsApps was refused (`CreateProcessAsUserW failed: 5`). The boss spent about ten steps working around that, including reading the quota-boss source, and got no table.
- Rerun on 2026-11-11: `route` itself now runs in the sandbox (checked with `codex sandbox`, no write outside the workspace). The remaining failure was the shell: Codex on Windows starts commands with `pwsh` from WindowsApps, which the restricted token cannot launch (`CreateProcessAsUserW failed: 5`). Boss off switched to `cmd.exe`; boss on read "If route cannot run" as a stop and worked around every launch. The Codex rules now say to retry once with another shell, on Windows `cmd.exe`. With that, boss on costs 0.120 against 0.100 to 0.140 for the three boss-off runs: within the boss-off spread, about 20% above the same-day run.
- The boss context is the cost: 570k to 580k input tokens against 235k without the boss.

### Benchmark with mixed tasks

2026-11-10. Task `mixed`: the medium task plus four chores (a rename, JSDoc,
two `package.json` fields, a README usage section), 22 hidden checks. Claude: `claude -p` at default effort. Codex:
`codex exec -m gpt-6.1-sol` at medium. Claude USD from the `claude -p` result, Codex USD estimated from tokens at list prices.

| Run | Claude USD | Codex USD | Seconds | Hidden | Own tests | What the boss did |
|---|---|---|---|---|---|---|
| Opus, boss off | 0.33 | 0 | 50 | 22/22 | 14 | everything |
| Opus, boss on, old rules | 0.91 | 0.08 | 159 | 22/22 | 10 | chores itself, tracker to Codex in the background, then the same job to Sonnet as well |
| Opus, boss on, fixed rules | 0.34 | 0 | 59 | 22/22 | 14 | everything |
| Sonnet, boss off | 0.18 | 0 | 41 | 22/22 | 7 | everything |
| Sonnet, boss on | 0.21 | 0 | 46 | 22/22 | 11 | everything |
| GPT-6.1 Sol, boss off | 0 | 0.13 | 123 | 22/22 | 13 | everything |
| GPT-6.1 Sol, boss on, old rules (2 runs) | 0 | 0.52, 0.52 | 190, 220 | 22/22 | 15, 15 | no table, whole task to a GPT-6.1 Sol medium subagent, Terra review |
| GPT-6.1 Sol, boss on, fixed rules | 0 | 0.14 | 136 | 22/22 | 13 | table read, everything itself |

One sample per row. What went wrong with the old rules, and the fix:

- **Two workers on one job.** `codex-worker` started `codex-run.js` in the background, as its instructions said, and its wait loop
  was refused, so it reported `FAILED` while Codex kept writing. The boss sent the same job to Sonnet, and both wrote the same
  files: 31 turns and 2.8 times boss off. Fix: `codex-worker` ran Codex in the foreground and reported
  `ADVICE NEEDED` instead of `FAILED` when a run may still be going. The rules said to stop the first run before handing
  the job to another worker.
- **No table, a guessed worker.** The Codex sandbox refused every process launch (`spawnSync node EPERM`, pwsh from WindowsApps),
  so `route` never ran, and the boss handed the whole task to its own model at the same effort: 4.1 times boss off. The
  sandbox refused launches in two runs and allowed them in the third. Fix: the Codex rules say that without a table the boss
  works itself, and never spawns a subagent on its own model at the same or a higher effort.
- **The boss logged a false `fail`** for GPT-6.1 Sol into the owner's outcome log, and `feedback sonnet` was refused without a
  hint. The runner now tags benchmark feedback so the router ignores it.

With the fixed rules boss on costs 3% (Opus) and 8% (GPT-6.1 Sol) more than boss off on this task, with the same hidden
results. On a task this small both bosses keep the work, which is what the gate intends: a medium job in a 30k context gains
little from handing over. The chores did not change that. Gains from delegation need longer sessions with a larger context,
which this benchmark does not cover.

Sonnet as the boss: Sonnet boss on cost 0.21 against 0.33 for Opus boss off (36% less) with the same hidden results, but wrote
fewer of its own tests (7 to 11 against 14). One small task cannot carry the decision.

### Benchmark with a large task (2026-11-16)

Task `large`: an inventory tool in five modules (CSV parser, inventory with CSV import, pricing, report, CLI) plus four
chores, 32 hidden checks. Claude Code host, Opus 5.5 boss at default effort, profile balanced, quota to spare.
USD are list-price estimates per run (`claude -p` result and Codex session tokens).

| Arm | Runs | Hidden | Time (s) | Claude USD | Codex USD | Own tests |
|---|---|---|---|---|---|---|
| off | 3 | 32/32 each | 143, 172, 135 (mean 150) | 0.56, 0.78, 0.66 (mean 0.67) | 0 | 23-25 |
| on, delegated the whole build to one GPT-6-Sol worker | 2 | 32/32 each | 263, 313 (mean 288) | 0.49, 0.56 (mean 0.52) | 0.18, 0.20 | 13-15 |
| on, the boss kept it | 1 | 32/32 | 146 | 0.73 | 0 | 29 |

Delegating used about 22% less Claude at the same hidden result, but took about twice as long: the worker alone needed
about 185 s, while Opus built everything in about 150 s. The cause was the delegation gate: it priced the boss at 150 s
per medium job (450 s for this large job), about three times the measured speed. The fix added `bossSeconds`
(Claude Code 50 s per medium job), and assumed a worker without timing data was as fast as the boss. A second opinion from GPT-6.1 Sol agreed and advised against splitting
work into parallel workers as a blanket rule until it is measured. Three runs per arm show direction only.

### Codex as the boss, rerun with all task sizes (2026-11-16)

Codex CLI host, GPT-6.1 Sol at medium effort, with the same fixtures and hidden checks as above. Boss on used the delegation gate from d4de92d. The Claude pool was above 60%, so routing ran in Claude saving mode.
USD are list-price equivalents from Codex session logs, including Codex's own auto-review sessions.

| Task | Arm | Runs | Hidden | Time (s), mean (runs) | USD, mean (runs) |
|---|---|---|---|---|---|
| small | off | 2 | 5/5 both | 65 (53, 77) | 0.078 (0.086, 0.070) |
| small | on | 2 | 5/5 both | 44 (34, 53) | 0.046 (0.054, 0.038) |
| medium | off | 2 | 18/18 both | 132 (139, 124) | 0.136 (0.135, 0.137) |
| medium | on | 2 | 18/18 both | 110 (97, 122) | 0.127 (0.108, 0.147) |
| large | off | 3 | 32/32 all | 209 (205, 186, 236) | 0.198 (0.225, 0.171, 0.200) |
| large | on | 3 | 32/32 all | 219 (193, 210, 254) | 0.195 (0.207, 0.180, 0.197) |

In every boss-on run the boss kept the work itself: one GPT-6.1 Sol session and no worker. That is what the gate should
do at this size. Every boss-off run and the boss-on medium and large runs also started a short `codex-auto-review`
session, Codex's own approval reviewer from the user's config. These cost $0.015 to $0.029 per run. Boss-on small runs
had none. The boss rules may explain this: they tell Codex to retry a refused command launch with another shell, so it
asks for fewer approvals. This was seen on one Windows machine and is not a general claim.

Boss on cost slightly less on all three sizes and finished sooner on small and medium. Large took 10 s longer on average,
within the spread of the runs. All hidden results were the same. Two or three runs per arm are a small sample: read the
cost differences as no extra cost, not as a measured saving. The earlier Codex-boss benchmark cost 2.3 to 2.7 times
boss off before the fixes and about 1.2 times after.

### Claude Code: tiny rules and saving mode (2026-11-16)

Claude Code host, Opus 5.5 boss at default effort, profile balanced, same fixtures and hidden checks as above (small,
medium, large). Boss on used `--rules full` (rules, routing table and notes at session start) or `--rules tiny` (a
six-line start; the full rules and a fresh table load on demand). `--claude-mode normal` simulates Claude 5h use of 10%
and `--claude-mode save` 75% (`QUOTA_BOSS_CLAUDE_5H`, commit 7f83d72), so routing prices Claude as it would at that use.
While Claude is saving, tiny starts with the full rules (557cd4b), so the saving runs below are tiny projects that
started with full rules. USD are list-price estimates per run.

Quota to spare:

| Task | Arm | Runs | Hidden | Time (s), mean (runs) | Claude USD, mean (runs) |
|---|---|---|---|---|---|
| small | off | 2 | 5/5 both | 32 (39, 25) | 0.184 (0.183, 0.185) |
| small | on, full | 5 | 5/5 all | 27 (37, 26, 21, 25, 25) | 0.217 (0.241, 0.213, 0.196, 0.217, 0.219) |
| small | on, tiny | 5 | 5/5 all | 24 (30, 31, 19, 21, 21) | 0.181 (0.181, 0.209, 0.171, 0.164, 0.181) |
| medium | off | 2 | 18/18 both | 50 (55, 45) | 0.276 (0.273, 0.278) |
| medium | on, full | 5 | 18/18 all | 52 (55, 47, 54, 53, 52) | 0.320 (0.315, 0.312, 0.338, 0.330, 0.306) |
| medium | on, tiny | 5 | 18/18 all | 46 (46, 50, 47, 43, 45) | 0.284 (0.284, 0.285, 0.290, 0.275, 0.284) |
| large | off | 2 | 32/32 both | 151 (153, 149) | 0.722 (0.734, 0.710) |
| large | on, tiny | 2 | 32/32 both | 155 (137, 172) | 0.738 (0.673, 0.802) |

In every boss-on run with quota to spare the boss kept the work, with no Codex use, as the gate should.

Claude saving:

| Task | Arm | Runs | Hidden | Time (s), mean (runs) | Claude USD, mean (runs) | Codex USD, mean (runs) |
|---|---|---|---|---|---|---|
| medium | off | 2 | 18/18 both | 50 (55, 45) | 0.276 (0.273, 0.278) | 0 |
| medium | on, saving | 2 | 18/18 both | 203 (222, 184) | 0.276 (0.277, 0.275) | 0.153 (0.151, 0.154) |
| large | off | 2 | 32/32 both | 151 (153, 149) | 0.722 (0.734, 0.710) | 0 |
| large | on, saving | 3 | 32/32 all | 304 (341, 272, 298) | 0.476 (0.326, 0.461, 0.642) | 0.188 (0.246, 0.138, 0.179) |

Tiny and full had the same hidden results. Tiny cost about the same as boss off (small 2% less, medium 3% more, large
2% more) and was faster on small and medium; large took 4 s more on average. Full rules cost 16-18% more than boss off
on small and medium. The difference is the startup text.

In every large saving run the boss handed the build to one Codex worker (GPT-6.1 Sol or GPT-6 Sol). Mean Claude use fell
by about a third (0.476 against 0.722) at the same hidden result. Codex added about 0.19 and the run took about twice
as long. Claude use varied from 0.326 to 0.642: the boss sometimes fixed worker bugs itself.

The medium saving handover saved no Claude (0.276 against 0.276), added Codex cost and took about four times as long.
The gate had priced the boss side of a Claude Code handover too low.

Earlier `--claude-mode save` runs only renamed the mode while routing still priced Claude at the real low use, so the
boss never handed work down; they are left out. Runs between 03:41 and 03:49 UTC ran two at a time, so their times are
less clean; cost and hidden results are not affected. In one medium saving run the boss gave the Codex wrapper agent
Sonnet instead of its Haiku default (+$0.04); the rules now say to leave the Agent model unset for CLI wrapper workers
(1c61475). Two to five runs per arm show direction only.

### Claude Code: reading guidance and the saved-output guard (2026-11-17)

Same host and boss as above, tiny rules, quota to spare except for the large task (`--claude-mode save`). New in these
runs: the start text asks for parallel independent reads but warns that dumping whole folders costs more than an extra
turn; a Haiku `Explore` agent replaces the built-in search agent; and a PreToolUse guard turns a read of 40 KB or more
of a saved tool output (Claude Code persists large command output to a file, which the model then often reads whole)
into a hint to Grep it or read a smaller range. The research fixture asks eight questions over an 80 KB manual; readheavy
is a code change that needs many files read.

| Task | Arm | Runs | Hidden | Time (s), mean (runs) | Claude USD, mean (runs) |
|---|---|---|---|---|---|
| research | off | 3 | 9/9 all | 26 (21, 28, 29) | 0.427 (0.458, 0.347, 0.476) |
| research | on | 4 | 9/9 all | 46 (43, 45, 45, 50) | 0.386 (0.396, 0.378, 0.395, 0.377) |
| readheavy | off | 2 | 15/15 both | 62 (58, 65) | 0.388 (0.379, 0.396) |
| readheavy | on | 3 | 15/15 all | 60 (55, 57, 67) | 0.380 (0.357, 0.354, 0.430) |
| large | on, saving | 1 | 32/32 | 283 | 0.541 (+0.128 Codex) |

On research every run dumped the whole manual with one shell command; boss off then read the saved 83 KB output whole.
With boss on the guard denied that read in three runs (the fourth run did not try it) and the boss read the sections it
needed instead: 10% less Claude and a narrower spread at the same answers, but about 20 s longer, because targeted
reading takes more turns. The saving grows with the length of the session after the dump, since every later turn
re-reads it; this fixture ends right after. Readheavy cost and time match boss off. The large saving run is within the
earlier range (0.326 to 0.642 Claude, 272 to 341 s); its extra time against the previous round was in the Codex worker,
not in the boss. A second large run finished its work in 268 s but scheduled a wakeup, which kept the `-p` process
alive until the timeout; bench runs now disallow `ScheduleWakeup`. The bench did not call `Explore`. Two to four runs
per arm show direction only.

With the same start text, small and medium (boss on, tiny, quota to spare, 3 runs each) stayed at the earlier tiny
level: small 5/5 in all runs, 22 s (21, 22, 24), 0.181 and 0.185 in two runs; the first run cost 0.275 because it
started on a cold prompt cache (28k cache-write tokens against 16k) with the same five boss calls. Medium 18/18 in all
runs, 47 s (45, 47, 48), 0.281 (0.277, 0.280, 0.286), against 0.284 and 46 s before.

### Claude Code: the split setting (2026-11-17)

Same host and boss, tiny rules, `--claude-mode save`. The split setting let the boss split a large job between two workers. The xlarge task is the large task plus an orders module and two CLI commands (44 hidden
checks).

| Task | Arm | Runs | Hidden | Time (s) | Claude USD |
|---|---|---|---|---|---|
| large | off | 2 | 32/32 both | 162 (155, 169) | 0.742 (0.728, 0.755) |
| large | on, one worker | 1 | 32/32 | 225 | 0.520 (+0.102 Codex) |
| large | on, split allowed | 1 | 32/32 | 280 | 0.482 (+0.177 Codex) |
| xlarge | off | 1 | 44/44 | 181 | 0.849 |
| xlarge | on, one worker | 1 | 44/44 | 265 | 0.501 (+0.171 Codex) |
| xlarge | on, split allowed | 1 | 44/44 | 292 | 0.632 (+0.115 Codex) |

In both split runs the rule was in the session, but the boss judged the modules too dependent on each other and sent
one worker, as with split off. The gap in time reflects spread between runs. The bench stopped there.
The split setting was removed in 0.2.0.

### Claude Code: research by read volume (2026-11-17)

Same host and boss (Opus), tiny rules. The research task asks 8 questions over about 80 KB of local docs; hidden checks
verify the answers and that every cited file exists (not that the citation supports the claim). While Claude was saving, the rule asked the boss to delegate research over about 40 KB to `gpt-advisor` on Codex. Mean of 3 runs each, all 9/9.

| Run | Claude mode | Delegated | Claude USD | Codex USD | Seconds |
| --- | --- | --- | --- | --- | --- |
| research off | normal | 0/3 | 0.388 | 0 | 57 |
| rule in the short start text | normal | 0/3 | 0.378 | 0 | 44 |
| forced by the prompt | normal | 3/3 | 0.286 | 0.088 | 97 |
| research off | save | 0/3 | 0.374 | 0 | 39 |
| research on | save | 1/3 | 0.348 | 0.034 | 50 |

Delegated research uses about 25% less Claude at the same quality, but adds about 0.09 Codex and takes about twice as
long. Left to choose, the boss read the docs itself in 5 of 6 runs, even with quota to spare.

### Junie Lite (2026-11-19)

Junie CLI 26.11.2, Junie Lite (it ran Qwen/Qwen3.6-27B-FP8), `bench/run.js --host junie --arm off`, 3 runs per task, cost 0:

| Task | Hidden checks | Time per run |
| --- | --- | --- |
| small | 15/15 | about 20 s |
| medium | 54/54 | about 42 s |
| mixed | 66/66 | about 60 s |
| bugfix | 27/27 | about 22 s |
| refactor | 30/30 | about 23 s |
| docs | 21/21 | about 21 s |
| large | 94/96 | about 110 s |
| xlarge | 126/132 | about 95 s |

### Devin SWE-2 Flash (2026-11-25)

Devin CLI 3000.14, SWE-2 Flash Medium (the free model), `bench/run.js --host devin --arm off`, 3 runs per task, cost 0.
Devin cannot run shell commands in print mode, so it never ran its own tests:

| Task | Hidden checks | Time per run |
| --- | --- | --- |
| small | 15/15 | about 7 s |
| medium | 54/54 | about 24 s |
| mixed | 66/66 | about 28 s |
| bugfix | 27/27 | about 11 s |
| refactor | 30/30 | about 14 s |
| docs | 21/21 | about 15 s |
| large | 95/96 | 79 s and 108 s; once 1,463 s |
| xlarge | 130/132 | 553 s; 1,426 s; once stopped by the 30-minute bench limit (43/44 already written) |

Same quality as Junie Lite and faster on small jobs, but on the two biggest tasks the CLI sometimes kept running long
after it had written the work.

### Junie Lite and GPT-6.2 (2026-11-19)

`bench/effort.js` (scheduler task, 11 checks): Junie Lite 11/11 in 3 of 4 runs and 10/11 once, about 11 s.
GPT-6.2 Sol and GPT-6.2 Astra passed 11/11 at every level in 2 runs each. Output grew from about 900 tokens at low to
about 2,650 (Sol) and 2,150 (Astra) at xhigh without a better result; Astra stayed at about 900 tokens up to medium.

Codex host, `gpt-6.2-sol`, 2 runs per arm, all hidden checks passed in every run. USD is the Codex estimate:

| Task | off USD | on USD | off s | on s |
| --- | --- | --- | --- | --- |
| medium | 0.116, 0.101 | 0.111, 0.166 | 412, 97 | 101, 125 |
| bugfix | 0.065, 0.079 | 0.066, 0.068 | 45, 52 | 31, 40 |
| large | 0.200, 0.214 | 0.285, 0.276 | 251, 208 | 239, 266 |

On large, boss on cost about 36% more than boss off at the same quality (medium about 27% more, with a wide spread;
bugfix even). No run delegated. The extra cost came from the full rules in `AGENTS.md`: about 3,700 more prompt tokens in
every turn, and rule text that pushed the boss to extra steps (more output tokens). Part of the gap was provider cache misses.

With only the short boot lines in `AGENTS.md` (3 runs per task, all hidden checks passed, no run loaded the full rules
or delegated):

| Task | off USD | on USD (boot only) | on s |
| --- | --- | --- | --- |
| medium | 0.116, 0.101 | 0.107, 0.131, 0.103 | 131, 92, 90 |
| large | 0.200, 0.214 | 0.234, 0.233, 0.195 | 279, 229, 202 |

Boss on cost about 5% (medium) and 7% (large) more than boss off on average, within the run-to-run spread: one
large run was cheaper than both off runs. The first prompt is about 870 tokens longer than with boss off.

### Antigravity Gemini 4 Hydrogen (2026-11-28)

Antigravity CLI 1.5.18, Gemini 4 Hydrogen Medium, `bench/run.js --host agy --arm off`, 3 runs per task:

| Task | Hidden checks | Time per run |
| --- | --- | --- |
| small | 15/15 | about 26 s |
| medium | 54/54 | about 48 s |
| mixed | 66/66 | about 63 s |
| bugfix | 27/27 | about 24 s |
| refactor | 30/30 | about 26 s |
| docs | 21/21 | about 36 s |
| large | 96/96 | about 96 s |
| xlarge | 132/132 | about 101 s |

Every check passed, and the two biggest tasks were much faster than Devin SWE-2 Flash. The account's weekly
Antigravity quota ran out at the end of these 24 runs ("Individual quota reached", reset in 7 days), so the Gemini 3.8
Flash runs that followed measured nothing. `bench/run.js` now marks such runs `limited` and `bench/report.js` leaves
them out. Quota Boss reads the reset time from that error and sits the route out until then.

### Antigravity GPT-OSS 120B and Claude Sonnet 4.6 (2026-11-28)

Antigravity CLI 1.5.18, `bench/run.js --host agy --arm off`, 1 run per task, after the Gemini quota had run out:

| Task | GPT-OSS 120B Medium | Claude Sonnet 4.6 |
| --- | --- | --- |
| small | 5/5, 64 s | 5/5, 22 s |
| medium | 18/18, 78 s | 18/18, 62 s |
| mixed | 22/22, 184 s | 22/22, 139 s |
| bugfix | 9/9, 88 s | 9/9, 45 s |
| refactor | 10/10, 39 s | 10/10, 43 s |
| docs | 7/7, 16 s | 7/7, 31 s |
| large | 1/32, 7 s | 32/32, 176 s |
| xlarge | 2/44, 13 s | 43/44, 214 s (limit reached during the run) |

GPT-OSS handled the small and medium tasks but on `large` and `xlarge` only replied that the work was done, without
writing it. Sonnet passed everything it finished. Claude and GPT-OSS share one Antigravity "third-party" quota, separate
from Gemini's; it ran out after these 16 runs ("Third-party quota reached", reset in 7 days), so Claude Opus 4.6
Thinking measured nothing.

### Kiro Qwen3 Coder Next (2026-12-30)

Kiro CLI 3.14.0, Qwen3 Coder Next on the free plan, `bench/run.js --host kiro --arm off`, with the rules of `scripts/kiro.js`
(files in the working folder only, no shell, so it never ran its own tests):

| Task | Runs | Hidden checks | Time per run | Kiro credits |
| --- | --- | --- | --- | --- |
| small | 2 | 10/10 | 15 s, 12 s | 0.03, 0.03 |
| medium | 2 | 31/36 | 102 s, 64 s | 0.15, 0.17 |
| mixed | 2 | 43/44 | 46 s, 151 s | 0.10, 0.36 |
| bugfix | 2 | 18/18 | 25 s, 13 s | 0.07, 0.04 |
| refactor | 2 | 20/20 | 32 s, 33 s | 0.05, 0.07 |
| docs | 2 | 14/14 | 34 s, 20 s | 0.11, 0.07 |
| large | 2 | 55/64 | 184 s, 138 s | 0.44, 0.45 |
| xlarge | 1 | 34/44 | 267 s | 1.61 |

As good as Junie Lite and Devin SWE-2 Flash on the small tasks, weaker from medium up. The 15 runs used 3.7 of the 50 free
credits a month. No run touched anything outside its folder; tools it asked for and does not have were refused.
MiniMax M2.5, the next model on that plan, solved small and bugfix too but took about 0.35 credits for each, so it is not in the table.

Published results for Qwen3 Coder Next (checked 2026-12-30):

| Benchmark | Result | Source |
| --- | --- | --- |
| SWE-rebench, tasks of February 2026 | 54.4%, 24th of 34 | [SWE-rebench](https://swe-rebench.com/), independent |
| Terminal-Bench 2.1 | 38.2% | [Artificial Analysis](https://artificialanalysis.ai/models/qwen3-coder-next), independent |
| Terminal-Bench 4.1 | 0% | [Artificial Analysis](https://artificialanalysis.ai/models/qwen3-coder-next), independent |
| SWE-Bench Verified | 70.6% | [technical report](https://arxiv.org/abs/2603.00729), vendor |

### Claude Code with Junie Lite on (2026-11-19)

Claude host, Opus 5.5 boss, Junie Lite on and the routing table naming it for trivial implementation and mechanical work,
2 runs per arm. Every run passed all hidden checks. USD is the Claude estimate; no Codex usage.

| Task | off USD | on USD | off s | on s |
| --- | --- | --- | --- | --- |
| small | 0.190, 0.188 | 0.216, 0.200 | 21, 20 | 22, 19 |
| docs | 0.229, 0.212 | 0.228, 0.225 | 31, 27 | 26, 24 |
| mixed (first try) | 0.326, 0.311 | 0.551, 0.406 | 52, 48 | 72, 62 |
| mixed (after the fix) | same | 0.374, 0.359 | same | 58, 54 |

Junie Lite did no work. On mixed the boss tried it for the four chores, but the bench permissions denied the call:
the boss had put `cd <dir> &&` in front of the `cli-run.js` heredoc, and permission rules do not match a chained heredoc
(a plain `node ... <<'EOF'` call passes; checked with a one-line Haiku test). In an interactive session this shows a
permission prompt instead. Fix: the worker instructions now say to start the line with `node` and pass `--cwd`.
After the fix the boss did the chores itself on both runs, because each was one or two edits (the two-turn rule).
Small and docs were done by the boss for the same reason.

Boss on cost about 10% more on small, 3% more on docs and 15% more on mixed than boss off, from the longer rules
prompt, with no delegation to make up for it.

Large task, same day, Claude 5-hour limit about 60% used, two runs per arm (USD from the session logs):

| Arm | Run 1 Claude | Run 2 Claude | Run 2 Codex | Hidden tests |
|---|---|---|---|---|
| Boss off | 0.622 | 0.736 | 0 | 32/32 both |
| Boss on | 0.887 | 0.553 | 0.130 | 32/32 both |

In run 1 the boss did the whole task itself and paid for the longer rules. In run 2 it handed the code to Codex and
used 19% less Claude than the mean of boss off. With two runs per arm this is within noise: the earlier saving of about
a third (Claude limit 75% used) is not confirmed at 60%.

### Claude Code: large jobs, the short start and chores (2026-11-21 and 22)

Three runs per arm, mean Claude USD from the session logs, every hidden test passed in all runs.

| Task | Boss off | Boss on | Change | Codex per on run | Time on/off |
|---|---|---|---|---|---|
| Large (2026-11-21) | 0.773 | 0.496 | -36% | 0.147 | 1.65x |
| Small (2026-11-21) | 0.182 | 0.204 | +12% | 0 | 1.0x |
| Docs (2026-11-21) | 0.214 | 0.274 | +28% | 0 | 1.3x |
| Mixed (2026-11-21) | 0.459 | 0.334 | -27% | 0.059 | 1.45x |
| Small (2026-11-22, short start) | 0.185 | 0.195 | +5% | 0 | 0.9x |
| Docs (2026-11-22, short start) | 0.229 | 0.228 | 0% | 0 | 0.9x |
| Mixed (2026-11-22, short start) | 0.417 | 0.462 | +11% | 0 | 1.0x |

On large jobs every boss-on run handed the code to Codex and used about a third less Claude. The short start cut the
overhead on small and docs jobs to within noise. On the mixed task of 2026-11-22 no boss-on run delegated, and the
three runs spread from 0.370 to 0.547, so that result is not settled. A rule that told the boss to hand all chores of a
task to one free worker cost more Claude than leaving it out (0.439 against 0.397) and was dropped.

### Claude Code: sizing the whole job (2026-11-23)

The rules told the boss to size a task with all its parts, chores included: about 5 new or rewritten files or
200 changed lines makes it large. Saving mode (Claude 5h at 75%), mean Claude USD from the session logs, every hidden
test passed in all runs.

| Task | Runs per arm | Boss off | Boss on | Change | Codex per on run | Time on/off |
|---|---|---|---|---|---|---|
| Mixed | 3 | 0.403 | 0.359 | -11% | 0.100 | 2.2x |
| Medium | 2 | 0.292 | 0.259 | -11% | 0.109 | 2.7x |

Every boss-on run handed the code to Codex, which the saving-mode table routes normal implementation to. Before the
change no boss-on run delegated on the mixed task in saving mode (+11% on 2026-11-22). The boss-on runs took two to
three times as long.

### Claude Code: the large-job hint (2026-11-29)

Release 0.5.2 moved the bundling advice from the rules into a hint that the router gives for large jobs. Normal mode,
three runs per arm, mean Claude USD from the session logs. A run counts as accepted when every hidden test passed.

| Task | Boss off | Boss on | Change | Accepted off / on | Claude USD per accepted, off / on | Codex per on run | Time on/off |
|---|---|---|---|---|---|---|---|
| Large | 0.890 | 0.629 | -29% | 3/3 / 3/3 | 0.890 / 0.629 | 0.160 | 1.4x |
| Mixed | 0.455 | 0.467 | +3% | 3/3 / 3/3 | 0.455 / 0.467 | 0.094 | 2.3x |

Every boss-on run handed one job to Codex. On the large task that saved about 29% Claude, close to the earlier large-job
results. On the mixed task the Claude cost stayed within noise of working without boss mode (off runs spread from 0.377
to 0.548), so the Codex share was extra work rather than replaced work there, and the runs took about twice as long.

### Claude Code: the benchmark-built table (2026-12-19)

This run used a routing table built from public benchmarks (see [MODELS.md](MODELS.md)). Opus 5.5 boss at its default effort,
large task, two runs per arm. Normal simulates Claude 5h use of 10%, saving 75%. Claude USD from the session logs.

| Arm | Hidden | Time (s), mean (runs) | Claude USD, mean (runs) | Codex USD, mean (runs) | Claude change |
|---|---|---|---|---|---|
| off | 32/32 both | 128 (110, 146) | 0.786 (0.752, 0.820) | 0 | |
| on, normal | 32/32 both | 262 (251, 273) | 0.655 (0.552, 0.757) | 0.143 (0.146, 0.140) | -17% |
| on, saving | 32/32 both | 224 (251, 196) | 0.561 (0.625, 0.498) | 0.124 (0.137, 0.111) | -29% |

Every boss-on run handed the build to one GPT-6.2 Sol worker at `low`, as the table routed large normal implementation then,
and every worker passed. Claude use fell by 17% with quota to spare and 29% while saving, at the same hidden result. At list
prices the total stayed level with quota to spare (0.798 against 0.786) and fell 13% while saving. The runs took about
twice as long, as in the earlier large runs. Two runs per arm is a small sample: the normal runs spread from 0.552 to 0.757.

### Claude Code: Opus 5.6 as the boss (2026-12-28)

The first runs with Opus 5.6, at xhigh effort, on the large task. Normal simulates Claude 5h use of 10%, saving 75%. Claude
USD from the session logs. The runs used 0.6.4 before its release.

| Arm | Hidden | Time (s), mean (runs) | Claude USD, mean (runs) | Codex USD, mean (runs) | Claude change |
|---|---|---|---|---|---|
| off | 32/32 both | 171 (184, 158) | 0.916 (1.010, 0.821) | 0 | |
| on, normal | 32/32 all three | 199 (241, 159, 196) | 1.051 (1.256, 0.878, 1.018) | 0 | +15% |
| on, saving | 32/32 both | 287 (310, 264) | 0.645 (0.669, 0.621) | 0.125 (0.137, 0.113) | -30% |

While saving, both runs handed the build to one GPT-6.2 Sol worker, and it passed. Claude use fell by 30% at the same hidden
result, and the total at list prices by 16% (0.770 against 0.916). The runs took about two minutes longer.

With quota to spare, the table left the build with Opus 5.6, which is cheap for its strength, so nothing was handed over and
nothing was saved. The 1.256 run stands out because Claude Code refused one long shell command and Opus wrote the same files
a second time. The other two runs lie within or just above the range of the runs without Quota Boss (mean 0.948, +4%). Two or
three runs per arm is a small sample.

### Claude Code: a boss that keeps the work (2026-12-30)

In the runs above, an Opus 5.6 boss that kept a large job first loaded 9 KB of rules, only to read there that the job was its
own. Since 0.6.5 one line at the session start says so. Same boss and effort, Claude 5h use simulated at 10%, so the boss
kept every job. Three or four runs at a time, so times are less clean.

| Task | Arm | Hidden | Time (s), mean (runs) | Claude USD, mean (runs) | Change |
|---|---|---|---|---|---|
| small | off | 5/5 both | 20 (20, 19) | 0.258 (0.259, 0.256) | |
| small | on | 5/5 all | 18 (16, 18, 20) | 0.249 (0.225, 0.259, 0.261) | -3% |
| medium | off | 18/18 both | 64 (65, 62) | 0.441 (0.435, 0.447) | |
| medium | on | 18/18 both | 57 (72, 41) | 0.411 (0.498, 0.325) | -7% |
| large | off | 32/32 all | 169 (152, 157, 197) | 0.931 (0.910, 0.844, 1.040) | |
| large | on | 32/32 all | 179 (165, 179, 167, 166, 216) | 0.957 (0.963, 1.039, 0.869, 0.817, 1.096) | +3% |
| large | on, Claude at 45% | 32/32 both | 334 (324, 343) | 0.751 (0.618, 0.883) | -19% |

While the boss keeps the work, the cost with and without Quota Boss is the same within the spread of the runs. The fixed part is
about 860 tokens at the session start. In the first three large runs one boss still loaded the rules, for the small chores
in the task; the line now says that chores of an own job stay with it, and the last two runs did not load them.

At 45% Claude use the line named large builds for a worker. Both runs then loaded the rules and handed the build to one
GPT-6.2 Sol worker (0.151 Codex USD on average): 19% less Claude, 3% less in total, about twice the time.
