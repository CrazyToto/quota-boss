# Providers, pools and user caps

A provider is a quota pool. Run `quota-boss providers guide` for the choices and warnings.
`quota-boss providers show <id> [--model <registry-model-id>]` shows the configuration.

## `config/providers.json`

```json
{
  "providers": {
    "claude":     { "label": "Claude",      "kind": "subscription", "quota": { "source": "claude-statusline" } },
    "codex":      { "label": "ChatGPT/Codex","kind": "subscription", "quota": { "source": "codex-logs" },
                    "worker": "codex-worker" },
    "perplexity": { "label": "Perplexity",  "kind": "manual",       "quota": { "source": "none" },
                    "worker": "researcher" },
    "grok":       { "evidence": "docs", "label": "Grok",        "kind": "subscription", "enabled": false,
                    "quota": { "source": "counter", "windows": { "weekly": { "budget": 200, "unit": "calls" } } },
                    "worker": "cli-worker", "cli": { "command": "grok", "args": ["-p", "{prompt}", "--allow", "Edit", "-m", "{model}", "--effort", "{effort}"], "defaultModel": "grok-4.7" } },
    "my-api":     { "label": "My API", "kind": "api", "enabled": true, "custom": true,
                    "tos": "api", "trainsOnData": true,
                    "quota": { "source": "counter", "windows": { "monthly": { "budget": 200, "unit": "calls" } } },
                    "worker": "cli-worker",
                    "cli": { "command": "opencode", "args": ["run", "-m", "{model}", "{prompt}"],
                             "defaultModel": "cohere/north-mini-code-1-0" } }
  },
  "caps": {
    "grok":  { "weekly": 20 },
    "codex": { "fiveHour": 90, "weekly": 70 }
  }
}
```

- `tos`: `official-cli` (subscription default), `api`, or `avoid`. An avoided provider is never an automatic pick or escalation step; manual options remain manual.
- `kind`: `subscription` | `api` | `manual` | `free` | `local`.
- `trainsOnData`: boolean, default false. Training providers never enter primary routes, ladders, manual options or boss recommendations unless effective training consent is on. Run `quota-boss set training on` to set the global default, or add `--project` to grant consent only for this project. A project can veto global consent.
- The disabled Ollama example has a matching zero-cost model. Effective model cost is `max(cost, 0.2)`. Local providers are hidden from `settings` and refused by `use <id> on` until `quota-boss local on <model>` turns them on.
- `quota.source`:
  - `claude-statusline`, `codex-logs` - usage from Claude Code and Codex. It can be missing or stale.
  - `counter` - The runner records usage for providers with a counter. You can also record usage with
    `quota-boss usage <provider> <amount> <calls|tokens|usd|credits>`. Windows: `fiveHour`, `daily`, `weekly`, `monthly`, each with
    a positive `budget` and matching `unit`; used % = `counted / budget * 100`.
    Windows use fixed UTC boundaries: epoch-aligned five-hour blocks, calendar days,
    Monday-start weeks and calendar months. Records at the start belong to the new window.
    Future records do not count until their timestamp; malformed and invalid records are ignored.
    At more than 256 KiB, `QUOTA_BOSS_HOME/usage.jsonl` compacts under an ownership lock, retaining all
    records in the longest supported active UTC window plus future records. Reset windows report actual
    usage, including zero. Scans use bounded chunks/lines with a 64 MiB journal ceiling; an oversized journal
    raises an error, never invented 100% usage. Active usage is never truncated to meet a byte target.
  - `none` - unknown quota. A reported provider limit can still pause the route.
- `worker`: the agent that executes jobs for this provider. `cli-worker` invokes `scripts/cli-run.js` once, then
  verifies and reports. The Node runner uses the `cli` template (argument array, prompt in an argument or on stdin, no shell),
  enforces a 10-minute process-tree limit, and records timing, counter usage and classified
  failure feedback. It refuses disabled, manual, avoided and unapproved training providers. Windows npm shims
  can point to a JS entry, an extensionless Node script or a native executable inside the package. Unsupported shims are refused.
  Optional `{model}` and `{effort}` placeholders take the routed model and reasoning level; `defaultModel` and `defaultEffort` fill them when the route names none. Without any level, an `{effort}` flag is dropped.
