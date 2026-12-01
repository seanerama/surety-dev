// The model a run of a role requests, as dispatch records it (DECISIONS
// item 45; objection 232, the owner's rule of 2026-11-24: "Before I click an
// action that can incur model usage, show the requested model that dispatch
// will record for that role. Label the backend separately. If the provider
// later reports which model actually ran, preserve that as a separate
// fact."). One function, the single source for:
//   - dispatch (runs.ts claimDispatch: `runs.model_requested`, the receipt's
//     and the ledger's), given the backend it resolved;
//   - the prototype preparation approval's manifest and question
//     (prototype/brief.ts preparationManifest), and the dispatch check that
//     the approved model is still the one requested;
//   - the brief's role list (prototype/brief.ts briefFacts);
//   - the request-checks consequence text (projections.ts
//     authoringConsequence; DECISIONS item 43).
//
// `model`: the role's `model_<role>` policy key where set, the backend's own
// model only when it is not; a qualification attempt's backend keeps its
// model. `provider`: the backend the role resolves to now, labelled apart.
// What the provider reports having run is never this: it is the ledger's
// `model_observed` (and the run's), kept beside `model_requested`.

import { roleModel } from './settings.js';
import { type Resolution, resolveBackend } from './trust.js';
import type { Tx } from './tx.js';

type Db = Tx['db'];

// A dispatch's backend: as resolveBackend gives it, or a qualification
// attempt's (whose model is the attempt's own).
export type DispatchBackend = Resolution | { kind: 'attempt'; backend: string; version: string; model: string };

export interface RequestedModel {
  role: string;
  // The backend (provider) the role resolves to now.
  provider: string;
  // The model a run of the role requests: what dispatch records as
  // `model_requested`.
  model: string;
  // How the backend resolves now: a scripted backend, an active trust entry,
  // a qualification attempt, or refused (and why).
  resolution: 'scripted' | 'entry' | 'attempt' | 'refused';
  refusal: string | null;
  // The backend's own model (an active entry's, the scripted backend's, the
  // attempt's): what `model` selects, never named as the requested model.
  backend_model: string;
  // The active trust entry the role resolves to (resolution 'entry'), else
  // null.
  trust_entry: string | null;
}

export function requestedModelOf(db: Db, project: string, role: string, backend?: DispatchBackend): RequestedModel {
  const b = backend ?? resolveBackend(db, { project, role, scripted: 'scripted' });
  const model = b.kind === 'attempt' ? b.model : (roleModel(db, project, role) ?? b.model);
  return { role, provider: b.backend, model, resolution: b.kind, refusal: b.kind === 'refused' ? b.reason : null, backend_model: b.model, trust_entry: b.kind === 'entry' ? b.entry.id : null };
}

// ---- the alias a qualified entry runs under (DECISIONS item 68) ----------------------------
//
// Sean 2026-11-30: "a verifiable mapping from the qualified claude/opus alias
// to its priced model". A requested model such as `opus` is an alias the
// provider resolves; what it runs is never assumed (no alias map). The only
// evidence of it is the ledger: the `model_observed` of the invocations of
// that trust entry (its own receipts, and its qualification attempt's
// canaries, which ran the entry's model) whose `model_requested` is the
// alias. Every observation naming one model: resolved to it, with the
// number of invocations observed; none, or observations that disagree:
// unresolved (null), and a price is then unknown.
export interface AliasObservation {
  model: string;
  basis: { trust_entry: string; observations: number };
}
export interface AliasResolution {
  status: 'resolved' | 'unresolved';
  trust_entry: string | null;
  // Invocations of the entry under the alias whose model was observed.
  observations: number;
  // The one model observed (resolved), else null.
  model: string | null;
  // Every distinct model observed (several when they disagree).
  models_observed: string[];
}

export function aliasResolutionOf(db: Db, trustEntry: string | null, alias: string): AliasResolution {
  if (trustEntry === null) return { status: 'unresolved', trust_entry: null, observations: 0, model: null, models_observed: [] };
  const rows = db
    .prepare(
      `SELECT l."invocation", l."model_observed" FROM "ledger_rows" l JOIN "invocation_receipts" r ON r."id" = l."invocation"
       WHERE l."model_requested" = ? AND l."model_observed" IS NOT NULL
         AND (r."trust_entry" = ? OR r."qualification_attempt" = (SELECT e."qualification_attempt" FROM "trust_entries" e WHERE e."id" = ?))`,
    )
    .all(alias, trustEntry, trustEntry) as { invocation: string; model_observed: string }[];
  const invocations = new Set<string>();
  const models = new Set<string>();
  for (const r of rows) {
    const named = r.model_observed
      .split(',')
      .map((m) => m.trim())
      .filter((m) => m.length > 0);
    if (named.length === 0) continue;
    invocations.add(r.invocation);
    for (const m of named) models.add(m);
  }
  const list = [...models].sort();
  return list.length === 1
    ? { status: 'resolved', trust_entry: trustEntry, observations: invocations.size, model: list[0]!, models_observed: list }
    : { status: 'unresolved', trust_entry: trustEntry, observations: invocations.size, model: null, models_observed: list };
}

// The model a qualified entry was observed to run under an alias, with its
// basis; null when unresolved (no observation, or observations disagree).
export function observedModelOf(db: Db, trustEntry: string, alias: string): AliasObservation | null {
  const r = aliasResolutionOf(db, trustEntry, alias);
  return r.status === 'resolved' ? { model: r.model!, basis: { trust_entry: trustEntry, observations: r.observations } } : null;
}
