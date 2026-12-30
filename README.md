<div align="center">

<img src="https://raw.githubusercontent.com/CrazyToto/quota-boss/main/docs/assets/logo.svg" alt="" width="88" height="88">

# Quota Boss

**Use all your AI subscriptions at once, in one coding session.**<br>
Your best model is the boss: it plans, then runs subagents on Claude, ChatGPT / Codex, Copilot, Gemini, Grok and
free tiers in parallel,<br>routing each sub-task to the model that fits it and the plan that still has room.

[![npm](https://img.shields.io/npm/v/quota-boss.svg)](https://www.npmjs.com/package/quota-boss)
[![Platform: Windows, macOS, Linux](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-blue.svg)](#install)
[![Node.js 18+](https://img.shields.io/badge/node-%3E%3D18-brightgreen.svg)](package.json)
[![Dependencies: 0](https://img.shields.io/badge/dependencies-0-brightgreen.svg)](package.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

[Install](#install) · [Quick start](#quick-start) · [Commands](#commands) · [How it works](#how-it-works) · [Documentation](#documentation) · [Website](https://quota-boss.neocities.org)

![A real Claude Code session with boss mode on: the Opus boss plans a feature, runs a Codex worker for the tests and a Haiku worker for the docs in parallel while it writes the code, re-runs the tests and says who did what (waiting parts sped up)](https://raw.githubusercontent.com/CrazyToto/quota-boss/main/docs/assets/demo.gif)

</div>

Most people pay for two or three AI plans and use one at a time, while the others sit idle. Quota Boss puts them all
to work on the same task. It is a harness around **Claude Code** or **Codex**: it adds the rules, the workers and the
live quota numbers that turn your agent into an orchestrator. Your best model plans, decides and checks the results.
Everything else goes, often at the same time, to a subagent on one of your subscriptions (**Claude**, **ChatGPT / Codex**, **GitHub Copilot**, **Grok**,
**Google Antigravity / Gemini**, **JetBrains AI**), to **Perplexity** for research, or to a free offer such as
**Junie Lite**, **Devin's free model**, **Kiro's free plan** or a local model you have switched on. Outside critical work, when a free route is about as likely to succeed as a paid
worker, it gets the job, so your paid limits last longer. An untested free route can get a few trivial jobs to prove itself;
its own results decide after that.

- **All your plans work at once.** One task can use Claude, Codex, Copilot and a free model side by side, each on
  the part it does best, instead of you switching tools or picking one provider per prompt.
- **It orchestrates, not just routes.** The boss splits the task, hands out the parts as subagents, runs independent
  parts in parallel, checks every result and keeps the hard decisions for itself.
- **It saves Claude where it counts.** On a large benchmark task with the Claude 5-hour limit 75% used, the boss used
  29% less Claude and cost 13% less in total, with the same hidden test results ([numbers](#does-it-pay-off)).
- **It picks the model for each job.** Every pick weighs how important the task is, how good each model is at that
  kind of work, and how much quota you have left.
- **It knows your limits live.** On Claude Code the 5-hour and weekly limits are always on screen; Codex
  gets the routing table and quota at session start. A subscription that is running low gets less work.
- **It uses only the providers' official programs, signed in as you.** It never reads your keys or tokens, shares
  accounts or automates websites.

## Install

You need [Node.js](https://nodejs.org) 18 or newer and either [Claude Code](https://code.claude.com) or the [Codex CLI](https://github.com/openai/codex). Everything else is optional and offered during setup.

```bash
npx quota-boss@latest
```

This works the same on Windows, macOS and Linux. To see first what would change, add `--dry-run`. The installer backs
up your Claude Code settings, keeps your existing status line, and `npx quota-boss@latest --uninstall` removes
everything again. It asks whether to delete your settings too and asks about each program Quota Boss installed
itself; programs you already had, such as Graphify, are never touched.

The installer also adds the `quota-boss` command, so `quota-boss update` updates and sets up only what is new,
and `quota-boss uninstall` removes everything again. The command runs your installed copy, never a second one. A yes, in setup, after an update
or through `quota-boss use <id> on`, installs the CLI if needed, starts the login and runs the self-test (free
providers skip it and start with small jobs).

<details>
<summary>Other ways to install</summary>

- **From source:** `git clone https://github.com/CrazyToto/quota-boss && cd quota-boss && node install.js`. The same
  flags work: `node install.js --dry-run` and `node install.js --uninstall`.

</details>

## Quick start

1. **Set it up.** The installer starts setup in a terminal. Run `quota-boss setup` to repeat it.
2. **Choose the scope.** Setup enables boss mode globally for Claude Code. Use `/boss off` then `/boss on --project`
   to enable it only here. Codex setup applies to the current project. See [Hosts](docs/HOSTS.md).
3. **Work as usual.** The boss splits your task, hands out the parts, checks the results and tells you which model
   did what.

The step-by-step guide is in [docs/GETTING-STARTED.md](docs/GETTING-STARTED.md). If something looks wrong, run
`quota-boss doctor`: it lists each problem with its fix and spends no quota. To report a bug, paste the output of `quota-boss doctor --report` into the issue: it lists versions,
providers, self-tests and failure counts, never paths, names or keys.

## Commands

Inside Claude Code:

| Command | What it does |
|---|---|
| `/boss-setup` | Start the step-by-step setup |
| `/boss on [quality\|balanced\|frugal]` | Turn boss mode on for all projects, with a profile; add `--project` for this one only |
| `/boss off` | Turn it off globally or add `--project` for this project |
| `/boss status` | Show limits, mode, profile and workers |
| `/boss settings` | Show every setting with its current value and the command that changes it |
| `/boss route` | Show which model gets which kind of work right now |
| `/boss-add-api` | Add any API or free offer as a provider |
| `/boss-local` | Use a local model through Ollama |
| `/handoff` | Save notes so a fresh session continues where this one stopped |
| `/boss help` | List all commands |

In your terminal:

| Command | What it does |
|---|---|
| `quota-boss doctor` | Check the installation and list each problem with its fix |
| `quota-boss savings` | Estimate savings across all projects. Add `--project` for this one |
| `quota-boss handoff continue codex` | Print the first message to send in Codex from a saved handoff |
| `quota-boss catalog` | Show which benchmark ratings are in use and why provisional models are on or off |
| `quota-boss accounts` | List existing OpenCode accounts and show which are on |
| `quota-boss route --explain implementation normal` | Show every candidate model with its numbers and why it won or lost |
| `quota-boss use <provider\|model> on\|off` | Choose which subscriptions and models may get work |
| `quota-boss settings` | Show all settings, what each does and the command that changes it |
| `quota-boss config` | Change settings in an interactive list |
| `quota-boss update` | Install the newest version and set up only what is new |
| `quota-boss uninstall` | Remove Quota Boss again |

The installer puts `quota-boss` in a folder of your home that is already on PATH: `%APPDATA%\npm`, `~/.local/bin`,
`~/bin` or `WindowsApps` on Windows, `~/.local/bin`, `~/bin`, `~/.npm-global/bin` or your Node version's own folder
elsewhere. It keeps working when nvm switches Node versions. If no such folder is on PATH, the installer says so and prints
the `node "…/quota-boss.js"` form to use instead.
An older `npm install -g quota-boss` copy is removed on update, so only one version exists. All settings are explained in
[docs/SETTINGS.md](docs/SETTINGS.md).

## How it works

```
You ─► Claude Code (Opus = boss: plan, classify, delegate, verify)
        │  when limits move: "Claude 5h 41% wk 49% | Codex 5h 3% wk 12% | profile balanced | mode normal"
        ├─► codex-worker  ─► Codex ─► implements and runs tests
        ├─► gpt-advisor   ─► Codex read-only ─► independent second opinion
        ├─► sonnet-worker ─► Sonnet, larger implementation
        ├─► haiku-worker  ─► Haiku, small edits, tests, docs
        ├─► scout         ─► Haiku, code search
        ├─► Explore       ─► Haiku, replaces the built-in search agent
        ├─► reviewer      ─► Sonnet, reviews diffs
        ├─► cli-worker    ─► another official CLI: Copilot, Grok, Antigravity, Junie, Devin, Kiro, Kilo, OpenCode
        ├─► self-worker   ─► the boss model in a separate context for large or parallel jobs
        └─► researcher    ─► web search, or a ready-made prompt for Perplexity
```

For every sub-task the boss sets a **tier** (critical, normal or trivial) and a **category** (architecture, debugging,
implementation, review, research or mechanical). Quota Boss then scores every model you have:

```
utility = P(success) ^ alpha(tier, profile) / (job cost × quota price + relay cost)
```

- **P(success)** starts from a quality score per model and category, and is updated from the results the boss
  verifies. A failure counts up to twice while evidence is thin; that extra weight fades as outcomes pile up.
- **Quota price** rises when a subscription would run dry before its reset, and falls when plenty of quota is about
  to reset unused. It also evens out your plans: the one that will end its week emptier gets more of the work, unless
  that would cost far more.
- **Alpha** sets how much quality matters. Quality weighs more for critical work and cost weighs more for trivial work.
  The profile (`quality`, `balanced` or `frugal`) shifts it.
- **When a result fails its check**, the boss follows the escalation ladder. It tries more effort first when available.
- **Small jobs usually stay with the boss**, because handing over a few minutes of work costs more than it saves.
- **Jobs that need a special skill go to a model that has it**: images, PDFs, video, audio and YouTube links,
  image generation, web search or a large context. See [Capabilities](docs/PROVIDERS.md#capabilities).

The full algorithm is in [docs/ROUTING.md](docs/ROUTING.md). Model scores, prices and their sources are in
[docs/MODELS.md](docs/MODELS.md).

Weekly benchmark ratings update the scores automatically. When your provider's CLI lists an eligible model with a
rating, it can join the routing table between releases.

## Does it pay off?

Quota Boss hands down the work your expensive model does not need to do, and keeps the work where handing it over
would cost more than it saves. The numbers so far:

| Measurement | Result |
|---|---|
| Benchmark, large task with the Claude 5-hour limit 75% used (Opus boss) | **29% less Claude usage** than without boss mode and 13% less in total at list prices, with the same hidden test results. Codex did the build; the run took about twice as long. |
| Benchmark, medium task with the Claude 5-hour limit 75% used | Handing it to Codex saved no Claude, so the boss now keeps jobs of this size. |
| Benchmark, large task with quota to spare (Opus 5.5 boss, routing table built from public benchmarks) | **17% less Claude usage** than without boss mode, with the same hidden test results and about the same total cost. A GPT-6.2 Sol worker did the build; the run took about twice as long. |
| Benchmark, large task with an Opus 5.6 boss | With the Claude 5-hour limit 45% used, Codex did the build: **19% less Claude usage**, 3% less in total, about twice the time. At 10% used the boss keeps the work at about the same cost as without boss mode (+3%, within the spread). Same hidden test results. |
| Benchmark, small and medium tasks and a read-heavy change with quota to spare (Opus boss) | The boss keeps the work: about the same cost as without boss mode (-2% to +3%), same results. |
| Benchmark, nine questions over an 80 KB manual with quota to spare | **10% less Claude usage** with the same answers, about 20 s slower: the boss reads the sections it needs instead of the whole saved output. |
| Benchmark, Codex as the boss, small to large tasks | No extra cost at any size, same results. |
| Real work in this repository over 9 days (`quota-boss savings`) | Workers did 14% of the work. Estimate: **29% less Claude usage** than Opus doing everything, about 1.4 times the work per Claude limit. |

Most is handed down when a job is large and your Claude limit runs low. The benchmarks are small: two to five runs
per row, in short sessions. All numbers and the method are in [docs/BENCHMARKS.md](docs/BENCHMARKS.md), the harness is
in [bench/](https://github.com/CrazyToto/quota-boss/blob/main/bench/README.md), and `quota-boss savings` shows the numbers for your own work.

## Providers and free offers

| Kind | Examples | How it is used |
|---|---|---|
| Subscriptions | Claude, ChatGPT / Codex, GitHub Copilot, Grok, Google Antigravity (Gemini), JetBrains AI | Through each provider's official CLI, signed in as you |
| Research | Perplexity Pro | The boss writes the prompt and copies it to your clipboard; you paste the answer back with `/pplx-result` |
| Free CLI offers | Junie Lite, Devin, Kiro, Kilo, Gemini media | Junie Lite is preselected in setup. Devin starts with SWE-2 Flash on free accounts. Kiro runs Qwen3 Coder Next on its 50 free credits a month, and on a paid plan also Claude, GPT and Grok models. Gemini media (Google's `gemini-api` CLI) is the route for video, audio and YouTube links |
| Free API offers | OpenCode Zen, OpenRouter, Cloudflare, Cohere, Gemini, NVIDIA, Z.ai | Off until you choose them; each shows its limit and data warning first |
| Paid OpenCode accounts | OpenCode Go, OpenRouter with paid credit | Off until you choose them. Accounts that bill per token need a monthly budget |
| Local models | Ollama | `/boss-local` |
| Anything else | Any API with a key | `/boss-add-api` |

Claude, ChatGPT / Codex, Junie Lite, Devin and Kiro are tested end to end, the last two on their free plans. Copilot, Grok,
Antigravity, JetBrains AI and the paid OpenCode accounts are built from their official documentation and stay off until you
turn them on. Antigravity also needs permission to use training providers. A paid provider gets work after its self-test
passes on your machine; setup runs it for you. A free one starts with small jobs and earns more with each verified pass.

Free offers can take simple work instead of your paid quota. Some of them train on what you send, so those stay off
unless you allow them globally or for a project. Details are in [docs/PROVIDERS.md](docs/PROVIDERS.md).

> [!IMPORTANT]
> You use your own accounts under each provider's own terms, and following them is up to you. Terms differ and
> change. Read the summary in [Provider terms](docs/PROVIDERS.md#provider-terms) before you turn a provider on.

## Safety and privacy

- **No credentials.** Quota Boss never reads keys, tokens or cookies. API keys stay in OpenCode.
- **No dependencies.** Plain Node.js; the package pulls in no other npm packages. Quota Boss checks GitHub weekly for
  [signed benchmark ratings and provisional models](docs/MODELS.md#catalog). Use `quota-boss catalog off` or
  `QUOTA_BOSS_NO_CATALOG=1` to stop the downloads.
- **Opt-in, never from a repository.** Settings live in your home folder and count for all projects unless you add
  `--project`. A cloned repository cannot turn boss mode on or give consent to send data to a provider that trains on it.
- **Reversible.** The installer backs up your settings and removes exactly what it added.

The design principles, the trust boundary and how to report a problem are in [SECURITY.md](SECURITY.md).

## FAQ

**Does this share or proxy my subscription?**
No. Each tool runs through its own official CLI as you, on your machine. Quota Boss only reads quota numbers and
decides who does what.

**What does the boss cost?**
A session starts with about 800 tokens: short rules and one line that names the jobs to hand over right now. While the boss
keeps the work, nothing else loads. The full rules and the routing table, roughly 3,000 tokens, load the first time the
boss delegates or reviews, and right at the start while your Claude limit runs low. The limits, about 60 tokens, are
repeated only when they move by 5 points. In the benchmarks a boss session that kept the work cost about the
same as no boss mode; see [Does it pay off?](#does-it-pay-off)

**Does it work in the VS Code extension and the desktop app?**
Yes. Hooks, agents and commands live in `~/.claude`. The status line is a terminal feature; `/boss status` shows the
same information anywhere.

**Does it get in the way of other plugins and skills?**
No. When a skill, plugin or slash command brings its own workflow, the boss follows it and keeps the agents and
models it names. Tested with `feature-dev`, `code-review` and `explanatory-output-style` from the official
marketplace.

**Can Codex be the boss?**
Yes. `quota-boss on --host codex` manages a block in the project's `AGENTS.md`. See [docs/HOSTS.md](docs/HOSTS.md).

**Codex says "model not supported" or "requires a newer version".**
Update the Codex CLI with `npm i -g @openai/codex@latest`. Quota Boss marks the model as unavailable for 24 hours
and routes around it.

## Documentation

| Document | What is in it |
|---|---|
| [Getting started](docs/GETTING-STARTED.md) | Install, setup and first steps, one at a time |
| [Settings](docs/SETTINGS.md) | Every setting, what it does and when to use it |
| [Providers](docs/PROVIDERS.md) | Subscriptions, free offers, caps, adding an API, provider terms |
| [Routing](docs/ROUTING.md) | How a model is picked, and how to tune it |
| [Models](docs/MODELS.md) | Quality scores, prices and their sources |
| [Hosts](docs/HOSTS.md) | Claude Code, Codex or another agent as the boss |
| [Benchmarks](docs/BENCHMARKS.md) | What was measured, how, and the limits of those numbers |
| [Architecture](docs/ARCHITECTURE.md) | How the scripts, hooks and installer fit together |
| [Roadmap](docs/ROADMAP.md) | Ideas for later versions and known limits |
| [Security](SECURITY.md) | Design principles, trust boundary and reporting |
| [Changelog](CHANGELOG.md) | What changed in each version |

## Contributing

Contributions are welcome; start with [CONTRIBUTING.md](https://github.com/CrazyToto/quota-boss/blob/main/CONTRIBUTING.md). The most useful one needs no code: if you
use Grok, JetBrains AI, Antigravity or a paid Copilot plan, run
`quota-boss providers report <id>` and attach the file it writes to the issue it opens. Those numbers go into the
shipped routing table for everyone. Better model scores, a worker for another CLI and routing experiments with tests
are welcome too.

## Credits

Quota Boss builds on ideas from these projects. Thank you to everyone who works on them; no code was copied.

| Project | What it gave Quota Boss |
|---|---|
| [OpenRouter Auto Code](https://openrouter.ai/blog/announcements/auto-and-auto-code-routers/) | Cost per solved task, the asymmetric failure penalty, and trying more effort before switching models |
| [FrugalGPT](https://github.com/stanford-futuredata/FrugalGPT) | Model cascades |
| [aunysillyme/model-orchestrator](https://github.com/aunysillyme/model-orchestrator) | A selectable primary agent, doctor and stats |
| [OmniRoute](https://github.com/cheaper-inference/OmniRoute) | Output compression, terms-of-service tags, and its free-tier reference |
| [PAL MCP Server](https://github.com/BeehiveInnovations/pal-mcp-server) | Independent consensus between models |
| [Graphify](https://github.com/Graphify-Labs/graphify) and [codebase-memory-mcp](https://github.com/DeusData/codebase-memory-mcp) | Code graphs |

Quota Boss also relies on [OpenCode](https://github.com/anomalyco/opencode), which connects API providers and keeps
your keys, and on [models.dev](https://github.com/anomalyco/models.dev) for checking model ids.

## License

[MIT](LICENSE)

Not affiliated with or endorsed by Anthropic, OpenAI, Perplexity, GitHub, Google, xAI, JetBrains, Cognition, OpenRouter,
Cloudflare, Cohere, NVIDIA, Z.ai, Kilo, OpenCode or Ollama. Their names are used only to say which services this tool can
work with.

<p align="center">
<a href="https://www.claudeai.directory/launches/quota-boss"><img src="https://www.claudeai.directory/badge/quota-boss?theme=dark" alt="Quota Boss - Listed on Claude AI Directory" height="40"></a>
<br>
<a href="https://hol.org/registry/plugins/crazytoto%2Fquota-boss?utm_source=hol_marketplace&utm_medium=plugins_badge&utm_campaign=plugins&utm_content=crazytoto%2Fquota-boss&ref=plugin-author-40aff5ad"><img src="https://img.shields.io/endpoint?url=https%3A%2F%2Fhol.org%2Fapi%2Fregistry%2Fbadges%2Fplugin%3Fslug%3Dcrazytoto%252Fquota-boss%26metric%3Drelease" alt="HOL Guard"></a>
</p>
