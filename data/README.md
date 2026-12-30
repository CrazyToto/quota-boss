# Model evidence

The routing scores in `config/models.json` are built from the files in this folder. Every number has a source, a version and
a date, so anyone can check it, re-run the build and see why a route changed.
`node tools/evidence.js` validates the catalog, benchmark definitions, evidence and traits;
`npm test` runs the same check.

| File | Holds | Edited |
|---|---|---|
| `catalog.json` | The models we rate, how each table entry runs them, and the names other sites use for them. | In place |
| `benchmarks.json` | Sources, benchmarks, traits and the weights the build uses. | In place |
| `evidence.jsonl` | One benchmark result per line. | Append only |
| `traits.jsonl` | Strengths and weaknesses that no benchmark measures. | Append only |
| `hand-scores.json` | Original hand scores for comparison and fallback. | Frozen |
| `scores.generated.json` | Output of `tools/build-scores.js`. | Generated |
| `provisional.json` | Source of the weekly signed catalog. | In place |

Unknown values are left out, never guessed. Dates are `YYYY-MM-DD`. Unknown fields are errors, so a typo cannot hide a value.

The JSON examples below are excerpts. See the files for the complete definitions.

## catalog.json

```json
{
  "harnesses": { "claude-code": "Claude Code CLI" },
  "models": {
    "claude-opus-5-6": {
      "vendor": "anthropic",
      "released": "2026-12-21",
      "aliases": { "models.dev": ["anthropic/claude-opus-5-6"], "openrouter": ["anthropic/claude-opus-5.6"] },
      "routes": { "claude-opus-5-6": "claude-code" }
    }
  },
  "unrated": { "kilo-free": "Auto pick: the model behind it changes." }
}
```

- `harnesses`: every way a model can be run. Keys are lowercase ids; the value says what it is. Evidence and routes may only
  name these.
- `models`: one entry per underlying model, keyed by a lowercase id (`[a-z0-9][a-z0-9.-]*`). `vendor` is required.
  `released` and `snapshot` are optional. `aliases` maps a source id from `benchmarks.json` to the names that source uses,
  so a renamed or silently updated model is caught. One alias belongs to one model only.
- `routes`: which `config/models.json` entries run this model, and through which harness. Each table entry appears in exactly
  one model's `routes` or in `unrated`.
- `unrated`: table entries that cannot be rated from benchmarks (manual bridges, auto picks, examples), each with a reason.
  Their scores stay hand-set.

## benchmarks.json

```json
{
  "policy": { "runnerWeights": { "independent-our-harness": 1, "independent": 0.5, "vendor": 0.25, "community": 0.25 },
              "halfLifeDays": 182, "staleDays": 60 },
  "sources": {
    "artificial-analysis": { "name": "Artificial Analysis", "url": "https://artificialanalysis.ai", "license": "Attribution required: credit Artificial Analysis with a visible link." }
  },
  "groups": {"frontier-coding":{"cap":1,"reason":"The AA Coding Agent Index is built from FrontierCode, Terminal-Bench and SWE-Atlas QnA; the index and its parts count as one family."}},
  "benchmarks": {
    "terminal-bench": {
      "name": "Terminal-Bench",
      "measures": "Agentic tasks in a real terminal, checked by tests.",
      "scale": "fraction",
      "versions": ["2.0", "4.1"],
      "trust": "tests",
      "contamination": "medium",
      "group": "frontier-coding",
      "categories": { "implementation": { "weight": 0.6, "reason": "Builds and changes code end to end in a shell." } }
    }
  },
  "traits": { "frontend": { "description": "Builds good-looking, working web UI.", "categories": ["implementation"] } }
}
```

- `policy.runnerWeights`: how much a result counts by who ran it. `independent-our-harness` is an independent result with the
  harness we route through. All four keys are required, each between 0 and 1. `halfLifeDays` and `staleDays` are positive
  integers.
