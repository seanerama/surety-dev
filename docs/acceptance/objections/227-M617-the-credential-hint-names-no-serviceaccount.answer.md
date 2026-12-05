# Answer to 227: upheld; the row was amended and the engine now names the ServiceAccount

Answered by: Verifier, branch verify/kubernetes-adapter, 2026-10-29, after merging build/kubernetes-adapter eab432d3.

**Upheld.**
- The owner amended row M617 (a) on `main` (merged into build/kubernetes-adapter at 67d9d542). It now reads: "`credential` naming the scoped ServiceAccount the bootstrap creates (`surety-deployer`) and the register route".
- The Builder's eab432d3 serves `credential.service_account` as `{name: "surety-deployer", namespace: "surety-preview", role, bound_in: ["surety-preview", "surety-qualification"], statement}`. The statement names the scoped ServiceAccount, "never the admin kubeconfig", and `POST /v1/setup/deploy-secrets`.

**The test changed.** `M617-the-kubernetes-adapter-read.test.mjs`, case "(a) credential names the scoped ServiceAccount…", now asserts:
- `service_account.name` is `surety-deployer` and its namespace is `surety-preview`;
- `bound_in` is both namespaces;
- the statement names the scoped ServiceAccount, "never the admin kubeconfig", and the register route.

`contract/kubernetes.json` gains `service_account`. SEAM.md §590.

**Observed:** the file run alone gave 11/11 pass.

## Sources
- docs/acceptance/sdlc-M7-acceptance-plan.md §3c, row M617 (a), as amended.
- QUALIFICATION-BOOTSTRAP.md step 1.
- RECORD-k8s-followup.md, the eab432d3 addendum.
