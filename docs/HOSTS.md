# Boss hosts

quota-boss is host-agnostic: the routing core (`scripts/*.js`, `quota-boss route`) works for any agent.
A **host** is the agent the user talks to (the boss). Adapters connect a host to the core.

| Host | Status | Rules delivered via | Limits of the host itself | Workers |
|---|---|---|---|---|
| `claude-code` | full | SessionStart / UserPromptSubmit hooks | exact (status line) | codex-worker, haiku-worker, sonnet-worker, opus-worker, self-worker, gpt-advisor, scout, reviewer, researcher, cli-worker |
| `codex` | beta | managed block in `AGENTS.md` (project) + SessionStart routing table | exact (Codex session logs) | codex-subagent (native), claude-worker (`claude -p`), cli-worker |
| `generic` | basic | `quota-boss rules --host generic` prints a block to paste into any agent's instructions | counter | cli-worker |

## Choosing the boss

When the host reports no model, the router estimates the boss **model** within that host’s pool.
`bossScore = 0.6 * architecture + 0.4 * review` (scores from `models.json`). Within 0.5 of the best score, the cheapest model wins, because the boss thread is the main cost.
Routing uses the detected session model when available.

Claude Code 2.1.358 and later run Opus 5.6 and Sonnet 5.6 for the Agent-tool aliases `opus` and `sonnet`. The Opus and Sonnet
5.5 entries are `selfOnly`: an exact 5.5 boss is still detected as `self`, while workers use the 5.6 entries.
On Codex, `claude-worker` selects 5.6 through the same aliases with `claude -p`. Devin and JetBrains remain on 5.5.
Use `route --host claude-code|codex|generic` to inspect another host without changing the saved project host.

Delegation excludes disabled providers, providers marked `tos: avoid` and models marked unavailable in the last 24 hours.
The default host is `claude-code`. See [Settings](SETTINGS.md) for global defaults and project overrides.
Routing never picks the boss's own pool for delegated work when the host pool is saving quota
(Claude `save`/`emergency`, Codex `tight`/`exhausted`). Self work retains the critical fallback.

Doctor checks the current project's host: Claude hooks, status line and agents for `claude-code` (also when boss
mode is off), and a present, well-formed managed `AGENTS.md` block for an enabled `codex` host. A missing Codex
SessionStart entry produces an info line with `quota-boss on --host codex`; doctor cannot inspect hook trust. Generic hosts need
neither host CLI; an enabled provider can still require its CLI. Each issue gets one `Problem: ... Fix: ...` line,
and the last line gives the count or `No problems found.` Invalid configuration names its file.
Without `--probe`, doctor spends no quota.

`route` records trial offers in `state.json` so a later failure can be matched to the trial. When the reported
boss ID is unknown, route and the session table print `Note: boss model <id> is not in the registry; routing assumes
<label>. Add it to config/models.json to route exactly.` Doctor reports the same assumption as a problem.
The fallback uses the highest registered version of the same family in the boss pool (Claude: fable, opus, sonnet,
haiku; Codex: astra, sol, terra, luna), then the default boss pick if no family matches. Known IDs retain their routing.

## Codex host adapter

- `quota-boss on --host codex [profile]` registers settings in user-owned `QUOTA_BOSS_HOME/projects.json` and writes a managed block into
  `<project>/AGENTS.md` between `<!-- quota-boss:start -->` and `<!-- quota-boss:end -->` (create file if missing,
  never touch text outside the markers; `off` or switching hosts removes the block; malformed markers fail safely).
  AGENTS.md must be a regular file with no symlinked parents. The registry tracks managed blocks before they
  are written; installer uninstall removes each tracked marker range safely and reports each project. The block holds only the short boot lines (as on Claude Code) and the shell retry.
  Before the first delegation, review or
  CRITICAL change the boss runs `quota-boss rules --host codex`: RULES (host-neutral wording) + routing-table fallback + instructions
  for enabled workers only (Claude when enabled; cli-worker when an enabled provider routes through it, including Ollama).
  Global and project `use` switches apply. Provider/model switches and `local on/off` refresh all enabled registered Codex projects;
  missing directories or malformed markers are skipped with a note.
- `on` also merges a SessionStart command into `<CODEX_HOME or ~/.codex>/hooks.json` when the Codex home exists,
  preserving other hooks. It attaches only the routing table and limits line, using the boss model from hook stdin
  before the existing detection fallbacks. Output above 8,000 bytes becomes a command to run `route`.
  New or changed hooks are skipped until you review and trust them with `/hooks` in Codex; until then, run `route`
  before delegating. On Windows the entry also has a `commandWindows` form that starts with `&`, because Codex runs
  hooks in PowerShell there, where a command that begins with a quoted path fails. `off` keeps the user hook for other projects (disabled projects print nothing); uninstall removes
  only our entry and leaves an empty file in place. `config.toml` is never changed.
