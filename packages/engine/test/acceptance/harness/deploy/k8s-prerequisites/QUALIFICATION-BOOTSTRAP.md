# Kubernetes qualification bootstrap (static-site Kubernetes preview)

Builder, 2026-10-29, after the owner's ruling: "Use the scoped ServiceAccount, not the admin kubeconfig for normal engine operation. Correct the qualification-permissions mismatch and context-name mismatch. Prepare a separate qualification bootstrap procedure without broadening the everyday deployment credential."

**PROPOSAL for mini-k3s. Nothing here has been run against mini-k3s.** The same procedure, word for word (the `bash` blocks below are extracted from this file and executed), was run against a disposable k3s v1.36.5 cluster in docker; see `RECORD-k8s-followup.md` and `engine/k8b-*`.

## The shape

- **One credential, used every day and for the qualification:** the ServiceAccount `surety-deployer` (namespace `surety-preview`), with the everyday rules of `proposed-scoped-credential.yaml` bound by RoleBinding in `surety-preview` (deployments) and, by a second RoleBinding of the same rules, in `surety-qualification` (the adapter qualification). Cluster-scoped it may only `get` three Namespace objects by name (`kube-system`, `surety-preview`, `surety-qualification`).
- **No namespace verb anywhere.** The owner makes both namespaces (step 1); the engine never creates, lists, updates or deletes a namespace. The qualification no longer makes a `surety-qual-<hex>` namespace: it runs in `surety-qualification`, named by the location's `qualification_namespace`.
- **The qualification is not broader than a deployment.** In `surety-qualification` it makes only labelled objects (its environment's ConfigMap/Deployment/Service per generation, and one ConfigMap of its own, `surety-qual-foreign-<hex>`, labelled `surety.dev/qualification=<run>`, that teardown must leave) and deletes exactly those, each by name and UID. Its `out_of_band` case replaces the running pod by patching its Deployment's pod template (an everyday verb), not by deleting the pod.
- **The admin kubeconfig is used only by the owner, only in steps 1 to 3**, never by the engine.

## Variables (the owner's shell)

```
KUBECTL=/home/smahoney/surety-tools/kubectl/v1.36.6/kubectl   # pinned kubectl, within one minor of k3s v1.36.5
ADMIN_KUBECONFIG=$HOME/.kube/config                            # the owner's admin kubeconfig (never given to the engine)
ADMIN_CONTEXT=mini-k3s                                         # its context for the cluster
MANIFEST=/home/smahoney/surety-evidence/batch-2026-10-29/kubernetes/proposed-scoped-credential.yaml
CLUSTER_NAME=mini-k3s                                          # the cluster entry's name in the new kubeconfig
SURETY_CONTEXT=mini-k3s-surety                                 # the new kubeconfig's only context = location.context
OUT=$HOME/.config/surety-kube/mini-k3s-surety.kubeconfig       # the new kubeconfig file (0600, outside the engine home)
TOKEN_DURATION=2160h                                           # 90 days; renew by repeating steps 2 and 3
```

## Owner steps (admin credential; run in this order)

```bash
# owner step 1: the namespaces, the ServiceAccount, its everyday rules bound in both namespaces, the namespace reader
"$KUBECTL" --kubeconfig "$ADMIN_KUBECONFIG" --context "$ADMIN_CONTEXT" apply -f "$MANIFEST"
```

```bash
# owner step 2: a bound token for the ServiceAccount, kept in a shell variable only (never printed, never on a command line)
TOKEN=$("$KUBECTL" --kubeconfig "$ADMIN_KUBECONFIG" --context "$ADMIN_CONTEXT" -n surety-preview create token surety-deployer --duration="$TOKEN_DURATION")
SERVER=$("$KUBECTL" --kubeconfig "$ADMIN_KUBECONFIG" config view --minify --context "$ADMIN_CONTEXT" -o 'jsonpath={.clusters[0].cluster.server}')
CA_DATA=$("$KUBECTL" --kubeconfig "$ADMIN_KUBECONFIG" config view --minify --raw --context "$ADMIN_CONTEXT" -o 'jsonpath={.clusters[0].cluster.certificate-authority-data}')
test -n "$TOKEN" && test -n "$SERVER" && test -n "$CA_DATA"
```

```bash
# owner step 3: a self-contained kubeconfig whose ONLY context is $SURETY_CONTEXT, written 0600 by the shell (the token never reaches argv)
umask 077
mkdir -p "$(dirname "$OUT")"
cat > "$OUT" <<EOF
apiVersion: v1
kind: Config
clusters:
- name: $CLUSTER_NAME
  cluster:
    server: $SERVER
    certificate-authority-data: $CA_DATA
contexts:
- name: $SURETY_CONTEXT
  context:
    cluster: $CLUSTER_NAME
    namespace: surety-preview
    user: surety-deployer
current-context: $SURETY_CONTEXT
users:
- name: surety-deployer
  user:
    token: $TOKEN
EOF
chmod 600 "$OUT"
unset TOKEN CA_DATA
```

```bash
# owner step 4 (a check, no change): the new credential, through its own kubeconfig, may do the everyday verbs and nothing broader
"$KUBECTL" --kubeconfig "$OUT" --context "$SURETY_CONTEXT" auth can-i create deployments.apps -n surety-preview
"$KUBECTL" --kubeconfig "$OUT" --context "$SURETY_CONTEXT" auth can-i create pods --subresource=portforward -n surety-qualification
"$KUBECTL" --kubeconfig "$OUT" --context "$SURETY_CONTEXT" get namespace kube-system -o name
for denied in "create namespaces" "delete namespaces" "list namespaces" "get secrets -n surety-preview" "delete pods -n surety-preview" "create deployments.apps -n default"; do
  if "$KUBECTL" --kubeconfig "$OUT" --context "$SURETY_CONTEXT" auth can-i $denied >/dev/null 2>&1; then echo "UNEXPECTEDLY ALLOWED: $denied"; exit 1; fi
done
echo "the scoped credential holds exactly the everyday verbs"
```

## Engine routes (the owner's console, or the API with the engine token)

5. **Register the kubeconfig by its file** (the engine reads it, encodes it itself and holds it as the one-line deploy secret; only the path is kept on disk; nothing of it is ever answered):
   `POST /v1/setup/deploy-secrets {"ref": "deploy/mini_k3s_surety", "path": "<$OUT>", "format": "kubeconfig"}` → `{secret: {ref, path, format, source: "registered_file", loaded: true, bytes, contexts: ["mini-k3s-surety"], …}}`. Refused `secret_file_refused` for a file that is a link, not the engine user's, readable by group/others, under the engine home, not a kubeconfig, or referring to other files. `GET /v1/setup/deploy-secrets` lists the references (names, paths, contexts; never a value).
6. **Check the connection before writing anything:** `POST /v1/projects/<p>/environments/alpha/connection-check {"location": {"kubeconfig": "deploy/mini_k3s_surety", "context": "mini-k3s-surety", "namespace": "surety-preview", "qualification_namespace": "surety-qualification"}, "kubectl": {"path": "/home/smahoney/surety-tools/kubectl/v1.36.6/kubectl", "sha256": "29818b6729dc9262b692307470d0558d027725e738be5dd47c760261868a2634"}}` → expect `failure: null`, `version_skew.supported: true`, `contexts: ["mini-k3s-surety"]`, `namespace_exists` and `qualification_namespace_exists` true, and 41 permissions all allowed (2 + 19 for the deployment namespace, 1 + 19 for the qualification namespace). `namespaces` is null with `namespaces_refused` (no list is granted; that is intended).
7. **Qualify the adapter** (mutates `surety-qualification` only; the owner's separate authorization): `POST /v1/adapters/kubernetes/qualify {"location": {"name": "mini-k3s-preview", "kubeconfig": "deploy/mini_k3s_surety", "context": "mini-k3s-surety", "namespace": "surety-preview", "qualification_namespace": "surety-qualification", "allow_qualification": true}, "kubectl": {…as above…}, "images": {"init": "docker.io/library/busybox:1.37@sha256:a7dbc319b1438115a207e11930dc4bb3e643dcb3ec0bdd694bb36cd8fad289ec", "runtime": "docker.io/library/node:22-alpine@sha256:fe4f6d74e20370acb04ad889077d14d0f64a9c8ea6a42bc60cddf1e844699914"}}` → `{run}`; the `adapter_qualifications` row is current when all nine cases and their controls passed. Refused `qualification_not_allowed` without `allow_qualification: true` or without `qualification_namespace`; `qualification_namespace_missing` when the owner has not made it.
8. **Write the location** (`PUT /v1/projects/<p>/environments/alpha/config`, the console's "Write this location"), then deploy, open the preview, tear down as PROPOSED-FIRST-DEPLOYMENT.md says.

## What is created and removed

| Who | Where | Created | Removed |
|---|---|---|---|
| owner, step 1 | cluster | Namespaces `surety-preview`, `surety-qualification`; ServiceAccount `surety-preview/surety-deployer`; ClusterRole `surety-deployer` (rules only, bound by RoleBindings); RoleBinding `surety-deployer` in each namespace; ClusterRole + ClusterRoleBinding `surety-namespace-reader` | by the owner only (retirement below) |
| owner, step 2 | cluster | a bound ServiceAccount token (no Secret object) | expires after `TOKEN_DURATION`; invalidated with the ServiceAccount |
| owner, step 3 | workstation | `$OUT` (0600) | by the owner |
| engine, step 5 | engine home | `deploy-secrets.json` (0600: ref, path, format; never content); the value is in memory only | re-registering replaces it |
| engine, every call | engine home `run/` | `kc-<hex>.kubeconfig` (0600, the decoded kubeconfig for one call) | after the call (after a port-forward's exit) |
| engine, step 7 | `surety-qualification` | `ConfigMap surety-qual-foreign-<hex>` (label `surety.dev/qualification=<run>`); per generation g of the run's environment `ConfigMap surety-env-<ulid>-g<g>-artifact`, `Deployment surety-env-<ulid>-g<g>`, `Service surety-env-<ulid>-g<g>` (labels `app.kubernetes.io/managed-by=surety`, `surety.dev/environment`, `surety.dev/generation`, …) and their pods | the environment's objects by the run's teardown (by name, labels and UID); the run's own ConfigMap at the run's end (by name, run label and UID); **the namespace is never deleted** |
| engine, step 8 | `surety-preview` | per deployment the generation's three objects | the replaced generation on the next deploy; all three on teardown; never the namespace or a same-named object without the labels |

**After an interrupted qualification** (an engine stop mid-run) its objects may remain in `surety-qualification`; the next run uses new names. The owner lists them with `"$KUBECTL" --kubeconfig "$OUT" --context "$SURETY_CONTEXT" -n surety-qualification get configmaps,deployments.apps,services -l app.kubernetes.io/managed-by=surety` (and `-l surety.dev/qualification`) and deletes them with the same credential (it has delete in that namespace).

## Retirement (owner)

`"$KUBECTL" --kubeconfig "$ADMIN_KUBECONFIG" --context "$ADMIN_CONTEXT" delete -f "$MANIFEST"` removes the bindings, roles, ServiceAccount (its tokens stop working) **and both namespaces with everything in them**; then delete `$OUT`. Rotate by repeating steps 2, 3 and 5 (a changed kubeconfig is a changed configuration: the environment reads `secrets_changed` until its configuration is written again).