- `sources`: who publishes results. `name`, `url` (https) and `license` are required; `license` says how we may use the
  numbers (attribution, terms).
- `groups`: correlated benchmarks, such as an index and its parts. `cap` (0-1) is the most the whole group may weigh;
  `reason` is required.
- `benchmarks`: keyed by a lowercase id.
  - `scale`: `fraction` (0-1), `elo` (a rating), `score` (needs `range: [min, max]`) or `log` (a positive amount such as a
    time horizon in minutes, compared on a log scale).
  - `direction`: `higher` (default) or `lower`, for benchmarks where less is better.
  - `versions`: every version results may name, oldest first; the last one is current.
  - `trust`: `tests` (checked by hidden tests), `llm-judge`, `human-vote` or `exact` (exact answers).
  - `contamination`: `low`, `medium` or `high`: how likely the tasks leaked into training data.
  - `group`: optional, a key of `groups`.
  - `categories`: which routing categories it informs. Keys are the categories of `config/models.json`; each has a
    `weight` (0-1) and a one-line `reason`. At least one category.
- `traits`: the trait names `traits.jsonl` may use, each with a `description` and the routing `categories` it can touch
  (possibly none, for example a trait that only filters).

## evidence.jsonl

One JSON object per line.

```json
{"id":"terminal-bench-4.1/claude-opus-5-6/vals/2026-12-22","model":"claude-opus-5-6","benchmark":"terminal-bench","version":"4.1","value":0.6717,"harness":"other-agent","runner":"independent","source":"vals","url":"https://www.vals.ai/benchmarks/terminal-bench-4-1","date":"2026-12-22","checked":"2026-12-25","costPerTask":2.56,"note":"Mini-SWE-agent"}
```

