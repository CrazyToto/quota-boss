# Contributing

Thanks for helping! The most valuable contributions right now:

1. **Model scores** - follow [Model evidence](data/README.md). Append results or corrections to the evidence log.
   Run `node tools/evidence.js` and review the build with `node tools/build-scores.js --today YYYY-MM-DD --report`.
   Use `node scripts/quota-boss.js route --explain` to check the table after applying changes.
2. **New workers** - official subscription CLIs without an existing adapter.
   Register the pool in `config/providers.json` and its models in `config/models.json` and `data/catalog.json`.
   Reuse `cli-worker` where possible. Add a quota reader in `scripts/lib.js` if needed.
3. **Routing ideas** - see `docs/ROUTING.md`. Please include a test that shows the behaviour change.
4. **Bug reports** - include OS, Node version, `claude --version`, `codex --version` and `quota-boss status`.

## Ground rules

- Zero runtime dependencies, Node >= 18 built-ins only. Keep routing offline. Only the signed catalog refresh fetches data directly at runtime.
  Keep credentials in the provider CLIs.
- Hooks and the status line must never crash or slow down Claude Code: fail silent, keep them fast.
- Never automate websites or re-use subscription tokens outside their official CLI.
- `npm test` must pass on Windows, macOS and Linux (CI checks this).
- Keep text that is injected into the model context short - every token is paid for on every prompt.

Host adapters and local diagnostics are specified in [docs/HOSTS.md](docs/HOSTS.md). Add fixture-based
tests for new output formats; keep doctor tests on fake CLI responses and reserve quota probes for explicit `--probe`.

## Send a provider report

See [Send a provider report](docs/PROVIDERS.md#send-a-provider-report).

## Changelog entries

Record each change with `node tools/release.js add patch Fixed "Describe the change."`.
Choose patch, minor or major and a Keep a Changelog section; commit the generated `.changeset/*.md`.
Use `node tools/release.js status` to preview the next version and `node tools/release.js version --dry-run`
to preview release notes. Run `node tools/release.js version` to prepare the release.
