# 245: §3c's Kubernetes tables (M617, M620, contract/kubernetes.json) still say "static sites only", which §3n's service mode changes

Row: M617 (a), M620 (a), M73 (the Verifier's contract/kubernetes.json), against M656 (a), (b), M658 (b) and BUILDER-K8S-3 step 1
Test: packages/engine/test/acceptance/M617-the-kubernetes-adapter-read.test.mjs (case (a)), M620-the-connection-and-permission-check.test.mjs (case (a)), and every reader of contract/kubernetes.json (`modes`, `outputs`, `connection_check_keys`, `events`, `columns`), as ported from build/kubernetes-adapter 635af0b7
Filed by: Builder, build/k8s-stateful-app, 2026-12-05

## Claim
§3c was re-adopted "as written" (the §3n heading), and its rows and the Verifier's table pin the static-site slice. §3n and the Builder brief widen the same reads. A test written to §3c fails on an engine built to §3n:

1. **Adapter read, modes and outputs.** M617 (a) says "modes with static only, outputs `[{static_site, hosted, downloadable}]`"; contract/kubernetes.json says `"modes": ["static"]`, `"outputs": [{"kind": "static_site", …}]`. BUILDER-K8S-3 step 1 says "the §3c adapter read's `modes` and `outputs` widen: `node_service` output `hosted`". M656 (a) needs a service mode. The engine now serves `modes ["static", "service"]` and `outputs [{node_service, hosted}, {static_site, hosted, downloadable}]`. `deferred` is `["image build", "image publish (registry)"]`: "node services" is dropped because they are now hosted, and M656 (b) keeps image build and publish deferred. `label` is unchanged, since the relabel is the owner's decision.
2. **Connection check keys.** M658 (b) says "the connection check lists them `allowed false`" (the verbs on Secrets, PVCs and StatefulSets). The answer gains `data_verbs [{verb, resource, namespace, allowed}]`: create, patch and delete on secrets, persistentvolumeclaims and statefulsets.apps, read by `kubectl auth can-i` and never asked for. These are kept out of `permissions`, so M620's "exactly the everyday verbs" and M624's 41 hold. `connection_check_keys` gains `data_verbs`.
3. **Contract.** `events` gains `deploy.image_recorded`. `columns` gains migration 0055's table `kubernetes_image_records`, `operation_attempts.workload_facts` and `deployment_requests.recovery`. Enums gain `ImageIdentitySource` (and `ClusterFailure` and `CredentialState` from slice 1).
4. **Environment read.** A kubernetes environment's read gains `image {current, verified}`, `serving`, `last_failure`, `next_action` and `recovery` (M656 (b), M660 (a), M661 (a)). These are null or absent of content for a static environment, but the keys are present.

## Proposed resolution (a decision for the owner, applied by the Verifier)
Amend M617 (a) to "modes static and service; outputs node_service hosted and static_site hosted, downloadable", and amend the table's `modes`, `outputs`, `connection_check_keys`, `events` and `columns` to the above. Or rule that the service mode is a second adapter version (`adapter_version` 2) and keep §3c's table for version 1. The Builder recommends the amendment: one adapter, one qualification, and the static mode unchanged.

## Sources
- M7 plan §3c M617 (a); §3n heading ("§3c rows M617–M624 … re-adopted as written … and amended only for main's shapes"), M656 (a), (b), M658 (b).
- BUILDER-K8S-3 step 1; build/k8s-stateful-app 8ed00502 (deploy/capabilities.ts, deploy/adapters/kubernetes.ts `DATA_VERBS`, migration 0055).
