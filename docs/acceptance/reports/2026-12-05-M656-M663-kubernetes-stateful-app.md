# M656–M663: a ticket survives an application upgrade on Kubernetes (second Verifier, 2026-12-05)

Branch verify/k8s-stateful-app-2 (from companion 4c54bb09, with the first Verifier's be9bb5b8 and 700712c1 cherry-picked for the §3c harness). Slice 53 has the kernel files M656–M662 and M663 (sandbox lane, also in the manifest's `sandbox` list). Builder heads: 3785bc71, then 6f687ad3 (9b027086 R-K2 teardown statement, 6f687ad3 interrupted kubectl). I ran the head runs on a scratch branch (scratch/k8sv2-head = this branch + those Builder commits; it is not for merge). I ran one file at a time with `node --test` and TMPDIR=/tmp/k8sv2.

## Instruments (all mine, under packages/engine/test/acceptance/harness/deploy/)
- `fake-kubectl-service.mjs` is a copy of the Builder's test/unit/fixtures/kubernetes/fake-kubectl.mjs at 3785bc71. I added three things, all records or scripted answers:
  - `ready.jsonl`: ready pods per generation, sampled before every call and after every write. M659 (a) uses it.
  - `app.jsonl`: the requests the service-mode app answered.
  - Scripted per-path answers (`responses`, `responses_by_generation`, `schema_by_generation`) for the ticket service on the kernel lane.
