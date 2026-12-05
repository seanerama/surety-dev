# 244: On the kernel lane the verdict can never be `openable`, and row M654 (c) disagrees with M611 (e) twice

Row: M654 ((a), (c)); M611 (e)
Test: packages/engine/test/acceptance/M654-preview-verdict-on-the-scripted-target.test.mjs, cases "(1)", "(2)" and "(7)"; packages/engine/test/acceptance/M611-replacement-and-ended-observations-on-the-scripted-target.test.mjs, cases "(e) replacement: the replaced iteration reads replaced …" (line 127) and "(e) teardown: …" (line 173)
Filed by: Verifier, item 73, 2026-12-04

## Claim
Three readings, each a decision for Sean.

1. **The kernel lane has no service host.** On the scripted deployment adapter (`--harness-deploy-adapter scripted`, the default) the engine builds no `ServiceHost` (`deploy/release-operator.ts` builds one only `if (this.real)`). Every POST …/relay that passes `relayTarget` is therefore refused 409 `relay_unavailable` on the main thread (`deploy/commands.ts:95`). Observed on main e8090657: at the Alpha, with supervision `attached`, a fresh healthy observation and the relay closed, POST …/relay answered `409 relay_unavailable` "This engine runs no service host (no real deployment adapter), so it has no relay to open." Under row M654 (a) (`openable` requires "the engine has a service host"), the kernel-lane verdict is `not_openable relay_unavailable` at best. So `openable`, `open`, POST …/relay 201, DELETE back to `openable`, and "a stale observation with openable → available" cannot be reached on the scripted target. The Verifier brief places them there.
   **Tested instead:** these steps are in the sandbox-lane file M654-preview-verdict-after-an-engine-restart, on a real unit: at the Alpha and after the owner's redeploy (openable, POST 201, open with the url, DELETE, openable), then stale and expired with the clock advanced and no tick. The kernel file asserts `relay_unavailable` on every form, with POST agreeing.

2. **`relay_unavailable` beside a healthy observation: `available` or not?** Row M654 (c) says "`available` only when the verdict is `open` or `openable` and that observation is … healthy". It also says "otherwise as M653 (c) (the observation's condition …)", and under M653 (c) a healthy observation is `available`. M611 (e) on the scripted target asserts `current_state 'available'` at lines 127 and 173 as its control. Its engine has no service host, so the verdict there is `relay_unavailable`. The literal "only when" makes those two M611 asserts fail. Keeping M611 contradicts M654's "only when". MAIN always runs a service host, so on MAIN this case arises only when the host is absent.
   **Tested instead:** the kernel file records `current_state` beside `relay_unavailable` as a diagnostic and asserts only that `alpha.current.freshness` is the environment read's. Under `environment_busy`, where no earlier row pins the state, it asserts "not `available`". **Recommendation:** if Sean rules for the literal reading, the Verifier amends M611 (e)'s two control asserts. They would then accept `relay_unavailable`'s state, or move to the sandbox lane.

3. **After a finalized teardown: `down` (M654 (c), "`down` for `no_running_service`") or `torn_down` (M611 (e), "iteration 2's `alpha.current_state` `torn_down`")?** On main e8090657 the read serves `torn_down`. The two rows name different states for the same moment.
   **Tested instead:** case (7) accepts either and never `available`. **Recommendation:** keep `torn_down`, the more specific state. M654's `down` then covers `no_running_service` only where no teardown ended the Alpha.

## A fourth, for the record (no test change)
M653-preview-recovery-after-an-engine-restart, case "(c) in that state current_state is the observation's condition …", asserts `current_state 'degraded'` with `current_reason` naming `supervision_unknown` after the restart's first observation. M654 (c) makes that moment `unknown`, naming `redaction_unavailable` (lost supervision; the Verifier brief: "the verdict still rules, so `unknown`"). M654-preview-verdict-after-an-engine-restart asserts the M654 reading. Under a Builder who implements M654, the M653 case fails as written. It needs amending to M654 (c) once Sean confirms. The Verifier has not changed it here. The Builder filed objection 243 (build/item73-preview-verdict 7343ea67) on the same case.

## Sources
- M7 plan §3m, row M654 (companion f7c4dda7), (a): "`openable` when the environment's running service has supervision `attached`, no teardown is asked for or under way, its configured port is readable and the engine has a service host"; (c): "`available` only when the verdict is `open` or `openable` … `down` for `no_running_service`; otherwise as M653 (c)".
- M611 (e) (M7 plan §3; the test's header): "teardown … iteration 2's `alpha.current_state` `torn_down`".
- `packages/engine/src/deploy/commands.ts:94-95`; `packages/engine/src/deploy/release-operator.ts:135-136`.
- Observed on main e8090657 with this branch's kernel file: (1) POST 409 `relay_unavailable`, `current_state 'available'`; (7) POST 409 `no_running_service`, `current_state 'torn_down'`.

## Rulings (the driver, 2026-12-04; DECISIONS item 73; row M654 (c) amended on the companion 9c1dac10)
- R1: the placement stands. On the kernel lane the true verdict is `relay_unavailable`. `openable`, `open`, POST 201 and stale-beside-openable are proven on the real unit.
- R2: under `relay_unavailable` and `environment_busy`, `current_state` follows the observation as M653 (c) says (`available` beside a healthy one). The verdict alone withholds Open. Kernel cases (1), (2) and (6) now assert `available`.
- R3: after a finalized teardown the state is `torn_down` (M611 (e)); `down` is for a running service lost otherwise. Kernel case (7) asserts `torn_down`.
- R4: M653-preview-recovery-after-an-engine-restart case (c) amended to `unknown` naming `redaction_unavailable`. The rest of the case is kept: not `available`, the detail code named, `current.healthy` false, the environment read's observation `degraded`.
Applied in 8ccfbbc4.
