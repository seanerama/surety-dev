// The price of a run's limit at its requested model (DECISIONS item 68; Sean
// 2026-11-30: "Use a dated official Anthropic price source and a verifiable
// mapping from the qualified claude/opus alias to its priced model. If that
// mapping or price is unknown, keep the explicit approval fallback."). One
// function, the single source for the preparation's forecast (the Request a
// change preview and the preparation manifest, prototype/brief.ts) and the
// allowance's widening text (queue.ts allowanceText).
//
// Priced at the requested model where its provider's price table has it;
// else, where the requested model is an alias, at the model the qualified
// entry was observed to run under it (requested-model.ts aliasResolutionOf:
// the ledger, never an alias map); else unknown: `estimated_usd` null, never
// 0 and never a neighbour's price, with the basis saying why. The whole
// limit at the output rate (ledger.ts attemptSpendEstimate, one
// invocation): an estimate of the most the run may cost, never a cap.

import { type SpendEstimate, attemptSpendEstimate, attemptSpendUnavailable, outputRateOf, priceTableSourceOf } from './ledger.js';
import { type AliasResolution, type RequestedModel, aliasResolutionOf } from './requested-model.js';
import type { Tx } from './tx.js';

type Db = Tx['db'];

export interface RunPrice {
  paid: boolean;
  // The model the estimate is priced at; null where it is not priced.
  priced_as: string | null;
  // How the requested model resolved where the table does not price it by
  // that name; null where it does (or the provider is unpaid).
  alias_resolution: Omit<AliasResolution, 'models_observed'> | null;
  estimated_usd: number | null;
  estimate: SpendEstimate | null;
  estimate_basis: string;
}

const usd = (v: number): string => `$${v.toFixed(2)}`;
const plural = (n: number, one: string): string => `${n} ${one}${n === 1 ? '' : 's'}`;

function pricedText(provider: string, model: string, limit: number, est: SpendEstimate): string {
  const rate = outputRateOf(provider, model);
  const source = priceTableSourceOf(provider);
  const arithmetic = rate === null ? '' : ` ($${rate} per million tokens: ${limit} × ${rate} / 1000000 = ${usd(est.usd)})`;
  return `${limit} billable tokens at the output rate of ${model}${arithmetic} in price table ${est.price_version}${source === null ? '' : ` (${source})`}${est.bound === 'lower' ? ' (a lower bound)' : ''}: the run's allowance priced, an estimate of the most it may cost, not a measurement of what it will use and not a provider billing cap`;
}

export function priceRunLimit(db: Db, rm: Pick<RequestedModel, 'provider' | 'model' | 'resolution' | 'trust_entry' | 'role'>, limit: number): RunPrice {
  const paid = rm.provider !== 'scripted';
  if (!paid) return { paid, priced_as: null, alias_resolution: null, estimated_usd: null, estimate: null, estimate_basis: 'scripted provider: unpaid, no price applies' };
  const direct = attemptSpendEstimate(rm.provider, rm.model, limit, 1);
  if (direct !== null) return { paid, priced_as: rm.model, alias_resolution: null, estimated_usd: direct.usd, estimate: direct, estimate_basis: pricedText(rm.provider, rm.model, limit, direct) };
  const unpriced = attemptSpendUnavailable(rm.provider, rm.model) ?? `no price for ${rm.provider} ${rm.model}`;
  // Not priced by its name: an alias the qualified entry was observed to run.
  const entry = rm.resolution === 'entry' ? rm.trust_entry : null;
  const ar = aliasResolutionOf(db, entry, rm.model);
  const resolution = { status: ar.status, trust_entry: ar.trust_entry, observations: ar.observations, model: ar.model };
  if (ar.status === 'resolved') {
    const how = `the model the qualified entry ${ar.trust_entry} was observed to run under \`${rm.model}\` (${plural(ar.observations, 'observation')})`;
    const est = attemptSpendEstimate(rm.provider, ar.model!, limit, 1);
    if (est !== null) return { paid, priced_as: ar.model, alias_resolution: resolution, estimated_usd: est.usd, estimate: est, estimate_basis: `priced as ${ar.model}, ${how}: ${pricedText(rm.provider, ar.model!, limit, est)}` };
    return {
      paid,
      priced_as: null,
      alias_resolution: resolution,
      estimated_usd: null,
      estimate: null,
      estimate_basis: `${unpriced}; \`${rm.model}\` resolves to ${ar.model}, ${how}, and ${attemptSpendUnavailable(rm.provider, ar.model!) ?? `no price for ${ar.model}`}: the run's cost cannot be estimated (unknown, never 0)`,
    };
  }
  const why =
    entry === null
      ? `the ${rm.role} role's backend resolves to no qualified entry now (${rm.resolution}), so there is nothing it was observed to run`
      : ar.observations === 0
        ? 'no completed observation: no invocation of the entry under it has a model observed'
        : `observations disagree: ${plural(ar.observations, 'invocation')} observed ${ar.models_observed.join(', ')}`;
  return {
    paid,
    priced_as: null,
    alias_resolution: resolution,
    estimated_usd: null,
    estimate: null,
    estimate_basis: `alias \`${rm.model}\` unresolved${entry === null ? '' : ` on entry ${entry}`}: ${why}; ${unpriced}, so the run's cost cannot be estimated (unknown, never 0)`,
  };
}
