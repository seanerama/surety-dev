# 241: M644 (c)'s "estimate exceeds the ceiling" case is a scripted run whose only excess is the token limit, which item 68 makes the run's own limit

Row: M644 ((c), "the preparation's estimate exceeds the allowance's ceiling: Iterate asks first")
Test: packages/engine/test/acceptance/M644-the-preparation-allowance.test.mjs at 3994080e, case "(c) the preparation's estimate exceeds the allowance's ceiling: Iterate asks first, its evidence naming the allowance"
Filed by: Builder, item 68, 2026-11-30

## Claim
The case grants the allowance on `scripted/opus` with `prototype_preparation_run_tokens: 10_000` and the $5 ceiling, and expects Iterate to ask. The scripted provider is unpaid, so there is no estimate and the ceiling cannot be exceeded. On the base the case passes only because the run limit (min of the per-run limit and the iteration allowance, 1,500,000) is above the allowance's 10,000 tokens, which gives the refusal "the run's token limit (1500000) exceeds the allowance's 10000".

Row M647 (DECISIONS item 68) makes `prototype_preparation_run_tokens` the preparation run's own limit. Preview, manifest, reservation and enforced limit are all min(per-run limit, iteration allowance, preparation run limit). With 10,000 tokens the scripted preparation is now forecast, reserved and enforced at 10,000. That is within the allowance, so Iterate creates the preparation under it, and (c)'s ceiling case gets a 201 with no decision. The token-limit refusal can no longer fire for any preparation, because its limit is never above the key. M647 (c) requires the same act on a paid provider: run tokens 100,000 gives `by: 'allowance'`, reserved at 100,000.

So (c)'s ceiling case as written contradicts M647. I believe it should show an estimate above the ceiling on a priced run, as M647 (d) does: a paid provider whose estimate at the run limit is above `prototype_preparation_usd_estimated`, e.g. 1,500,000 tokens at $20 per million = $30.00 > $15.00. On the scripted backend (unpaid, no estimate) the ceiling can only be shown through M647's fake Claude. Alternatively, the case could drop the ceiling half and keep (c)'s model-change half, which still holds.

## Sources
- M7 plan §3j M647 (c): "run tokens 100,000 … `next_iterate.preparation` is `by: 'allowance'` with run_token_limit 100,000 … the run's receipt is reserved at 100,000"; (e): "the preparation run-token key bounds every preparation run, under the allowance or the owner's approval".
- M7 plan §3j M644 (c): "the preparation's estimate exceeds the allowance's ceiling: Iterate asks first".
- config/schema.ts: `prototype_preparation_run_tokens` "the preparation run's token limit, at most".
- Observed: on base 3994080e, M644 run alone (`node --test`): 7 tests, 7 pass. On build/item68-preparation-pricing 3c1f51d9: 7 tests, 6 pass, 1 fail, case (c) ceiling, "Iterate asks first" (`0 !== 1`, no open decision). Every other M644 case passes, including (c)'s model-change case.