- `codex-subagent`: the boss spawns a native Codex subagent and names the exact model and reasoning effort from the table.
  It uses the same plan and sandbox as the boss, with no CLI relay. Outside hook input, the boss's own model is read from the newest interactive
  session log of the project, falling back to the top-level `model` in `config.toml`; `codex exec` runs and subagents are ignored.
  For headless Codex runs, set `QUOTA_BOSS_BOSS_MODEL` to a valid model ID to override detection.
- `claude-worker`: run `node "<QUOTA_BOSS_HOME>/scripts/cli-run.js" --provider claude --model <registry-id> --effort <level>` with the spec on stdin.
  The runner uses the official CLI with session persistence, a 10-minute process-tree timeout, JSON failure classification, token/cost reports and routing journals, just like `cli-worker`.
  This is scripted access, which Anthropic's consumer terms allow only with an API key or where it explicitly permits it.
  `on --host codex` warns about this. Set `ANTHROPIC_API_KEY` for the helper, or run `quota-boss use claude off`.
  Claude quota is then a `counter` source unless status line data is fresh (< 30 min). The fallback counts calls
  against an estimated 200-call UTC daily budget; configure an explicit Claude counter window/budget in
  `config/providers.json` to tune it. This estimate is not a provider-reported limit; the runner records usage
  only for a `counter` source, with no duplicate recording by the worker.

## Extra commands

- `quota-boss doctor [--probe]`: checks node version, `claude`/`codex` presence + versions, Codex CLI older than
  the version recorded in `models_cache.json` (`client_version`) -> "update Codex CLI", MCP registration
  (`claude mcp get codex`), install manifest, config validity, and code-intel registration (`claude mcp list`, doctor only).
  Graphify output is detected with file checks; codebase-memory, serena and gitnexus are reported from registered server names. If none are present, doctor prints the optional Graphify installation command without executing it. `--probe` (opt-in, costs a tiny bit of quota) sends
  "Reply with exactly: OK" to every rated Codex model and records `unavailable` outcomes for failed, timed-out, missing, or unsuccessful probes. Probes use a fixed argument array:
  `codex exec -m <model> -s read-only --skip-git-repo-check --ephemeral "Reply with exactly: OK"`,
  with a 90-second timeout per model. Without `--probe`, only local version, MCP and file checks run; raw CLI output is never printed.
- `quota-boss savings --details [--days N]`: also shows the pass rate per model x category from
  outcomes.jsonl - helps users tune `models.json`. Days must be 1-365 (default 30); outcome retention
  remains bounded to 90 days / 2000 records / 2 MiB. Counter journals compact under a lock above 256 KiB,
  retaining all active-window usage; bounded chunk scans have a 64 MiB ceiling and never invent 100% usage. The split represents
  recorded outcomes, not unrecorded routing suggestions; unavailable results do not count as pass/fail.
- `compact.js`: reads a command's output on stdin (e.g. `npm test 2>&1 | node compact.js`) and prints only what
  the boss needs (failing test names, first error + stack top, summary line), max 40 lines, 500 characters per line, from at most 4 MiB of input. Supports node:test, Jest/Vitest,
  pytest, Cargo, Go, TypeScript and ESLint output. Saves boss tokens.
- Providers get a `tos` field: `official-cli` (default for subscriptions used via their own CLI), `api`,
  `avoid`. Providers marked `avoid` are never routed automatically.

Use `quota-boss rules --host claude-code|codex|generic` to inspect each adapter. Claude hooks run only for
the `claude-code` host. For example: `npm test 2>&1 | node "<QUOTA_BOSS_HOME>/scripts/compact.js"`.

## Local CLI use

`quota-boss verify [--fresh] -- <command...>` reuses passing test evidence for the same Git revision
for six hours (up to 50 entries); `--fresh` forces a run. `--log <model> <category> <tier> [--effort <level>]`
records the run's pass or fail as feedback. A cached pass can be logged once if it was saved without feedback.

Set `QUOTA_BOSS_HOME` to override `~/.claude/quota-boss`.
The Claude Code slash command is `/boss on`. The installer adds the `quota-boss` command to a folder of your home that is on PATH. Without such a folder, use
`node ~/.claude/quota-boss/scripts/quota-boss.js <command>`.
