# 243: M653 (c) after a restart asserts `current_state 'degraded'`; row M654 (c), (d) makes it `unknown` (redaction_unavailable)

Row: M653 (c), superseded in this state by M654 (c), (d)
Test: packages/engine/test/acceptance/M653-preview-recovery-after-an-engine-restart.test.mjs (main e8090657), case "(c) in that state current_state is the observation's condition, not available; current_reason names the detail code; current.healthy false", lines 319-320
Filed by: Builder, item 73, 2026-12-04

## Claim
After the restart, with the unit running and supervision `unknown`, the case asserts `a.current_state === J.restarted.env.observed?.condition` (line 319) and `a.current_state === 'degraded'` (line 320), beside the observation `degraded {supervision_unknown}`. Row M654 (c) derives `alpha.current_state` from the preview verdict first: the verdict there is `not_openable redaction_unavailable` (the relay route refuses that code, as the same case's file asserts at line 311), so `current_state` is `unknown` with `current_reason` naming `redaction_unavailable`. M654 (d) says so of this very harness: "before any new observation ... `current_state unknown`", and the Verifier brief for M654 adds "then one tick: the observation `degraded supervision_unknown`, the verdict unchanged, `current_state` ... the verdict still rules, so `unknown`".

The case's other assertions still hold on the Builder's head: not `available` (line 318); `current_reason` includes `supervision_unknown` (the reason names the observation's detail code: "redaction_unavailable: The service of … survived an engine restart … the last observation of its current generation n (observed …, fresh) reports degraded (supervision_unknown); an observation cannot establish …"); `alpha.current` served with `healthy false` (`current` is the environment read's observation, now with its `freshness`).

I believe lines 319-320 should read `assert.equal(a.current_state, 'unknown')` and `assert.match(a.current_reason, /^redaction_unavailable: /)`, the rest of the case unchanged.

## Sources
- M7 plan §3m M654 (c) (companion ~/wt-i73-driver): "`unknown` with `current_reason` naming `redaction_unavailable` when the verdict is `not_openable` for lost supervision (an earlier healthy observation cannot establish availability); `down` for `no_running_service`; otherwise as M653 (c)".
- M654 (d): "After an engine restart that leaves the unit running (M324/M653's harness), before any new observation, the environment read, its rows and the iteration read serve `not_openable redaction_unavailable` and `current_state unknown`".

## A second point for the driver (not a test): the row's (c) for `relay_unavailable` and `environment_busy`
M654 (c) says both "`available` only when the verdict is `open` or `openable` and that observation is … healthy" and, for every verdict other than lost supervision and no running service, "otherwise as M653 (c)" (healthy is `available`). The two disagree for a healthy observation beside `not_openable relay_unavailable` (every engine with no service host, i.e. every scripted-adapter engine, and a real engine between its API listening and its service host starting) or `environment_busy` (a teardown asked for, the unit still running). The Builder built "otherwise as M653 (c)": the Alpha's state there is the observation's (`available` when healthy), and the verdict says separately that the preview cannot be opened. Built the other way, every scripted-target `available` (M611-replacement-and-ended-observations-on-the-scripted-target lines 127 and 173, M653-preview-recovery-on-the-scripted-target, and others) would have no defined state to read. A ruling either way is a design decision for Sean.
