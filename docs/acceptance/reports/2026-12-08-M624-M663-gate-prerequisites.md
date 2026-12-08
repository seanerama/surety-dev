# M624, M663: the prerequisites reproducible on a clean gate host (Verifier), 2026-12-08

**Branch:** `verify/k8s-gate-prerequisites`, from main 4f53098b (the merged Kubernetes release). TMPDIR was /tmp/k8sv and the docker tag k8sv.

**Why this was done.** On the mini-hp01 full suite (b4b55fd8), M624 and M663 failed in 1 s each with "the bootstrap procedure is at /home/smahoney/surety-evidence/…". Sean's ruling: make those prerequisites reproducible on a clean gate host and rerun the two journeys.

## What was built (Verifier paths only)

**The two documents are carried in the harness.** `packages/engine/test/acceptance/harness/deploy/k8s-prerequisites/` holds byte-identical copies of the owner's documents in `~/surety-evidence/batch-2026-10-29/kubernetes/`:
- `QUALIFICATION-BOOTSTRAP.md`: sha256 `cfc7146c46542be79f8de03474f3e3af4a2b623b311727561e783025dc93fc16`, the same as the owner's.
- `proposed-scoped-credential.yaml`: sha256 `95633b4d42ce72e8e8a9f3153459e473d117f59fc6a4a7ea46a9439f5d6f2785`, the same as the owner's.
- The `README.md` there says the owner's documents are the source. A change to either is copied in by the Verifier, never edited there. The README also records both hashes.

**`harness/deploy/k8s-prerequisites.mjs` resolves the three prerequisites.** The variable comes first; a variable that is set but names nothing fails rather than falling back.
- The bootstrap is `SURETY_K8S_BOOTSTRAP`, else the harness copy.
- The manifest is `SURETY_K8S_MANIFEST`, else the harness copy.
- kubectl is `SURETY_K8S_KUBECTL`, else the pinned `/home/smahoney/surety-tools/kubectl/v1.36.6/kubectl`, else a `kubectl` on PATH whose `version --client` reports exactly v1.36.6.
- No binary is in the repository, and no test downloads one.
- **Reading of the brief.** The brief says "Default to the pinned path, then `SURETY_K8S_KUBECTL`". I kept the variable first, as for the two documents ("the environment variables keep precedence").

**Both files' preconditions.** M624 and M663 no longer name `~/surety-evidence`. `assertK8sPrerequisites(row, …)`:
- prints the three resolved paths and their sources once at the start of each file;
- then fails, if one is missing, with a sentence saying what was looked for, where, and that `SURETY_K8S_BOOTSTRAP`, `SURETY_K8S_MANIFEST` and `SURETY_K8S_KUBECTL` override it.

**The failure sentences, probed:**
- A bootstrap variable naming nothing: "PROBE needs the owner's bootstrap procedure (QUALIFICATION-BOOTSTRAP.md) and found none at SURETY_K8S_BOOTSTRAP=/nope/doc.md. Set SURETY_K8S_BOOTSTRAP to the owner's file, or restore the harness copy in …/k8s-prerequisites (README.md there); the three prerequisites are overridden by SURETY_K8S_BOOTSTRAP, SURETY_K8S_MANIFEST and SURETY_K8S_KUBECTL."
- With `~/surety-tools` hidden: "PROBE needs the pinned kubectl v1.36.6 and found none: it looked at /home/smahoney/surety-tools/kubectl/v1.36.6/kubectl; /usr/local/bin/kubectl (version --client: v1.34.2). Set SURETY_K8S_KUBECTL to a kubectl whose version --client is v1.36.6 (the workstation keeps it at /home/smahoney/surety-tools/kubectl/v1.36.6/kubectl), or put one on PATH; no test downloads it. …" The host's own v1.34.2 is refused.
- With `~/surety-tools` hidden and a v1.36.6 copy on PATH: resolved as `PATH (/tmp/k8sv/pathk)`. The copy was removed afterwards.

**The Builder's files are left alone.** `test/unit/kubernetes-ticket.sandbox.mjs` and `test/unit/kubernetes-k3s-scoped.sandbox.mjs` are under `test/unit/`, which is the Builder's, so they were not changed. They still read the workstation paths unless their variables are set.

**SEAM.md §597** records the above.

## How `~/surety-evidence` was made invisible

Each "hidden" run ran in a private mount namespace:
1. `unshare -rm` mounted an empty read-only tmpfs over `/home/smahoney/surety-evidence`.
2. A nested `unshare -U --map-user=1000 --map-group=1000` returned to uid 1000 for the test.
3. The test ran under `env -u SURETY_K8S_BOOTSTRAP -u SURETY_K8S_MANIFEST -u SURETY_K8S_KUBECTL`.

Inside the namespace the user service manager answered `running` and docker answered. Each log's first lines show the result:

```
[hidden] /home/smahoney/surety-evidence entries visible: 0; uid 1000
[M624] prerequisites: bootstrap=…/harness/deploy/k8s-prerequisites/QUALIFICATION-BOOTSTRAP.md (harness copy); manifest=…/harness/deploy/k8s-prerequisites/proposed-scoped-credential.yaml (harness copy); kubectl=/home/smahoney/surety-tools/kubectl/v1.36.6/kubectl (pinned path)
```

M663's log shows the same with `[M663]`. The pinned kubectl stayed visible, because the brief hides only `~/surety-evidence`.

## Runs (`npm run build` first; each file alone; no other `surety-k3s-*` container before each run)

All runs used k3s `rancher/k3s@sha256:057cfd5a…29bb` (v1.36.5-k3s1). MemAvailable was 11.3 GiB or more before every run.

| Run | File | Prerequisites read | tests / pass / fail | Duration |
|---|---|---|---|---|
| 1 | M624-a-static-site-on-a-disposable-cluster | harness copies, evidence hidden, variables unset | 1 / 1 / 0 | 200 s |
| 2 | M663-the-journey-on-a-disposable-cluster | harness copies, evidence hidden, variables unset | 1 / 1 / 0 | 612 s |
| 3 | M624 | the variables naming the owner's originals | 1 / 1 / 0 | 194 s |
| 4 | M663 | the variables naming the owner's originals | 1 / 1 / 0 | 618 s |
| 5 | M617-the-kubernetes-adapter-read (kernel, fake kubectl) | n/a | 11 / 11 / 0 | 25 s |
| 6 | M620-the-connection-and-permission-check (kernel) | n/a | 8 / 8 / 0 | 15 s |
| 7 | M621-qualification-in-the-configured-namespace (kernel) | n/a | 7 / 7 / 0 | 7 s |

**Cleanup.**
- Each M624 run removed `surety-k3s-k8sv` itself (`docker rm -f` exit 0).
- Each M663 run removed its cluster `surety-k3s-k8sv-<id>`, its registry `k8sv-registry-<id>`, its images and its network itself.
- After every run, `docker ps -a`, `docker network ls` and `docker volume ls` showed nothing named k8sv or surety-k3s-.

**Not run.** These runs were on the workstation, not on mini-hp01. A clean gate host is shown here only by hiding `~/surety-evidence`. The pinned kubectl is still expected at its path on the gate host, or through `SURETY_K8S_KUBECTL` or PATH.

## Objections

None.
