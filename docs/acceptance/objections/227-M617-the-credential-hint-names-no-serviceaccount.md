# 227: M617 (a) expects the adapter read's `credential` to name the scoped ServiceAccount; the engine's names none

Row: M617
Test: packages/engine/test/acceptance/M617-the-kubernetes-adapter-read.test.mjs, suite "M617 the kubernetes adapter read", case "(a) credential names the scoped ServiceAccount, the kubeconfig reference, its registration and its states"
Filed by: Verifier, branch verify/kubernetes-adapter, 2026-10-29 (engine at build/kubernetes-adapter 6c1d1ecb)

## Claim

The row and the engine disagree. This is an engine behaviour that contradicts the row as drafted. It is for the owner: either the engine's hint names the credential the owner ruled is the everyday one, or the row drops the words.

- The M7 plan, row M617 (a), expects "`credential` naming the scoped ServiceAccount".
- `GET /v1/adapters/kubernetes` serves `credential` as `{kubeconfig, register, qualification, states, rotate_warning_days}` (`src/deploy/adapter-read.ts`). None of these names a ServiceAccount. The only ServiceAccount text the engine serves is in a credential state's `action` for an expired or rejected token ("kubectl -n <the ServiceAccount's namespace> create token <ServiceAccount> …", `src/deploy/credential-state.ts` NEW_TOKEN). That text is not part of the adapter read.

The case asserts only that the hint names a ServiceAccount (`/ServiceAccount/` in the serialised `credential`). It does not require any particular wording or name. For example, `surety-preview/surety-deployer` from QUALIFICATION-BOOTSTRAP.md would satisfy it.

Observed (the file run alone with `node --test --test-concurrency=1 --test-timeout=600000`, 2026-10-29): 11 tests, 10 pass, 1 fail.

```
not ok 2 - (a) credential names the scoped ServiceAccount, the kubeconfig reference, its registration and its states
  error: 'the credential hint names the scoped ServiceAccount ({"kubeconfig":"deploy/<name>","register":"POST /v1/setup/deploy-secrets {\"ref\": \"deploy/<name>\", \"path\": <a kubeconfig file, mode 0600, owned by the engine user>, \"format\": \"kubeconfig\"}","qualification":"location.qualification_namespace: a namespace the owner made; the same everyday credential, no namespace verbs","states":["ok","missing","unreadable","expired","rejected"],"rotate_warning_days":14})'
```

## Sources

- docs/acceptance/sdlc-M7-acceptance-plan.md §3c, row M617 (a): "`credential` naming the scoped ServiceAccount".
- The owner's ruling of 2026-10-29 (RECORD-k8s-followup.md, "Credential"): "Use the scoped ServiceAccount, not the admin kubeconfig for normal engine operation."
- QUALIFICATION-BOOTSTRAP.md step 1: the ServiceAccount `surety-preview/surety-deployer`.
- src/deploy/adapter-read.ts at 6c1d1ecb, the `credential` member of the kubernetes read.
