# Roadmap and known limits

Ideas for future releases and known limits. Nothing here is a promise or has a date.
Ideas and reports are welcome as issues.

## Ideas for later versions

- Install as a Claude Code plugin from a marketplace (`/plugin marketplace add`). Open: the installer also sets the
  status line, hooks in the user settings and the Codex side, which a plugin may not be able to do.
- Run the full three-arm benchmark with blinded reviews. See [the benchmark plan](../bench/README.md).
- Grok is untested, because no plan was available. If you have one, run `quota-boss providers test grok` and report
  the result.
- Unverified candidates: Tencent CodeBuddy, Cursor CLI, and Cerebras (it needs a verified payment
  method).
- Optional `rtk` as an external tool (its engine is BUSL). Fallback ideas from claude-code-router and LiteLLM.

## Known limits and open questions

- The parent check and the write are two steps, so a parent directory can be swapped for a link in between. A real fix
  needs directory descriptors, which Node does not offer portably.
- Offers with only a few real runs may be unreliable: Gemini Flash Lite has two, several others one. Cohere failed once with
  HTTP 422 after three passes, and Command A+ replaced a CI step it was told to insert before. Z.ai passed two of
  three.
- `codex-worker` runs Codex in the foreground, but Claude Code moved a 215 s run to the background after about 180 s,
  so the worker reported `ADVICE NEEDED` and the boss had to wait for the task. It worked, but the worker could wait
  for the task itself.
- `cli-run.js` enforces a 10-minute limit and kills Windows process trees with `taskkill /T /F`. `codex-run.js` has a
  45-minute timeout. Other adapters depend on their runner or the host.
- With many providers enabled, the session start comes close to the 9,900-byte hook budget. The table and the
  handoff notes move to the first prompt when they do not fit. Shorter rules would bring them back into the session
  start, but the rule text is tuned by benchmark, so shortening it needs a benchmark rerun.
- Some limit texts still come from OmniRoute's reported values.
- Several extra provider models have only one real call each. Their scores are provisional until outcomes are logged.
- A fresh session starts near 45k tokens. By estimate most of that is the host and the user's own tools, and only 1-2k
  is Quota Boss. This was not measured separately.
- With several Claude sessions in the same project, `route` and a mode change use the last model recorded for that project. Only the table
  at session start uses that session's own model. A resumed older Codex session in the same project can be mistaken
  for a newer one.
- All routing thresholds are estimates. Weighted tokens only approximate real subscription accounting.
