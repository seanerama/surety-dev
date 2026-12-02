# M652 and M616 (c) amended: the owner's service configuration as evidence (DECISIONS item 71.5), 2026-12-02

Verifier, branch verify/item71-everyday-workspace (5d9e5843, 94bb6bc1 on top of b5333432). Kernel lane; each file run alone with `node --test` against `git archive` copies built with `npm ci && npm run build`, with the Verifier's acceptance tree copied in.

## The fixture
harness/deploy/configured-service.mjs: a rapid prototype (rapid-prototype preset, `alpha_deploy on_phase_complete`, or `manual` by the owner's policy change before preparation), shaped like Daily Five. Its specification states `python3 src/server.py`, and its scripted Builder writes only `src/server.py`. So the candidate's tree has neither index.html nor a package.json start script, and `output_kind` is `unknown`, which reproduces Daily Five's reads. The owner's configuration pins the served Python (from GET /v1/adapters/local_service at test time: /usr/bin/python3.12, 3.12.3), start `[python, 'src/server.py']`. The scripted deployment adapter stands in for the unit, and the adapter is qualified by the labelled fixture.

## Counts (tests / pass / fail)

| File | 89d4b2ea (main) | 4b127eab (item 71) | 792716c5 (71.5) | e92c7da6 (71.5 + objection 242) |
|---|---|---|---|---|
| M652 | 19 / 0 / 0, 19 cancelled (hooks fail: no runtimes[]) | 19 / 4 / 15 | 19 / 17 / 2 | 19 / 19 / 0 |
| M616 (amended (c); (e) as 94bb6bc1) | 25 / 23 / 0, the amended-(c) pair cancelled (no runtimes[]) | 25 / 24 / 1 (amended (c): unknown) | 25 / 24 / 1 before 94bb6bc1 ((e) deep-equal), 25 / 25 / 0 after | 25 / 25 / 0 |
| M627 | n/r | 12 / 12 / 0 | 12 / 12 / 0 | 12 / 12 / 0 |
| M407 (four files) | n/r | 7/7, 1/1, 2/2, 1/1 | 7/7, 1/1, 2/2, 1/1 | 7/7, 1/1, 2/2, 1/1 |
| M638 | n/r | 6 / 6 / 0 | 6 / 6 / 0 | 6 / 6 / 0 |
| M303 | n/r | 6 / 6 / 0 | 6 / 6 / 0 | 6 / 6 / 0 |
| M613 (kernel) | 8 / 8 / 0 | 8 / 8 / 0 | n/r | 8 / 8 / 0 |

On 4b127eab (before 71.5) the failures reproduce Daily Five: readiness `unknown` ("the output kind is unknown (the candidate's tree … has neither index.html … nor a package.json start script)"), no `automatic`, and request-checks 409 `not_hostable`. The policy still requested exactly once, and the target approval, refusal and gate behaviour already held (the four passing cases). On 792716c5 two cases failed against the row. (d): `now.primary_action` was null where the row says `configure_environment` (on_phase_complete, the bound configuration's start entry missing). (e): the `held` reason, "The policy waits: a Verifier is writing the check the deployment needs: …", did not name the behaviour check. e92c7da6 fixes both.

## Amendments to existing tests
- M616 (c): the silence case before any candidate stays `unknown` in service mode (no candidate holds the start entry) and in static mode, never `output_basis configured_service`. A new describe on M652's built unknown tree checks two things: static mode stays `unknown`, and the owner's Python service configuration makes the environment `hostable` on `configured_service` with all three checks true, while the project's `output_kind` stays `unknown`.
- M616 (e) (objection 242, Builder): the unconfigured readiness is compared without `automatic`, and `automatic` is asserted to be `manual` when served. This upholds the objection. Every other M616 assertion is unchanged.
- M652 (b): the restart comes after the deployment completed (M407 (f)'s order). A restart during the deployment, in my first draft, ended in `deploy_completion_refused: CHECK_NOT_PASSED, DEPLOY_VERIFICATION_UNKNOWN` on 4b127eab. That is a recovery matter, not this row's, and was not investigated further.

## How I read the row
- "Naming" a decision, policy, file or check in `automatic.reason` or `reason` means the name appears, case-insensitively. For the (e) check, any of post_deploy_behavior, required_check_missing, or "behaviour/behavior check" counts.
- "Readiness during and after reads as the deployment proceeds": from the request to alpha_ready, readiness is never `unknown`, the environment stays `hostable` on `configured_service`, and `automatic` stays `requested`. At alpha_ready the readiness reads `ready` with `means 'verified'`.
- (c) and (d) share one fixture: the brief binds a Node `server.mjs` configuration, which the policy's request refuses at preparation. The corrected Python configuration then raises `deployment_target_approval` (`held`); once that is approved, the policy requests once under a new key.
- (e) ends when a request carries an authorization. The engine's queued authoring writes the check; the pump answers the check-correction, protected-change and authoring-review questions as the owner.

## Gaps not covered
- (b) "readiness during" was sampled only at pump ticks. The intermediate stages were not each asserted (for example `blocked` `checks_running`).
- No host without a Python, and no runtime digest drift, was exercised (`runtime_served false` is only in the Builder's unit tests). The `start_language_matches false` path cannot arise from an owner PUT since M649 refuses it at write time.
- The M7 runner ROWS for M652 are on the companion f22b2d45, not on this branch. Files were run with `node --test`, not the runner.
