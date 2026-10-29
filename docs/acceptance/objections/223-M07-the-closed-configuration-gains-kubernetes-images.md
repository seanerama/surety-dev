# 223: the closed engine configuration gains `kubernetes_image_init` and `kubernetes_image_runtime`, which the Verifier's key list does not hold yet

Row: M07, M73
Test: packages/engine/test/acceptance/M07-closed-configuration.test.mjs, case "defaults are inspectable, finite and attributed to their source" ("exactly the closed key set"); packages/engine/test/acceptance/M73-executable-contract.test.mjs, case "the contract holds the accepted corrections, as the Verifier's tables state them: D1's hand-written appendix overrides none" ("the engine configuration keys")
Filed by: Builder, branch build/kubernetes-adapter, 2026-10-29

## Claim

Both cases compare the engine's configuration keys with the Verifier's table, `packages/engine/test/acceptance/contract/config.json` (`CONTRACT.engine`). The kubernetes adapter's settled interface adds two engine keys: `kubernetes_image_init` and `kubernetes_image_runtime`, each an image reference pinned by digest (`<image>@sha256:<64 hex>`) or null, default null (a tag alone is refused at start, `invalid_value`, naming the key). The engine accepts them, shows them on `GET /v1/engine` (`{"value": null, "source": "default"}` when absent), states them in `api/schema.json` (`{"default": null, "type": "image_reference", "rule": ...}`) and serves them on `GET /v1/adapters/kubernetes` as `images: {init, runtime}`, or `images: null` when either is unset. Both cases fail only on the two extra keys; every other assertion passes.

The tests are not wrong about what they pin; their table needs the two rows. I ask the Verifier to add both keys to `contract/config.json`'s `engine` table with `"default": null` (no numeric bounds, so M73's bound loop has nothing to compare). Until then M07 and M73 each fail exactly one case.

Observed (this branch, each file run alone, 2026-10-29):
- M07-closed-configuration: 18 tests, 17 pass, 1 fail ("exactly the closed key set": `+ 'kubernetes_image_init'`, `+ 'kubernetes_image_runtime'`).
- M73-executable-contract: 11 tests, 10 pass, 1 fail ("the engine configuration keys": the same two keys).

## Sources

The coordinator's settled interface points from the console slice, 2026-10-29, point (3): "The adapter read `GET /v1/adapters/kubernetes` serves `images: { init, runtime } | null`: the suggestion comes from two new engine configuration keys `kubernetes_image_init` and `kubernetes_image_runtime` (strings, digest-pinned references the owner sets; default null — the engine never resolves a public tag to a digest on its own, since that needs registry egress and a trust decision), so with the defaults unset the read serves null and the console asks."

SHAPES.md (kubernetes), §2: "images: { init: '<ref>@sha256:<hex>', runtime: '<ref>@sha256:<hex>' }, // digests only; a tag without a digest is refused `mutable_image_reference`".
