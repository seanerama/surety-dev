# 246: M660 (b)'s documented route is refused on a real cluster: the verified candidate is superseded by the failed one

Row: M660 (a), (b), (c); M663 (a) "fail with v3-bad and recover (M660 (a)–(c))"; M653 (b)
Test: the §3n files for M660 and M663 that the Verifier writes (none on verify/k8s-stateful-app yet); observed on the Builder's developer sandbox packages/engine/test/unit/kubernetes-ticket.sandbox.mjs
Filed by: Builder, build/k8s-stateful-app, 2026-12-05

## Claim
M660 (b) says "the owner's POST …/deployments of the verified candidate is accepted (M653 (b)), verified and observed healthy". In the journey the brief describes, v3-bad is a **newer candidate** (its own build), so nominating it supersedes v2. The gate then refuses the documented route. Observed on a disposable k3s (2026-12-05, build/k8s-stateful-app on 8ed00502 plus the working tree; evidence /tmp/k8sb/evidence-ticket):

- v3-bad (candidate cand_01M929DMFT…) failed rollout_timeout. Generation 2 (v2, cand_01M929CEQM…) kept serving: the verdict was open or openable, and the ticket was read and written through v2.
- The owner's `POST /v1/projects/:p/deployments {candidate: <v2>, environment: alpha}` answered **409 authorization_not_issued**, `reasons [{code: CANDIDATE_SUPERSEDED, subjects: [<v3-bad>]}]`. The deploy preconditions also refuse a superseded candidate (`candidate_superseded`, store/transitions/deploy.ts preconditions; D4 §5.5).

M653 (b) was written for a restart, where the verified candidate is still the current one. The kernel journey of this branch (kubernetes-service-journey.test.mjs) passes M660 (b) only because its bad image belongs to the **same** candidate.

## What the engine does now
The previous release keeps serving, and the engine starts no rollback (M660 (a), (c) hold). The environment read's `next_action` offers `redeploy_verified_candidate` only when that candidate is not superseded. Otherwise it says `deploy_a_fixed_candidate`, naming the superseded verified candidate and the newer one. A refused request is never recorded as a recovery.

## A decision for the owner (one of)
1. **Allow the owner's redeploy of an environment's verified candidate though superseded.** This means a recovery exception to CANDIDATE_SUPERSEDED for `alpha_authorize` and the deploy preconditions, limited to the environment's `last_verified` candidate after a failed release. That changes D4 §5.5 and M653's basis.
2. **Recovery is a new candidate** (the fix, or a revert, built and nominated). M660 (b) is amended to "the owner's deployment of a fixed candidate".
3. **Recovery by an un-superseding** of the verified candidate (the failed candidate withdrawn). This is product scope.
The Builder recommends 1, narrowly: the environment's `last_verified` candidate, by the owner only, only after that environment's newer release failed. It is the brief's "restore it by the documented route", with no engine-initiated rollback.

## Sources
- M7 plan §3n M660 (b); M653 (b); the director brief's step "Fail and recover".
- Sandbox log: `owner: POST deployments of the verified candidate 409 authorization_not_issued`, `reasons [{"code":"CANDIDATE_SUPERSEDED", …}]`.
