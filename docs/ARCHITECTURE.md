# Architecture & implementation spec

Quota Boss routes work from Claude Code, Codex or a generic host by task importance, model quality and remaining quota.

## Hard constraints

- **Zero runtime dependencies.** Node >= 18 built-ins only.
- **No telemetry.** Routing reads local data. The signed catalog refresh uses HTTPS. Provider CLIs, package managers,
  installers and the browser opened for an approved report can contact external services.
- **Never read credential files.** Provider CLIs handle their own logins. Setup may only check that a login file exists. See [Security](../SECURITY.md).
- **No `eval` or `new Function`.** The saved status line uses `shell: true`, as does `quota-boss verify` on POSIX. Verification uses the system command shell on Windows.
- **Cross-platform**: Windows, macOS, Linux. Use `path.join`, never hard-code `/` or `\`. In commands written to
  settings.json use forward slashes and double quotes around paths.
- Hook failures must not interrupt the host. An active session can warn that the table is missing.
- **Atomic writes**: write to an exclusive temporary sibling, then rename.
- **Sanitize quota and model labels**: only numbers, known enum values, and labels from
  `models.json` (strip to `[\w .\-()/]`, max 40 chars). Never echo raw file contents from logs.
- **Bounded reads**: when scanning Codex session logs read at most the last 512 KiB of a file and at most the
  10 newest files.

## Paths

| Name | Default | Env override |
|---|---|---|
| CLAUDE_DIR | `~/.claude` | `CLAUDE_CONFIG_DIR` |
| CODEX_DIR | `~/.codex` | `CODEX_HOME` |
| QUOTA_BOSS_HOME | `CLAUDE_DIR/quota-boss` | `QUOTA_BOSS_HOME` (`HARNESS_HOME` deprecated fallback) |
| state file | `QUOTA_BOSS_HOME/state.json` | |
| user config | `QUOTA_BOSS_HOME/config/models.json`, `QUOTA_BOSS_HOME/config/thresholds.json`, `QUOTA_BOSS_HOME/config/providers.json` | |
| installed defaults | `QUOTA_BOSS_HOME/defaults/` (refreshed on install, separate from user overrides) | |
| source defaults | `config/` in the checkout | |
| global choices | `QUOTA_BOSS_HOME/defaults.json`, `QUOTA_BOSS_HOME/config/use.json` | |
| project registry | `QUOTA_BOSS_HOME/projects.json` (user-owned) | |

Config loading: user models replace shipped entries by key. Thresholds merge leaf by leaf.
Provider fields merge by id; global caps merge by window. Effective project caps are the minimum of
user/global and project caps (null/off means 100% at that layer). See [PROVIDERS.md](PROVIDERS.md).

## Trusted project registry

All per-project settings live exclusively in the user-owned `QUOTA_BOSS_HOME/projects.json`, a JSON object
keyed by `fs.realpathSync(projectDirectory)`, case-normalised to lowercase on win32. Each value can store overrides such as

```json
{ "enabled": true, "host": "claude-code", "allowTrainingProviders": false, "profile": "balanced", "caps": {}, "managedAgents": false }
```

Unregistered projects inherit `QUOTA_BOSS_HOME/defaults.json`. The initial defaults are OFF and no training consent.
Starting at hook stdin cwd or the CLI's cwd, lookup resolves the real directory and walks to the filesystem root.
The nearest registration overrides the global defaults, including an explicit OFF. Aliases share one registration.
`on`, `off` and `set profile|training|context` change global defaults unless given `--project`.
For a Codex host, `on` and `off` are project-specific. Project cap commands update the nearest registration (or cwd when none exists). Registry writes reread under an
ownership lock; managed AGENTS.md changes remain inside that same lock. They atomically replace the file, and reject results larger than 1 MiB; registry reads have the
same byte ceiling.

Repository files `.claude/quota-boss.json` and `.claude/harness.json` are **no longer read**, including for
migration. They cannot enable routing, grant privacy consent, choose profiles/hosts/workers, or set caps.
Doctor reports their presence as "ignored for security" without opening their contents.

Installed code, installed instruction templates, user-owned global configuration and the project registry
form the trusted policy boundary. A checkout supplies task data. Generated rules and agents reference installed
absolute helper paths, replacing `{{QUOTA_BOSS_HOME}}` at installation or hook runtime. They never execute
project-relative helper scripts. Environment path overrides are user configuration and must point to trusted
user-owned locations.

All configuration, state, outcome, usage and AGENTS.md reads reject symbolic links and non-regular files
before opening, then check the opened descriptor with fstat. Nonblocking/no-follow flags are used where
available. Writes check every destination parent for directory symlinks, reject existing special targets,
create exclusive sibling temporary files with PID plus random suffix, and verify their identity before rename.
This also applies to installer settings, manifest and managed markdown. AGENTS.md is untrusted project text:
only the managed marker range is changed; malformed ranges abort and outside bytes are preserved.

## Data sources

- **Claude quota**: the status line receives JSON on stdin; use `rate_limits.five_hour.{used_percentage,resets_at}`
  and `rate_limits.seven_day.{...}` (epoch seconds). Fields may be absent. Persist to state `claude` with
  `updated_at` (ms, refreshed only by a valid percentage observation). Keep previous values if absent in the current input.
- **Codex quota**: newest `CODEX_DIR/sessions/**/*.jsonl` (date directories `YYYY/MM/DD` descending, then timestamped filenames descending; stop at ten). Other layouts
  use an mtime fallback bounded to 5000 entries. Lines are JSON; compare event timestamps across logs where
  `payload.type === "token_count"` and `payload.rate_limits` has usage. Ignore buckets other than `codex` when named. Use the newest valid event. Use `rate_limits.primary` (5h window:
  `used_percent`, `window_minutes`, `resets_at`) and `rate_limits.secondary` (weekly). Record the line's
  `timestamp` as `observed_at`. If a window's `resets_at` is in the past, treat used as 0.
- **Available Codex models**: `CODEX_DIR/models_cache.json` -> `.models[]` with `slug`, `display_name`,
  `description`, `visibility` (`"list"` = user-visible). Used to accept Codex model ids in `feedback` and `verify --log`.

- **Model discovery**: `scripts/discover-models.js` saves CLI listings in `QUOTA_BOSS_HOME/plan-models.json`.
  `scripts/catalog.js` checks for the signed weekly catalog in the background. It verifies the signature, sequence,
  schema and dates before accepting a download. See [activation rules](PROVIDERS.md#model-discovery-and-catalog).

## Modes

```
claudeMode: emergency if c5h >= claude.emergency or cWeek >= claudeWeekly.emergency
            save      if c5h >= claude.save      or cWeek >= claudeWeekly.save
            normal    otherwise
