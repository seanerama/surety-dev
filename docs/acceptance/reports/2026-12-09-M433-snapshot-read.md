# M433: one snapshot for `uncaptured()` (Verifier follow-up, 2026-12-09)

Branch `verify/m433-snapshot-read` from main 10a052ca. Owner's ruling (Sean 2026-12-09): read proposals, assessments and obligations from one snapshot and preserve the existing assertions; the cause remains unconfirmed.

## The observation

On mini-hp01's full suite of 10a052ca, `M433-a-failed-correction-and-a-partial-one.test.mjs`, case "S1, a fault that persists past the retries", failed once at :149 (`assert.deepEqual(seen, [], 'while the capture fails, ...')`): actual `[{obligation:'integration', resolved_by:'asmt_01M9E7Y9F1C89TY2WVWDP4JYZA'}]`, expected `[]` (log: `~/surety-evidence/batch-2026-12-09/items-74-75/gate/hp01-10a052ca-m433/first-pass.log`). The helper `uncaptured()` read proposals, then assessments, then obligations on three separate connections. The pushed entry is the obligation form with no assessment entry for the same id: in the state the helper saw, the assessment was absent from the second read while the third read's resolution named it. The file passed 3/3 in isolation on hp01 (twice on the candidate, once on base 12fc3024) and on the workstation.

## The change

Only `uncaptured()` changed (the file's other helpers and every assertion are untouched: same messages, same expected values, same places). It now opens one connection (`withStore`, read-only), issues `BEGIN`, runs the same three SELECTs as `proposalsOfItem`, `assessmentsOf` (with its table-exists guard) and `obligationsOf` (`SELECT * FROM "check_obligations" WHERE "project" = ? ORDER BY rowid`; `uncaptured()` does not use the parsed `criteria`), and ends with `ROLLBACK` in a `finally`. The store runs in WAL mode (`src/store/worker.ts`), so a deferred read transaction holds the snapshot taken at its first SELECT until it ends. No tick, sleep or retry was added. No shared harness utility was added (none existed; `harness/store.mjs` has no snapshot helper).

A throwaway check of the mechanism (not committed): a read-only better-sqlite3 connection in `BEGIN` counted 1 row, a second connection committed a second row, the same transaction still counted 1, and after `ROLLBACK` it counted 2.

## What a single snapshot proves and does not prove

- It removes read skew between the three reads as a source of a reported entry: every entry `uncaptured()` reports now describes one committed state of the store.
- If the same shape recurs (an obligation `resolved_by` an `asmt_` id with no such assessment, or one whose run has no proposal, in one snapshot), it is the store's committed state, not the helper: an engine finding, not a harness one.
- It does not confirm the cause of the hp01 failure. Read skew would explain the shape only if a commit carrying the integration resolution landed between the helper's second and third reads; in this case the fault (`before_event` on `protected.proposed`, `times: 1000`) was armed, so that commit would itself mean a capture landed while the fault stood, which the next assertions (:150 no proposal, :151 no assessment, :153 both obligations open) assert against. Whether that happened, or whether the resolution committed apart from its assessment, is unknown: the run left no store to inspect.
- It does not make the case more tolerant: a capture during the fault still fails the case (now at :150 or :151 if the snapshot sees a consistent capture, or at :149 if the snapshot itself is inconsistent).

## Sibling files

No other acceptance file uses the three-read pattern (proposals, assessments, obligations as separate reads compared against each other). `M433-old-generation-runs-and-what-resolves-an-obligation.test.mjs` (:253-255) reads obligations, the applied version and proposals as separate reads after a settled pump, but the proposals feed only an assertion message; not changed. `M42`, `M51` and `M52` use `harness/gates.mjs`'s `assessmentsOf` (finding applicability), a different table and pattern.

## Runs (workstation, kernel lane, scripted adapter, `node --test` one file at a time, TMPDIR=/tmp/m433v, after `npm run build`)

| File | Run | tests | pass | fail | skipped |
|---|---|---|---|---|---|
| M433-a-failed-correction-and-a-partial-one | 1 | 3 | 3 | 0 | 0 |
| M433-a-failed-correction-and-a-partial-one | 2 | 3 | 3 | 0 | 0 |
| M433-a-failed-correction-and-a-partial-one | 3 | 3 | 3 | 0 | 0 |
| M433-a-change-after-the-final-phase-schedules-a-replan | 1 | 8 | 8 | 0 | 0 |
| M433-old-generation-runs-and-what-resolves-an-obligation | 1 | 5 | 5 | 0 | 0 |
| M433-the-decision-stales-on-each-dependency | 1 | 3 | 3 | 0 | 0 |

None of the M433 files is listed under `real` or `exhaust` in the manifest. Not run: the full suite, and any run on mini-hp01 (the observed failure was there, under full-suite load; these workstation runs do not reproduce that condition).