- Models reference providers via `"pool": "<provider id>"` in `models.json`.
- Provider ids: `^[a-z][a-z0-9-]{1,31}$`. Unknown/disabled providers are ignored with a warning in `quota-boss status`.

From the project root, pipe the spec to `node <QUOTA_BOSS_HOME>/scripts/cli-run.js --provider <id> --model <registry-id>
--effort <level> --category <category> --tier <tier> [--size small|medium|large] --expect-changes`. Optional flags can be omitted; without
`--model` the provider must have a single enabled registry model. Claude always needs `--model`. PowerShell can pipe a single-quoted here-string;
Bash can use a quoted heredoc. Claude Code asks about (and headless runs deny) a heredoc whose body holds JSON,
so on Claude Code the Quota Boss PreToolUse hook moves the body of exactly this runner form into
`<QUOTA_BOSS_HOME>/prompts/` and runs the same command with `--prompt-file <name>` instead; the normal permission
check still decides, and the runner reads the file once and deletes it. The runner adds the absolute project-root prefix to the prompt. Its first line
reports the outcome and whether feedback was recorded. Never retry a failed run or duplicate its journals.
`--expect-changes` compares Git status and content fingerprints, including tracked diffs and up to 2000 untracked
files of at most 5 MiB each. An unchanged fingerprint is `no-work`; if Git or a fingerprint is unavailable, the
report line says the check was skipped. Verify changes independently in that case.
A zero exit can still report a Devin login or quota error, a Junie login or request error, or a Claude error.
The runner also checks for rejected permissions. Nonzero exits
classify stderr first, then the stdout tail, with invalid requests taking priority over provider limits.
The runner refuses sandbox/permission bypass flags and argument prompts over 24 KiB on Windows or 100 KiB elsewhere
(including the directory prefix); stdin remains capped at 200 KiB. These refusals launch nothing and record nothing.
For non-credit counters the runner records one configured unit per started call, even on failure.
For Copilot and Kiro it records metered credits, or an estimate when the meter is missing. A metered zero adds no usage.
Claude and Junie token counts, when available, appear in the run report and timing journal.

## User caps

`caps.<provider>.<window>` = maximum percent of that window Quota Boss may spend (1-100).
Effect: used % is **rescaled to the cap** before modes and prices are computed:
`effectiveUsed = used / cap * 100`. At `effectiveUsed >= 100` the provider is excluded for delegated work
(mode `capped`). Example: Grok weekly cap 20 % and 15 % used -> effective 75 % -> expensive; at 20 % -> excluded.
Without a user cap the budget is 100 %. A reached budget or cap adds `capped:<id>` to the mode.
Caps never block the boss’s own work, but they can make it delegate earlier.

Run these commands with `quota-boss`.

- `providers`: table of id, kind, enabled, source, usage, cap, effective usage, training flag and terms.
- `use <id> on|off [--project]`: switch a provider or model. A project cannot enable one disabled globally.
- `cap <id> <fiveHour|daily|weekly|monthly> <1-100|off> [--project]`: set a cap globally,
  or in the nearest user-owned project registration (the current real directory if none exists).
- `usage <id> <amount> <calls|tokens|usd|credits>`: append one usage record. Amount must be finite,
  greater than zero and at most 1e9; the enabled counter must have a window with that unit.

Global provider settings and caps live in `QUOTA_BOSS_HOME/config/providers.json`. Global model switches live in
`QUOTA_BOSS_HOME/config/use.json`. Project settings and caps live only in
user-owned `QUOTA_BOSS_HOME/projects.json`, keyed by real path (lowercase on win32). Lookup walks up from
cwd and chooses the nearest registered real path.
Provider fields merge by id. A project cap can only tighten the global cap:
`effectiveCap = min(globalCap ?? 100, projectCap ?? 100)`.
`off` stores null at the selected layer; project off removes the extra project reservation while preserving
any global reservation. Larger project values likewise cannot relax it.
Repository `.claude/quota-boss.json` and `.claude/harness.json` are no longer read; doctor warns
"ignored for security". A cloned checkout cannot grant training consent, enable providers or change routing policy.
The installer keeps shipped provider defaults in `QUOTA_BOSS_HOME/defaults/providers.json` separately
from editable config. Unknown/disabled model pools are ignored and reported by `quota-boss status`.
Hooks and the classic status line show enabled counters and providers with caps using compact effective percentages
or `id:capped`; summaries show at most four providers plus an omitted count. Free offers are left out: they cost
nothing, and routing skips them by itself when they are spent.

