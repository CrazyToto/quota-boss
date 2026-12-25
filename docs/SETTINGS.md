# Settings

Run `quota-boss settings` to see every setting with its current value, what it does and the command that changes it;
providers and caps follow.
Global routing defaults live in user-owned `QUOTA_BOSS_HOME/defaults.json`. They cover boss mode, host,
profile, training consent and context hints. Codex host activation is per project. Project overrides live
in `QUOTA_BOSS_HOME/projects.json`, keyed by real path (lowercase on Windows). Lookup walks up from cwd
to the nearest registration and applies its overrides to the global defaults.
Project caps can only tighten global caps. A cloned repository cannot enable routing or grant training consent.

<!-- settings-help:start; generated from config/settings-help.json -->
| Setting | What it does | Quality | Quota | When to use |
|---|---|---|---|---|
| `enabled` | Turn task routing on or off for all projects; add --project for this project only. | → | saved | Turn it on when you want the boss to share work across your available tools. |
| `profile` | Quality favors stronger answers, balanced shares the trade-off, and frugal favors lower quota use. | ↑ | used | Choose quality for difficult work, balanced for everyday work, or frugal when quota is scarce. |
| `host` | Choose the assistant you talk to: Claude Code, Codex, or another tool using generic instructions. | → | same | Choose the tool where you are working; this changes how routing instructions and workers are delivered. |
| `training` | Permit enabled providers marked as training on your data to receive project tasks. | → | saved | Leave it off unless you accept those providers using the project prompts and code for training. |
| `providers.enabled` | Enable or disable a provider globally so its models can enter project routing. | → | same | Enable only providers you have configured and accept; training providers also need project permission. |
| `caps` | Limit the percentage of each provider window available for delegation and raise its routing price as usage approaches that cap. | → | saved | Set a lower cap to reserve quota for other work; project off preserves any global cap. |
| `statusline` | Show the Claude and Codex quota numbers everywhere or only where boss mode is on. | → | same | Show quota numbers everywhere or only with boss mode. |
| `statusline-style` | minimal: thin coloured bars; rounded: bars in soft pills with round ends (needs a Nerd Font); classic: the compact text line. | → | same | Pick the look you find easiest to read. |
| `statusline-logos` | Show a symbol for Claude and Codex in the status line. | → | same | Turn off when your terminal font shows the symbols badly. |
| `statusline-names` | Show the names Claude and Codex in the status line. With symbols and names off, the letters C and X are shown. | → | same | Turn off for a shorter line. |
| `context` | Suggest a handoff from this token count; also stops a message once after an hour-long pause in a large session. | → | same | Suggest a handoff from this token count; also stops a message once after a pause of an hour or more in a large session, before the expired cache is paid for. Turn both checks off with context off. |
<!-- settings-help:end -->

`quota-boss set profile quality|balanced|frugal` chooses the profile. Profile and context changes apply globally unless you add `--project`.
On a Codex project the profile stays local.
`quota-boss set training on|off` changes the global consent default. Add `--project` to change consent for this project.
`quota-boss set context <tokens>|off` sets the handoff suggestion threshold and controls the check that stops a message once after an hour or more away from a large Claude Code session, before paying for its expired cache.
The status line shows only in projects with boss mode on. `/boss set statusline always` keeps the Claude and Codex numbers
visible everywhere, and `/boss set statusline boss` goes back to the default. This choice applies to all projects.

The look is your choice too, for all projects: `/boss set statusline-style minimal` (thin coloured bars, the default),
`rounded` (bars in soft pills with round ends; needs a Nerd Font) or `classic` (the compact text line).
`/boss set statusline-logos on|off` and `/boss set statusline-names on|off` show or hide the Claude and Codex symbols and
names; with both off the letters C and X are shown. With boss mode on, a small pie (`○ ◔ ◑ ◕ ●`) shows how full the context is.
Training consent is off by default. A provider without quota data cannot enforce a usage cap.

The signed [model catalog](MODELS.md#catalog) downloads weekly by default. Use `quota-boss catalog off` to keep
only the shipped entries, or `quota-boss catalog on` to resume downloads.

## Suggestions

When a change would clearly help, the session start and `quota-boss status` name it, for example `set profile frugal`
when the Claude week is at least 80% used, `set profile balanced` when frugal saves nothing, or `use <id> off` for a provider
that failed three recent jobs without a pass or whose CLI is missing. The boss proposes the command once; it never changes
a setting itself. A session start repeats a suggestion only after a day, or when its condition went away and came back, and
leaves it out when the start is already full. Codex sessions do not get them at the start: `quota-boss status` always lists the
current ones.

## Choose which subscriptions and models are used

Use one switch for delegation choices:

```sh
quota-boss use
quota-boss use grok on
quota-boss use gpt-6.1-terra off --project
```

`use <provider-id|model-id> on|off` applies globally unless you add `--project`.
A global `on` can enable a model that ships off. Projects can only restrict global choices; project `on` removes a project restriction.
Local models still use `quota-boss local on <model>`.
The boss keeps running on its own model; these switches control delegation. Its current model remains available for `self` work.
