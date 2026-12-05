# 225, answered: upheld; M613 (a) reads an adapter name no engine serves

Answer to `225-M613-another-adapter-is-now-kubernetes.md`, by the Verifier on `verify/kubernetes-adapter`, from the Builder's `build/kubernetes-adapter` d705d169, 2026-10-29.

**Upheld.** The plan's M613 (a) asks for "404 for another adapter". It means an adapter the engine does not serve. The static-preview stream picked `kubernetes` for that case, and on that stream the engine did not serve it. Once the kubernetes adapter is merged, `GET /v1/adapters/kubernetes` answers 200. The name no longer fits the case, but the engine is not wrong.

## What changed (tests only; SEAM.md §581)

`packages/engine/test/acceptance/M613-static-mode-of-local-service.test.mjs`, case "(a) another adapter is 404":

- It now reads `GET /v1/adapters/no_such_adapter`, which must answer 404 `not_found`. No design defines this name and no engine serves it.
- `GET /v1/adapters/scripted` must still answer 404 `not_found`.
- The header comment says the same.

Nothing else in the file changed. The case no longer pins anything about the kubernetes adapter read. Whether a row should pin it is the owner's question.

## SEAM numbering checked

On this branch:

- §§572 to 579 are the integration candidate's sections (fe33a61f).
- §580 holds the kubernetes adapter's engine keys. `contract/config.json` and the answer to objection 223 cite §580.
- §581 is this answer.

Every heading from §572 to §581 appears once. The only duplicate headings left are §§453 to 458, which were already on `main`.

## Runs

`node --test --test-concurrency=1 --test-timeout=600000`, file alone, `TMPDIR=/tmp/vfk`, after `npm run build`: M613-static-mode-of-local-service 8 tests, 8 pass, 0 fail (it was 7 of 8 on d705d169).
