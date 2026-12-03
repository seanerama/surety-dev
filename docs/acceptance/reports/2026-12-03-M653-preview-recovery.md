# M653: preview recovery after an engine restart (DECISIONS item 72), 2026-12-03

Verifier, branch verify/item72-preview-recovery (base main 06e5c757). Builder heads bd1a287b and ce5e8a37 (build/item72-preview-recovery). Each file was run alone with `node --test` against `git archive` copies under TMPDIR=/tmp/i72v (`npm ci && npm run build`, this branch's acceptance tree copied in). The runner's ROWS entry for M653 is on the companion 0fed023d, not on this branch, so the runner itself was not used.

## Files
- `M653-preview-recovery-on-the-scripted-target.test.mjs` (kernel lane, slice 50). Uses M652's Daily Five shape: a rapid prototype under on_phase_complete with a Python `src/server.py` and DATA_DIR=/surety/state, on the scripted adapter.
  - (a) The rows carry the fields: null before any verification, and equal to last_verified after it.
  - (d) With a policy request under the key and the fixture's qualification lapsed, the state is `requested`.
  - (d1) With no request, never qualified, and the key due: a request that is claimed must be borne out by the control (one request at the first tick after qualification).
  - (d2) With no request, never qualified, and the key check asking first (the owner's configuration differs from the one the brief binds): no request is claimed. The control asks for `deployment_target_approval` and makes no request.
- `M653-preview-recovery-after-an-engine-restart.test.mjs` (sandbox lane, slice 50). Uses M611 (e)'s prototype on a real unit with the policy's deployment, and M324's `killOwnEngine`. After the restart the engine starts with its clock offset, and the fixture's adapter row is lapsed. On this harness a restart alone left it `current`, whereas MAIN's restart left it unqualified. The run covers (a) throughout, (d) after the restart, (b) and (c).

## Counts (tests / pass / fail)
| File | 06e5c757 (main) | bd1a287b | ce5e8a37 |
|---|---|---|---|
| M653 scripted target (final, 11 tests) | 11 / 6 / 5 | 11 / 11 / 0 | 11 / 11 / 0 (×2) |
| M653 real unit (9 tests) | 9/3/6, 9/4/5, 9/4/5 (3 runs) | 9 / 9 / 0 (×2) | 9/8/1, then 9/9/0 (×2) after the clock-step fix below |
| M324 real unit | 4 / 4 / 0 | 4 / 4 / 0 | n/r (ce5e8a37 changes only `automatic`) |
| M651 | 6 / 6 / 0 | 6 / 6 / 0 | n/r |
| M652 | 19 / 19 / 0 | 19 / 19 / 0 | 19 / 19 / 0 |
| M616 | 25 / 25 / 0 | 25 / 25 / 0 | 25/24/1 ((e) wall-clock stamps), then 25/25/0 |
| M630 | 4 / 4 / 0 | 4/3/1 ((d) wall-clock stamps), then 4/4/0 | n/r |

**Reproduction on main:**
- (a) The rows lack `verified_candidate` and `verified_at`. They serve `id, name, state, current_generation, verified_generation, operation_in_flight, observed, serving_check`.
- (c) After the restart main serves `current_state 'available'`, `current_reason null`, and `current {healthy: false, condition: 'degraded'}`.
- (d) With the policy's deployed request under the key and the adapter unqualified, main serves `will_request_on_configuration`: "…requests the deployment itself at the first tick after the adapter local_service (version 1) is qualified on this host: it is not yet." In the (d2) "ask" case that same sentence claims a request that the key check would not make.
- (b) passes on main except for its row assertions. The unit survives, supervision is unknown, the observation is degraded `supervision_unknown`, and the relay returns 409 `redaction_unavailable`. The owner's request is a `human` row under the policy's key, generation n+1 is verified, the old unit is no longer active, its application is gone and only the n+1 unit is loaded. The policy's rows are unchanged at every read.

## Served shapes (ce5e8a37, one example each)
- Row: `{…, current_generation: 2, verified_generation: 2, verified_candidate: "cand_01M8YGCN…", verified_at: "2026-12-03T17:51:15.311Z", operation_in_flight: null, observed: {…}}`.
- Alpha after the restart: `{current_state: "degraded", current_reason: "supervision_unknown: the engine restarted, or lost the service's control channel, and no longer supervises the unit; … reports degraded: not available now, so not claimed", current: {observed_at, healthy: false, condition: "degraded"}}`.
- `automatic` while unqualified with a request under the key: `{state: "requested", reason: "Candidate … was requested for alpha under this configuration (request dreq_…, by the policy, deployed); the policy makes no other request for it.", request: {id, requested_by: "policy", at}}`.
- `automatic` while unqualified with no request: `{state: "will_request_on_configuration", reason: "Whether the policy (alpha_deploy on_phase_complete) will request a deployment to alpha is not judged until the adapter local_service (version 1) is qualified on this host: it is not yet; nothing is requested by the engine before then.", request: null}`.
- The owner's row: `{requested_by: "human", request_key: <the policy row's key>, outcome: "deployed"}`.

## Readings and amendments during the work
- "Names qualification" means a case-insensitive match of `qualif` in the reason. "Claims a request" means a match of /requests? the deployment[^.]*at the (first|next) tick/i.
- My first (d) case forbade that claim whenever no request existed. bd1a287b still served it when the key was due, which the Builder brief allows ("unless the key check would make it due"). My brief asks only that no request be claimed that policyVerdict would refuse. So I amended the test (ea3cda68): in (d1) a claim must be borne out, and (d2) adds the case where a claim is false. ce5e8a37 (the Builder's response to the first version) serves the "not judged" sentence in both cases. Both versions pass the final file. **Decision for Sean:** the row's literal "otherwise … says the judgement waits on qualification" is stricter than the Builder brief's exception for a due key. ce5e8a37 meets the stricter reading, and the test accepts either.
- **Clock steps on this host:** the host's wall clock steps back by seconds (objection 054). An observation stamped ahead of the engine's now is not fresh (alphaNow age < 0), so an iteration read inside that window says `not_observed`. This happened at the Alpha control (main, run 1) and at the final (c) (ce5e8a37, run 1). The file now reads the iteration once its `served_at` has passed the observation's stamp, polling for up to 20 s. The M616 (e) and M630 (d) single failures were the same kind: a wall-clock ordering precondition. Each passed on rerun.

## Not covered
- `not_observed` after a restart with no fresh observation: the fixture always waits for the degraded observation, which is MAIN's state.
- The iteration list read's `current_state` is not checked.
- M324 was not rerun on ce5e8a37.
- No objections filed.
