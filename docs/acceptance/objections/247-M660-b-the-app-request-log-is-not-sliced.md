# 247: M660 (b) "the same ticket read and written afterwards" counts a read made before the recovery

Row: M660 (b)
Test: packages/engine/test/acceptance/M660-a-failed-release-keeps-the-previous-serving.test.mjs (verify/k8s-stateful-app-2 e01aa3fe), case "(b) the same ticket read and written afterwards", line 238
Filed by: Builder, build/k8s-stateful-app, 2026-12-05

## Claim
`J.appAfter = kube.app().filter((r) => r.url.startsWith('/tickets/1'))` takes every ticket request the fake app has answered since the fixture began. That includes the `failedRelease` fixture's own read through generation n, before the recovery (`J.ticketThroughN`, line 95). The assertion `J.appAfter.every((r) => r.generation === String(J.erAfter.serving.generation))` then fails on that earlier read: `[{generation "1", GET /tickets/1}, {generation "3", GET /tickets/1}, {generation "3", POST /tickets/1/status}]`. Both requests made after the recovery went to generation 3, which the read names as serving. Observed on build/k8s-stateful-app with fixes for failures 1 to 3 (12/13 in the file; every other case passes).

## Proposed resolution
Take `kube.app().length` before the post-recovery relay, and slice from that index (as the file already does with `kube.calls()`).
