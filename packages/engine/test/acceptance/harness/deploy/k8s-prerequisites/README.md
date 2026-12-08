# The disposable-cluster rows' prerequisites (M624, M663)

The two files here are **copies**. The owner's documents are the source:

| File | Copied from (the owner's) | SHA-256 at the copy (2026-12-08) |
|---|---|---|
| `QUALIFICATION-BOOTSTRAP.md` | `~/surety-evidence/batch-2026-10-29/kubernetes/QUALIFICATION-BOOTSTRAP.md` | `cfc7146c46542be79f8de03474f3e3af4a2b623b311727561e783025dc93fc16` |
| `proposed-scoped-credential.yaml` | `~/surety-evidence/batch-2026-10-29/kubernetes/proposed-scoped-credential.yaml` | `95633b4d42ce72e8e8a9f3153459e473d117f59fc6a4a7ea46a9439f5d6f2785` |

- **Never edited here.** A change to the owner's document is made in the owner's document and copied here by the Verifier, byte for byte, with the new hash recorded in this table.
- **Why they are here.** A clean gate host (mini-hp01) has no `~/surety-evidence`. The rows apply the bootstrap's four `# owner step` bash blocks as written, so the procedure must travel with the tests.
- **How the rows pick their inputs** (`../k8s-prerequisites.mjs`):
  - `SURETY_K8S_BOOTSTRAP` names the bootstrap procedure; without it, the copy here is used.
  - `SURETY_K8S_MANIFEST` names the scoped-credential manifest; without it, the copy here is used.
  - `SURETY_K8S_KUBECTL` names the kubectl; without it, the pinned `~/surety-tools/kubectl/v1.36.6/kubectl` is used, then a `kubectl` on PATH whose `version --client` reports exactly v1.36.6.
  - **kubectl is never in the repository and never downloaded by a test.** When none of the three is found, the row fails with a sentence naming the pinned version, the variable and where the workstation keeps it.