## Model discovery and catalog

`quota-boss providers models <id>` compares the CLI listing with the table. It supports Devin, Kiro, Antigravity,
Kilo, Codex, Grok, Copilot, JetBrains AI through Junie, and the free OpenRouter and OpenCode Zen routes.
Discovery runs at setup, after updates and daily in the background. Manual switches take precedence.
An eligible listed model joins the table when it has a benchmark rating. For Copilot and Junie, the plan you
choose in setup determines which listed models count. Codex discovery only reports models. Kilo and the free
OpenCode routes count only models marked free.

The weekly signed catalog can add provisional models between releases. Each uses a rated template from the same pool
and catalog scores capped at 7.5. Confidence is low. Only normal and trivial jobs can be delegated to these models.
Codex entries must appear in the visible Codex model cache. Kilo entries must end in `:free` and appear as included
in a CLI listing less than eight days old. The provider must be on.

The weekly catalog check also downloads signed benchmark ratings. The routing table uses them automatically.
`quota-boss catalog` shows which ratings are in use and why each provisional entry is on or off.
Use `quota-boss catalog refresh` to check now. Use `quota-boss catalog off` or `QUOTA_BOSS_NO_CATALOG=1` to
use the shipped ratings and provisional entries. `quota-boss catalog on` enables downloads again when the variable is unset.
Use `quota-boss use <id> off` to disable one entry.

## Installing provider CLIs

The terminal setup (`quota-boss setup`, started through `/boss-setup`) collects the CLIs your choices need into one
summary and asks once. The installer does the same for already enabled providers. After an update the installer asks
once about each provider the new version added (state.json keeps `knownProviders`); confirming the setup summary marks
every provider it showed as answered.

- `quota-boss tools`: one line per tool with state, exact command and source, then `Installable: <ids>`.
- `quota-boss tools install <id...>`: installs the agreed ids in one run and reports each one. A failure does not stop the rest.
- `quota-boss tools logins`: shows who is logged in and the login commands still to run.

| Provider | Install | Updates offered | Login check |
|---|---|---|---|
| claude | npm `@anthropic-ai/claude-code` | no, it updates itself | `claude auth status` |
| codex | npm `@openai/codex` | yes | `codex login status` |
| copilot | npm `@github/copilot` | yes | `loggedInUsers` in the Copilot config |
| opencode | npm `opencode-ai` | yes | none |
| kilo-free | npm `@kilocode/cli` | yes | not needed |
| ollama | winget (Windows), brew (macOS), by hand on Linux | no | not needed |
| graphify (optional, not a provider) | `uv tool install graphifyy`, then `graphify install`; asked in setup | no | not needed |
| grok | xAI's install script | no | none |
| devin | Cognition's install script | no | `devin auth status` |
| kiro | Kiro's install script | no | `kiro-cli whoami` |
| antigravity | by hand from Google's guide | no | Windows Credential Manager |
| gemini-media | Google's Gemini API CLI install script | no | none |
| junie (junie-lite, jetbrains) | JetBrains' install script | no | Windows: a saved login in the folder `~/.junie/dpapi_credentials`; elsewhere none |

Choose your Copilot plan in setup. It sets the monthly AI credits and parallel CLI runs.

| Plan | Monthly AI credits | Parallel runs |
|---|---:|---:|
| Free or Student | 200 | 2 |
| Pro | 1,500 | 4 |
| Pro+ | 7,000 | 4 |
| Max | 20,000 | 8 |
| Business | 1,900 | 4 |
| Enterprise | 3,900 | 4 |

Pro excludes Claude Opus and Fable, GPT Sol and Astra, and Gemini 4 Carbon and Neon. New models on Pro need a
release that adds them to the plan list. On larger plans, supported listed models can join when they have ratings.

Install commands live in `scripts/tools.js`, not in `providers.json`, so a config file can never supply one. npm and uv are
pinned to the public registries, and environment overrides for them are removed before they start.

