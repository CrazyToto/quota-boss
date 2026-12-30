# Model data

Last checked: 2026-12-26. Everything here goes stale quickly, so check the sources before you rely on a number.

`config/models.json` holds three things per model. This file says where they come from.

| Field | Meaning |
|---|---|
| `cost` | Plan usage of one typical job, with Opus 5.5 as 10. Built from benchmark cost per task (see below). |
| `scores` | Quality from 0 to 10 per task category, built from public benchmarks (see below). `confidence` says how firm each is. |
| `efforts` | The reasoning levels the router may pick. `minEffort` sets a floor. |
| `selfOnly` | Optional. `true` keeps an exact boss model available as `self`, but excludes it from workers and assumed boss picks on every host. |
| `plans` | Optional. `["paid"]` keeps a model off on a free or unknown plan, even when the provider lists it without a price. |

## Cost

A price per million tokens says little by itself: models differ in how many tokens a job takes. Since 2026-12-19, `cost` comes
from what benchmark runs cost per task. Within each plan (Claude, Codex, Antigravity) the build pairs every model with a
reference model (Opus 5.5, GPT-6.2 Sol, Gemini 4 Argon) on the same benchmarks, takes the ratio at medium effort, and
multiplies by a plan factor where a plan weighs a model unlike its list price. `tools/build-scores.js` does this; see
[data/README.md](../data/README.md).

List prices, USD per million tokens at the standard rate, and the resulting `cost`:

| Model | Input | Cached | Output | `cost` |
|---|---|---|---|---|
| GPT-6 Astra | 10.00 | 1.00 | 50.00 | 33.6 |
| GPT-6.2 Astra | 8.00 | 0.40 | 40.00 | 16.9 |
| GPT-6.3 Astra | 8.00 | 0.40 | 40.00 | 8.1 (list price as GPT-6.2 Astra, see below) |
| Claude Fable 5.2 | 8.00 | 0.20 | 40.00 | 17.1 |
| Claude Opus 5.6 | 4.00 | 0.20 | 20.00 | 1.9 (benchmark prices, see below) |
| Claude Opus 5.5 | 4.00 | 0.20 | 20.00 | 10 |
| GPT-6 Sol | 2.00 | 0.20 | 10.00 | 6.5 |
| GPT-6.2 Sol | 2.00 | 0.10 | 10.00 | 5 |
| GPT-6.1 Sol | 2.00 | 0.10 | 10.00 | 3.7 |
| Claude Sonnet 5.6 | 2.00 | 0.10 | 10.00 | 1.37 (benchmark prices, see below) |
| Claude Sonnet 5.5 | 2.00 | 0.10 | 10.00 | 3.2 |
| GPT-6.1 Terra | 1.00 | 0.05 | 5.00 | 5.7 |
| GPT-5.6 Luna | 0.20 | 0.02 | 1.20 | 0.68 |
| GPT-6 Luna | 0.10 | 0.01 | 0.50 | 0.55 |
| Claude Haiku 5.5 (from) | 0.10 | 0.01 | 0.50 | 1.6 |

Claude Opus 5.6 and Sonnet 5.6 (released 2026-12-21) have the same input/output prices as 5.5, but need far fewer tokens per
benchmark task, so their `cost` comes from benchmark prices per task. When a model has fewer than two prices at a named
effort (`policy.costReference.minPairs`), the board's default price fills in: one per benchmark family, and only while all
estimates agree within 4x (`maxFallbackSpread`). GPT-6 Sol keeps 6.5 because its estimates disagree.

Subscriptions do not publish their weights, but Codex's stated limits follow the same ratios. Local messages per five hours on
Plus: Astra 5-45, GPT-6.1 Sol 15-160, GPT-6.1 Terra 35-285, GPT-6 Luna 350-3,000.

