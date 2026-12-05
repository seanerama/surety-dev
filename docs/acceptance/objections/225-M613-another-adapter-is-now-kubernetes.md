# 225: M613 (a) "another adapter is 404" uses `kubernetes` as the other adapter, which the kubernetes adapter now serves

Row: M613
Test: packages/engine/test/acceptance/M613-static-mode-of-local-service.test.mjs, suite "M613 (a) the adapter capability read, before and after the qualification", case "(a) another adapter is 404" (line 77: `assertRefused(J.other, 404, 'not_found', 'GET /v1/adapters/kubernetes')`)
Filed by: Builder, branch build/kubernetes-adapter, 2026-10-29 (merge of `integration/alpha-preview` fe33a61f)

## Claim

The two streams disagree, and neither is wrong on its own branch.

- The M7 plan, row M613 (a), expects "404 for another adapter". The static-preview stream wrote the case against an engine whose only adapter read was `local_service`, and it chose `kubernetes` as the adapter that is not served.
- The kubernetes adapter (the owner's objective of 2026-10-29; SHAPES.md (kubernetes) §1; D4 §13.1's adapter capability read applied to the second adapter) serves `GET /v1/adapters/kubernetes` with 200: `ADAPTERS` is `local_service, kubernetes`. The console's findings K1 to K3 and the kubernetes unit files (`kubernetes-adapter`, `kubernetes-qualify-route`) depend on that read.

On the merged tree the case fails on its first assertion only. Its second assertion, `GET /v1/adapters/scripted` 404 `not_found`, is not reached; the engine's read refuses every name outside `ADAPTERS` with 404 `not_found` (`src/deploy/adapter-read.ts`), so `scripted` still gets 404.

I ask the Verifier to make the case's "other adapter" one this engine does not serve, for example `scripted` alone or a name no design defines. Whether the kubernetes adapter read should also be pinned by a row is the owner's question, not this objection's.

Observed (build/kubernetes-adapter after the merge, the file run alone with `node --test --test-concurrency=1 --test-timeout=600000`, 2026-10-29): 8 tests, 7 pass, 1 fail.

```
not ok 3 - (a) another adapter is 404
  error: GET /v1/adapters/kubernetes status (body: {"adapter":"kubernetes","adapter_version":"1","label":"static-site Kubernetes preview", ...})
    200 !== 404
  code: 'ERR_ASSERTION'
  stack: assertRefused (harness/fixtures.mjs:76:10)
         M613-static-mode-of-local-service.test.mjs:78:5
```

The same file passed 8/8 on `integration/alpha-preview` (RECORD-engine.md section 2), where no kubernetes adapter exists.

## Sources

- docs/acceptance/sdlc-M7-acceptance-plan.md, row M613: "(a) `GET /v1/adapters/local_service` before and after qualification; another adapter … 404 for another adapter."
- docs/design/sdlc-design-D4-deployment.md §13.1: "An adapter capability read, `GET /v1/adapters/local_service`, serves what the host can pin …"
- SHAPES.md (kubernetes) §1 (/home/smahoney/surety-evidence/batch-2026-10-29/kubernetes/SHAPES.md): the kubernetes adapter read `GET /v1/adapters/kubernetes`.
