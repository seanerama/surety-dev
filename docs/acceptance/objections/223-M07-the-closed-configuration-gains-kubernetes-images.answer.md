# 223, answered: upheld; the Verifier's engine key table gains `kubernetes_image_init` and `kubernetes_image_runtime` (default null, no bounds)

Answer to `223-M07-the-closed-configuration-gains-kubernetes-images.md`, by the Verifier on `verify/kubernetes-adapter`, cut from the Builder's `build/kubernetes-adapter` 9047c1ec, 2026-10-29.

**Upheld.** The two keys are engine configuration: digest-pinned image references that the owner sets on the host, or null. They are not project policy. They come from the kubernetes slice's settled shapes, `SHAPES.md` (kubernetes) §2 and line 41: "Adapter read serves `images {init, runtime} | null` from engine configuration keys `kubernetes_image_init` / `kubernetes_image_runtime` (owner-set, digest-pinned; default null — the engine never resolves tags)". The engine accepts them, shows them on `GET /v1/engine` as `{value: null, source: "default"}`, and states them in `api/schema.json` as `{default: null, type: "image_reference", rule: …}`. The Verifier's table lacked the two rows, as it lacked `workspace_assistant` before objection 214. The tests are right about what they pin.

## What changed (tests only; SEAM.md §580)

- `packages/engine/test/acceptance/contract/config.json`, the `engine` table: `kubernetes_image_init` and `kubernetes_image_runtime`, each `{"default": null, "unit": …}`. They sit after `workspace_assistant`, in the engine's `ENGINE_KEYS` order, with no `min` or `max`. Each `unit` says what the key is, that a tag without a digest is refused at start (`invalid_value`, naming the key), and its sources. `$comment` records the addition.
- No test file changed. The M73 regression found no other table to extend. The slice's other contract change, `environments.cluster_read`, is checked both ways by M73's real-store case. The slice emits no new event type. `ADAPTERS`, the refusal codes and the environment read's `status`/`conditions` are not in the contract document (SEAM.md §580).

## Runs

Each file was run alone with `node --test` on this branch. The counts are in the Verifier's report of 2026-10-29.
