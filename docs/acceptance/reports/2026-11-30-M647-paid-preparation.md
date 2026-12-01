# M647: the preparation allowance on a paid provider (Verifier report, item 68)

Verifier, 2026-11-30. Branch `verify/item68-preparation-pricing` on base 3994080e. The contract is row M647 of the M7 plan §3j, on the driver's companion branch `driver/item68-preparation-pricing`; that row text is not on this branch. Files were run with `node --test` after `npm run build`. Only the scripted adapter and the fake `claude` (harness/standin/fake-claude.mjs) were used: nothing paid, no real model. TMPDIR was private (/tmp/i68v).

## What was written

- `M647-the-preparation-allowance-on-a-paid-provider.test.mjs`: sandbox lane, listed under slice 50 and under `sandbox`. Five cases, in this order: (e), (c), (d) at 1,500,000 tokens / $15.00, (d) at 100,000 tokens / $1.50, and (a). (f) is asserted inside each of (c), (d) and (e).
- `harness/standin/fake-claude.mjs`: new mode options `report_model`, `no_cost`, `usage`, `files` and `result`. They act only when set, so the defaults are unchanged (M136 on the base: 16/16).
- `M644-the-preparation-allowance.test.mjs` (c) amended per objection 241 and the DECISIONS item 68 ruling. The ceiling half is dropped; the ceiling case is a priced run's and is covered by M647 (d). In its place, the designed act: a 10,000-token grant on scripted/opus is covered, Iterate answers 201 with preparation.by `allowance`, provider `scripted`, run_token_limit 10,000, and raises no decision. The model-changed half of (c) and every other case are unchanged.
- `2026-11-30-M647-next-iterate-bodies.json`: the four served `next_iterate.preparation` bodies from engine 3c1f51d9 on gate/i68 1b191713 (tree 35b9b4d7), byte-identical to the driver's file, for the console row U70.

## The fixture and its readings

- **The entry.** The `claude` entry (model `opus`) is written by the harness trust-entry fixture (SEAM §116), as M136 E86 (c) does. A real qualification of the fake cannot succeed in this lane (objection 021).
  - So no canary leaves an observation, and the row's "the qualification canaries' own invocations count" is not covered here.
  - (e) runs first, on the fresh entry, which has no observation. Its owner-approved run, in which the fake names claude-opus-5-5, is the observation that (c) and (d) price by.
  - The "observations that disagree" variant is not exercised.
- **"The manifest".** Where the owner is asked, it is the question's dependency_manifest. Under the allowance, it is the preparation disclosed in the Iterate answer and in the iteration read.
- **The observation count.** It is read from the store: distinct invocations on the entry whose original ledger row requested `opus` and names a model.
- **The reservation.** It is the receipt's budget snapshot, read from the store as M602 reads it, together with the iteration read's `usage.runs[].invocations[].effective_limit_tokens`.
- **Not driven here.** The mid-run stop, the unknown-usage allowance, and "build runs keep the build limits".
- **(a).** No read serves the price table. claude-opus-5-5 is asserted three ways:
  - through the estimates: 100,000 tokens → 2.00 and 1,500,000 → 30.00;
  - through the ledger row at its four rates: $0.026 for 1,000 input, 2,000 cache write, 10,000 cache hit and 500 output tokens;
  - through the table version named in the ledger's pricing basis and in the preview's basis.

  claude-opus-5 and claude-sonnet-5-5 are not observable through a read in this fixture.
- **Money in text.** Amounts in the why and the question are matched as `$x.xx`, the engine's usd() format.

## Counts (tests/pass/fail)

| File | Base 3994080e | Builder head |
|---|---|---|
| M647 | 5/0/5 (two runs, the same) | 5/5/0 on gate/i68 1b191713 (driver's run, logs in gate68/logs-M647-first.log); 5/5/0 in my private copy of a4e67ccd |
| M644 as on main (before the amendment) | (not run by me) | 7/6/1 on gate/i68 (driver): (c)'s ceiling half, as objection 241 says |
| M644 amended | 7/6/1: the amended (c) fails ("no preparation question about iteration 2": the base asks) | 7/7/0 in my private copy of a4e67ccd; the driver's gate-tree count is pending |
| M136 (the changed fake) | 16/16/0 | not run by me |

How I ran the Builder head: a private copy, `git archive a4e67ccd` plus my test commit, in /tmp/i68v/bh, with node_modules symlinked and built there. No other worktree was touched. The test runner itself cannot be pointed at another checkout.

## What the base does (g)

- **Preview** at 100,000 tokens / $15.00, on an entry with an observation:
  - `{by: owner, run_token_limit: 1500000, estimated_usd: null}`, with no `priced_as` and no estimate basis.
  - The why is "the run's token limit (1500000) exceeds the allowance's 100000". The row's (g) names "the run's cost cannot be estimated" instead. The base checks the token limit before the cost, so that is the reason it reports.
- **Preview** at 1,500,000 tokens / $15.00: estimated_usd null.
- **An owner-approved opus preparation** (the fake's run, completed):
  - reserved at 1,500,000: `budget_run_billable_tokens` 1500000, and `prototype_allowance.effective_limit_tokens` 1500000 with `limited_by: iteration`;
  - its ledger row has model_observed claude-opus-5-5, cost_status `unknown` and cost_usd null.

  This was read from the store of a kept test home.

## Owner path

`scripts/run-tests.mjs` ROWS ends at 'M646', so `--slice 50` and the full run refuse M647 as "not named for a known row". Proposed edit: add `'M647',` after `'M646',` in the §3j block of ROWS.

## Objections

None filed by the Verifier. Objection 241 (Builder) is answered by the M644 (c) amendment above.
