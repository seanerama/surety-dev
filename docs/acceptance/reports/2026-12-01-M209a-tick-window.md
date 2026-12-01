# M209 (a): the tick window (DECISIONS item 70), 2026-12-01

Verifier, branch `verify/item70-m209-window`, base main 89d4b2ea. Fixture change only; no engine change; no assertion changed.

## What raced

Case (a) changes a registered ref, asserts nothing is observed yet, reads `maxEventSeq` as its mark and calls the gate, assuming no tick runs in between. Nothing enforced that. The fixture's own check results request ticks. On mini-hp01 (3 of 22 traced runs, case integration-moved/alpha_authorize-first) such a tick ran its integrity step after the assertion and before the mark was read. It wrote `decision.raised` and `repo.out_of_band` (seq 118), and the mark read 118. The gate then found the observation already recorded and carried OUT_OF_BAND_CHANGE without recording it again. `eventsOfType('repo.out_of_band', 118)` was empty, so "both events were written" failed, although the store held both events in order (118 < 120) and one observation row. The engine omitted nothing (trace: `~/surety-evidence/batch-2026-11-30/wcp-preparation-allowance/item70-m209-trace/ANALYSIS.md`).

## What changed

Before the ref is changed, case (a) now arms the `scheduler.tick_running` pause barrier, requests a tick and waits until a tick is held there. That barrier sits after the tick's integrity step. It releases the tick only after the first evaluation's assertions, so the row's "with no tick between" is now enforced instead of assumed. The same pattern is already used in case (b). Ticks run one after another (`Scheduler.loop`), and outside the gate only startup and the tick read the registered refs (`observeIntegrity` and `registeredRefsMoved` callers). So while the tick is held, the first look at the changed ref is the evaluation's.

Holding the tick was chosen over moving the mark before the change. An earlier mark would let a tick's observation count as the gate's, and the row claims the gate's own observation. The mark, the ordering assertion (oob before `gate.evaluated` by store order), "one observation", "not recorded again" and "nothing issued" are unchanged. The second gate runs after the release, as before.

## Counts (workstation, the file run alone)

| File | Base 89d4b2ea | Amended |
|---|---|---|
| M209 | 1 run: 6/6 | 10 runs: 6/6 each (fail 0, skipped 0) |
| M206 | not run | 3/3 |
| M207 (both files) | not run | 1/1, 1/1 |
| M208 | not run | 3/3 |

Not observed: the amended file on mini-hp01, where the race was seen. The workstation never reproduced the miss, so the 10 clean runs here do not show that the race is gone. That needs the next mini-hp01 run.
