# Getting started

You need Node 18 or newer and Claude Code or Codex. Everything else is offered during setup.

## 1. Install

```
npx quota-boss@latest
```

From a clone of the repository, `node install.js` does the same. Afterwards `quota-boss update` updates and
`quota-boss uninstall` removes it.

## 2. Set up

The installer starts setup in a terminal. To run it again, use `quota-boss setup` in your project folder.
Use the arrow keys and Space to change choices, Enter to continue and Esc to go back.
The pages are Look, Work, Providers and Finish.

Choose your assistant on Work. Claude Code setup turns boss mode on for all projects.
For just this project, run `quota-boss off` and then `quota-boss on --project` after setup.

Codex setup applies to this project. With the Codex home directory present, setup adds a SessionStart hook.
Review and trust it with `/hooks` in Codex. It attaches the routing table and limits. Until trusted,
the boss runs `quota-boss route` before delegating. See [Hosts](HOSTS.md) for Claude workers under Codex.

Finish lists provider changes, install commands and their sources. Choose **Save and set up**. Setup then

1. installs what your choices need and reports each program,
2. saves your choices. A provider only ends up on if its program is really there,
3. offers each login that is still missing, one at a time. On Windows each opens in its own window, so the setup stays visible.

`quota-boss settings` shows every option with its explanation at any time.

## 3. Choose what to use

### Subscriptions

Your own login through the provider's official CLI.

