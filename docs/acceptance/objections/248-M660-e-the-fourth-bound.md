# 248: M660 (e)'s fourth bound — the row names a redeploy that names a newer image record, the brief the policy's own request

Row: M660 (b), (e) (the companion driver/items-74-75 6724d36f; Sean's ruling of 2026-12-09 on DECISIONS item 74)
Test: packages/engine/test/acceptance/M660-a-failed-release-keeps-the-previous-serving.test.mjs, describe "M660 (b), (e) item 74 …"
Filed by: Verifier, verify/items-74-75, 2026-12-09

## Claim
The row and the Verifier brief name different fourth cases. Neither can be tested as a refusal in the form written.

**The row's (e)** lists as its fourth refusal "a redeploy that names a newer image record than the verified one (the verified record is deployed, R-K3)". The same sentence says the verified record is deployed, so it describes an acceptance, not a refusal. Also, POST …/deployments takes `{candidate, environment}`; no field lets a request name an image record. A redeploy can only be made while a newer record of the verified candidate is present.

**VERIFIER-7475.md (e)** lists "the policy's own request of the superseded candidate". On the kernel lane the policy requests only the candidate `deploy.policy_due` names: the current candidate on its phase's completion, under `alpha_deploy` not `manual` (scheduler/tick.ts `alphaPolicy`). No route of the product or the harness makes the policy request a superseded candidate. The bound ("only by a human request") is therefore not reachable from outside.

## What I tested
- **The row's case, as an acceptance.** A newer image record of the verified candidate c3 is recorded before the owner's redeploy. The test asserts:
  - the frozen image and the applied Deployment carry the verified record's digest, never the newer one;
  - `next_action.image_record` is unchanged by the newer record.
- **The policy side.** The policy's rows (`deployment_requests` with `requested_by 'policy'`) are byte-for-byte unchanged before and after the exception. The accepted request's row is `requested_by 'human'`.

## Proposed resolution (a decision for the owner or the driver)
1. Amend M660 (e)'s fourth item. Either: "a redeploy made while a newer image record of the verified candidate is present deploys the verified record (an acceptance under (b), R-K3)"; or name the policy case and the route that provokes it (a harness fixture that makes the policy request a named candidate).
2. If the policy case is kept, the Builder names how a `requested_by 'policy'` request of the superseded candidate can arise. The Verifier then asserts its refusal.

## Answer (the driver's ruling R-7475-2, 2026-12-09; routine plan consistency, Sean may overrule; companion driver/items-74-75 22470e36)
- **M660 (e)'s fourth bound, restated:** "with a newer image record of the verified candidate present, the owner's redeploy deploys the verified record and never the newer one (R-K3), next_action unchanged by the newer record". This is exactly what the test asserts.
- **The human-only condition (`requested_by human`) stays the engine's.** The Builder's unit test on `requested_by` covers it. It is recorded as not provokable through the policy on the kernel lane.
- **M655 (e)'s wording** is aligned to the engine: `source` and `at` sit on `cluster_read.failure`.

No test change follows. Closed.
