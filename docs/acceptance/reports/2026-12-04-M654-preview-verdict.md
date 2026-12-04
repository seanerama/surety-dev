# M654: one answer to "can this preview be opened now?" (DECISIONS item 73), 2026-12-04

Verifier, branch verify/item73-preview-verdict (base main e8090657). Builder head 7343ea67 (build/item73-preview-verdict), cherry-picked onto a scratch branch in the Verifier's worktree (scratch/i73v-on-build). Each file was run alone with `node --test` (TMPDIR=/tmp/i73v, `npm run build` first). Row M654 is in the runner's ROWS on the companion f7c4dda7, not on this branch, so the runner itself was not used.

## Files
- `M654-preview-verdict-on-the-scripted-target.test.mjs` (kernel lane, slice 50, 9 tests). The fixture is M611 (e)'s rapid prototype on the scripted adapter. At each step the test takes the environment read, GET …/environments' row, the project read's row, the iteration read's `alpha.preview` and the iteration list read's `alpha.preview`, then sends POST …/relay. The steps:
  - (0) configured, nothing deployed: `no_running_service`.
  - (1) at the Alpha with a fresh healthy observation and supervision attached: `relay_unavailable`. This engine has no service host.
  - (2) the observation stale and (3) expired, with the clock advanced and no observation made: same freshness on both reads, then `not_observed`.
  - (4) observed again.
  - (5) engine killed and started again with its clock offset. Before any new observation (zero `environment.observed` after `engine.started`), beside the fresh healthy pre-restart observation: `redaction_unavailable`, `current_state 'unknown'` naming it, POST 409 with the same code, list next_step = the iteration read's.
  - (6) teardown asked for: `environment_busy`, not `available`.
  - (7) teardown finalized: `no_running_service`, `down` or `torn_down`.
  - (e) `contract export` declares `PreviewState` (exactly open, openable, not_openable) and `PreviewReason` (the four codes). Both are in the committed api/schema.json, `contract check` exits 0, and every served value is in them.
- `M654-preview-verdict-after-an-engine-restart.test.mjs` (sandbox lane, slice 50, 7 tests). The fixture is M653-after-an-engine-restart's, on a real unit. The steps:
  - (A) at the Alpha: `openable`/`available` on every form. POST 201, then `open` with the relay's url on every form. DELETE, then `openable`.
  - (d) after the restart, before any new observation: `redaction_unavailable` on every form, `current_state unknown` naming it, POST 409 with the same code. The pre-restart observation is still healthy (fresh at the read).
  - (d) qualifications recorded again and one observation (`degraded supervision_unknown`): verdict unchanged, still `unknown` naming `redaction_unavailable`, POST 409.
  - (d) owner's redeploy verified and observed healthy: `openable`/`available`, POST 201, `open`, DELETE, `openable`.
  - (c) observation stale then expired, with no observation made: the verdict stays `openable`; `available` with `current.freshness 'stale'`, then `not_observed`.
  - (e) the served values are in the committed enums.
- Manifest: both files in slice 50; the restart file is also in `sandbox`.

## Counts (tests / pass / fail)
| File | e8090657 (main) | 7343ea67 (Builder) |
|---|---|---|
| M654 scripted target (9) | 9/0/9 (×2; the final file once) | 9/7/2 on the first version; 9/8/1 on the final file |
| M654 real unit (7) | 7/0/7 | 7/7/0, with the after-hook guard failing ("file left" ×2); then 7/7/0 clean |
| M611 replacement, scripted (4) | n/r | 4/4/0 |
| M653 scripted target (11) | n/r | 11/11/0 |
| M653 real unit (9) | n/r | 9/8/1: case (c), `unknown` where `degraded` is expected (objections 243, 244) |
| M337 operator relay (7) | n/r | 0 run: the before hook failed (409 `isolation_unqualified`, "no active host qualification"); then 7/7/0 |