GPT-6.3 Astra is the exception (checked 2026-12-16): it has the list price of GPT-6.2 Astra, but ChatGPT Plus, Pro and Business
include three times the usage. OpenAI lists 18-150 messages for it, 6-50 for GPT-6.2 Astra and 17-180 for GPT-6.2 Sol, but we
measured about 2.3 times. Its plan factor is 0.73, not 1 / 2.3: on our effort task a run used about 1.6 times the quota of
GPT-6.2 Sol, against 2.2 times at list price per benchmark task. With an API key or credits it costs list price; raise `cost`
in your own `models.json` then.

Measured on one Plus account on 2026-12-16 (Codex CLI 0.178.0, Standard speed), as points of the five-hour window per credit of
list price: GPT-6.3 Astra 22 points for 90.9 credits, GPT-6.2 Sol 40 points for 72.1 credits, with input-heavy and output-heavy
calls in line with each other. So the discount was about 2.3 times instead of 3, and one Astra token used about 1.7 times as much
quota as one Sol token. Astra needs fewer tokens, though: on the scheduler task of `bench/effort.js` (2 runs per level, all 11/11) it
wrote 739, 779 and 1,261 output tokens at low, medium and high, Sol 933, 1,235 and 2,235. With the measured discount a run used
about 1.8, 1.6 and 1.4 times the quota of Sol at the same level. That is one short task; larger jobs are not measured yet. Two Pro users
report no discount at all on their weekly limit ([openai/codex#67942](https://github.com/openai/codex/issues/67942), no answer from
OpenAI there as of 2026-12-16).

GPT-5.6 Sol and Terra left the table on 2026-12-16: Codex removed them from its model picker on 2026-12-02 and switches affected
threads to GPT-6.2 Sol and GPT-6.1 Terra from 2026-12-23.

## Scores

`tools/build-scores.js` builds the scores from public benchmark results in `data/evidence.jsonl` (about 480 lines, each with its
source). It fits one ability per model and benchmark family, maps abilities to the 0-10 scale with the frozen hand scores in
`data/hand-scores.json`, and marks every score `high`, `medium` or `low` confidence. A low-confidence score keeps the hand score,
and the router trusts it less. Before the table changes, `tools/validate-scores.js` predicts each benchmark from the others and
replays logged outcomes with the old and the new table; the 2026-12-19 build ranks models better than the hand scores did. The
logged outcomes put one global shift of +0.5 on the built scores. Logged outcomes then move the scores per user.

The 2026-12-25 build adds Opus 5.6 and Sonnet 5.6 from [Vals Terminal-Bench 4.1](https://www.vals.ai/benchmarks/terminal-bench-4-1)
(67.17% / 62.63%) and [Vibe Code Bench 1.1.1](https://www.vals.ai/benchmarks/vibe-code-v1-1-1) (80.47% / 83.29%),
[Epoch ECI](https://epoch.ai/models/claude-opus-5-6) (175 / 169), [Arena WebDev](https://arena.ai/leaderboard/code/webdev)
(Opus 1853), and [Artificial Analysis](https://artificialanalysis.ai/leaderboards/models) (intelligence index 62 / 57 at xhigh).
The evidence also retains Anthropic launch results, with the usual vendor weight. The frozen fallback scores match 5.5;
the generated scores and confidence come from the tools.

Claude Code 2.1.358 maps Agent-tool aliases `opus` and `sonnet` to 5.6. The 5.5 Claude entries therefore have
`selfOnly: true`: an exact 5.5 boss remains `self`, but no worker is offered under a misleading 5.5 name. A boss
reported as `opus` resolves to Opus 5.6. The new entries also set `cliModel` to `opus` / `sonnet`, so the Codex-host
`claude-worker` launches the same aliases through `claude -p`. Devin and JetBrains retain their 5.5 models.

The table below is the older hand-collected view, kept because it shows the evidence per task type in one place. Public evidence per task type, collected on 2026-11-10 by web search and spot-checked at the source. Vendor numbers are
the vendor's own runs; harness, effort and metric differ between rows, so compare within one benchmark only.

| Task type | Best public signal | What it shows |
|---|---|---|
| implementation | DeepSWE v1.1, SWE-bench Pro, FrontierCode (vendor) | Gemini 4 Argon 77.9%, GPT-6.1 Sol 75.2% (high), GPT-6 Astra 74.1%, Gemini 3.8 Flash 73.7%, Grok 4.7 71.0%, GPT-6 Sol 68.8%, GPT-6 Luna 66.6% (max) on DeepSWE. Claude reports FrontierCode instead: Sonnet 5.5 52.1% (xhigh, v1.1), Haiku 5.5 46.4% (v1.1), Fable 5.2 49.1% and Opus 5.5 45.5% (v2.0). GPT-5.6 Sol/Terra/Luna 64.6/63.4/62.7% on SWE-bench Pro. |
| debugging | Terminal-Bench 4.1 board (Snorkel), 2026-11-09 | Opus 5.5 65.8%, Sonnet 5.5 63.9%, GPT-6.1 Sol 60.9%, GPT-6 Astra 60.3%, GPT-6 Sol 50.3%, Grok 4.7 38.8%, GPT-5.6 Sol 38.5%, GPT-5.6 Terra 21.5%, Gemini 3.8 Flash 18.2%, GPT-5.6 Luna 17.6%, GPT-6 Luna 15.2%. Vals Terminal-Bench 4.0 (2026-11-19): GPT-6.2 Astra 63.1%, GPT-6.2 Sol 60.6%, GPT-6 Astra 59.6%, GPT-6.1 Sol 55.1%. OpenAI on Terminal-Bench 4.1 (2026-12-11): GPT-6.3 Astra 67.3%, Opus 5.5 65.8%. Vendor Terminal-Bench 4.0: Gemini 4 Argon 57.4%, GPT-6.1 Terra 50.3% (max), Haiku 5.5 39.2%. |
| architecture | proxies only: Humanity's Last Exam with tools, ARC-AGI-2, GPQA Diamond | No benchmark measures software design. HLE with tools (Anthropic): Fable 5.2 74.2%, Opus 5.5 67.7%, Sonnet 5.5 64.5%, Haiku 5.5 57.4%. ARC-AGI-2 (ARC Prize, verified): Gemini 4 Argon 91.3%, GPT-6 Sol 89.6%, Grok 4.7 61.4%, GPT-6 Luna 59.3%. |
| review | Qodo real-bug PR benchmark (F1), CodePanel, MacroscopeBench, Martian Code Review Bench | All from review-product vendors with different metrics. Qodo F1: Opus 5.5 56.8%, Sonnet 5.5 54.9%, GPT-6 Sol 48.7%, Gemini 3.8 Flash 47.0%, GPT-6 Astra 46.6%, GPT-6 Luna 42.2%. CodePanel bugs caught: GPT-6.1 Sol 89%, Gemini 4 Argon 82%, GPT-5.6 Sol 72%, Haiku 5.5 64%. MacroscopeBench: GPT-6.1 Terra 82.3, Fable 5.2 78.5. |
| research | BrowseComp, HLE with tools, WANDR (vendor) | GPT-6 Astra 91.5% and GPT-5.6 Sol/Terra/Luna 90.4/87.5/83.3% on BrowseComp; Fable 5.2 82.1% and Opus 5.5 72.3% on WANDR. No public research numbers for GPT-6.1 Sol, Terra, GPT-6 Sol, Luna, Grok or Gemini. |
| mechanical | IFEval subset (Measured Lab), 2026-10-22 | GPT-6 Sol 100%, Opus 5.5 98%, Gemini 3.8 Flash 98%, Sonnet 5.5 92%, Haiku 5.5 82%. Small subset, and it tests instruction following, not exact edits. |

Specialist task types, checked on 2026-11-17 (no own routing row, because the leader matches the implementation pick):

| Task type | Best public signal | What it shows |
|---|---|---|
| frontend | [Arena WebDev](https://arena.ai/leaderboard/code/webdev) (2026-11-13), [DesignArena](https://www.designarena.ai/leaderboard?board=webapps&section=website) | WebDev: Fable 5.2 1826, Opus 5.5 1816, Sonnet 5.5 1772, GPT-6.1 Sol 1742, GPT-6.1 Terra 1681, Gemini 4 Argon 1679. DesignArena frontend agentic: Opus 5.5 1321, Gemini 4 Argon 1306, Sonnet 5.5 1292, GPT-6.1 Sol 1268. |
| writing | [Arena creative writing](https://arena.ai/leaderboard/chat/text/creative-writing) (2026-11-11), [EQ-Bench longform](https://eqbench.com/creative_writing_longform) | Arena: Gemini 4 Argon 1523, Opus 5.5 1517, Sonnet 5.5 1464, GPT-6.1 Sol 1449. EQ longform (LLM judge): Opus 5.5 84.6, Grok 4.7 83.0, GPT-6 Sol 82.8. Neither measures technical docs. |
| vision | [Arena image-to-webdev](https://arena.ai/leaderboard/code/image-to-webdev) (2026-11-13), [Chartography](https://surgehq.ai/benchmarks/chartography), [MMMU-Pro](https://artificialanalysis.ai/evaluations/mmmu-pro) | Screenshot to code: Opus 5.5 1756, Sonnet 5.5 1745, GPT-6.1 Sol 1694. Charts: Gemini 4 Argon 71.6%, Opus 5.5 66.3%, GPT-6 Sol 53.6%. MMMU-Pro: Argon and Opus 5.5 both 88%. |

No public data: Fable 5.2 for debugging and mechanical work, GPT-6.1 Terra for architecture, Grok Build apart from Grok 4.7,
and most models for mechanical work.

The table follows these numbers and your logged results, so run `quota-boss route` for yours. On 2026-12-26 with an
Opus 5.5 boss at default effort and spare quota it read:

- **Critical:** the boss keeps architecture and debugging; GPT-6.2 Sol takes implementation, GPT-6.1 Sol review and
  research (8 of 8 logged reviews passed, and it costs less than half of GPT-6.3 Astra), Opus 5.6 mechanical work.
- **Normal:** Sonnet 5.6 debugging and review, GPT-6.3 Astra implementation, GPT-6.1 Sol architecture and research,
  Junie Lite mechanical work.
- **Trivial:** GPT-5.6 Luna and free routes.
- **GPT-6.1 Terra** costs more per task than GPT-6.1 Sol on the benchmarks and scores lower, so it rarely wins.
- **Fable 5.2** has no worker, because its usage may bill to credits instead of plan limits. It only applies when you pick it as the boss.

## Effort

`low`, `medium`, `high` and `xhigh` are routable. Both vendors offer `max`, and Codex offers `ultra`. The router leaves those
out because OpenAI says most tasks do not need them and Anthropic warns that `max` can overthink. The CLI effort
schema also accepts only low through xhigh, so the 5.6 entries follow 5.5; their `max` benchmark evidence is retained.

The further a model is above a job, the less effort it gets (see [ROUTING.md](ROUTING.md)). OpenAI suggests starting GPT-6 Luna
at high, which is its `minEffort`.

Verified feedback can record `--effort <level>`: two failures exceeding passes at the exact model, category, tier and level raise future effort, never lower it. Failures below a candidate level and passes above it count half toward its success probability; older outcomes keep full weight.

No vendor publishes how effort changes usage, so it is measured: `node bench/effort.js` gives one fixed task (an exact
scheduler with a hidden check) to a model at every level. `effortCost` in `config/thresholds.json` is the estimate for
models without a measurement (`low` 0.85, `medium` 1, `high` 1.25, `xhigh` 1.6), and `effortCostByModel` holds the measured
values, as cost against `medium`:

| Model | `low` | `high` | `xhigh` | Output tokens at `medium` and `xhigh` | Seconds at `medium` and `xhigh` | Measured |
|---|---|---|---|---|---|---|
| Fable 5.2 | 0.8 | 1.7 | 3.6 | 3879 and 19634 | 38 and 195 | 2026-11-11, one run per level (two at `low`) |
| Opus 5.5 | 0.85 | 1.35 | 3.5 | 2484 and 13932 | 22 and 130 | 2026-11-11, two runs per level |
| Sonnet 5.5 | 1 | 1.1 | 1.75 | 2042 and 5088 | 16 and 37 | 2026-11-11, two runs per level |
| Haiku 5.5 | 0.9 | 1.4 | 2.65 | 4673 and 15949 | 21 and 65 | 2026-11-11, two runs per level |
| GPT-6.1 Sol | 0.85 (estimate) | 1.65 | 3.4 | 1489 and 9540 | 36 and 228 | 2026-11-10, two runs per level, an earlier scheduler task |
| GPT-6.1 Terra | 0.95 | 1 | 1.45 | 1222 and 2641 | 30 and 56 | 2026-11-11, two runs per level |
| GPT-6 Luna | 0.9 | 1.4 | 1.6 | 1721 and 3889 | 39 and 76 | 2026-11-11, two runs per level |

Opus 5.6 and Sonnet 5.6 use the supplied AA cost-per-task curve from 2026-12-25, divided by medium and rounded
to two decimals. Opus: $1.44 / $1.62 / $2.20 / $3.48 / $11.54 at low / medium / high / xhigh / max, giving
`low` 0.89, `high` 1.36, `xhigh` 2.15. Sonnet: $0.56 / $0.74 / $1.42 / $2.84 / $7.96, giving 0.76, 1.92, 3.84.
These are in `effortCostByModel` and the router fallback map. The build requires two benchmark units to adopt
an effort curve; this single AA unit remains an explicit setting. Medium is 1, and the router prices an explicit
boss `max` at `xhigh`, as for existing models; it never chooses `max` automatically.

The strongest models react most: Fable 5.2, Opus 5.5 and GPT-6.1 Sol write five to six times the output at `xhigh` and take
five to six times as long, while Sonnet 5.5 and GPT-6.1 Terra hardly change up to `high`. The values also count input tokens,
which do not grow with effort: 38k input at 80% cached, cached input at 0.1 and output at 6 (Codex) or 5 (Claude) times the
input price. They fit hard jobs, which are the ones that get these levels: on a simple task (merging intervals) GPT-6.1 Sol
stayed at 1.12 for `high` and 1.25 for `xhigh`. One or two runs per level is a small sample.

All Claude runs passed the hidden check. Four of 16 Codex runs did not: GPT-6 Luna returned wrong orders once at `xhigh`,
and three runs failed while writing the file on Windows (a refused write, and twice a leftover patch marker in GPT-6.1 Terra's
file at `low` and `medium`). Their token counts are still in the averages.

The boss's own work is charged at its session level with the same values, so a boss at `high` pays more for its own
work and hands more of it down.

## Other providers

Each gets several models and, where its CLI allows it, a reasoning level. A CLI template takes the level through `{effort}`.

| Provider | Models | Effort | Run on this project's machine? |
|---|---|---|---|
| Grok | `grok-4.7` (cost 10, 37.6% on Terminal-Bench 4.0 at xhigh with Grok Build) and `grok-build-0.1` (cost 4.2, no benchmark found) | `--effort` | No, the CLI is not installed. Flags are from xAI's reference. |
| Google Antigravity | Gemini 4 Argon (cost 10, 64 on the Coding Agent Index), Gemini 4 Hydrogen (cost 1.4, on once `agy models` lists it for your account; Google reports 57% on Terminal-Bench 4.1), Gemini 4 Neon (cost 3.3, paid Pro and Ultra, the same way; Google reports 65.2% on Terminal-Bench 4.1), Gemini 4 Carbon (cost 9.6, Ultra only, the same way; 65.2% on Terminal-Bench 4.0 in Google's table, 63.1% on Vals) Gemini 3.8 Flash (cost 4.9, 19.1% on Terminal-Bench 4.0 from one site) and Claude Sonnet 4.6 (cost 8, own bench: every hidden check until the quota ran out; Claude and GPT-OSS share a third-party quota apart from Gemini) | part of the slug, for example `gemini-4-argon-high`: Argon takes `medium` and `high`, Hydrogen `low` to `xhigh`, Neon and Carbon `low` to `high`; Claude Sonnet 4.6 takes no level | No, the CLI is not installed. Slugs are from Google's headless docs. |
| Devin | SWE-2 Flash (free), plus SWE-2.1, SWE-2 and Claude Opus 5.5, Claude Sonnet 5.5 and GPT-6.2-Sol through Devin, off by default because only paid plans include them. SWE-2.1 and SWE-2 use Cognition's own numbers (Terminal-Bench 4.1 50.0% and 24.2%); the others reuse the scores of the same model | part of the slug, fixed at `medium` | Yes, the free plan |
| Kiro | Qwen3 Coder Next (free plan credits). [SWE-rebench](https://swe-rebench.com/): 54.4% on tasks of February 2026, 24th of 34. [Artificial Analysis](https://artificialanalysis.ai/models/qwen3-coder-next): Terminal-Bench 2.1 38.2%, 4.1 0%. Rated by our [own bench](BENCHMARKS.md#kiro-qwen3-coder-next-2026-12-30) for small, clear jobs. On paid plans also Claude Opus 5.5, Sonnet 5.6, 5.5, 4.6 and Haiku 5.5, Grok 4.7 and GPT-5.6 Luna, for Enterprise GPT-6 Luna, GPT-6.2 Astra and Fable 5.2, with the scores of the same model and its benchmark cost per task, converted with [Kiro's credit rates](https://kiro.dev/docs/models/) (`policy.routeCost` in `data/benchmarks.json`) | `--effort` for Sonnet 5.5, Sonnet 4.6 and GPT-5.6 Luna, the ones Kiro documents | Yes, the free plan |
| GitHub Copilot | `auto`, plus `gpt-6.1-sol` and `gpt-6-luna`, which are off by default because they depend on the plan | `--reasoning-effort` on pinned models; `auto` refuses it | Yes, `auto` only |

Costs for Gemini use the prices that apply from 2026-12-01 (Argon) and 2027-01-01 (Flash), when both double.

A test account on a limited Copilot plan rejected every pinned model tried. With `auto`, `--auto-tier intelligence` selected GPT-5.6 Luna,
and the `efficiency` tier no longer exists. So `copilot-default` is priced like GPT-5.6 Luna but rated lower, because `auto` may pick another model; logged outcomes raise it on better plans.
Models that only some plans include ship off. For Devin, Kiro, Kilo and Antigravity, Quota Boss asks the CLI what your account offers, at setup, once
a day and after an update. Models your account lists without a price then go on and the ones it lacks go off, with no switch
needed. A Devin model shown with a price stays off until you turn it on, because Devin reports no usage that could stop it
before billing beyond the allowance. Kiro reports its plan and credits, so on a paid Kiro plan every model of the table that the account lists goes on.
`quota-boss providers models <id>` checks right away and shows which models are routed, which are off and which the table names but
your account lacks. A manual `quota-boss use <model-id> on|off` always wins. Copilot and JetBrains AI have no list command: turn
their pinned models on with `quota-boss use <model-id> on` if your plan includes them.

## Catalog

A new model your CLI lists can get a provisional entry before the next release rates it: scores from public
benchmarks (at most 7.5), a price and a rated table model it copies everything else from. It runs only when your own CLI
lists it as included (checked within the last 8 days), its provider is on and Quota Boss may turn on new models of
that provider by itself (Codex, and free Kilo models). It gets trial work on small and normal jobs, never critical work, and never becomes the
boss. `quota-boss use <id> off` turns it off; `on` cannot force one that is not eligible.

Entries ship in `data/provisional.json`. The weekly `.github/workflows/catalog.yml` workflow signs them with the
`CATALOG_SIGNING_KEY` secret of the `catalog` environment, which only main may use, and publishes `catalog.json`
to the `catalog` branch. It also runs when the entries change on main or is started manually; nobody signs by hand.
Each publication expires 35 days after its UTC issue date. Once a week Quota Boss also downloads `catalog.json` from the `catalog` branch
on GitHub, in the background, and uses it only when its Ed25519 signature, dates and sequence check out. The download
shows your IP address to GitHub; nothing else is sent. Opt out with `quota-boss catalog off` or the environment
variable `QUOTA_BOSS_NO_CATALOG=1`; then only the shipped entries count. `quota-boss catalog` shows the set in use and
why each entry is active or not, and `quota-boss catalog refresh` checks right away.

## Sources

- [Codex models](https://learn.chatgpt.com/docs/models) and [Codex pricing](https://learn.chatgpt.com/docs/pricing)
- [OpenAI API pricing](https://developers.openai.com/api/docs/pricing)
- [Codex subagents](https://learn.chatgpt.com/docs/agent-configuration/subagents.md)
- [Claude models overview](https://platform.claude.com/docs/en/about-claude/models/overview)
- [Claude Code model configuration](https://code.claude.com/docs/en/model-config) and [subagents](https://code.claude.com/docs/en/sub-agents)
- [Terminal-Bench 4.0 leaderboard summary](https://codingfleet.com/blog/terminal-bench-4-leaderboard-2026/)
- [Coding Agent Index report](https://officechai.com/ai/gemini-4-argon-with-antigravity-places-ahead-of-gpt-6-1-sol-on-codex-on-artificial-analysis-coding-agent-index/)
- [Gemini models](https://aistudio.google.com/docs/models) and [Gemini pricing](https://aistudio.google.com/docs/pricing)
- [Antigravity headless mode](https://antigravity.google/docs/cli/headless)
- [xAI models](https://docs.x.ai/docs/models) and [Grok CLI reference](https://docs.x.ai/build/cli/reference)
- [GitHub Copilot supported models](https://docs.github.com/en/copilot/reference/ai-models/supported-models)
- Per task type: [Terminal-Bench board](https://snorkel.ai/leaderboard/terminal-bench/),
  [Qodo PR review benchmark](https://www.qodo.ai/blog/which-llm-should-review-your-code/), [CodePanel](https://codepanel.ai/benchmarks),
  [MacroscopeBench](https://prasso.ai/benchmark), [Martian Code Review Bench](https://ironbee.ai/blog/the-honest-raw-llm-code-review-benchmark),
  [ARC Prize results](https://arcprize.org/results/openai-gpt-6-sol), [Measured Lab IFEval](https://measuredlab.com/ai-models/objects/anthropic-claude-opus-5.5/),
  vendor pages: [Claude Fable 5.2](https://www.anthropic.com/claude-fable-and-mythos-5-2), [Claude Sonnet 5.5](https://www.anthropic.com/claude-sonnet-5-5),
  [Claude Haiku 5.5](https://www.anthropic.com/claude-haiku-5-5), [GPT-6 Astra](https://openai.com/index/gpt-6-astra/),
  [GPT-6 Sol and Luna](https://openai.com/index/introducing-gpt-6-sol-and-luna/), [GPT-6.1 Terra](https://openai.com/index/introducing-gpt-6-1-terra/),
  [GPT-5.6](https://openai.com/index/gpt-5-6/), [Grok 4.7](https://x.ai/news/grok-4-7), [Gemini 4 Argon](https://deepmind.google/models/model-cards/gemini-4-argon/),
  [Gemini 3.8 Flash](https://deepmind.google/models/model-cards/gemini-3-8-flash/)
- [Terminal-Bench 4.0 on Snorkel](https://snorkel.ai/leaderboard/terminal-bench-4-0/) and [Gemini 3.8 Flash vs Grok 4.7](https://aireleasetracker.com/compare/google/gemini-3.8-flash/xai/grok-4.7)