## Paid accounts through OpenCode

`quota-boss accounts` lists existing accounts OpenCode reports with an API credential and eligible models. Each
starts off and your key stays in OpenCode. OAuth accounts, GitHub Copilot and free-only offers are excluded.
Keys that may belong to a free tier appear in this list with a paid-credit note. Quota Boss never suggests turning
them on. Setup and interactive settings show confirmed paid options and accounts you already switched on.

- Turn on a flat plan with `quota-boss accounts <id> on`. Rated models on that plan use its listed prices for routing, with benchmark list prices as a fallback.
- Turn on a per-token account with `quota-boss accounts <id> <usd> monthly`. Set a budget from 1 to 10000 USD. OpenRouter and OpenCode Zen are for accounts with paid credit. A key alone is insufficient.
- Turn off either kind with `quota-boss accounts <id> off`.

Metered accounts enter the routing table when the best usable prepaid option is running low or no prepaid option
qualifies for the job. Quota Boss sums the cost OpenCode reports for every step, including failed runs. It estimates
from token counts when cost is missing. When neither is available, it books $0.25 for the step and stops the run, because
the budget can no longer be watched. The budget counts Quota Boss runs in the current UTC calendar month. Each step is
booked at once. When a step uses up the budget, Quota Boss stops the run before another step. The billed step can take spending over the budget. New runs are blocked at the limit, including explicit model picks.

## Adding any API

`quota-boss add-api` (or `/boss-add-api`) registers an API as a provider that runs through OpenCode, which keeps
the key in its own credential store. `quota-boss add-api` alone lists the presets. For anything else:
`add-api <id> <provider/model> --trains <yes|no> [--free|--plan] [--budget <amount> <calls|usd|tokens> <daily|weekly|monthly>]`.
`--trains` has no default because only you can check that service's terms. `remove-api <id>` undoes it and only works
on APIs added this way. Added models start with cautious scores and improve from recorded outcomes.
Use an API key in OpenCode, never a subscription login: Anthropic and Google do not allow those in other tools.
`--plan` registers a subscription such as OpenCode Go. It can receive trivial trial jobs.

The maintainer tool `node tools/free-models.js <models-dev.json> [<openrouter.json>]` checks free presets and lists new free candidates from local files. It opens no network connections. The weekly GitHub workflow downloads both lists and reports changes.

## Junie Lite and JetBrains AI

Both run JetBrains' official [Junie CLI](https://junie.jetbrains.com/docs/junie-headless.html) headless, with the task
on stdin (`--input-format=text`), never in argv. On Windows Quota Boss starts the native `junie.exe` that the
`junie.bat` launcher would start (version from `<data>/current`, data folder `JUNIE_DATA_DIR` or
`%USERPROFILE%\.local\share\junie`, path checked to stay inside it) and sets `JUNIE_DATA` and `EJ_RUNNER_PWD` like the
launcher does. Choose "Continue with JetBrains account" in Junie to log in. Activation starts Junie and waits up to
five minutes on Windows for its saved login. The CLI's "Cannot find authorization" message is reported as unavailable.