| Field | Required | Meaning |
|---|---|---|
| `id` | yes | Unique, lowercase, `[a-z0-9][a-z0-9._/-]*`. Convention: `<benchmark>-<version>/<model>/<source>/<date>`. |
| `model` | yes | A key of `catalog.json` `models`. |
| `benchmark`, `version` | yes | A benchmark and one of its `versions`. |
| `value` | yes | On the benchmark's scale. |
| `n` | no | Number of tasks, a positive integer. |
| `effort` | no | The reasoning level used, as the vendor names it. |
| `harness` | yes | A key of `harnesses`, or `unknown`. |
| `runner` | yes | `independent` (a third party ran it), `vendor` (the model's maker reports it) or `community` (an unaudited third party). |
| `source` | yes | A key of `sources`: where we read the number. |
| `url` | yes | https link to the page with the number. |
| `date` | yes | When it was measured or, if unknown, published. |
| `checked` | yes | When we read it at the source; not before `date`, not in the future. |
| `costPerTask` | no | USD per task, if the source gives it. |
| `sameAs` | no | The id of an earlier line with the same measurement read from another site; the build counts it once. |
| `replaces` | no | The id of an earlier line this one corrects; the build ignores the old line. |
| `note` | no | At most 300 characters. |

A fraction of exactly 0 or 1 is kept as a record, but the build skips it: it only says the model is beyond what the test can
measure, and as a number it would move every other model on that benchmark.

Lines are never changed or removed. A correction is a new line with `replaces`. A line can be replaced only once, and the
replacing line comes later in the file. `sameAs` and `replaces` must point to earlier lines; `sameAs` must name the same
model, benchmark and version.

## traits.jsonl

One JSON object per line.

| Field | Required | Meaning |
|---|---|---|
| `id` | yes | Unique, same pattern as evidence ids. |
| `model` | yes | A key of `catalog.json` `models`. |
| `trait` | yes | A key of `benchmarks.json` `traits`. |
| `direction` | yes | `+` (strength) or `-` (weakness). |
| `level` | yes | `verified` (documented capability, used as a hard filter), `specialty` (shown in several independent sources; a small bounded bonus) or `anecdote` (a warning in `route --explain` only). |
| `sources` | yes | Each `{ "url": "https://...", "date": "YYYY-MM-DD" }`. A `specialty` needs at least two from different sites. |
| `checked` | yes | When we last read the sources. |
| `expires` | yes | After this date the trait is ignored until checked again. Later than `checked`. |
| `replaces` | no | As in evidence. |
| `note` | no | At most 300 characters. |

## Building scores

`node tools/build-scores.js --today YYYY-MM-DD --report` validates the inputs, writes `data/scores.generated.json`, and compares
the results with the frozen hand scores. The generated JSON records the input hash, scores, bootstrap uncertainty,
supporting evidence and traits, and suggested relative costs where comparable prices are available.

Each scoring policy has a reason. `referenceModels`, `thetaRidge`, and `lambdaK` set the ability scale and shrinkage.
`oldVersionFactor` and `effortPreference` govern evidence selection and weighting. `bootstrap` and `confidence` govern
uncertainty, and `traitBonus` limits score adjustments. `costReference` and `planFactor` govern within-pool cost estimates.
`routeCost` prices a model reached through another plan: the cost on its own route (`from`) times how that plan prices it against list price (`factor`).
A cost ratio pairs prices at medium effort when both models have one, else at the effort `effortPreference` ranks first. A
price at another effort is taken back to medium with each model's effort curve: the curve measured on benchmarks, else the
router's curve from `config/thresholds.json`. The router applies the curve again for the effort it picks.
With fewer than two named price pairs, the build can pair board defaults. It uses them only if the largest ratio
is at most four times the smallest. The plan factor for `gpt-6.3-astra` is 0.73.

`data/hand-scores.json` holds the hand scores, frozen before any score was built from evidence. The build reads hand scores
only from there, never from `config/models.json`, so a rebuild after `tools/apply-scores.js` does not fit its own output.
Use `--fit-map` to fit a `scoreMap` to the hand scores of reference models with independent evidence. Categories with fewer than five eligible
cells use the shared fit. Category diagnostics record the cell count and RMSE, with a null RMSE when no cells qualify.
An optional `replayIntercept` adds one global level shift to every built score (never to a kept hand score). It comes from
the outcome replay of `tools/validate-scores.js`, and `--fit-map` leaves it alone.

`node tools/validate-scores.js [--grid] [--outcomes <log>] [--out <file.md>]` checks a build before it is adopted: it predicts each
benchmark from the others against the hand scores (with `--grid`, over a small grid of runner weights and `lambdaK`), with `--outcomes` replays a
logged outcome file in time order with the old and new table, and lists every score, cost and route change. It writes nothing else.
Bootstrap draws require at least two reference models with distinct abilities. A model has low confidence when usable
draws containing it account for fewer than half of all requested draws.
The output always records the evidence score in `computed`. Low-confidence cells retain available hand scores in `scores`
and mark their routes `provisional`. The report marks retained scores and lists cost changes of at least 25%.

`node tools/apply-scores.js` lists what adopting the build would change in `config/`; `--write` adopts it. It refuses a build
made from other inputs, dated in the future or more than 7 days old.

## Provisional entries

The weekly workflow uses `node tools/catalog.js publish <out file>` to date and sign `data/provisional.json`.
Each publication expires after 35 days. See [Providers](../docs/PROVIDERS.md#model-discovery-and-catalog) for activation rules.

## Checks

`node tools/evidence.js` prints every error with its file and line and exits with 1 if there is one. Warnings do not fail:
evidence whose `checked` is older than `policy.staleDays`, results on a version that is not the current one, and traits that
have expired.

`node tools/evidence.js --base <git revision>` also fails when a line of `evidence.jsonl` or `traits.jsonl` that exists at
that revision was changed or removed.

The weekly Models watch workflow reports recent releases missing from the catalog, newer models in known families, and retired models. It opens or updates an issue labeled `models-watch` when it finds changes. Set the repository secret `AA_API_KEY` to include candidate evidence from the [Artificial Analysis free API](https://artificialanalysis.ai/data-api/docs/reference).