codexMode:  exhausted if x5h >= codex.exhausted or xWeek >= codexWeekly.exhausted
            tight     if x5h >= codex.tight     or xWeek >= codexWeekly.tight
            normal    otherwise   (unknown data => normal, flagged "codex data unknown")
```
Combined label: `normal`, `save`, `emergency`, `codex-tight`, `codex-exhausted`, or a combination such as `save+codex-tight`. Reached caps add `capped:<id>`.

## Routing (`scripts/route.js`)

The current pace-aware probability/utility algorithm is specified in [ROUTING.md](ROUTING.md).
By default, the extra weight given to failures fades as verified outcomes accumulate.
Both runners accept `--size small|medium|large`. Timing estimates normalize sized runs to a medium job.
Provider ids are model pool ids. Disabled/unknown providers do not participate. Caps rescale usage and
history before modes and pricing; reached caps exclude delegation with `capped:<id>`. Caps do not exclude
the boss's self work, which retains its original live-quota emergency fallback. Generic providers using
`cli-worker` route via `cli-worker:<id>`. Usage appends and compaction share an ownership lock. See the journal retention rules below.
`via` names the worker. The boss uses `self`. Claude Code can use `opus-worker`, `sonnet-worker`, `haiku-worker`,
`reviewer` or `researcher`. It uses `gpt-advisor` for Codex review, research and architecture, and `codex-worker`
for other Codex jobs. A Codex host uses `codex-subagent` for Codex and `claude-worker` for eligible Claude models.

Claude Code 2.1.358 or later maps `opus` and `sonnet` to Opus 5.6 and Sonnet 5.6. Their Claude Code 5.5 entries
are `selfOnly`. Use `quota-boss route --host claude-code|codex|generic`
to inspect another host.

Each row carries `tier, category, model, label, pool, via, effort, belowThreshold` and its ladder. `formatTable(result)` prints a compact table.
On Claude Code, `routeTable(params)` adds a `[large:Model(worker,effort,model=id)]` hint to medium `self` rows when a large job would use a worker; the hint omits its ladder.

Workers that need the same files can use separate `qb/<name>` branches in the sibling `<repo>.qb-worktrees/<name>` folder. `worktree add` prints the optional handover `WORKDIR:`; runners accept it as `--cwd` while keeping project config in the main folder. `worktree merge` squashes changes into the main folder for review, one check and a commit; conflicts keep the copy. `worktree list|remove|clean` manage copies, keeping work unless `--force` is given.

## Scripts

| File | Behaviour |
|---|---|
| `scripts/lib.js` | paths, safe JSON read, atomic write, config loading/merge, project config lookup, state read/write, `readCodexLimits()`, `readCodexModels()`, `computeModes()`, `sanitizeLabel()`, `formatReset(epochSec)` (local `HH:MM`, or `Mon HH:MM` if > 24h away) |
| `scripts/statusline.js` | read stdin JSON, persist Claude limits, print one line in the style saved in `QUOTA_BOSS_HOME/config/statusline.json` (`minimal` by default, with logos and names on). The other styles are `rounded` and `classic`. Classic also lists capped or counted providers. With boss mode off, `quota-boss set statusline always` keeps the quota display visible. If `QUOTA_BOSS_HOME/wrapped-statusline.json` has `{command}`, run it with the same stdin (`spawnSync`, `shell: true`, timeout 2000 ms - the user's own previous status line command) and print its output first, then ours on the next line. |
| `scripts/hook-session.js` | With `--host codex`, print the table and limits or a `route` command above 8,000 bytes. Claude Code gets the short start in the default tiny mode with normal quota, plus one line with the jobs to hand over now. Otherwise it gets full rules, the table and limits. |
| `scripts/codex-hooks.js` | Locked, bounded, atomic merge/removal of our SessionStart entry in `CODEX_DIR/hooks.json`; `on --host codex` adds it, `/hooks` trust is required in Codex, `off` keeps it, uninstall removes it. Foreign entries survive; empty files are retained. |
| `scripts/hook-prompt.js` | UserPromptSubmit prints limits when a number moved by 5 points or the words changed, names the jobs to hand over again when they changed, and refreshes the table on a mode change. It keeps the last mode for up to 50 sessions. |
| `scripts/hook-agent.js` | Claude Code PreToolUse hook for agents, reads, Bash and edits. It can rewrite runner heredocs and remind the boss to hand over a large job, only while the table gives large builds to a worker. Agent/Task: in an enabled tiny project, a Quota Boss worker handover before the full rules are loaded (or after a compaction) is denied with the rules as the reason. Read: in an enabled Claude Code project, a read that covers 40 KiB or more of a saved tool output of this session (`<transcript>/tool-results/`), whole or as a line range, is denied with a hint to Grep it or read a smaller range. Fails silent. |
| `scripts/quota-boss.js` | CLI used by `/boss`. See `quota-boss --help` and `quota-boss providers guide`. |
| `scripts/pplx.js` | Perplexity manual bridge. `ask [--model <hint>] <prompt...>` (or prompt from stdin): writes `QUOTA_BOSS_HOME/pplx/pending.md`, copies prompt to clipboard (`clip` on win32, `pbcopy` darwin, `wl-copy` then `xclip -selection clipboard` linux; spawn with argument arrays + stdin, no shell), prints instructions. `result` reads answer from stdin, saves to `QUOTA_BOSS_HOME/pplx/<timestamp>.md`, clears pending, prints the saved path. |
| `install.js` | see below |

## Handoffs

Claude Code has a 9,900-byte session start budget. A table or handoff that does not fit waits for the first prompt.
After `/clear`, pending notes are keyed by project and session ID. Another session in the project cannot take them.

When Claude enters emergency mode and Codex has known quota left, the prompt hook suggests `/handoff` once.
`quota-boss handoff continue codex` or `quota-boss handoff continue claude` prints the first message to send in the other tool.

## Installer `install.js`

`node install.js [--dry-run] [--force] [--mcp | --no-mcp] [--uninstall [--scan <dir>]]`

1. Install scripts, agents and templates under `QUOTA_BOSS_HOME`. Refresh shipped defaults separately from user overrides.
2. Copy `agents/*.md` -> `CLAUDE_DIR/agents/`, `commands/*.md` -> `CLAUDE_DIR/commands/`. Each shipped file
   contains the marker `<!-- managed-by: quota-boss -->` (the old `<!-- managed-by: harness -->` is also managed). Overwrite only files with the marker (or `--force`);
   otherwise skip and report.
3. Back up existing Claude settings in `CLAUDE_DIR/backups/`.
4. Merge settings and preserve unknown keys.
   - `statusLine`: if an existing one is not ours, save `{command}` into `QUOTA_BOSS_HOME/wrapped-statusline.json`.
     Set the status line to run `scripts/statusline.js` with a refresh interval of 30 seconds.
   - Add or update SessionStart, UserPromptSubmit and PreToolUse. New hooks have timeouts of 10, 10 and 5 seconds respectively.
5. Lock the whole installer transaction with `CLAUDE_DIR/quota-boss-installer.lock` and reload manifest
   ownership inside it. Hold the exclusive PID/token lock `settings.json.quota-boss.lock` for the whole
   read-modify-write. Apply the transform to freshly read settings and persist the manifest with
   `pending: true` and hook/status ownership before activation. Immediately before rename, after checking
   the temporary file, compare source mtime, size and SHA-256. Re-read and re-apply on conflict, for at most
   three commit attempts, then abort clearly. Unknown keys survive. Claude Code itself does not honour
   our lock: this minimises the race window but cannot eliminate external edits between comparison and rename.
6. MCP bridge (opt-in with `--mcp`, only for old Codex CLIs that still ship `codex mcp-server`; current
   workers use `scripts/codex-run.js` -> `codex exec`): resolve Claude/Codex from absolute PATH entries outside cwd. Run absolute
   native executables directly with `shell: false`. Windows .cmd shims use absolute System32/cmd.exe with
   `/d /s /c`, an absolute quoted shim and validated arguments, never bare-name lookup. Register an absolute
   Codex executable; Windows shim registrations use the installed `run-cli.js` adapter through the absolute
   Node executable. Every settings hook/status command quotes the absolute installation-time process.execPath
   using forward slashes; existing managed commands are upgraded. Doctor reports "node path in settings no longer exists - rerun install" if it disappears.
   Journal `mcpPending: true` before adding the server. On the next install/uninstall reconcile it with
   `claude mcp get codex`; skipped MCP work retains the journal. Finalise with `pending: false`.
7. Install the `quota-boss` launcher when a suitable directory on PATH is available. Start setup in a terminal.
   Running the installer twice changes nothing the second time except the backup.
8. `--uninstall`: remove our Codex SessionStart entry from `CODEX_DIR/hooks.json`, keeping foreign hooks and
   retaining empty files. Using the manifest, remove our Claude hook entries and status line (restore wrapped one), remove
   managed agent/command files, `claude mcp remove codex --scope user` only if we added it. Remove the launcher. In a terminal, ask whether to delete settings and whether to remove tools installed by Quota Boss.
   `--force` deletes settings, state and project registrations. Scan all projects.json entries for AGENTS.md markers, including
   entries without managedAgents tracking. With `--scan <dir>`, also search below that root (max depth 6,
   max 5000 entries, symlinks skipped). Remove only marked blocks under the registry lock, preserving
   outside bytes. Report missing tracked projects as "already gone" and skip them. Recommend --scan
   for pre-upgrade installs whose projects may be untracked.
9. `--dry-run`: print the plan, change nothing.

## Tests (`test/*.test.js` and `bench/*.test.js`, `npm test`)

Use temp dirs + the env overrides; never touch the real home. Cover: Codex log parsing (incl. expired windows,
missing data, big files), mode computation, routing (critical picks best, frugal picks cheap, emergency excludes
claude, codex exhausted, workers off), statusline persistence + output, hooks off/on/mode change, quota-boss CLI,
installer merge idempotency + uninstall + preserving unknown settings keys + wrapped status line, sanitizer.

## Hosts and concurrent state

See [HOSTS.md](HOSTS.md) for all adapters and commands. Installed copies include worker instructions
under `QUOTA_BOSS_HOME/agents/` so Codex rules can be generated without the source checkout.
The installer replaces both `{{QUOTA_BOSS_HOME}}` and deprecated `{{HARNESS_HOME}}` in managed markdown.

State writes are read-modify-write transactions under `state.json.lock` (exclusive create, mode 0600).
Each lock contains a PID and random ownership nonce. Retry every 10 ms for about 200 ms using a monotonic
clock; contention returns silently for state hooks. A live PID is never evicted because of elapsed time.
A confirmed dead owner can be recovered by atomically renaming its lock to a unique quarantine name before
deleting it. Recovery is serialised per observed token and rereads that token; acquisition rechecks ownership.
Reclamation claims carry PID/nonce in owner.json. Dead owners or claims older than 10 seconds can be
quarantined and recovered, including old empty orphan claims. Reclaimers check claim ownership before
renaming the lock, and release only their own claim. Release only removes the caller's token. The same protocol protects project, provider, usage and installer
settings transactions. Each state writer rereads inside the lock and merges only owned fields: status line owns
Claude and history.claude; Codex discovery owns history.codex; hooks own their session entries (max 50).

Usage journals compact under their lock once they exceed 256 KiB, retaining every valid record in the longest
supported active UTC window, including Claude's fallback, plus future records. Reads scan bounded 64 KiB
chunks and 1024-character lines, with a 64 MiB journal ceiling; exceeding it reports an error rather than fake
100% consumption. Active records are never dropped just to meet the compaction threshold. Expired records
are removed and reset windows show actual usage, including zero. Outcome reads retain their existing
2 MiB / 2000-record / 90-day limits. Hooks remain silent on all file or lock failures.

## Codex workers (`scripts/codex-run.js`)

Codex workers call
`node <QUOTA_BOSS_HOME>/scripts/codex-run.js --model <id> [--effort <e>] [--sandbox read-only|workspace-write] [--resume <id>] [--category <c> --tier <t>] [--size small|medium|large]`
with the prompt on stdin. It validates every argument (never `danger-full-access`, never approval bypass), starts
Codex without a shell (npm's JS entry point via the trusted Node binary on Windows), passes
`approval_policy=never`, returns one status line (`ok|FAILED`, model, effort, sandbox, seconds, session id) plus at
most 60 lines of Codex's final message, and logs the model, category, tier, optional size, sandbox, time and result to
`QUOTA_BOSS_HOME/runs.jsonl` for latency learning. The timeout is 45 minutes. `--resume` continues the same Codex session (`codex exec resume`).