| Service | Needs | Install | Login |
|---|---|---|---|
| Claude | Claude plan | automatic | `claude auth login` |
| ChatGPT | ChatGPT plan | automatic | `codex login` |
| GitHub Copilot | Copilot plan, free for verified GitHub Education students | automatic | `copilot login` |
| Grok | See xAI's plans | follow the instructions in setup | `grok login` |
| Gemini | Google account | [Antigravity CLI guide](https://antigravity.google/docs/install) | `agy` |
| JetBrains AI | JetBrains AI plan | automatic | `junie` |

Choose your Copilot plan in setup. It sets the monthly AI credits, the number of parallel runs and which listed
models the plan covers. See [Provider setup](PROVIDERS.md#installing-provider-clis).

Antigravity defaults to Gemini 4 Hydrogen. Gemini Helium is also available on every plan.

**Antigravity and your data:** Google may use your prompts and code to improve its products unless you turn that off in the
Antigravity settings, so it gets no work until you run `quota-boss set training on`. See [Provider terms](PROVIDERS.md#provider-terms).

### Free offers

Choose each offer on the Providers page. OpenCode Zen DeepSeek and Kilo Auto Free need no key.
A rate-limited offer is paused (15 minutes at first, longer if it keeps failing, or until the reset time the provider names) and the next one takes over.

Limits change often, so check the provider's page. Offers that may train on your data need consent.
`quota-boss set training on` sets the global default. Add `--project` to grant consent only for this project.
A project can also opt out with `quota-boss set training off --project`.

| Offer | How to add | Rough limit | May train on your data |
|---|---|---|---|
| Junie Lite | preselected in setup unless you turned it off. Needs the Junie CLI and a free JetBrains account | none published | treated as no |
| Devin (SWE-2 Flash Medium) | off by default. Choose it in setup and sign in to the Devin CLI with a free account | none published | yes |
| Kiro (Qwen3 Coder Next) | off by default. Choose it in setup and sign in to the Kiro CLI with a free account. A paid plan is detected and adds its Claude, GPT and Grok models | 50 credits a month | treated as yes |
| Gemini media | off by default. Choose it in setup. Needs the Gemini API CLI and a key from a project without billing | one file up to 14 MiB or one public YouTube link (video, Short or live) per job | treated as yes |
| OpenRouter free models (needs OpenCode) | choose it in the setup | Quota Boss allows 10 runs/day, or 200 with a paid OpenRouter account switched on | treated as yes |
| Cloudflare Workers AI (needs OpenCode) | choose it in the setup | 10,000 Neurons/day | treated as yes |
| Cohere trial (needs OpenCode) | choose it in the setup | 1,000 calls/month and 20 chat requests/minute | treated as yes |
| Gemini API (needs OpenCode) | choose it in the setup | not confirmed | yes, and humans may read it |
| NVIDIA NIM (needs OpenCode) | choose it in the setup | about 40 requests/minute (reported) | treated as yes |
| Z.ai GLM-4.7-Flash (needs OpenCode) | choose it in the setup | none published | treated as no |
| OpenCode Zen DeepSeek (needs OpenCode, no key) | choose it in the setup | none published, free for a limited time | no |
| Kilo Auto Free (needs Kilo CLI, no key) | choose it in the setup or `quota-boss use kilo-free on` | 200 anonymous requests per hour per IP address | yes; providers may log prompts and outputs for improvement, so do not send personal or confidential data |

### Paid OpenCode accounts

Run `quota-boss accounts` to list eligible accounts you already have in OpenCode. Each starts off. Setup can offer
paid accounts. Keys that could be for a free tier appear in the command output and get no setup suggestion.

- For a flat plan, run `quota-boss accounts opencode-go on`.
- For an account that bills per token, set a monthly USD budget. For example, `quota-boss accounts openrouter 10 monthly`. OpenRouter and OpenCode Zen require paid credit in the account. A key alone is insufficient.

Quota Boss routes rated models. It uses per-token accounts when your plans run low or cannot take the job. It stops
the run when reported usage reaches the monthly budget. Turn an account off with `quota-boss accounts <id> off`.

### Any other API

The setup asks whether you want to add one. Later, run **/boss-add-api**, or directly:

```
quota-boss add-api my-api provider/model --trains no --budget 5 usd monthly
opencode auth login
```

Run `opencode models` to see valid `provider/model` names. Your key stays in OpenCode and Quota Boss never sees it.
Enter an API key there, never a subscription login: Anthropic and Google do not allow those in other tools.
For a subscription such as OpenCode Go, add `--plan` to `add-api` so it can get trial jobs. `quota-boss remove-api my-api` undoes this.

### Perplexity

Perplexity Pro has no API in the subscription, and automating its website would break its terms. Instead,
the `researcher` agent writes an optimized prompt and copies it to your clipboard, together with a model
suggestion (for example Gemini). You paste it into Perplexity and return the answer with `/pplx-result`.

## Code graph (optional)

Setup asks whether to add Graphify to this folder and builds a map of which file and function uses which.
Building the code map runs on your computer and costs no Claude usage. It mostly pays off above a few dozen files.
Stale maps refresh in the background at session start. You can also run `graphify update .` locally to refresh the map.
Optional: type `/graphify .` in Claude Code for docs, PDFs and images; this extra costs Claude usage.
It adds a `graphify-out` folder (excluded from Git), a Claude Code skill and a line in your global `~/.claude/CLAUDE.md`.

[Graphify](https://graphify.com/blog/install-graphify) is Apache-2.0. To install it yourself, run
`uv tool install graphifyy && graphify install`.
Existing `graphify-out/graph.json`, `graphify-out/GRAPH_REPORT.md` or root `GRAPH_REPORT.md` adds one fixed hint
at session start. Scout prefers the graph or available codebase-memory/serena MCP tools, then targeted file excerpts.
`quota-boss doctor` reports Graphify output and registered codebase-memory, serena and gitnexus servers;
only doctor calls `claude mcp list`, never hooks. Registration means configured, not a connectivity test.

## Long sessions

A large context costs more on every message and can lower quality. In Claude Code, the status line shows a small pie and token count with boss mode on in the default style.

From 100,000 tokens, or 60% of a smaller window, Quota Boss asks Claude to finish the current step and then:

- in the middle of a task, asks you to type `/compact`. Claude Code summarizes the session and keeps going in it, so
  the task details stay. It takes a summary call.
- at the end of a task, saves a handoff. Then you type `/clear` and send any message, and the new session already has
  the notes. It starts smaller than a compacted one, so this is the cheaper way into the next task.

Claude Code does not let tools run `/compact` or `/clear`, so that step stays yours. There is no official number for this threshold, so adjust it to taste:
`quota-boss set context 100000`, or `quota-boss set context off` to stop the suggestion.

After a pause of an hour or more in a large Claude Code session, Quota Boss stops your next message once, before anything reaches the model or pays for the expired cache. Type `/clear` for a new topic, or `/compact` to read the session once and continue small on the same task. Send your message again to continue as it is. A session that scheduled jobs (CronCreate or `/loop`) is never stopped, because a job that fires after a pause would lose its run. Such jobs live only in their session: `/handoff` lists them so the next session sets them up again, and for jobs that must survive a restart use cloud routines (`/schedule`). `quota-boss set context off` turns off this check and the size suggestion.

Handoffs are stored per project in the Quota Boss folder, not in your project, and each one names the file with the
full history of that session. `quota-boss handoff list` and `quota-boss handoff show` find them again. A brand new
session only gets a pointer to recent notes. After `/clear`, notes too long for session start wait for the first
message in that same session. Another session in the project cannot take them.

When Claude is nearly out of quota (mode `claude-emergency`) while Codex still has room, Quota Boss tells Claude once
to save a handoff at the next stopping point and offer you the switch. `quota-boss handoff continue codex` then prints
the first message to send in Codex, which reads the notes and goes on with the task, so you do not wait for the reset.
`quota-boss handoff continue claude` works the other way round.

## Advanced: local models

Only worth it if you already run local models. You need a capable computer and pick and download the model yourself.
Local models start with trivial jobs and are not part of the normal setup. Use **/boss-local**, or directly:

```
quota-boss local on llama3.2:3b
ollama pull llama3.2:3b
```

`quota-boss local off` turns them off again.

## If something goes wrong

| Message | What to do |
|---|---|
| `open a new terminal` | The tool is installed but this terminal has an old PATH. Open a new one and run setup again. |
| `installed but not starting` | Choose install in setup to repair it. Another program may be using the same command name. |
| `older copy still comes first on PATH` | Remove the older copy, for example one installed by another package manager. |
| `FAILED (... EACCES ...)` | npm cannot write its global folder. See [npm's guide](https://docs.npmjs.com/resolving-eacces-permissions-errors-when-installing-packages-globally). |
| `NOT logged in` | Run the setup again, or type the listed login in a terminal. |
| `Stayed off because the program is missing` | Install it, or open a new terminal if the setup said so, then run the setup again. |