- `kubernetes-service.mjs` holds the fake registry (copied from the Builder's kubernetes-service-journey.test.mjs), `serviceFixture`, `operatorImage` (the scripted builder), `nextServiceCandidate`, `deployService` and the store counts. The fake answers `auth can-i` with `no` for create/patch/delete on secrets, persistentvolumeclaims and statefulsets.apps. That models the scoped ServiceAccount of QUALIFICATION-BOOTSTRAP.md. The fixture's Secret, PVC, StatefulSet and Service `ticket-db` and a foreign ConfigMap are placed in the fake's object store.
- `ticket/` is a copy of the Builder's test/unit/fixtures/kubernetes/ticket/. The registry alias is renamed registry.k8sv2.test and the label fixture=k8sv2-ticket.
- `M663-…` is a port of the Builder's test/unit/kubernetes-ticket.sandbox.mjs (3785bc71). I added the gate (as M624) and the row's assertions.

## Counts (tests/pass/fail)
On base (this branch, engine 4c54bb09), every kernel file fails in `before()`. The kubernetes service-mode PUT …/config is refused `config_invalid` ("location is not a configuration field"), so every test is cancelled, and a cancel counts as a fail. M656 9/0 (9 cancelled), M657 11/0 (11), M658 7/0 (7), M659 9/0 (9), M660 13/0 (13), M661 5/0 (5), M662 5/0 (5). I did not run M663 on base (sandbox gate).

| file | head 3785bc71 | head 6f687ad3 |
|---|---|---|
| M656 | 9/9/0 | 9/9/0 |
| M657 | 11/8/3 | 11/8/3 |
| M658 | 7/7/0 | 7/7/0 |
| M659 | 9/9/0 | 9/9/0 |
| M660 | 13/8/0 with 5 cancelled (a before() of mine; fixed), then the same-candidate describe 5/3/2 | 13/11/2 |
| M661 | 5/5/0 | 5/5/0, twice |
| M662 | 5/4/1 ((d) teardown absent, as R-K2 said to record) | 5/5/0, twice |
| M663 | 2/1/1 on a real disposable cluster (below) | not rerun |

Everything above except M663 ran on the fake kubectl. Nothing was demonstrated on mini-k3s.

## Failures on head: the Builder contradicts the row (assertions kept)
1. **M657 (c), digest differs.** The verification read fails with `image_digest_mismatch` and names both digests, and the request settles `not_verified`. Those pass. But generation 1's Deployment and Service are deleted before g2 is verified: in deployService, `remove(priorUnits)` runs once g2 is available, before the round. The read then serves generation 2 with the wrong digest. The row says "the previous verified generation keeps serving (M659 (a))".
2. **M657 (c), identity differs** (the app's identity is not the artifact). The attempt ends `ambiguous` (reconcile `conflicting`) with a `blocker` decision. The request stays `pending`, never `not_verified`. g1 is deleted, yet the read still serves `serving.generation 1`, an object that is gone. So one wrong statement is served, and the row's identity_differs → not_verified outcome does not happen.
3. **M660 (b), same candidate.** The owner's redeploy of the verified candidate deploys the candidate's *newest* image record, which is the failed one (v3-bad), not the verified image. Verification fails, the observation is degraded, and the ticket write fails. The read's next_action said "redeploy the verified candidate", but that request does not restore the verified release. The Builder's unit journey passes only because it records the good image again first.
4. **M660 (b), superseded case.** Item 74: the assertion follows the owner's ruling. Today: 409 CANDIDATE_SUPERSEDED, next_action deploy_a_fixed_candidate naming the superseded verified candidate, no recovery. It passes as written for today's behaviour.

## M663 (sandbox, run once on head 3785bc71, 16:46:04Z–16:54:01Z, 477 s)
The slot was free: MemAvailable 10 GiB, 0 `surety-k3s-` containers before the run. k3s v1.36.5+k3s1 by digest rancher/k3s@sha256:057cfd5a9d51…; registry@sha256:a3d8aaa63ed8…; the pinned kubectl v1.36.6. The bootstrap ran as written (exit 0). Qualification 200, qualified, in 106 s.
- **Deploy v1:** generation 1, expected = running sha256:eb1752007a8e…, behaviour check `[['behaves','passed']]` through the real check runner.
- **Ticket:** id 2, history open → in_progress.
- **Upgrade to v2:** verified, generation 2, digest sha256:0141df53c055…, version v2. 21 make-before-break samples, 0 with zero ready pods. schema_migrations 0001_tickets:v1 and 0002_priority:v2, one 0002 row. After the repeat reconcile: one Deployment and one ReplicaSet.
- **v3-bad:** rollout_timeout in 94 s; v2 serving; preview open; next_action deploy_a_fixed_candidate. The owner's redeploy of v2 was refused 409 CANDIDATE_SUPERSEDED (item 74 pending).
- **Restart:** generation 2 reported, preview openable, observation `degraded`, serving.source `workload_read`. Requests and operations stayed 3/28 before and after every read.
- **Teardown:** left StatefulSet, PVC, Secret and Service ticket-db plus configmap/someone-elses. The ticket was read back from PostgreSQL (status resolved, four history entries). The operator's disposal exited 0.
- **Teardown preview:** `teardown_preview` was "absent" on 3785bc71, as expected before 9b027086.
- **(b) not run (1 failure).** The first Verifier's M624 port keeps its cluster creation inside its own test, so nothing could be called on this cluster.
- **(c)** In t.after, everything was removed by exact name: surety-k3s-k8sv2-63dbd5, k8sv2-registry-63dbd5, network k8sv2-net-63dbd5, images 127.0.0.1:44628/ticket:k8sv2-{v1,v2,v3-bad}. `docker ps -a` and `docker network ls` show nothing named k8sv2 afterwards.
- **Host qualification:** the run's log has no isolation_unqualified or host-qualification message.
- **Evidence:** /tmp/k8sv2/evidence/k8sv2-ticket-2026-12-05T16-46-04-643Z.{json,out}. It names what the operator did and says nothing was demonstrated on mini-k3s.

## Coverage limits
- **M658 (c), M659 (b)/(d), M660 (b) ticket reads on the kernel lane** are the fake's scripted answers. The real schema, migration and database are M663's.
- **M661 (a) `alpha.current_state`** is not asserted on the kernel lane. That fixture is not a rapid prototype, so it has no iteration. GET …/iterations is read (200) for (b).
- **M658 (b) `allowed false`** on the kernel lane comes from the fake answering as the scoped ServiceAccount. On the real cluster M663 asserts all nine data_verbs false.
- **M662 (b) ticket rows after teardown** are only in M663.
- **M663 ran once,** on 3785bc71, not on 6f687ad3.

## Objections
None filed. No row was found wrong. The failures above are the Builder's.

## Plan / harness text needed (owner)
(Carried in the companion 14841014 for M656 (b) and M657 (c); M663 (b) is now wired to the export.)
- **M656 (b):** "the environment read reports `image {current {expected_digest, built_by, published_by, …}, verified}`". The engine serves the fields under `image.current`, and the test reads them there.
- **M657 (c):** "`not_verified`" is the deployment request's outcome. The verification row's outcome is `failed`, with `image_digest_mismatch` or `identity_differs` in its identity read.
- **M663 (b):** the first Verifier's M624 needs its static journey exported from a harness module (e.g. harness/deploy/kubernetes-static-journey.mjs `staticJourney({engine, admin, scoped, location})`) so M663 can run it on its own cluster. Until then M663 (b) fails "not run".


## Follow-up (2026-12-05 17:0xZ–17:50Z): Verifier 1's merge, M663 (b) wired, the Builder's fixes

**Merge.** I merged verify/k8s-stateful-app 84cc330c as commit 62578db3. These files conflicted because I had cherry-picked the earlier port: M617, M620, M624, M73-executable-contract, contract/kubernetes.json, harness/SEAM.md and harness/deploy/fake-kubectl.mjs. I took Verifier 1's version of each. In manifest.json, slices 51 and 52 are Verifier 1's and 53 is mine, and the sandbox list names both M624 and M663. Against 84cc330c the branch now differs only in my files and the manifest's slice 53.

**M663 (b)** now calls Verifier 1's `runStaticSiteJourney` (harness/deploy/k8s-static-journey.mjs) on the journey's own cluster and engine. It runs after the fixture data is disposed of and the operator's ConfigMap is removed. The scoped kubeconfig is registered a second time as deploy/k8sv2_static. The test asserts `serving_verified === true`. The separate failing (b) test is gone.

**Rows amended by the companion (14841014), and the assertions added for them:**
- M657 (c): the verification row is `failed`; for identity_differs there is no open question about the release.
- M657 (d) (R-K4): `verification {…}` on the environment read, null before any verification.
- M662 (d): after the teardown, `removes` is [] and no next_action says a generation serves.

**Test corrections (mine, no assertion weakened):**
- M657 (c): the expected digest is the image the operation froze. Under R-K3 a redeploy deploys the verified record, not the newest one.
- M660 (b): the ticket requests are counted after the recovery's relay. The Builder's objection 247 found the same.
- M659: the record for (a) is taken once v1 is removed. Since d231acaa the removal follows the verification, so the repeat reconcile in (c) starts after (a) is complete. Before this change the second run on 8f479a90 was 9/7/2; afterwards it passed three times.

**Counts** (tests/pass/fail, fake kubectl). On 8f479a90 I ran the fixes for R-K3 and d231acaa. Run first on the Builder's current head, da1fcdde (R-K4):

| file | 8f479a90 | da1fcdde (run 1, run 2) |
|---|---|---|
| M656 | 9/9/0 twice | 9/9/0, 9/9/0 |
| M657 | 11/11/0 twice (before the amendments); 12/10/2 after them ((d) absent; identity_differs leaves an open blocker) | 12/11/1, 12/11/1 |
| M658 | 7/7/0 twice | 7/7/0, 7/7/0 |
| M659 | 9/9/0 three times (after the correction) | 9/9/0, 9/9/0 |
| M660 | 13/13/0 twice | 13/13/0, 13/13/0 |
| M661 | 5/5/0 twice | 5/5/0, 5/5/0 |
| M662 | 5/5/0 twice; then 6/6/0 with the after-teardown test | 6/6/0, 6/6/0 |

**The one remaining failure, on da1fcdde.** In M657 (c), when the identity differs, the release's deploy work item carries an open `blocker` decision. The verification row is `failed` with identity_differs and the request is `not_verified`, which pass. The amended row says "never an open question", so I kept the assertion. Whether a `blocker` on the blocked deploy work counts as a "question" is for the driver to read: if it does not, the row needs saying so; if it does, the Builder must not raise it.

**M663 on 8f479a90** (17:20:30Z–17:36:31Z, 970 s): 1/1/0, (a), (b) and (c) all passed.
- v2: 33 samples, none with zero ready pods; one 0002 row.
- v3-bad: rollout_timeout in 99 s with v2 serving. The superseded redeploy was refused, as item 74 rules today.
- Restart: generation 2 from `cluster_read`, preview openable, observation `unknown`. Requests and operations stayed 3/28 before and after every read.
- The teardown left the ticket-db objects and the ticket in PostgreSQL.
- The `teardown` statement before the teardown named removes g2 and g3 Deployments and Services.
- (b), the static control on the same cluster, took 273 s: connection 41/41 allowed, qualification 9 cases qualified, serving_verified true, relay page 200. Its teardown left only configmap/someone-elses, and both namespaces remain.
- (c): surety-k3s-k8sv2-8c80ed, k8sv2-registry-8c80ed, the network k8sv2-net-8c80ed and the three images were removed by exact name. Nothing named k8sv2 is left.
- The log has no isolation_unqualified or host-qualification message.
- Evidence: /tmp/k8sv2/evidence2.

**M663 on da1fcdde: not run.** At 17:46:33Z its own gate refused it in under a second ("no other disposable cluster is alive"), because the Builder's surety-k3s-k8sb-d9365e was up. It created nothing. I did not retry it.

## R-K5 head 33394666 (2026-12-06; scratch = this branch + 33394666)

**M657** passed 12/12/0 twice, (c) and (d) included. The identity_differs release now raises no blocker decision.

**M663** ran once under its gate, 16:12:10Z–16:23:01Z (653 s): 1/1/0. Before the start there were 0 `surety-k3s-` containers and 10 GiB available.
- v2: 18 samples, none with zero ready pods; one 0002 row.
- v3-bad: rollout_timeout in 91 s with v2 serving.
- Restart: generation 2 openable, observation `degraded`, serving.source `workload_read`; counts unchanged by the reads.
- (b), the static control on the same cluster, took 167 s: 41 permissions, 9 qualification cases qualified, serving_verified true, relay 200, teardown left only configmap/someone-elses.
- (c): surety-k3s-k8sv2-bcf1bf, k8sv2-registry-bcf1bf, k8sv2-net-bcf1bf and the three images were removed by exact name. Nothing named k8sv2 is left.
- The log has no isolation_unqualified or host-qualification message.
- Evidence: /tmp/k8sv2/evidence4.

I did not rerun the other kernel files on 33394666. Their last counts are da1fcdde's, above.