- **junie-lite** is JetBrains' free [Junie Lite](https://junie.jetbrains.com/blog/junie-lite/) tier: only a JetBrains
  account and no published request limit. Its [docs](https://junie.jetbrains.com/docs/junie-lite.html) say it does
  not expire; the announcement says the offer is valid until 31 Dec 2026, inference stays on JetBrains' servers and
  is not used to train the model. When the model is busy Junie retries for about 5 minutes and then exits with code 1, with no fallback. The
  model behind it changes without notice: the docs name OpenAI GPT-6 Luna, the announcement Qwen 3.6 27B, and test
  runs on 2026-11-19 and 2026-11-22 used Qwen 3.6 27B. Every call passes `--model=junie-lite`, because the
  account default model uses paid credits.
  Setup turns it on by default unless you turned it off before (`quota-boss use junie-lite off`).
- **jetbrains** uses a JetBrains AI Pro or Ultimate plan, which is included for verified GitHub Education students.
  Models are chosen with `--model`. Only `jetbrains-gpt-6-luna` ships on. With a paid plan chosen in setup,
  rated models from `junie list-models` can join the table.
- Junie runs with `--output-format=json` and `--skip-update-check`. cli-run adds `--json-output-file` with a private
  temp file, which it reads and deletes: request errors appear only there (stdout shows the readable answer). A refused
  license (code 492, "Untrusted license") counts as unavailable, a limit as limited, and the report line shows the
  tokens and the model Junie really ran (`ran Qwen/...`). A plan that Junie does not accept for paid models fails the
  self-test with "JetBrains license not accepted for this model"; Junie Lite works without it.
- Headless Junie trusts the project folder by itself and loads its MCP servers, hooks and skills.

## Devin

Devin runs Cognition's official [Devin CLI](https://docs.devin.ai/cli) in print mode (`devin -p`), by default with
`--model swe-2-flash-medium`, which `devin models list` shows without a price. The other Devin models ship off and
follow your plan. At setup, once a day and after an update, Quota Boss reads the Plan line of
`devin auth status` and the models list. A free account runs SWE-2 Flash only. On paid plans, listed SWE-2 Flash,
SWE-2 and SWE-2.1 are free. Other listed models use the plan quota. If you bought extra usage at Devin, they can also
spend that, and Quota Boss cannot see it. `quota-boss providers models devin` checks right away and shows
the result. A manual `quota-boss use <model-id> on|off` always wins. `--permission-mode accept-edits` lets it edit files; it refuses shell commands in print mode, so it
cannot run tests itself and the boss's check matters more. `--respect-workspace-trust false` skips the trust prompt
that print mode cannot show. It prints plain text with no usage, and there is no CLI quota command (only `/usage` in
a session and the web dashboard), so the status line has no Devin numbers.

- Data: on the free plan Cognition may use your data to train its models, and only paid plans can opt out, so the
  preset says it trains on data and Devin gets no work until you allow that (`quota-boss set training on`).
- Terms: Cognition's terms forbid using the service to build competing products or train competing models. Quota Boss
  only starts the official CLI on your own coding tasks.
- The CLI can keep running after it writes the work. Once files change, the runner stops Devin after five minutes
  without further changes (`cli.settleMinutes`). The overall limit is ten minutes. See [Benchmarks](BENCHMARKS.md).

## Kiro

Kiro runs AWS's official [Kiro CLI](https://kiro.dev/docs/cli/headless/) headless (`kiro-cli chat --no-interactive --v3`), with the
task on stdin and your saved login. Tested on Windows with a free account; the paid plans are built from Kiro's documentation.

| Plan | Credits a month | Models Quota Boss routes |
|---|---|---|
| Free | 50 | Qwen3 Coder Next, the model with the lowest credit rate (0.05x). See [Benchmarks](BENCHMARKS.md#kiro-qwen3-coder-next-2026-12-30) |
| Pro, Pro+, Pro Max, Power | 1,000, 2,000, 5,000, 10,000 | also Claude Opus 5.5 (2.0x), Sonnet 5.6, 5.5 and 4.6 (1.3x), Haiku 5.5 (0.06x), Grok 4.7 (2.7x) and GPT-5.6 Luna (0.6x) |
| Enterprise, if the administrator allows them | set by the contract | also GPT-6 Luna (0.2x), GPT-6.2 Astra (7.2x) and Claude Fable 5.2 (6x) |

Numbers from [Kiro's pricing](https://kiro.dev/pricing/) and [model page](https://kiro.dev/docs/models/) (2026-12-24). There is no plan to set:
Quota Boss asks Kiro for the plan, the balance and the models at setup, after updates and once a day. A model your account lists goes on, a missing one stays off.
The paid models use the benchmark scores of the same model on its own CLI, and its benchmark cost per task, converted with Kiro's credit rate.
On a paid plan Kiro counts as a subscription, so its models get work after `quota-boss providers test kiro`, which spends a few credits.

What Kiro may do is fixed in `scripts/kiro.js`. Before every run Quota Boss writes these rules to its own Kiro home
(`~/.claude/quota-boss/kiro`, passed as `KIRO_HOME`), and without them Kiro does not start. Your own `~/.kiro` is not used or changed.

- **Allowed:** read and edit files inside the working folder.
- **Blocked:** every other folder (also through `../`, absolute paths and links), shell commands, deleting files, web, MCP servers,
  subagents and skills. Inside the folder it cannot change `.git`, `.kiro`, `.claude`, `.codex`, `.vscode`, `.idea`, `.husky`, `.githooks`,
  `.devcontainer`, `node_modules`, `.mcp.json` and `.envrc`, and can neither read nor change `.env`, `.pem` and `.key` files.
  `--workspace-trust untrusted` keeps the project's own Kiro hooks, agents and MCP servers from loading.
- **Checked:** the runner compares Kiro's event log with the same rules and lists the files it changed. A forbidden change, read or
  command, or a tool the check does not know, fails the run with a warning. So does a log that is cut off.
  Files left empty are named, because Kiro can empty a file it may not delete. `quota-boss providers test kiro` runs the same check.
- **Fixed:** a config that adds `--trust-tools`, which trusts a tool on every path, or drops one of the safety arguments does not start.
- **Limits:** Kiro itself enforces the rules, not the operating system, and the check runs after the work. Kiro can change files that run when
  you start them, such as `package.json` scripts, tests and CI files, so read the diff first. If a file in the folder is a hard link,
  its other name changes too; the check reports that.

More about it:

- Credits: budget, balance and reset day come from Kiro's `/usage`, so Kiro used outside Quota Boss counts too, at the latest after a day.
  In between, the runner books the credits Kiro names for each run; a run without a number (for example a timeout) books 0.5.
  At 100% of the plan Kiro gets no more work, so add-on credits you bought are left alone. Kiro used elsewhere since the last
  daily check can make Quota Boss notice that late; set `caps` to stop earlier.
- `quota-boss providers models kiro` asks right away and shows the credit rate of each model. On the free plan only models at up to
  0.3 credits go on. If `/usage` fails, the plan known before stays; a plan name Quota Boss does not know counts as free.
- Data: on the free plan and on personal paid plans Kiro may use your prompts and code to improve its service. Quota Boss turns that off
  (`codeWhisperer.shareCodeWhispererContentWithAWS`) and telemetry too in the home it runs Kiro with. The preset still says it trains on data,
  so Kiro gets no work until you allow that (`quota-boss set training on`), or until you set `"kiro": { "trainsOnData": false }` in
  `~/.claude/quota-boss/config/providers.json`. On the free plan Kiro may store inputs for up to 60 days to detect abuse.
- It stays off until you turn it on. Read [Provider terms](#provider-terms) first.

## Antigravity

Google's [terms](https://antigravity.google/terms) allow "calling it as a tool or subagent from another harness" and "using the
Antigravity CLI in headless mode", which is how Quota Boss runs it (`agy -p`). It does not need `agy acp`, the interface for
editors.

- Data: Google uses your prompts and code to improve its products unless you change that in the Antigravity settings, so the
  preset says it trains on data and Antigravity gets no work until you allow that (`quota-boss set training on`). If you
  turned it off at Google, set `"antigravity": { "trainsOnData": false }` in `~/.claude/quota-boss/config/providers.json`.
- It stays off until you turn it on.

Once you turn it on, the default is Gemini 4 Hydrogen. Hydrogen and Gemini Helium are available on every plan.
Gemini 4 Neon and Carbon are available on paid Pro and Ultra. Gemini 4 Argon, Gemini 3.8 Flash and Claude Sonnet 4.6
are Enterprise only and stay off until `agy models` lists them for your account.

## Security

See [Security](../SECURITY.md) for network access, credential handling and file checks.

For the Codex host, Claude usage calls are always recorded. Fresh status-line data wins for 30 minutes;
otherwise the adapter uses an estimated counter of 200 calls per day. Configure `claude.quota` as an explicit
`counter` with your own budgets to override the estimate. See [HOSTS.md](HOSTS.md).

## Free and local provider examples

Ollama is an advanced option marked trainsOnData: false, separate from `/boss-setup`.
Kilo Free is off by default. Setup can install its CLI; no account or key was needed in testing. Kilo allows 200 anonymous free requests per hour per IP address. Free models may change. See [Kilo Gateway authentication](https://kilo.ai/docs/gateway/authentication). Kilo says Auto Free may send prompts and outputs to providers that log and use them for improvement. Do not send personal or confidential data.
Turn Ollama on with `/boss-local`, which asks for your installed model. Free API offers (OpenCode Zen, OpenRouter, Cloudflare, Cohere, Gemini, NVIDIA, Z.ai) are presets in the setup and in `/boss-add-api`. None is added unless you choose it. NVIDIA's trial terms allow evaluation only, with no production use or confidential code. They use official API keys, or no key at all for OpenCode Zen, and never web-cookie or subscription logins.
Example scores and training flags are conservative configuration declarations; check the selected service/model terms before changing them.

## Untested providers

Grok, Devin, Kiro, Antigravity, Gemini media, Junie Lite and JetBrains AI carry `"evidence": "docs"`.
Run `quota-boss providers test <id> [--model <registry-id>] [--effort <level>]` to verify file editing.
Each model test spends quota, runs in a disposable directory with a 180-second limit, and requires the expected file contents.
Disabled providers can be tested. Gemini media reads inputs and has no file-writing test. Self-tests do not count as verified quality feedback.

Turning on a paid docs-only provider globally in a terminal runs its self-test after install and login if needed. Each test spends quota.
A free or local provider skips the self-test. Its first real trivial jobs are the test, and a failed one closes its trial and hands the job back.
`use <id> on --no-test` only switches it on. Without a terminal, `use <id> on` prints how to finish in a terminal and names the install command if the CLI is missing.
A self-test pass is bound to that model and the CLI's resolved path, size and modification time. CLI changes require another test.

Paid docs-only models can do trivial work after the self-test. Normal work needs three verified trivial-or-higher passes; zero-cost free and local routes need one (`freeProbationPasses`). Critical work needs three verified normal-or-critical passes and registry scores as public evidence; this critical gate also applies to every pool except Claude and Codex. `probationPasses` changes the required count. Low-confidence workers also need that many verified normal or critical passes in the category before taking critical work.

Eligible subscriptions outside Claude and Codex can get trivial trial jobs while their quota is not tight.
Free routes win ties. Pay-per-token APIs get no trials. After a failed trial, the usual route gets the retry
in that category for an hour. Set `freeFirst.paidTrials` to `false` in `config/thresholds.json` to disable paid trials.

## Capabilities

`route --needs image,pdf --context 100000` filters every option, including fallback models. Inputs are `text`, `image`, `pdf`, `video` and `audio`; tools are `image-gen` and `web-search`. Unknown capabilities fail the filter. Model `inputs`/`tools` and worker support must both allow a need; `text` always works. CLI workers declare their handover support in `cli.inputs` and `cli.tools` (default: text only), and a template may take one `{input}` argument that `cli-run --input <file|YouTube URL>` fills (a YouTube link, or a regular file inside the working directory of a type the provider declares, at most 14 MiB; hidden files such as `.env` or `.git/*` are refused). `contextTokens` holds the documented context size; a model without it fails any `--context` need. A model with `specialist: true` only routes when the job needs one of its non-text inputs. `route --explain` lists what each route can actually accept.

Shipped: Claude and Codex workers read images (Claude also PDFs); Codex workers generate images with `$imagegen` (gpt-image-2, which counts 3-5 times a normal turn on the ChatGPT plan) and search the web with `--search live`; Claude self, `researcher`, `gpt-advisor` and Antigravity search the web. Only the free `gemini-media` route (Google's official `gemini-api` CLI with an AI Studio key, Gemini 3.8 Flash, off by default) takes video, audio and YouTube links. It takes one file per job. Its free tier trains on your data (outside the EEA, the UK and Switzerland) and has no image model and no Google Search. Use an AI Studio key from a project without billing: with billing on, Google charges per token although Quota Boss counts the route as free. Models without a documented context size never match `--context`.

## Provider terms

You use your own accounts under each provider's own terms, and you are responsible for following them. A breach can
get an account suspended. This is a summary from December 2026, not legal advice, so check the current terms yourself.

- **Your own accounts only.** One account per person. Do not share accounts or create extra ones to stretch limits.
- **Claude Code as the boss** uses the unmodified program signed in with your own plan, which Anthropic's
  [Claude Code terms](https://code.claude.com/docs/en/legal-and-compliance) allow. Advertised limits assume ordinary, individual use.
- **Claude as a helper under Codex** runs `claude -p` as a script. Anthropic's
  [consumer terms](https://www.anthropic.com/legal/consumer-terms) allow scripted access only with an API key or where
  Anthropic explicitly permits it. Set `ANTHROPIC_API_KEY` for the helper, or run `quota-boss use claude off`.
- **Google Antigravity** may be called from another tool: its [terms](https://antigravity.google/terms) and
  [FAQ](https://antigravity.google/docs/faq) allow the unmodified program in headless mode, also "as a tool or subagent from
  another harness" (checked 2026-12-30). Not allowed: using its login outside Google's program, turning it into a model
  proxy, or sharing accounts. A breach can suspend Antigravity access, not your Google account. By default Google uses your
  prompts and code to improve its products, and people may read them.
- **Kiro** allows ["automation in software development"](https://kiro.dev/faq/) but not "third-party automation harnesses (such as
  OpenClaw) that route requests outside of Kiro's native interfaces" (checked 2026-12-30). Quota Boss starts Kiro's own unmodified
  CLI in its documented headless mode, but Kiro does not name this case, and some users report accounts locked for unusual
  activity. Do not use an account you cannot lose.
- **GitHub Copilot** uses AI credits. Each worker run gets its own session id. Quota Boss reads the credits from
  `~/.copilot/session-state/<id>/events.jsonl`. Copilot used outside Quota Boss is not counted.
  The preset passes `--disable-builtin-mcps`. The runner sets `--max-ai-credits` from the model's routing cost.
  The default limit is 40 times that cost, capped at one fifth of the monthly budget, with a minimum of 30 credits.
- **ChatGPT through Codex** documents `codex exec` for scripts, and it reuses your saved login. OpenAI recommends an API
  key for automation and [says not to use a ChatGPT login in CI for public or open-source repositories](https://learn.chatgpt.com/docs/non-interactive-mode).
  Use that login on your own machine only, never on a CI runner.
- **OpenCode Zen** needs no key for its free preset. It starts with DeepSeek V4.1 Flash, whose provider, [according to OpenCode](https://opencode.ai/docs/zen/),
  keeps no data and does not train on it. It is free for a limited time. Other rated free models can join from the OpenCode list.
- **[OpenCode Go](https://opencode.ai/docs/go/)** is a paid OpenCode plan. Sign in with an API key in OpenCode, then run
  `quota-boss accounts opencode-go on` to use the rated models. Check Extra Usage in the console before routing work.
- **OpenRouter Free** starts with Flint v1.1 and also offers Nemotron Ultra. Other rated free models can join from the
  OpenCode list. The local counter defaults to 10 runs a day and rises to 200 when you turn on a paid OpenRouter
  account through `quota-boss accounts`. A daily limit you set yourself takes precedence.
  When OpenRouter answers "free-models-per-day" anyway, the route pauses until 00:00 UTC.
- **Other free API offers** are off until you add them. Each shows its limit and warning first. Gemini's unpaid tier
  is not used to train for users in the EEA, UK or Switzerland. Elsewhere Google may use content to improve products
  and humans may read it. NVIDIA NIM trial terms allow evaluation only, with no production use or confidential code.
  Cohere trial keys are not for production or commercial use. Z.ai's terms say developer API content is not used for
  training without agreement. Where we could not confirm a service's training policy Quota Boss treats it as if it
  trains on your data.
  Junie Lite and JetBrains AI are marked `trainsOnData: false`, although JetBrains' docs do not say whether Junie CLI data is used for training.
  JetBrains' [product data collection FAQ](https://www.jetbrains.com/legal/docs/terms/product_data_collection_faq/)
  says detailed code-related data sharing is on by default for non-commercial licenses (free accounts, likely student
  licenses too). Turn it off in a JetBrains IDE under Settings | Appearance & Behavior | System Settings | Data Sharing.
- **Free plans** can be limited, for example to testing, and some may train on your data. Check before relying on one.

## Send a provider report

Run `quota-boss providers report <id>` with your signed-in provider CLI.
Use `--model <registry-id>` to test one model. The self-test and coding task each make a CLI call that can count against your limit.
Open the issue link, name your plan, and paste or attach `quota-boss-report-<id>.md`.
