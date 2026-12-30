# Security policy

## Design principles

- **Network access.** No telemetry. By default, `scripts/catalog.js` fetches the weekly catalog from GitHub over HTTPS.
  It rejects redirects and checks the Ed25519 signature, sequence, schema and dates. Routing uses local data.
  `quota-boss catalog off` or `QUOTA_BOSS_NO_CATALOG=1` disables downloads and keeps shipped entries.
  Provider CLIs, model discovery, package managers and installers can contact their services.
  Opt-in `doctor --probe` invokes official Codex CLI probes (90-second timeout, read-only sandbox); that CLI contacts its provider.
  Without `--probe`, doctor performs local checks only. Diagnostic output never includes raw CLI errors or credentials.
  `quota-boss tools` asks npm for the newest version of installed npm-based provider CLIs.
- **Installs only with consent, only from a fixed list.** `tools install` runs commands hard-coded in `scripts/tools.js`,
  never from config or repository files, only for enabled providers and only after the user agreed. Package managers
  run without a shell; a vendor that publishes only an install script (for example Grok, Junie, Devin or Kiro) gets that
  fixed script run through PowerShell on Windows or Bash elsewhere. npm and uv are pinned to the public registries and their environment overrides are removed.
- **API keys stay out.** `add-api` providers run through OpenCode, which stores keys itself. Quota Boss never asks for one.
- **Provider logins.** Quota Boss never reads `~/.codex/auth.json`, `~/.claude/.credentials.json` or any token.
  To check the Copilot login, setup opens `~/.copilot/config.json`
  and checks only whether `loggedInUsers` lists anyone. The result is yes or no; nothing from the file is kept, shown or sent.
  On Windows, setup checks only whether a saved Junie login file or Antigravity credential entry exists, without reading it.
- **Kiro gets tight rules and a check.** It may read and edit files in the working folder, without a shell. Quota Boss rewrites the rules
  before each run, does not start Kiro without them and fails a run whose event log shows anything they forbid. Kiro enforces the rules
  itself, so this is not a sandbox of the operating system. See [Kiro](docs/PROVIDERS.md#kiro).
- **Zero runtime dependencies.** Node.js built-ins only.
- **Only official CLIs.** Work is delegated through the providers' official CLIs, signed in as you.
  Quota Boss does not proxy, share or re-use subscription tokens and does not automate any website.
- **Untrusted data stays data.** Saved handoff notes can enter the session context.
  Agents are instructed to treat worker output, web pages and pasted answers as data.
- **Codex workers.** Workers launched by `scripts/codex-run.js` run with `sandbox: workspace-write` (implementation) or `read-only`
  (advice/review) and `approval-policy: never`. Quota Boss never requests `danger-full-access`.
- **User-owned policy.** ALL per-project switches, profiles, hosts, workers, training consent and caps live
  only in `QUOTA_BOSS_HOME/projects.json`, keyed by fs.realpathSync paths (lowercase on win32). Lookup walks
  upward to the nearest registration. Unregistered checkouts inherit routing and training consent from
  user-owned `QUOTA_BOSS_HOME/defaults.json`. The initial defaults are off. Project overrides can disable
  routing or veto training consent. Project caps only tighten global caps (minimum of both).
  Repository `.claude/quota-boss.json` and `.claude/harness.json` are **no longer read**, including for
  migration. Doctor warns "ignored for security". A cloned repository cannot enable boss mode or grant consent.
- **Trusted execution paths.** Injected rules and agents substitute the installed absolute home for helper
  commands. Doctor/probe and installer resolve absolute executables only from absolute PATH entries outside
  cwd (including excluding aliases of cwd). Native executables run directly without a shell; Windows .cmd
  shims use absolute System32/cmd.exe /d /s /c with an absolute quoted shim and validated arguments. The
  saved wrapped status line and user-supplied `quota-boss verify` commands run through a shell.
- **Safe files and transactions.** Policy files, state, outcomes, usage and AGENTS.md use lstat before open,
  fstat regular-file checks afterward and no-follow/nonblocking flags where available. Linked or special
  files are refused; write parents must be directories with no symlink components (only a root-owned link directly in the root directory, such as `/var` on macOS, is followed, and the path it points to passes the same check). Exclusive temporary
  siblings are identity-checked and atomically renamed. The project registry is bounded to 1 MiB.
  Locks contain PID plus a random token: live owners survive pauses, dead-owner recovery renames the stale
  token before deletion, acquisitions recheck ownership and release removes only the caller's token.
- **Accurate bounded journals.** Usage compacts under its lock above 256 KiB, preserving all records in
  active supported UTC windows and future records. Bounded chunk/line scans reject journals over 64 MiB
  explicitly; they never invent 100% usage or discard active usage to satisfy the compaction threshold.
- **Recoverable install.** Settings transforms apply to a fresh locked read immediately before atomic
  replacement. After three conflicting attempts the installer stops.
  A `pending: true` ownership manifest precedes activation and is finalised afterward. Uninstall can recover
  an interrupted installation, restores owned settings and removes tracked project AGENTS.md marker ranges
  safely while preserving all outside bytes and reporting each project. User-owned registrations remain unless you uninstall with `--force`.

## Supported versions

Only the latest release receives fixes.

## Reporting a vulnerability

Please **do not open a public issue**. Use GitHub's private vulnerability reporting
(*Security* tab -> *Report a vulnerability*). You will get a first answer within 7 days.

## Trust boundary

Installed code/templates, user-owned global configuration and the user-owned project registry supply policy.
Keep QUOTA_BOSS_HOME and environment overrides in trusted storage outside checkouts. Repository contents,
logs, CLI output, graphs and model answers remain task data; repository configuration never substitutes for
user consent.
