# M654: one answer to "can this preview be opened now?" (DECISIONS item 73), 2026-12-04

Verifier, branch verify/item73-preview-verdict (base main e8090657). The Builder's head was 7343ea67 at first and is now 61f3af7b (build/item73-preview-verdict). It was cherry-picked onto a scratch branch in the Verifier's worktree (scratch/i73v-on-build, 5bf2a2b3 = this branch's 8ccfbbc4 + 7343ea67 + 61f3af7b). Each file was run alone with `node --test` (TMPDIR=/tmp/i73v, `npm run build` first). Row M654 is in the runner's ROWS on the companion, not on this branch, so the runner itself was not used. Row M654 (c) was amended on the companion 9c1dac10 by the driver's rulings on objection 244; the tests follow that amendment.

## Files
- `M654-preview-verdict-on-the-scripted-target.test.mjs` (kernel lane, slice 50, 9 tests). The fixture is M611 (e)'s rapid prototype on the scripted adapter. At each step the test takes the environment read, GET …/environments' row, the project read's row, the iteration read's `alpha.preview` and the iteration list read's `alpha.preview`, then sends POST …/relay. The steps:
  - (0) configured, nothing deployed: `no_running_service`.
  - (1) at the Alpha with a fresh healthy observation and supervision attached: `relay_unavailable` (this engine has no service host), with `available` per R2.
  - (2) the observation stale, with no observation made: `available`, and `current.freshness` `stale` on both reads.
  - (3) expired: `not_observed`.
  - (4) observed again.
  - (5) engine killed and started again with its clock offset. Before any new observation (zero `environment.observed` after `engine.started`), beside the fresh healthy pre-restart observation: `redaction_unavailable`, `current_state 'unknown'` naming it, POST 409 with the same code, list `next_step` = the iteration read's.
  - (6) teardown asked for: `environment_busy`, POST 409 with that code, `available` beside the fresh healthy observation (R2).
  - (7) teardown finalized: `no_running_service`, `torn_down` (R3).
  - (e) `contract export` declares `PreviewState` (exactly open, openable, not_openable) and `PreviewReason` (the four codes). Both are in the committed api/schema.json, `contract check` exits 0, and every served value is in them.
- `M654-preview-verdict-after-an-engine-restart.test.mjs` (sandbox lane, slice 50, 7 tests). The fixture is M653-after-an-engine-restart's, on a real unit. The steps:
  - (A) at the Alpha: `openable`/`available` on every form. POST 201, then `open` with the relay's url on every form. DELETE, then `openable`.
  - (d) after the restart, before any new observation: `redaction_unavailable` on every form, `current_state unknown` naming it, POST 409 with the same code. The pre-restart observation is still healthy (fresh at the read).
  - (d) qualifications recorded again and one observation (`degraded supervision_unknown`): verdict unchanged, still `unknown`, POST 409.
  - (d) owner's redeploy verified and observed healthy: `openable`/`available`, POST 201, `open`, DELETE, `openable`.
  - (c) observation stale then expired, with no observation made: the verdict stays `openable`; `available` with `current.freshness 'stale'`, then `not_observed`.
  - (e) the served values are in the committed enums.
- `M653-preview-recovery-after-an-engine-restart.test.mjs`, case (c), amended per R4: `unknown` naming `redaction_unavailable` replaces "the observation's condition, `degraded`". The rest is kept: not `available`, the detail code named, `current.healthy` false, and the environment read's observation `degraded` asserted as the fixture check.
- Manifest: both M654 files in slice 50; the restart file is also in `sandbox`.

## Counts (tests / pass / fail)
| File | e8090657 (main) | 7343ea67 | 61f3af7b (current head), files after the rulings |
|---|---|---|---|
| M654 scripted target (9) | 9/0/9 (×3) | 9/7/2 (first version), 9/8/1 | **9/9/0** |
| M654 real unit (7) | 7/0/7 | 7/7/0 (after-hook guard "file left" ×2), 7/7/0 | **7/7/0** (third attempt); the first two cancelled 7, before hook 409 `isolation_unqualified` |
| M611 replacement, scripted (4) | n/r | 4/4/0 | **4/4/0** |
| M653 scripted target (11) | n/r | 11/11/0 | **11/11/0** |
| M653 real unit (9) | n/r | 9/8/1 (case (c) before R4) | **9/9/0** |
| M337 operator relay (7) | n/r | before hook 409 `isolation_unqualified`, then 7/7/0 | n/r |

**Reproduction on main.** Every M654 case fails at its first assertion: no `preview` on any read, and no `PreviewState` in the contract. The fixture checks before it all held. What main serves:
- Kernel (5): `current_state 'available'` beside `supervision 'unknown'`, with POST 409 `redaction_unavailable`.
- Real unit after the restart: `available` beside POST 409 `redaction_unavailable`.
- Real unit after the first observation: `degraded`.

**Amended during the work.**
- I removed my own assertion that the list read's `next_step` is not `open_alpha` (ad1ed4d2). The row says only that the list "uses the same state", and `servedNextStep` keeps `open_alpha` except for torn_down and replaced. The case asserts that the list's `next_step` equals the iteration read's.
- The rulings R2, R3 and R4 were applied in 8ccfbbc4.

**Harness failures, causes unconfirmed.** Three runs failed in the before hook with 409 `isolation_unqualified` ("There is no active host qualification"), so no case ran:
- M337 on 7343ea67;
- M654 real unit on 61f3af7b, at 86 s, after the restart;
- M654 real unit on 61f3af7b again, at 3.8 s, at the first start.

A probe right after the third failure started three sandbox engines with the real adapter, and each recorded an `active` host qualification. Each file passed when rerun. Other agents' engines and units (homes under /tmp/i73b, /tmp/scui73b, /tmp/scui73v) were active throughout. Which host check failed was not captured, because the home is removed at cleanup.

Separately, one M654 real-unit run on 7343ea67 passed 7/7 but its after-hook guard reported short-lived `/tmp/surety-probe-052bcd28e25c` and `/dev/shm/surety-probe-052bcd28e25c`. Both were gone seconds later, and the tag is random so they cannot be attributed. No unit of my homes was left after any run; the units that changed were other agents', identified through /proc.

## Served shapes (61f3af7b)
- `preview` openable: `{state: "openable", reason: null, reason_text: null, url: null}`. After POST: `{state: "open", …, url: "http://127.0.0.1:<port>/"}`, equal to `relay.url`.
- `not_openable`: `reason_text` is the relay route's refusal sentence, e.g. "This engine runs no service host (no real deployment adapter), so it has no relay to open."
- `alpha.current` gains `freshness`. After the restart's observation, `current_reason` reads "redaction_unavailable: … reports degraded (supervision_unknown); an observation cannot establish that a preview the engine cannot open is available: availability not known now, so not claimed".

## Rulings on objection 244 (the driver, 2026-12-04)
- **R1:** the kernel lane has no service host. `openable`, `open`, POST 201 and stale-beside-openable are proven on the real unit.
- **R2:** under `relay_unavailable` and `environment_busy`, `current_state` follows the observation as M653 (c) says.
- **R3:** after a finalized teardown the state is `torn_down`.
- **R4:** M653 restart (c) is `unknown`, naming `redaction_unavailable`.

## Not covered
- `relay_unavailable` on a real engine: its service host is always running.
- `relay_port_in_use`: covered by M337 (c).
- `environment_busy` and the finalized teardown on a real unit.
- The iteration list read's `current_state` field: the row does not name it.
- M611-a-disposable-local-service-alpha, M340, M613, M646 and M337 were not rerun on 61f3af7b.
- The unit suite was not run by me.
- The cause of the intermittent `isolation_unqualified` at start.