**Reproduction on main.** Every case fails at its first assertion: no `preview` on any read, and no `PreviewState` in the contract. The fixture checks before it all held. What main serves:
- Kernel (5): `current_state 'available'` and `current {healthy: true}`, beside `supervision 'unknown'` and POST 409 `redaction_unavailable`.
- Kernel (6): `available` beside POST 409 `environment_busy`.
- Real unit after the restart: `available`; POST 409 `redaction_unavailable`.
- Real unit after the first observation: `degraded`.

**Still failing on 7343ea67: kernel (6).** With a teardown asked for, the verdict is `not_openable environment_busy` and POST refuses with that code, but `current_state` is `available` beside the fresh healthy observation. The row (c) says "`available` only when the verdict is `open` or `openable`". The Builder applied "otherwise as M653 (c)". The assertion is kept.

**Amended during the work.** On the first Builder run, kernel (5) also failed on my assertion that the list read's next_step is not `open_alpha`. The row says only "the iteration list read's `next_step` uses the same state". `servedNextStep` keeps `open_alpha` for every state except torn_down and replaced, as M653 kept it beside degraded. That assertion was my reading, not the row's. I removed it (ad1ed4d2). The case still asserts that the list's next_step equals the iteration read's.

**Guard and hook failures, causes unconfirmed.**
- The first M654 real-unit run on the Builder head passed 7/7. Its after hook (`operatorGuard`) then reported `/tmp/surety-probe-052bcd28e25c` and `/dev/shm/surety-probe-052bcd28e25c` as left behind. Both were gone when I checked seconds later. The tag is random (`invoke/probes/suite.ts`), so the files cannot be attributed. Other agents (homes under /tmp/i73b, /tmp/scui73b, /tmp/scui73v) were starting engines at the time. The rerun was clean.
- M337's first run failed before any case (no active host qualification at start). The rerun passed 7/7.

## Served shapes (7343ea67)
- `preview` openable: `{state: "openable", reason: null, reason_text: null, url: null}`. After POST: `{state: "open", …, url: "http://127.0.0.1:<port>/"}`, equal to `relay.url`.
- `not_openable`: `reason_text` is the relay route's refusal sentence, e.g. "The service of alpha survived an engine restart or lost its control channel: the engine cannot screen it, so no relay opens."
- `alpha.current` gains `freshness`. After the restart, `current_reason` reads "redaction_unavailable: … an observation cannot establish that a preview the engine cannot open is available: availability not known now, so not claimed".

## Readings and decisions for Sean (objection 244; the Builder's 243)
1. **The kernel lane has no service host.** The scripted engine refuses every relay `relay_unavailable` (commands.ts:95), so `openable`, `open`, POST 201 and stale-beside-openable are tested on the real unit, not on the scripted target as the brief placed them.
2. **`relay_unavailable` beside a healthy observation.** The row's "available only when open/openable" contradicts M611 (e)'s kernel-lane `available` asserts (lines 127, 173). The kernel file records `current_state` there and does not assert it. On 7343ea67 it is `available`, and M611 passes.
3. **After a finalized teardown**, M654's `down` contradicts M611 (e)'s `torn_down`. The test accepts either; 7343ea67 serves `torn_down`.
4. **M653-after-an-engine-restart (c)** asserts `degraded` where M654 (c)/(d) gives `unknown`. It fails on 7343ea67 and needs amending once Sean confirms. I have not changed it.
5. **`environment_busy`** (kernel (6) above): the literal row wins in my test. The Builder's reading of "otherwise as M653 (c)" serves `available`.

## Not covered
- `relay_unavailable` on a real engine: its service host is always running.
- `relay_port_in_use`: the host's condition at open time, as M337 (c) already covers.
- `environment_busy` and the finalized teardown on a real unit.
- The iteration list read's `current_state` field: the row does not name it.
- M611-a-disposable-local-service-alpha, M340, M613 and M646 were not rerun on 7343ea67.
- The unit suite was not run by me.
