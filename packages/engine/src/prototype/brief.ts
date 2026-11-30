// Rapid prototype to Alpha, slice E3 (the owner's rulings R1, R3 and R5 of
// 2026-10-28; migration 0045): the brief, its preparation, and the first
// plan.
//
//   1. When an iteration is created, the owner is asked to authorize one
//      brief preparation run (`prototype_preparation_approval`, R5): the
//      role and model that will run, the per-run token limit and its cost
//      estimated at the price table (an estimate, never a cap), that it is
//      counted in the prototype's totals as its own subtotal, and that the
//      approval authorizes exactly one run. A scripted provider's question
//      is asked the same way and says no paid work follows.
//   2. Approved, a `brief_preparation` run of the Spec Writer is
//      dispatched. It reads the idea and writes the minimal specification
//      (3 to 5 observable objectives, R3) and, in its result, the brief's
//      idea-derived fields. At acceptance (runs/accept.ts) the engine
//      validates them, fills what it serves itself (the target and its real
//      exposure, the roles' models, the limits, the preparation, the stop
//      conditions), writes the brief as a `prototype_brief` record, and the
//      integration's finalizer records the specification's semantics and
//      raises the ordinary `spec_approval` about the run, the brief named in
//      its manifest (recordPreparedBrief).
//   3. The brief approved (the existing spec application), the first plan
//      is asked of the Architect as a one-shot `replan`; its bundle,
//      checked by the plan check, is published by the prototype policy when
//      within its bounds (withinPrototypeBounds: R1), recorded as
//      `policy_authorized`, never as a human approval; otherwise the
//      ordinary architecture_approval and plan_approval are raised.
//   4. The iteration's owner-facing status follows (syncIterationStatuses):
//      awaiting_owner while one of the owner's questions about its work is
//      open, failed while a work item of it is parked, building otherwise.
//
// Nothing here answers an owner's decision (D1 §10.1; E12).
//
// Not built in this slice: "Edit brief" (the owner's own edit of a brief
// before approving it) is deferred; the brief approval card offers approve
// and reject only, and a changed brief is a new preparation (POST
// …/iterations/:i/prepare). Iterate (a new iteration with its predecessor)
// is slice E4's (prototype/iterate.ts); a continuing iteration's question and
// package name what it continues (continuationOf).

import { Refusal } from '../refusal.js';
import { PROTOTYPE_LIMIT_KEYS } from '../config/schema.js';
import { type DecisionRow, consumeDecision, invalidateDecision } from '../store/transitions/decisions.js';
import type { CommandResult } from '../store/transitions/control.js';
import { type RunPrice, priceRunLimit } from '../store/transitions/preparation-price.js';
import { recordSemantics } from '../spec/approval.js';
import { SPEC_AREAS_LABEL, SPEC_HEADER_FIELDS, SPEC_SECTIONS, type SemanticFinding, type SpecRepresentation } from '../spec/semantics.js';
import { INDEX_COLUMNS } from '../checks/requirement-index.js';
import { KIND_INVENTORY } from '../checks/scope.js';
import { type KindSpec, type Subject, consumed, raiseQuestion, recordApproval } from '../store/transitions/queue.js';
import { policyRevision, projectEffective, projectPolicy } from '../store/transitions/settings.js';
import { type RequestedModel, requestedModelOf } from '../store/transitions/requested-model.js';
import { PROVIDER_REFUSAL_NEXT_STEP, UNKNOWN_NEXT_STEP, endProviderHold, preparationEffectiveAllowance, preparationRunLimit, providerHoldOf, providerRefusalReason, unresolvedAccounting } from '../store/transitions/prototype.js';
import type { Tx } from '../store/transitions/tx.js';
import { syncClockExclusions } from '../store/transitions/prototype-clock.js';
import { type WorkRow, getWorkItem, observeTrigger, transitionWork } from '../store/transitions/work.js';
import type { BundleContent } from '../plan/bundle.js';
import { recordDelegatedAction } from '../store/transitions/delegation.js';
import { bindTarget } from '../store/transitions/deploy-target.js';
import type { PlanCheckResult } from '../plan/check.js';

type Db = Tx['db'];

export const PREPARATION_WORK = 'brief_preparation';
export const PREPARATION_SOURCE = 'prototype_preparation';
export const FIRST_PLAN_SOURCE = 'prototype_first_plan';
export const PREPARATION_ROLE = 'spec_writer';
// R3: three to five observable objectives, one per requirement.
export const OBJECTIVES = { min: 3, max: 5 } as const;
// R1: what the prototype policy publishes without asking.
export const PROTOTYPE_BOUNDS = { phases: 1, max_stages: 2 } as const;
// Who published a plan under the prototype policy, and its routing.
export const POLICY_PUBLISHER = 'policy:rapid_prototype';
export const POLICY_ROUTING = 'policy_authorized';

// The brief, exactly the shape the console renders (console C1,
// ws-prototype.js BRIEF_SHAPE), in its order.
// DECISIONS item 57 (S7; the owner's rulings D1 to D4 and D8 of 2026-11-26):
// what one approval of the brief authorizes, stated in it: `required_checks`
// (the checks the build must pass, and the tightenings the brief itself
// authorizes), `repairs` (the repair allowance and what it is spent on),
// `plan_bounds` (the plan the policy publishes without asking) beside the
// `target` (with its configuration identity and adapter) and the
// `preparation` (already spent, not authorized by this approval). A brief
// prepared before them lacks them; the reads serve them as null with the
// basis `not_in_brief_version`.
export const BRIEF_FIELDS = ['version', 'prepared_at', 'app', 'for', 'experience', 'included', 'objectives', 'mocked', 'left_out', 'assumptions', 'limitations', 'constraints', 'target', 'models', 'estimates', 'preparation', 'limits', 'required_checks', 'repairs', 'plan_bounds', 'stop_conditions'] as const;
// The fields a brief prepared before DECISIONS item 57 has (the brief's
// first version of its shape).
export const BRIEF_FIELDS_BEFORE_0053 = ['version', 'prepared_at', 'app', 'for', 'experience', 'included', 'objectives', 'mocked', 'left_out', 'assumptions', 'limitations', 'constraints', 'target', 'models', 'estimates', 'preparation', 'limits', 'stop_conditions'] as const;
export const NOT_IN_BRIEF_VERSION = 'not_in_brief_version';
// What the Spec Writer's result gives (`brief` in its report): the
// idea-derived fields. The rest are the engine's, from what it serves.
export const MODEL_TEXT_FIELDS = ['app', 'for', 'experience'] as const;
export const MODEL_LIST_FIELDS = ['included', 'objectives', 'mocked', 'left_out', 'assumptions', 'limitations', 'constraints'] as const;
export const MODEL_FIELDS = [...MODEL_TEXT_FIELDS, ...MODEL_LIST_FIELDS, 'estimates'] as const;
export const ENGINE_FIELDS = ['version', 'prepared_at', 'target', 'models', 'preparation', 'limits', 'required_checks', 'repairs', 'plan_bounds', 'stop_conditions'] as const;
const ESTIMATE_KEYS = ['runs', 'tokens', 'usd', 'minutes'] as const;

// The roles a T1 prototype's build runs (no Reviewer at T1, F §5.7).
const BUILD_ROLES = ['spec_writer', 'architect', 'verifier', 'builder'] as const;

// The standard stop conditions (the proposal §2; R4): when the engine stops
// and asks the owner again.
export const STOP_CONDITIONS = [
  'a limit is reached (token allowance, estimated spend, runtime, or automatic repairs): no new run starts; runs already running end at their own limits',
  'a change to the automated checks or their toolchain needs your review (check approval)',
  'the plan is outside the prototype bounds (more than one phase or two stages, a permission, asset or tier override outside the brief, or the engine cannot establish that it fits): you approve it as an ordinary plan',
  'work fails after its automatic repairs, or a gate refuses: you retry, cancel or discard',
  'a check change the engine cannot classify, a finding you must disposition, or an out-of-band change to the repository or the environment',
  "the Alpha environment is not configured, its adapter is not qualified, or its deployment's verification fails",
  'the configured model cannot be used: there is no fallback, Surety stops and asks',
  'you Stop or Discard the prototype',
];

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isText = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;

interface IterationLite {
  id: string;
  project: string;
  seq: number;
  status: string;
  approved_at: string | null;
  brief_record: string | null;
  brief_json: string | null;
  brief_decision: string | null;
  plan_bundle: string | null;
  next_step: string | null;
  outcome_reason: string | null;
  created_at: string;
  predecessor: string | null;
  change_text: string | null;
  // C2k (migration 0051).
  provider_hold_since?: string | null;
}

const iterationById = (db: Db, id: string): IterationLite | undefined => db.prepare('SELECT * FROM "prototype_iterations" WHERE "id" = ?').get(id) as IterationLite | undefined;
const currentOf = (db: Db, project: string): IterationLite | undefined =>
  db.prepare('SELECT * FROM "prototype_iterations" WHERE "project" = ? ORDER BY "seq" DESC LIMIT 1').get(project) as IterationLite | undefined;
const isPrototype = (db: Db, project: string): boolean => (db.prepare('SELECT "mode" FROM "projects" WHERE "id" = ?').get(project) as { mode: string } | undefined)?.mode === 'rapid_prototype';

// The iteration's owner-facing status and next step changed, with an event.
function setStatus(tx: Tx, it: IterationLite, status: string, nextStep: string | null, extra: { reason?: string | null; ended?: boolean } = {}): void {
  const reason = extra.reason ?? null;
  if (it.status === status && it.next_step === nextStep && (it.outcome_reason ?? null) === reason) return;
  tx.db.prepare('UPDATE "prototype_iterations" SET "status" = ?, "next_step" = ?, "outcome_reason" = ?, "ended_at" = ? WHERE "id" = ?').run(status, nextStep, reason, extra.ended ? tx.at : null, it.id);
  tx.emit('prototype.iteration_status_changed', { project: it.project, iteration: it.id }, { from: it.status, to: status, next_step: nextStep, reason });
}

// ---- 1. the preparation authorization (R5) -------------------------------------------------

// What `prototype_preparation_approval` binds: the iteration and its state,
// the role, provider and model the run would be dispatched to, its per-run
// token limit and the estimate at the price table, the idea it reads, and
// the policy.
export const PREPARATION_KEYS = [
  'iteration',
  'iteration_seq',
  'iteration_status',
  'role',
  'provider',
  'model',
  'resolution',
  'run_token_limit',
  'estimated_usd',
  'estimate_basis',
  // DECISIONS item 68: the model the estimate is priced at, how an alias
  // resolved on the qualified entry, and the limits the run limit is the
  // lower of (and which binds).
  'priced_as',
  'alias_resolution',
  'limited_by',
  'limits',
  'paid',
  'authorizes',
  'idea_version',
  'idea_blob',
  'policy_revision',
  // Slice E4 (R7): the iteration it continues and the owner's change.
  'continues',
  'change',
];

// Slice E4 (R7): the iteration an Iterate continues (its predecessor), and
// the latest approved brief along the chain of predecessors (the brief the
// new preparation starts from): null for a first iteration.
export interface Continuation {
  predecessor: string;
  predecessor_seq: number;
  change: string | null;
  // The latest approved brief among the predecessors (by the chain, not by
  // time), and the iteration that approved it; null when none was approved.
  previous_brief: Record<string, unknown> | null;
  previous_brief_iteration_seq: number | null;
  previous_brief_spec_revision: string | null;
}

export function continuationOf(db: Db, iteration: string): Continuation | null {
  const it = iterationById(db, iteration);
  if (!it || it.predecessor === null) return null;
  const pred = iterationById(db, it.predecessor);
  if (!pred) return null;
  let at: (IterationLite & { brief_spec_revision?: string | null }) | undefined = pred;
  const seen = new Set<string>();
  while (at && !(at.approved_at !== null && at.brief_json !== null)) {
    seen.add(at.id);
    at = at.predecessor === null || seen.has(at.predecessor) ? undefined : iterationById(db, at.predecessor);
  }
  let brief: Record<string, unknown> | null = null;
  try {
    brief = at?.brief_json ? (JSON.parse(at.brief_json) as Record<string, unknown>) : null;
  } catch {
    brief = null;
  }
  return {
    predecessor: pred.id,
    predecessor_seq: pred.seq,
    change: it.change_text,
    previous_brief: brief,
    previous_brief_iteration_seq: brief === null ? null : at!.seq,
    previous_brief_spec_revision: brief === null ? null : ((at as { brief_spec_revision?: string | null }).brief_spec_revision ?? null),
  };
}

// The work items of the iteration's preparations not yet over.
function preparationPending(db: Db, iteration: string): string | null {
  const row = db
    .prepare(
      `SELECT w."id" FROM "work_items" w WHERE w."kind" = 'brief_preparation' AND w."status" NOT IN ('complete', 'cancelled', 'parked')
         AND (json_extract(w."subject", '$.decision') IN (SELECT d."id" FROM "decisions" d WHERE d."kind" = 'prototype_preparation_approval' AND d."subject_id" = ?)
           OR (w."trigger_source" = 'prototype_preparation' AND w."trigger_id" = 'allowance:' || ?)) LIMIT 1`,
    )
    .get(iteration, iteration) as { id: string } | undefined;
  return row?.id ?? null;
}

// D8: the trigger of a preparation the allowance authorized names its
// iteration (`allowance:<iteration>`; a work item's subject keys are D1
// A.3's closed list, so the subject says only its cause).
export const ALLOWANCE_CAUSE = 'preparation_allowance';
const ALLOWANCE_TRIGGER = 'allowance:';
export function allowanceIterationOf(db: Db, workItem: string): string | null {
  const w = db.prepare('SELECT "trigger_source", "trigger_id" FROM "work_items" WHERE "id" = ?').get(workItem) as { trigger_source: string; trigger_id: string } | undefined;
  return w && w.trigger_source === PREPARATION_SOURCE && w.trigger_id.startsWith(ALLOWANCE_TRIGGER) ? w.trigger_id.slice(ALLOWANCE_TRIGGER.length) : null;
}

// The iteration a brief preparation's work item prepares: by the decision
// that authorized it, or (D8) by the allowance's trigger.
function preparationIterationOf(db: Db, item: { id: string; subject: string }): IterationLite | undefined {
  const byAllowance = allowanceIterationOf(db, item.id);
  if (byAllowance !== null) return iterationById(db, byAllowance);
  const s = JSON.parse(item.subject) as { decision?: string };
  if (typeof s.decision !== 'string') return undefined;
  return db.prepare(`SELECT p.* FROM "prototype_iterations" p JOIN "decisions" d ON d."subject_id" = p."id" WHERE d."id" = ?`).get(s.decision) as IterationLite | undefined;
}

// ---- D8: the preparation allowance (DECISIONS item 57) -------------------------------------

// The owner's ruling D8 of 2026-11-26: "Let me authorize one bounded
// preparation run per iteration, with the model and limits visible and the
// allowance revocable. Starting an iteration should disclose that it uses
// this allowance. If the allowance is absent, exhausted, or would be
// exceeded, ask first." Whether the project's allowance covers the
// iteration's preparation now: granted (`per_iteration`), its model the one
// the Spec Writer requests (provider and model), the run's effective token
// limit and its estimated cost within its limits (a paid run whose cost
// cannot be estimated is not within), the role's backend resolved, and no
// preparation of the iteration made under it yet (one per iteration).
// `why` names what it does not cover; null when the allowance is off.
export interface AllowanceVerdict {
  covered: boolean;
  why: string | null;
  snapshot: {
    by: 'allowance';
    policy_revision: number | null;
    policy_revision_id: string | null;
    provider: string | null;
    model: string | null;
    run_token_limit: number | null;
    estimated_usd: number | null;
    // DECISIONS item 68: what the estimate is priced at, how an alias
    // resolved, and why (the shared forecast's).
    priced_as: string | null;
    alias_resolution: PreparationForecast['alias_resolution'];
    estimate_basis: string | null;
    limited_by: PreparationForecast['limited_by'];
    limits: { run_tokens: number | null; usd_estimated: number | null; preparation_run_tokens: number | null; budget_run_billable_tokens: number; iteration_tokens: number | null };
    paid: boolean | null;
  } | null;
}

// DECISIONS item 68 (Sean 2026-11-30: "the Request a change preview,
// preparation manifest, dispatch reservation, and enforced run limit must
// agree"): one forecast of a preparation run, shared by the preview of the
// next iteration (nothing used yet: its token allowance whole) and the
// manifest of an existing one (what it has left now), so that the two
// cannot disagree. Its limit is the one dispatch reserves and enforces
// (store/transitions/prototype.ts preparationEffectiveAllowance): the lower
// of the per-run limit, the preparation's own run limit
// (prototype_preparation_run_tokens) and what the iteration has (the per-run
// limit capped at the preparation's when none is positive now: the dispatch
// is then refused, and the read says why). Its estimate is that limit
// priced (store/transitions/preparation-price.ts priceRunLimit).
export interface PreparationForecast {
  provider: string;
  model: string;
  resolution: RequestedModel['resolution'];
  run_token_limit: number;
  limited_by: 'run' | 'iteration' | 'preparation';
  limits: { budget_run_billable_tokens: number; iteration_tokens: number | null; preparation_run_tokens: number | null };
  paid: boolean;
  priced_as: string | null;
  alias_resolution: RunPrice['alias_resolution'];
  estimated_usd: number | null;
  estimate_basis: string;
}

export function preparationForecast(db: Db, project: string, iteration: string | null): PreparationForecast {
  const rm = requestedModelOf(db, project, PREPARATION_ROLE);
  const policy = projectPolicy(db, project);
  const pr = preparationRunLimit(policy);
  let limit: number;
  let limitedBy: PreparationForecast['limited_by'];
  let iterationTokens: number | null;
  const it = iteration === null ? undefined : iterationById(db, iteration);
  if (it === undefined) {
    // The next iteration: its token allowance as the policy gives it now,
    // nothing used.
    iterationTokens = typeof policy.prototype_budget_tokens === 'number' ? policy.prototype_budget_tokens : null;
    if (iterationTokens !== null && iterationTokens < pr.budget_run_billable_tokens && iterationTokens <= pr.run_limit_tokens) [limit, limitedBy] = [iterationTokens, 'iteration'];
    else [limit, limitedBy] = [pr.run_limit_tokens, pr.binds ? 'preparation' : 'run'];
  } else {
    const allowance = preparationEffectiveAllowance(db, it as unknown as Parameters<typeof preparationEffectiveAllowance>[1]);
    iterationTokens = allowance?.available_tokens ?? null;
    if (allowance) [limit, limitedBy] = [allowance.effective_limit_tokens, allowance.limited_by];
    else [limit, limitedBy] = [pr.run_limit_tokens, pr.binds ? 'preparation' : 'run'];
  }
  const price = priceRunLimit(db, rm, limit);
  return {
    provider: rm.provider,
    model: rm.model,
    resolution: rm.resolution,
    run_token_limit: limit,
    limited_by: limitedBy,
    limits: { budget_run_billable_tokens: pr.budget_run_billable_tokens, iteration_tokens: iterationTokens, preparation_run_tokens: pr.preparation_run_tokens },
    paid: price.paid,
    priced_as: price.priced_as,
    alias_resolution: price.alias_resolution,
    estimated_usd: price.estimated_usd,
    estimate_basis: price.estimate_basis,
  };
}

// Whether the project's allowance covers a preparation of that forecast: of
// an existing iteration (and not yet used for it), or of the next one (the
// preview: Iterate's act predicted by the same rule). `why` names what it
// does not cover; null when the allowance is off. Never covered on an
// unknown: a paid run whose cost cannot be estimated (an unpriced model, an
// unresolved alias) is asked of the owner.
function allowanceVerdictOf(db: Db, project: string, f: PreparationForecast, it: IterationLite | null): AllowanceVerdict {
  const policy = projectEffective(db, project);
  if (policy.prototype_preparation_allowance !== 'per_iteration') return { covered: false, why: null, snapshot: null };
  const named = typeof policy.prototype_preparation_model === 'string' ? policy.prototype_preparation_model : null;
  const at = named === null ? -1 : named.indexOf('/');
  const provider = at > 0 ? named!.slice(0, at) : null;
  const model = at > 0 ? named!.slice(at + 1) : null;
  const runTokens = typeof policy.prototype_preparation_run_tokens === 'number' ? policy.prototype_preparation_run_tokens : null;
  const usdCap = typeof policy.prototype_preparation_usd_estimated === 'number' ? policy.prototype_preparation_usd_estimated : null;
  const snapshot = {
    by: 'allowance' as const,
    policy_revision: policyRevision(db, project),
    policy_revision_id: policyRevisionIdOf(db, project),
    provider: f.provider,
    model: f.model,
    run_token_limit: f.run_token_limit,
    estimated_usd: f.estimated_usd,
    priced_as: f.priced_as,
    alias_resolution: f.alias_resolution,
    estimate_basis: f.estimate_basis,
    limited_by: f.limited_by,
    limits: { run_tokens: runTokens, usd_estimated: usdCap, preparation_run_tokens: f.limits.preparation_run_tokens, budget_run_billable_tokens: f.limits.budget_run_billable_tokens, iteration_tokens: f.limits.iteration_tokens },
    paid: f.paid,
  };
  const not = (why: string): AllowanceVerdict => ({ covered: false, why, snapshot });
  if (provider === null || model === null) return not('the allowance names no model (prototype_preparation_model)');
  if (f.provider !== provider || f.model !== model) return not(`the ${PREPARATION_ROLE} role requests ${f.provider}/${f.model}, and the allowance authorizes ${provider}/${model} only`);
  if (f.resolution === 'refused') return not(`the ${PREPARATION_ROLE} role's backend is refused now`);
  if (it !== null) {
    const used = db
      .prepare(`SELECT w."id" FROM "work_items" w WHERE w."kind" = 'brief_preparation' AND w."trigger_source" = ? AND w."trigger_id" = ? LIMIT 1`)
      .get(PREPARATION_SOURCE, `${ALLOWANCE_TRIGGER}${it.id}`) as { id: string } | undefined;
    if (used) return not(`the allowance's one preparation of iteration ${it.seq} was already made (work item ${used.id})`);
  }
  if (runTokens === null || f.run_token_limit > runTokens) return not(`the run's token limit (${String(f.run_token_limit)}) exceeds the allowance's ${String(runTokens)} (prototype_preparation_run_tokens)`);
  if (f.paid && (f.estimated_usd === null || usdCap === null)) return not(`the run's cost cannot be estimated (${f.estimate_basis}), so it cannot be shown within the allowance's estimated ${usd(usdCap)}`);
  if (f.paid && f.estimated_usd! > usdCap!) return not(`the run's estimated cost (${usd(f.estimated_usd)}) exceeds the allowance's ${usd(usdCap)} (prototype_preparation_usd_estimated)`);
  return { covered: true, why: null, snapshot };
}

export function preparationAllowance(db: Db, iteration: string): AllowanceVerdict {
  const it = iterationById(db, iteration);
  if (!it) return { covered: false, why: null, snapshot: null };
  return allowanceVerdictOf(db, it.project, preparationForecast(db, it.project, it.id), it);
}

// At an iteration's creation (store/transitions/prototype.ts createIteration):
// the preparation authorized by the allowance when it covers it, its work
// created at once, no decision; the iteration records the allowance's
// snapshot, and the act is a delegated action. null when it does not cover
// it (the owner is then asked, the question naming why).
export function prepareByAllowance(tx: Tx, args: { project: string; iteration: string }): { work_item: string; preparation: NonNullable<AllowanceVerdict['snapshot']> } | null {
  const v = preparationAllowance(tx.db, args.iteration);
  if (!v.covered || v.snapshot === null) return null;
  const it = iterationById(tx.db, args.iteration)!;
  const s = v.snapshot;
  const work = observeTrigger(
    tx,
    {
      project: args.project,
      kind: PREPARATION_WORK,
      trigger_source: PREPARATION_SOURCE,
      trigger_id: `${ALLOWANCE_TRIGGER}${it.id}`,
      trigger_generation: 1,
      subject: { cause: ALLOWANCE_CAUSE },
      chain: 0,
    },
    { iteration: it.id, allowance: s.policy_revision_id },
  ).work_item.id;
  tx.db.prepare(`UPDATE "prototype_iterations" SET "preparation_authority" = 'allowance', "preparation_allowance" = ? WHERE "id" = ?`).run(JSON.stringify(s), it.id);
  recordDelegatedAction(tx, {
    project: args.project,
    iteration: it.id,
    kind: 'preparation_by_allowance',
    subject_type: 'work_item',
    subject_id: work,
    authorized_by_kind: 'allowance',
    authorized_by: s.policy_revision_id,
    performed_by: 'policy:preparation_allowance',
    scope: { runs: 1, run_token_limit: s.run_token_limit, estimated_usd: s.estimated_usd, priced_as: s.priced_as, limits: s.limits, provider: s.provider, model: s.model },
    basis: { iteration_seq: it.seq, paid: s.paid },
  });
  tx.emit('prototype.preparation_authorized', { project: args.project, iteration: it.id }, { by: 'allowance', policy_revision: s.policy_revision, policy_revision_id: s.policy_revision_id, work_item: work, role: PREPARATION_ROLE, provider: s.provider, model: s.model, run_token_limit: s.run_token_limit, estimated_usd: s.estimated_usd, paid: s.paid });
  return { work_item: work, preparation: s };
}

// D8: what an Iterate now would do of the next iteration's preparation (GET
// …/iterations' next_iterate, so that the owner sees it before the click):
// under the allowance (its model, run token limit and estimated cost), or
// asked (and why). DECISIONS item 68: by the same forecast and the same
// verdict as the Iterate itself (the next iteration: nothing used yet), so
// that the preview predicts the act and agrees with the manifest.
export function nextIteratePreparation(db: Db, project: string): Record<string, unknown> {
  const policy = projectEffective(db, project);
  if (policy.prototype_preparation_allowance !== 'per_iteration') return { by: 'owner', allowance: 'off', why: 'the preparation allowance is not granted: Iterate asks you to authorize the preparation run' };
  const named = typeof policy.prototype_preparation_model === 'string' ? policy.prototype_preparation_model : null;
  const f = preparationForecast(db, project, null);
  const v = allowanceVerdictOf(db, project, f, null);
  const s = v.snapshot!;
  const base = {
    allowance: 'per_iteration',
    policy_revision: s.policy_revision,
    provider: f.provider,
    model: f.model,
    allowance_model: named,
    run_token_limit: f.run_token_limit,
    estimated_usd: f.estimated_usd,
    priced_as: f.priced_as,
    alias_resolution: f.alias_resolution,
    estimate_basis: f.estimate_basis,
    limited_by: f.limited_by,
    limits: s.limits,
  };
  const as = f.priced_as !== null && f.priced_as !== f.model ? ` as ${f.priced_as}` : '';
  return v.covered
    ? {
        by: 'allowance',
        ...base,
        discloses: `Iterate uses the preparation allowance: one ${roleDisplayName(PREPARATION_ROLE)} run requesting ${f.provider}/${f.model}, up to ${f.run_token_limit} billable tokens${f.paid ? ` (estimated ${usd(f.estimated_usd)} at most${as}, not a cap)` : ' (the scripted provider is unpaid)'}, dispatched without asking you.`,
      }
    : { by: 'owner', ...base, why: v.why };
}

const policyRevisionIdOf = (db: Db, project: string): string | null =>
  (db.prepare('SELECT "policy_revision" FROM "projects" WHERE "id" = ?').get(project) as { policy_revision: string | null } | undefined)?.policy_revision ?? null;

// What the iteration's preparation was authorized by, as recorded (the
// iteration read, the Iterate answer): the allowance's snapshot, the
// owner's decision, or null when not yet authorized (or recorded before
// migration 0053).
export function preparationAuthorityOf(db: Db, iteration: string): Record<string, unknown> | null {
  const row = db.prepare('SELECT "preparation_authority", "preparation_allowance" FROM "prototype_iterations" WHERE "id" = ?').get(iteration) as { preparation_authority: string | null; preparation_allowance: string | null } | undefined;
  if (!row || row.preparation_authority === null) return null;
  if (row.preparation_authority === 'allowance') {
    try {
      return JSON.parse(row.preparation_allowance ?? 'null') as Record<string, unknown>;
    } catch {
      return { by: 'allowance', policy_revision: null };
    }
  }
  const d = db.prepare(`SELECT "id" FROM "decisions" WHERE "kind" = 'prototype_preparation_approval' AND "subject_id" = ? AND "status" = 'consumed' AND json_extract("answer", '$.option') = 'approve' ORDER BY "seq" DESC LIMIT 1`).get(iteration) as { id: string } | undefined;
  return { by: 'owner', decision: d?.id ?? null };
}

export function preparationManifest(db: Db, iteration: string): Record<string, unknown> {
  const it = iterationById(db, iteration);
  if (!it) return { iteration, iteration_seq: null, iteration_status: null, role: PREPARATION_ROLE, provider: null, model: null, resolution: null, run_token_limit: null, estimated_usd: null, estimate_basis: null, priced_as: null, alias_resolution: null, limited_by: null, limits: null, paid: null, authorizes: null, idea_version: null, idea_blob: null, policy_revision: null, continues: null, change: null };
  // Slice E5 (S5) and DECISIONS item 68: the run's limit as dispatch would
  // reserve and enforce it now, and its estimate (the shared forecast).
  const f = preparationForecast(db, it.project, it.id);
  const p = db.prepare('SELECT "idea_version", "idea_blob" FROM "projects" WHERE "id" = ?').get(it.project) as { idea_version: number | null; idea_blob: string | null };
  const cont = continuationOf(db, it.id);
  return {
    iteration: it.id,
    iteration_seq: it.seq,
    iteration_status: it.status,
    role: PREPARATION_ROLE,
    // The backend, labelled apart from the model (DECISIONS item 45).
    provider: f.provider,
    // The model the run requests: what dispatch records as model_requested.
    model: f.model,
    resolution: f.resolution,
    run_token_limit: f.run_token_limit,
    // The whole run limit priced at the output rate of the model it is
    // priced as: an estimate of what the run may cost at most under its
    // limit, never a cap (the provider bills what it bills); null, never 0,
    // with no price or an unresolved alias.
    estimated_usd: f.estimated_usd,
    estimate_basis: f.estimate_basis,
    priced_as: f.priced_as,
    alias_resolution: f.alias_resolution,
    limited_by: f.limited_by,
    limits: f.limits,
    paid: f.paid,
    authorizes: 'exactly one brief_preparation run',
    idea_version: p.idea_version,
    idea_blob: p.idea_blob,
    policy_revision: policyRevision(db, it.project),
    continues: cont === null ? null : { iteration: cont.predecessor, seq: cont.predecessor_seq, previous_brief_iteration_seq: cont.previous_brief_iteration_seq, previous_brief_spec_revision: cont.previous_brief_spec_revision },
    change: cont === null ? null : cont.change,
  };
}

// A role as the owner reads it: spec_writer -> Spec Writer.
const roleDisplayName = (role: string): string =>
  role
    .split('_')
    .map((w) => (w.length === 0 ? w : w[0]!.toUpperCase() + w.slice(1)))
    .join(' ');

const usd = (v: unknown): string => (typeof v === 'number' ? `$${v.toFixed(2)}` : 'unknown');

export const PROTOTYPE_PREPARATION_APPROVAL: KindSpec = {
  preview(tx, d: Subject) {
    const it = iterationById(tx.db, d.subject_id);
    // The question stands while the iteration is its project's current one,
    // preparing or awaiting its brief's approval, and no preparation it
    // authorized is under way.
    if (!it || currentOf(tx.db, it.project)?.id !== it.id) return null;
    if (it.status !== 'preparing' && it.status !== 'awaiting_brief_approval') return null;
    if (preparationPending(tx.db, it.id) !== null) return null;
    const m = preparationManifest(tx.db, it.id);
    // The decision first (DECISIONS item 48): the role as the manifest names
    // it, then the requested model (what the run will record as
    // model_requested) and the backend as separately labelled values
    // (DECISIONS item 45).
    const role = roleDisplayName(String(m.role));
    const labelled = ` Requested model: ${String(m.model)}. Backend: ${String(m.provider)}.`;
    // Asked again because an approval given for another model could not
    // authorize the run (DECISIONS item 45 (c)): why, said here.
    const prior = modelChangedApproval(tx.db, it.id, String(m.model));
    const why =
      prior === null
        ? ''
        : ` You are asked again: your approval (decision ${prior.decision}) authorized a run requesting model ${prior.model}, but the ${PREPARATION_ROLE} role now requests model ${String(m.model)}, so no run was dispatched under it.`;
    const refused = m.resolution === 'refused' ? ` The ${PREPARATION_ROLE} role's backend is refused now (${requestedModelOf(tx.db, it.project, PREPARATION_ROLE).refusal ?? 'unconfigured'}): the run is dispatched only once it resolves.` : '';
    // D8: the project's preparation allowance is granted but does not cover
    // this run: why, said here.
    const allowance = preparationAllowance(tx.db, it.id);
    const notCovered = allowance.why === null ? '' : ` You are asked because the preparation allowance does not cover this run: ${allowance.why}.`;
    const perRun = projectPolicy(tx.db, it.project).budget_run_billable_tokens!;
    // DECISIONS item 68: the preparation's own run limit, where it binds,
    // named (it bounds the run whether the allowance or this approval
    // authorizes it).
    const limitText =
      m.limited_by === 'preparation'
        ? `Its effective token limit is ${String(m.run_token_limit)} billable tokens: the per-run limit of ${perRun}, capped at the preparation run limit of ${String(m.run_token_limit)} (prototype_preparation_run_tokens)`
        : m.limited_by === 'iteration'
          ? `Its effective token limit is ${String(m.run_token_limit)} billable tokens: the per-run limit of ${perRun}, capped at what the iteration has left of its token allowance`
          : `Its token limit is ${String(m.run_token_limit)} billable tokens (the per-run limit)`;
    // The owner's ruling of 2026-10-29: the limit is an allowance, said as
    // such, apart from what the run will be measured to use.
    const allowanceText = ' This limit is an estimated allowance, the most the run may use, not a measurement: what it uses is counted as the backend reports it, and if its usage is not fully known it is charged its limit less what was observed, conservatively.';
    const cost = m.paid
      ? `${limitText}; at the price table that is an estimated ${usd(m.estimated_usd)} at most (${String(m.estimate_basis)}): an estimate, not a cap.${allowanceText}`
      : `${limitText}. The scripted provider is unpaid: no paid work follows.${allowanceText}`;
    // Slice E4 (R7): an iteration that continues another says which, and
    // the change the owner asked for.
    const cont = m.continues as { seq: number; previous_brief_iteration_seq: number | null } | null;
    const continues =
      cont === null
        ? ''
        : ` This is iteration ${it.seq} of the app, continuing from iteration ${cont.seq}: ${m.change === null ? 'you gave no change request' : `the change you asked for is "${String(m.change)}"`}; the preparation starts from ${cont.previous_brief_iteration_seq === null ? 'the idea (no earlier brief was approved)' : `the brief approved in iteration ${cont.previous_brief_iteration_seq}`}, and its brief, once you approve it, is a new specification revision. Iteration ${cont.seq}'s runs, usage, receipt and Alpha are kept as they are.`;
    return {
      manifest: m,
      // Composed only when the decision is raised or re-raised: a decision
      // already open or consumed keeps the question it recorded.
      question: `Approve one ${role} run to prepare the prototype brief? (prototype iteration ${it.seq})${labelled}${refused}${notCovered}${why}${continues} The run reads the idea (.surety/idea.md, version ${String(m.idea_version)}) and writes the brief and the minimal specification for your approval. ${cost} Its usage is counted in the prototype's totals as its own subtotal (brief preparation). Approving authorizes exactly one preparation run; it approves neither the brief nor the build.`,
      ...(allowance.why === null ? {} : { evidence: { allowance_not_covering: allowance.why, allowance: allowance.snapshot } }),
      options: [
        {
          key: 'approve',
          label: 'Authorize one preparation run',
          consequence: m.paid
            ? `One ${role} run to prepare the brief is dispatched to the backend, requesting the model.${labelled} It is paid by your provider account, up to ${String(m.run_token_limit)} billable tokens (estimated ${usd(m.estimated_usd)} at most, not a cap). It writes the brief for your approval; nothing else is authorized.`
            : `One ${role} run to prepare the brief is dispatched to the backend, requesting the model.${labelled} The scripted provider is unpaid: no paid work follows. It writes the brief for your approval; nothing else is authorized.`,
          effect: { iteration: it.id, dispatch: PREPARATION_WORK, runs: 1 },
        },
        { key: 'reject', label: 'Do not prepare', consequence: 'Nothing is dispatched; the iteration stays preparing (next: approve preparation or discard).', effect: { iteration: it.id } },
      ],
    };
  },
  manifest: (tx, d) => preparationManifest(tx.db, d.subject_id),
  reraise: false,
  answer(tx, d, option, note) {
    consumeDecision(tx, d, option, note);
    const it = iterationById(tx.db, d.subject_id)!;
    if (option !== 'approve') {
      setStatus(tx, it, it.status === 'awaiting_brief_approval' ? 'awaiting_brief_approval' : 'preparing', it.status === 'awaiting_brief_approval' ? 'approve the brief, or prepare again, or discard' : 'approve preparation or discard');
      tx.emit('prototype.preparation_declined', { project: it.project, iteration: it.id }, { decision: d.id });
      return consumed(d);
    }
    const m = preparationManifest(tx.db, it.id);
    recordApproval(tx, d, { consequence: `one brief preparation run of iteration ${it.seq} authorized`, subjectType: 'prototype_iteration', subjectId: it.id });
    tx.db.prepare(`UPDATE "prototype_iterations" SET "preparation_authority" = 'owner' WHERE "id" = ?`).run(it.id);
    const work = observeTrigger(tx, { project: it.project, kind: PREPARATION_WORK, trigger_source: PREPARATION_SOURCE, trigger_id: d.id, trigger_generation: 1, subject: { decision: d.id }, chain: 0 }, { iteration: it.id, decision: d.id }).work_item.id;
    setStatus(tx, it, it.status, 'wait: the brief is being prepared');
    tx.emit('prototype.preparation_authorized', { project: it.project, iteration: it.id }, { decision: d.id, work_item: work, role: m.role, provider: m.provider, model: m.model, run_token_limit: m.run_token_limit, estimated_usd: m.estimated_usd, paid: m.paid });
    return consumed(d, [{ kind: 'tick' }]);
  },
};

// The question raised about an iteration (at its creation, and again on the
// owner's request). null when it does not stand.
export function raisePreparation(tx: Tx, args: { project: string; iteration: string }): DecisionRow | null {
  return raiseQuestion(tx, { project: args.project, kind: 'prototype_preparation_approval', subjectType: 'prototype_iteration', subjectId: args.iteration });
}

// ---- the approval binds the requested model (DECISIONS item 45) ----------------------------

// The model an approved preparation's decision named, read from the
// decision as recorded (its manifest is never rewritten); null when the
// work names no decision or the manifest no model.
function approvedModelOf(db: Db, decision: string): string | null {
  const row = db.prepare('SELECT "dependency_manifest" FROM "decisions" WHERE "id" = ?').get(decision) as { dependency_manifest: string } | undefined;
  if (!row) return null;
  try {
    const m = JSON.parse(row.dependency_manifest) as { model?: unknown };
    return typeof m.model === 'string' ? m.model : null;
  } catch {
    return null;
  }
}

// The iteration's latest approval whose run was never dispatched because the
// role's requested model was no longer the one it approved (its work item
// cancelled with no run), when it named another model than `model`: what
// the question asked again says (preview), from the store alone.
function modelChangedApproval(db: Db, iteration: string, model: string): { decision: string; model: string } | null {
  const d = db
    .prepare(
      `SELECT "id" FROM "decisions" WHERE "kind" = 'prototype_preparation_approval' AND "subject_id" = ? AND "status" = 'consumed'
         AND json_extract("answer", '$.option') = 'approve' ORDER BY "seq" DESC LIMIT 1`,
    )
    .get(iteration) as { id: string } | undefined;
  if (!d) return null;
  const w = db
    .prepare(
      `SELECT w."id" FROM "work_items" w WHERE w."kind" = 'brief_preparation' AND w."status" = 'cancelled' AND json_extract(w."subject", '$.decision') = ?
         AND NOT EXISTS (SELECT 1 FROM "runs" r WHERE r."work_item" = w."id") LIMIT 1`,
    )
    .get(d.id) as { id: string } | undefined;
  if (!w) return null;
  const approved = approvedModelOf(db, d.id);
  return approved === null || approved === model ? null : { decision: d.id, model: approved };
}

// At the claim of a brief preparation (runs.ts claimDispatch, in its
// transaction): the run is dispatched only while the model it would request
// is the one its approval named ("An approval for model A must not
// authorize a run requesting model B"). Otherwise no run: the work item is
// cancelled (the approval was for exactly one run, of that model; it stays
// consumed as recorded, its manifest naming the model it approved), the
// iteration says why, and a new prototype_preparation_approval naming the
// requested model is raised; nothing runs until it is answered. Returns
// whether the dispatch was refused so.
export function preparationModelMismatch(tx: Tx, item: WorkRow, requested: string): boolean {
  const subject = JSON.parse(item.subject) as { decision?: string };
  // D8: a preparation under the allowance is dispatched only while the role
  // requests the model the allowance authorized (its snapshot on the
  // iteration); otherwise no run, the work cancelled, and the owner asked.
  const allowanceOf = allowanceIterationOf(tx.db, item.id);
  if (allowanceOf !== null) {
    const it = iterationById(tx.db, allowanceOf);
    const snap = (() => {
      try {
        return JSON.parse((tx.db.prepare('SELECT "preparation_allowance" FROM "prototype_iterations" WHERE "id" = ?').get(allowanceOf) as { preparation_allowance: string | null } | undefined)?.preparation_allowance ?? 'null') as { model?: string | null; policy_revision_id?: string | null } | null;
      } catch {
        return null;
      }
    })();
    if (snap?.model === requested) return false;
    const why = `the ${PREPARATION_ROLE} role now requests model ${requested}, but the preparation allowance authorized a run requesting model ${String(snap?.model ?? 'unknown')}: no run was dispatched under it, and your approval is asked`;
    transitionWork(tx, item, 'cancelled', {}, { cause: 'requested_model_changed', allowance: snap?.policy_revision_id ?? null, approved_model: snap?.model ?? null, requested_model: requested, reason: why });
    if (!it) return true;
    if (it.status === 'preparing') setStatus(tx, it, 'preparing', 'approve preparation or discard', { reason: why });
    raisePreparation(tx, { project: it.project, iteration: it.id });
    return true;
  }
  const decision = subject.decision ?? null;
  if (decision === null) return false;
  const approved = approvedModelOf(tx.db, decision);
  if (approved === null || approved === requested) return false;
  const it = tx.db.prepare(`SELECT p.* FROM "prototype_iterations" p JOIN "decisions" d ON d."subject_id" = p."id" WHERE d."id" = ?`).get(decision) as IterationLite | undefined;
  const why = `the ${PREPARATION_ROLE} role now requests model ${requested}, but the approval (decision ${decision}) authorized a run requesting model ${approved}: no run was dispatched under it, and a new approval naming ${requested} is asked`;
  transitionWork(tx, item, 'cancelled', {}, { cause: 'requested_model_changed', decision, approved_model: approved, requested_model: requested, reason: why });
  if (!it) return true;
  if (it.status === 'preparing') setStatus(tx, it, 'preparing', 'approve preparation or discard', { reason: why });
  raisePreparation(tx, { project: it.project, iteration: it.id });
  return true;
}

// A policy revision committed (store/transitions/finalize.ts): an open
// preparation question binds the role's requested model, so when the model
// (or the backend) it names is no longer the one the role requests, it is
// raised in its next generation in the same transaction (D1 §4.6: the open
// one invalidated, what moved recorded), naming the model now requested;
// an answer carrying the old preview is refused. Never rewritten in place.
export function preparationOnPolicy(tx: Tx, project: string): void {
  const open = tx.db.prepare(`SELECT * FROM "decisions" WHERE "project" = ? AND "kind" = 'prototype_preparation_approval' AND "status" = 'open' ORDER BY "seq"`).all(project) as DecisionRow[];
  if (open.length === 0) return;
  const now = requestedModelOf(tx.db, project, PREPARATION_ROLE);
  for (const d of open) {
    let was: { model?: unknown; provider?: unknown } = {};
    try {
      was = JSON.parse(d.dependency_manifest) as typeof was;
    } catch {
      was = {};
    }
    if (was.model === now.model && was.provider === now.provider) continue;
    raiseQuestion(tx, { project, kind: 'prototype_preparation_approval', subjectType: d.subject_type, subjectId: d.subject_id, scope: d.scope });
  }
}

// POST /v1/projects/:p/iterations/:i/prepare: the preparation asked for
// again (after a declined authorization, a failed run, a rejected brief, or
// to replace a brief awaiting approval). Refused when it cannot stand.
export function requestPreparation(tx: Tx, args: { project: string; iteration: string }): CommandResult {
  const it = iterationById(tx.db, args.iteration);
  if (!it || it.project !== args.project) throw new Refusal(404, 'not_found', `Iteration ${args.iteration} of project ${args.project} does not exist.`, 'Read GET /v1/projects/:p/iterations.', { iteration: args.iteration });
  if (currentOf(tx.db, it.project)?.id !== it.id) throw new Refusal(409, 'illegal_transition', `Iteration ${it.seq} is not the project's current iteration.`, 'Prepare the current iteration.', { iteration: it.id });
  // Slice E5 (the owner's ruling S2): "'prepare again' must not bypass
  // unresolved accounting": refused, with what is unknown, whatever the
  // iteration's status.
  const unresolved = unresolvedAccounting(tx.db, it.project, it.id);
  if (unresolved !== null) {
    throw new Refusal(409, 'illegal_transition', `Iteration ${it.seq}'s brief cannot be prepared again while its accounting is unresolved: ${unresolved.text}.`, `Next: ${UNKNOWN_NEXT_STEP}.`, {
      iteration: it.id,
      status: it.status,
      unknown_invocations: unresolved.invocations,
      runs: unresolved.runs,
    });
  }
  if (it.status !== 'preparing' && it.status !== 'awaiting_brief_approval') {
    throw new Refusal(409, 'illegal_transition', `Iteration ${it.seq} is ${it.status}: a brief is prepared only while it is preparing or awaiting its brief's approval.`, 'Read the iteration; its next step says what is possible.', { iteration: it.id, status: it.status });
  }
  const pending = preparationPending(tx.db, it.id);
  if (pending !== null) throw new Refusal(409, 'illegal_transition', `A brief preparation of iteration ${it.seq} is already authorized and not over (work item ${pending}).`, 'Wait for it to end.', { iteration: it.id, work_item: pending });
  // Slice E5b (row M602 (d); objection 221): a preparation already put to
  // the owner and not yet answered is refused, naming it, never answered
  // again as if it were a new one.
  const asked = tx.db.prepare(`SELECT "id" FROM "decisions" WHERE "kind" = 'prototype_preparation_approval' AND "subject_id" = ? AND "status" = 'open' ORDER BY "seq" DESC LIMIT 1`).get(it.id) as { id: string } | undefined;
  if (asked) {
    throw new Refusal(409, 'illegal_transition', `Iteration ${it.seq}'s brief preparation is already awaiting your authorization (decision ${asked.id}).`, 'Answer or reject that decision first.', { iteration: it.id, decision: asked.id });
  }
  const d = raisePreparation(tx, args);
  if (d === null) throw new Refusal(409, 'illegal_transition', `The preparation of iteration ${it.seq} cannot be asked now.`, 'Read the iteration.', { iteration: it.id });
  if (it.status === 'preparing') setStatus(tx, it, 'preparing', 'approve preparation or discard');
  return { status: 201, body: { decision: { id: d.id, kind: d.kind, status: d.status, preview_hash: d.preview_hash } } };
}

// A preparation run that ended other than completed (runs.ts workAfterRun):
// its work is cancelled, never repaired (the authorization was for exactly
// one run), and the iteration stays preparing, its next step "prepare again
// or discard". A brief that was awaiting approval is left as it was.
export function preparationEnded(tx: Tx, item: WorkRow, run: { id: string; outcome: string | null; reason_class: string | null; reason_text?: string | null }): void {
  transitionWork(tx, item, 'cancelled', {}, { run: run.id, outcome: run.outcome, cause: 'preparation_failed' });
  const it = preparationIterationOf(tx.db, item);
  if (!it) return;
  const why = `the brief preparation run ${run.id} ended ${run.outcome ?? 'unknown'}${run.reason_class && run.reason_class !== 'none' ? ` (${run.reason_class})` : ''}${run.reason_text ? `: ${run.reason_text}` : ''}`;
  if (it.status === 'preparing') setStatus(tx, it, 'preparing', 'prepare again or discard', { reason: why });
  tx.emit('prototype.preparation_failed', { project: it.project, iteration: it.id }, { run: run.id, work_item: item.id, outcome: run.outcome, reason_class: run.reason_class, reason: why });
}

// ---- 2. the brief (R3) -------------------------------------------------------------------

export interface BriefEstimates {
  runs: number | [number, number];
  tokens: number | [number, number];
  usd: number | [number, number];
  minutes: number | [number, number];
}

export interface ModelBrief {
  app: string;
  for: string;
  experience: string;
  included: string[];
  objectives: string[];
  mocked: string[];
  left_out: string[];
  assumptions: string[];
  limitations: string[];
  constraints: string[];
  estimates: BriefEstimates;
}

const estimateOk = (v: unknown): boolean => isCount(v) || (Array.isArray(v) && v.length === 2 && isCount(v[0]) && isCount(v[1]) && (v[0] as number) <= (v[1] as number));

// The Spec Writer's `brief` validated against the specification it wrote
// (R3): the idea-derived fields only, each in its form; 3 to 5 objectives,
// as many as the specification's requirements, each requirement named by
// one (its key in the text); a field the engine fills, or any other, is
// refused by name. An idea that does not fit five objectives is proposed
// smaller, what is left out listed (`left_out`): never silently dropped.
export function validateModelBrief(v: unknown, rep: SpecRepresentation): { brief: ModelBrief } | { refused: string } {
  if (!isObject(v)) return { refused: 'the result carries no `brief` object: a brief preparation must report the brief' };
  for (const k of Object.keys(v)) {
    if ((ENGINE_FIELDS as readonly string[]).includes(k)) return { refused: `brief.${k} is the engine's to fill from what it serves, not the Spec Writer's` };
    if (!(MODEL_FIELDS as readonly string[]).includes(k)) return { refused: `brief.${k} is not a field of the brief (${MODEL_FIELDS.join(', ')})` };
  }
  for (const k of MODEL_TEXT_FIELDS) if (!isText(v[k])) return { refused: `brief.${k} must be a non-empty string` };
  for (const k of MODEL_LIST_FIELDS) {
    const list = v[k];
    if (!Array.isArray(list) || !list.every(isText)) return { refused: `brief.${k} must be a list of non-empty strings` };
  }
  if (!isObject(v.estimates) || Object.keys(v.estimates).some((k) => !(ESTIMATE_KEYS as readonly string[]).includes(k)) || !ESTIMATE_KEYS.every((k) => estimateOk((v.estimates as Record<string, unknown>)[k]))) {
    return { refused: `brief.estimates must be {${ESTIMATE_KEYS.join(', ')}}, each a number of at least 0 or a [low, high] pair` };
  }
  const objectives = v.objectives as string[];
  const keys = rep.requirements.filter((r) => r.withdrawn !== true).map((r) => r.key);
  const smaller = 'if the idea does not fit, propose a smaller scope and list what is left out in brief.left_out; never drop a requirement silently';
  if (objectives.length < OBJECTIVES.min || objectives.length > OBJECTIVES.max) return { refused: `brief.objectives lists ${objectives.length}: a prototype has ${OBJECTIVES.min} to ${OBJECTIVES.max} observable objectives (R3); ${smaller}` };
  if (keys.length < OBJECTIVES.min || keys.length > OBJECTIVES.max) return { refused: `the specification has ${keys.length} requirement(s): a prototype's has ${OBJECTIVES.min} to ${OBJECTIVES.max}, one per objective (R3); ${smaller}` };
  if (keys.length !== objectives.length) return { refused: `brief.objectives lists ${objectives.length} and the specification has ${keys.length} requirement(s): one objective per requirement` };
  const named = (text: string, key: string) => new RegExp(`(^|[^A-Za-z0-9_.])${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^A-Za-z0-9_]|$)`).test(text);
  const unnamed = keys.filter((k) => !objectives.some((o) => named(o, k)));
  if (unnamed.length > 0) return { refused: `no objective names requirement ${unnamed.join(', ')}: each objective names the requirement it is (its key in the text)` };
  const pick = (k: string) => (v[k] as string[]).map((s) => s.trim());
  return {
    brief: {
      app: (v.app as string).trim(),
      for: (v.for as string).trim(),
      experience: (v.experience as string).trim(),
      included: pick('included'),
      objectives: pick('objectives'),
      mocked: pick('mocked'),
      left_out: pick('left_out'),
      assumptions: pick('assumptions'),
      limitations: pick('limitations'),
      constraints: pick('constraints'),
      estimates: v.estimates as unknown as BriefEstimates,
    },
  };
}

export interface BriefTarget {
  environment: string | null;
  kind: 'local_service';
  description: string;
  exposure_note: string;
  // D4 (S5): the environment's current configuration and its identity, and
  // its adapter, as they are when the brief is prepared; the approval binds
  // the ones current then (prototype_iterations.target_*). null when the
  // environment or its configuration is not recorded.
  config?: string | null;
  config_identity?: string | null;
  adapter?: string | null;
  adapter_version?: string | null;
}

// What the engine serves into the brief (R5, R6, R4): read in one store
// read when the brief is prepared. `environments`: the names the prepared
// specification's §7 gives, in its order.
export interface BriefFacts {
  version: number;
  target: BriefTarget;
  models: { provider: string; model: string; roles: string[] }[];
  preparation: { authorized_at: string | null; runs: number; tokens: number | null; usd: number | null; spent?: boolean; authorized_by?: { kind: 'decision' | 'allowance'; id: string | null }; this_approval?: string } | null;
  limits: Record<string, number | string | null>;
  repairs?: { per_iteration: number | null; per_stage: number | null; meaning: string; never: string };
  plan_bounds?: { phase: number; phases: number; max_stages: number; within: string; asks: string };
  stop_conditions: string[];
}

// What the brief's repair allowance is spent on (D3), and what it never does.
export const REPAIRS_MEANING =
  'The repair allowance (prototype_repairs_per_iteration, and prototype_repairs_per_stage for one stage\'s work) is spent on re-dispatching work that failed and on fixing a defect a check of the brief reproduces, within the brief\'s criteria and its token and estimated-spend limits; each repair is recorded with the finding, the fix and the check result that verified it.';
export const REPAIRS_NEVER = 'Lowering, accepting or deferring a finding is never a repair: it stays your decision. When the allowance is exhausted, a repair would exceed the brief, or its success cannot be verified, you are asked.';
// What the brief's required checks authorize of their own tightening (D2).
export const TIGHTENINGS_AUTHORIZED =
  "A check tightening tied to the brief's criteria, using the approved check commands and execution permissions and only adding to what is required, is applied under this brief; a change of what can execute, a loosening, one the engine cannot classify, or one outside the brief's criteria comes to you. The check's diff stays readable and the next candidate is verified against it.";

// The Alpha target (R6): local_service on this host only. Its exposure as
// the configuration records it: the engine configures a port and no bind
// address, so who can reach the service is the application's binding,
// which the engine has not checked; never "private".
function targetOf(db: Db, project: string, environments: string[]): BriefTarget {
  const name = environments[0] ?? null;
  if (name === null) {
    return { environment: null, kind: 'local_service', description: 'The specification names no environment: nothing can be deployed until it names one and you configure it.', exposure_note: 'No environment is named, so who could reach a deployment is unknown.', config: null, config_identity: null, adapter: null, adapter_version: null };
  }
  const env = db.prepare('SELECT "id", "adapter" FROM "environments" WHERE "project" = ? AND "name" = ?').get(project, name) as { id: string; adapter: string } | undefined;
  const config = env
    ? (db.prepare(`SELECT "id", "content", "config_identity" FROM "environment_configs" WHERE "environment" = ? AND "status" <> 'superseded' ORDER BY "version" DESC LIMIT 1`).get(env.id) as { id: string; content: string; config_identity: string } | undefined)
    : undefined;
  let port: number | null = null;
  let adapterVersion: string | null = null;
  try {
    const c = config ? (JSON.parse(config.content) as { port?: unknown; adapter_version?: unknown }) : null;
    port = c && typeof c.port === 'number' ? c.port : null;
    adapterVersion = c && typeof c.adapter_version === 'string' ? c.adapter_version : null;
  } catch {
    port = null;
  }
  const binding = { config: config?.id ?? null, config_identity: config?.config_identity ?? null, adapter: env?.adapter ?? null, adapter_version: adapterVersion };
  const extra = environments.length > 1 ? ` The specification also names ${environments.slice(1).join(', ')}; the prototype deploys to ${name} only.` : '';
  if (port === null) {
    return {
      environment: name,
      kind: 'local_service',
      description: `Environment "${name}": a transient service on this host (the local_service adapter, a systemd user unit), deployed when the prototype's checks pass.${extra}`,
      exposure_note: `Environment "${name}" has no configuration recorded yet: its port and who can reach it are not known, and the engine has not checked its exposure. Configure it before Alpha.`,
      ...binding,
    };
  }
  return {
    environment: name,
    kind: 'local_service',
    description: `Environment "${name}": a transient service on this host (the local_service adapter, a systemd user unit) on port ${port}, deployed when the prototype's checks pass.${extra}`,
    exposure_note: `The service listens on port ${port} of this host. The configuration sets no bind address: whether it is reachable only from this host (loopback) or from your network depends on how the application binds, which the engine has not checked.`,
    ...binding,
  };
}

export function briefFacts(db: Db, args: { project: string; run: string; environments: string[] }): BriefFacts {
  const policy = projectPolicy(db, args.project);
  const latest = (db.prepare('SELECT "version" FROM "spec_revisions" WHERE "project" = ? ORDER BY "version" DESC LIMIT 1').get(args.project) as { version: number } | undefined)?.version ?? 0;
  const models: BriefFacts['models'] = [];
  // Each role's requested model (what its runs record as model_requested)
  // with its backend (`provider`) beside it, by dispatch's own function
  // (DECISIONS item 45).
  for (const role of BUILD_ROLES) {
    const rm = requestedModelOf(db, args.project, role);
    const at = models.find((m) => m.provider === rm.provider && m.model === rm.model);
    if (at) at.roles.push(role);
    else models.push({ provider: rm.provider, model: rm.model, roles: [role] });
  }
  // The preparation: the authorization, the preparation runs so far (this
  // one under way: its usage is not settled, so tokens and cost are not
  // known yet; the iteration read serves the settled subtotal).
  const run = db.prepare('SELECT r."iteration", w."subject", w."id" AS "work_item", w."created_at" AS "work_created_at" FROM "runs" r JOIN "work_items" w ON w."id" = r."work_item" WHERE r."id" = ?').get(args.run) as { iteration: string | null; subject: string; work_item: string; work_created_at: string } | undefined;
  let preparation: BriefFacts['preparation'] = null;
  if (run) {
    const decision = (JSON.parse(run.subject) as { decision?: string }).decision ?? null;
    const at = decision === null ? null : ((db.prepare('SELECT "consumed_at" FROM "decisions" WHERE "id" = ?').get(decision) as { consumed_at: string | null } | undefined)?.consumed_at ?? null);
    const runs = run.iteration === null ? 1 : (db.prepare(`SELECT COUNT(*) AS n FROM "runs" r JOIN "work_items" w ON w."id" = r."work_item" WHERE r."iteration" = ? AND w."kind" = 'brief_preparation'`).get(run.iteration) as { n: number }).n;
    // D8: a preparation under the allowance names the allowance's policy
    // revision; otherwise the decision that authorized it.
    const allowanceIt = allowanceIterationOf(db, run.work_item);
    const allowance = allowanceIt === null ? null : (preparationAuthorityOf(db, allowanceIt)?.policy_revision_id as string | null | undefined) ?? null;
    const by = allowanceIt !== null ? { kind: 'allowance' as const, id: allowance } : { kind: 'decision' as const, id: decision };
    const authorizedAt = allowanceIt !== null ? run.work_created_at : at;
    preparation = {
      authorized_at: authorizedAt,
      runs,
      tokens: null,
      usd: null,
      spent: true,
      authorized_by: by,
      this_approval: 'The preparation was already authorized and spent before this brief was written: approving the brief authorizes the build, not the preparation.',
    };
  }
  const limits: BriefFacts['limits'] = {};
  for (const k of PROTOTYPE_LIMIT_KEYS) limits[k] = (policy[k] as number | undefined) ?? null;
  limits.reservation_rule = `Each run is given an effective allowance at dispatch: the lower of the per-run limit (budget_run_billable_tokens ${policy.budget_run_billable_tokens}) and what the iteration has left of its token allowance after its settled usage, its unknown allowances and the reservations of the other runs under way. The run reserves that allowance from dispatch until its usage is settled, and is stopped at it; usage that cannot be known is charged as an unknown allowance up to it, never as zero. A run that would get no positive allowance is not dispatched. Possible overshoot: what runs already running may still spend under their own allowances. The effective allowance, the reservation and the unknown allowance are estimated allowances, never measured consumption: the iteration read serves what the backends reported (usage) apart from them (unknown_allowance_tokens, reserved_tokens), and its committed figure names both parts.`;
  const done = (db.prepare(`SELECT COALESCE(MAX("phase_number"), 0) AS n FROM "phase_plans" WHERE "project" = ? AND "status" = 'completed'`).get(args.project) as { n: number }).n;
  const num = (k: string): number | null => (typeof policy[k] === 'number' ? (policy[k] as number) : null);
  return {
    version: latest + 1,
    target: targetOf(db, args.project, args.environments),
    models,
    preparation,
    limits,
    repairs: { per_iteration: num('prototype_repairs_per_iteration'), per_stage: num('prototype_repairs_per_stage'), meaning: REPAIRS_MEANING, never: REPAIRS_NEVER },
    plan_bounds: {
      phase: done + 1,
      phases: PROTOTYPE_BOUNDS.phases,
      max_stages: PROTOTYPE_BOUNDS.max_stages,
      within: `The plan for phase ${done + 1} is published without asking you when it adds exactly that one phase, has at most ${PROTOTYPE_BOUNDS.max_stages} stages, implements only this brief's requirements (and every one not yet implemented), and adds no platform permission, asset path or tier override the approved module map does not hold; updating the roadmap and the modules for it is routine. The basis is recorded.`,
      asks: 'A plan beyond these bounds, or one the engine cannot establish fits them, is asked of you as an ordinary architecture and plan approval.',
    },
    stop_conditions: [...STOP_CONDITIONS],
  };
}

// D2, S7: the checks the build must pass under the brief: the tier's kinds,
// one acceptance check per criterion of the brief's specification, the
// deployment's behavior check, and the tightenings the brief authorizes.
export function requiredChecksOf(rep: Pick<SpecRepresentation, 'requirements'> | null): Record<string, unknown> {
  const criteria = rep === null ? null : rep.requirements.filter((r) => r.withdrawn !== true).flatMap((r) => r.criteria.map((c) => c.id));
  return {
    tier: 'T1',
    kinds: [...KIND_INVENTORY.T1],
    // (Not named `acceptance`: the receipt names no field after an
    // acceptance it does not record; M612.)
    per_criterion: 'one acceptance-origin check for each criterion of the brief',
    criteria,
    post_deploy: ['post_deploy_behavior'],
    tightenings: TIGHTENINGS_AUTHORIZED,
  };
}

// The brief, whole, in BRIEF_FIELDS' order.
export function composeBrief(model: ModelBrief, facts: BriefFacts, preparedAt: string, rep: Pick<SpecRepresentation, 'requirements'> | null = null): Record<string, unknown> {
  const all: Record<string, unknown> = {
    ...model,
    version: facts.version,
    prepared_at: preparedAt,
    target: facts.target,
    models: facts.models,
    preparation: facts.preparation,
    limits: facts.limits,
    required_checks: requiredChecksOf(rep),
    repairs: facts.repairs ?? null,
    plan_bounds: facts.plan_bounds ?? null,
    stop_conditions: facts.stop_conditions,
  };
  return Object.fromEntries(BRIEF_FIELDS.map((k) => [k, all[k]]));
}

// A recorded brief as the reads serve it (S7): a brief prepared before
// DECISIONS item 57 lacks the fields of what one approval authorizes; each is
// served as null, the absent ones named with the basis
// `not_in_brief_version`, never filled in from what the engine holds now.
export function servedBrief(b: Record<string, unknown> | null): { brief: Record<string, unknown> | null; absent: { fields: string[]; basis: string } | null } {
  if (b === null) return { brief: null, absent: null };
  const absent = BRIEF_FIELDS.filter((k) => !Object.hasOwn(b, k));
  if (absent.length === 0) return { brief: b, absent: null };
  return { brief: Object.fromEntries(BRIEF_FIELDS.map((k) => [k, Object.hasOwn(b, k) ? b[k] : null])), absent: { fields: absent, basis: NOT_IN_BRIEF_VERSION } };
}

// The brief is complete and in its shape: every field, nothing else.
export function briefShapeProblem(b: unknown): string | null {
  if (!isObject(b)) return 'the brief is not an object';
  const keys = Object.keys(b);
  const missing = BRIEF_FIELDS.filter((k) => !keys.includes(k));
  const extra = keys.filter((k) => !(BRIEF_FIELDS as readonly string[]).includes(k));
  if (missing.length > 0) return `the brief lacks ${missing.join(', ')}`;
  if (extra.length > 0) return `the brief has fields outside its shape: ${extra.join(', ')}`;
  const objectives = b.objectives as unknown[];
  if (!Array.isArray(objectives) || objectives.length < OBJECTIVES.min || objectives.length > OBJECTIVES.max) return `the brief has ${Array.isArray(objectives) ? objectives.length : 'no'} objectives, not ${OBJECTIVES.min} to ${OBJECTIVES.max}`;
  const t = b.target as Record<string, unknown> | null;
  if (!isObject(t) || t.kind !== 'local_service' || !isText(t.description) || !isText(t.exposure_note)) return 'the brief\'s target is not {environment, kind: local_service, description, exposure_note}';
  return null;
}

export interface PreparedBrief {
  brief: Record<string, unknown>;
  record: string;
  digest: string;
  blob: string;
  semantic_digest: string | null;
  representation: SpecRepresentation;
  findings: SemanticFinding[];
}

// The brief preparation's integration finalized (store/transitions/
// finalize.ts): the specification's semantics recorded for the run, the
// brief on the iteration, its earlier brief's question invalidated, the
// ordinary spec_approval raised about the run with the brief in its
// manifest, the iteration awaiting the brief's approval, and the work
// complete. Once: a finalizer replayed writes nothing twice.
export function recordPreparedBrief(tx: Tx, args: { project: string; run: string; work_item: string; prepared: PreparedBrief }): string | null {
  const it = (tx.db.prepare('SELECT p.* FROM "prototype_iterations" p JOIN "runs" r ON r."iteration" = p."id" WHERE r."id" = ?').get(args.run) as IterationLite | undefined) ?? undefined;
  const item = getWorkItem(tx, args.work_item);
  if (item && item.status === 'integrated') transitionWork(tx, item, 'complete', {}, { run: args.run, cause: 'brief_prepared' });
  if (!it) return null;
  if (it.brief_record === args.prepared.record) return it.brief_decision;
  recordSemantics(tx, { project: args.project, run: args.run, blob: args.prepared.blob, digest: args.prepared.semantic_digest, representation: args.prepared.representation, findings: args.prepared.findings, readable: true });
  tx.db.prepare('UPDATE "prototype_iterations" SET "brief_record" = ?, "brief_json" = ? WHERE "id" = ?').run(args.prepared.record, JSON.stringify(args.prepared.brief), it.id);
  // A later brief replaces an earlier one awaiting approval: that question
  // is about a brief no longer the iteration's (its manifest's
  // `current_brief_record` moved), invalidated now rather than at the next
  // review.
  const earlier = tx.db
    .prepare(`SELECT d.* FROM "decisions" d JOIN "runs" r ON r."id" = d."subject_id" WHERE d."kind" = 'spec_approval' AND d."subject_type" = 'run' AND d."status" = 'open' AND r."iteration" = ? AND r."id" <> ?`)
    .all(it.id, args.run) as DecisionRow[];
  for (const d of earlier) invalidateDecision(tx, d, `a later brief (record ${args.prepared.record}, version ${String(args.prepared.brief.version)}) was prepared`);
  const d = raiseQuestion(tx, { project: args.project, kind: 'spec_approval', subjectType: 'run', subjectId: args.run });
  tx.db.prepare(`UPDATE "prototype_iterations" SET "status" = 'awaiting_brief_approval', "brief_decision" = ?, "next_step" = ?, "outcome_reason" = NULL WHERE "id" = ?`).run(d?.id ?? null, 'approve the brief, or prepare again, or discard', it.id);
  tx.emit('prototype.brief_prepared', { project: args.project, iteration: it.id, run: args.run }, { record: args.prepared.record, digest: args.prepared.digest, brief_version: args.prepared.brief.version, decision: d?.id ?? null, objectives: (args.prepared.brief.objectives as unknown[]).length });
  return d?.id ?? null;
}

// The brief a `spec_approval` about a run binds, when the run prepared one
// (sessions/decisions.ts specManifest): the record, its version and digest,
// the iteration, and the iteration's current brief (a later preparation
// moves it, which invalidates the question). null for any other run.
export function briefManifestOf(db: Db, run: string): Record<string, unknown> | null {
  const r = db.prepare('SELECT r."iteration", w."kind" FROM "runs" r LEFT JOIN "work_items" w ON w."id" = r."work_item" WHERE r."id" = ?').get(run) as { iteration: string | null; kind: string | null } | undefined;
  if (!r || r.kind !== PREPARATION_WORK || r.iteration === null) return null;
  const rec = db.prepare(`SELECT "id", "sha256" FROM "records" WHERE "run" = ? AND "kind" = 'prototype_brief' ORDER BY rowid DESC LIMIT 1`).get(run) as { id: string; sha256: string | null } | undefined;
  const it = iterationById(db, r.iteration);
  let version: unknown = null;
  try {
    version = it?.brief_record === rec?.id && it?.brief_json ? (JSON.parse(it.brief_json) as { version?: unknown }).version ?? null : null;
  } catch {
    version = null;
  }
  return { brief_record: rec?.id ?? null, brief_digest: rec?.sha256 ?? null, brief_version: version, iteration: r.iteration, current_brief_record: it?.brief_record ?? null };
}

// The brief approved (spec/approval-effect.ts, after approveSpec): the
// iteration's brief is the approved spec revision, its runtime starts, it is
// building, and the first plan is asked of the Architect (R1). Once.
export function briefApproved(tx: Tx, args: { project: string; run: string; decision: string; spec_revision: string }): void {
  const m = briefManifestOf(tx.db, args.run);
  if (m === null) return;
  const it = iterationById(tx.db, String(m.iteration));
  if (!it || it.approved_at !== null) return;
  tx.db
    .prepare(`UPDATE "prototype_iterations" SET "brief_spec_revision" = ?, "brief_decision" = ?, "approved_at" = ?, "status" = 'building', "next_step" = ?, "outcome_reason" = NULL WHERE "id" = ?`)
    .run(args.spec_revision, args.decision, tx.at, 'none: the first plan is being made', it.id);
  // D4 (DECISIONS item 57): automatic deployment is bound to the
  // environment the approved brief names, as configured now.
  bindTarget(tx, { iteration: it.id });
  const bound = tx.db.prepare('SELECT "target_environment", "target_config", "target_config_identity" FROM "prototype_iterations" WHERE "id" = ?').get(it.id) as { target_environment: string | null; target_config: string | null; target_config_identity: string | null };
  tx.emit('prototype.brief_approved', { project: args.project, iteration: it.id, spec_revision: args.spec_revision }, { decision: args.decision, run: args.run, brief_record: m.brief_record, brief_version: m.brief_version, target: bound });
  const work = observeTrigger(tx, { project: args.project, kind: 'replan', trigger_source: FIRST_PLAN_SOURCE, trigger_id: it.id, trigger_generation: 1, subject: { cause: FIRST_PLAN_SOURCE }, chain: 0 }, { iteration: it.id }).work_item.id;
  tx.emit('prototype.first_plan_requested', { project: args.project, iteration: it.id }, { work_item: work, bounds: PROTOTYPE_BOUNDS });
}

// The brief rejected (sessions/decisions.ts SPEC_APPROVAL's answer):
// nothing is approved, the iteration is preparing again.
export function briefRejected(tx: Tx, d: DecisionRow): void {
  const m = briefManifestOf(tx.db, d.subject_id);
  if (m === null) return;
  const it = iterationById(tx.db, String(m.iteration));
  if (!it || it.status !== 'awaiting_brief_approval') return;
  setStatus(tx, it, 'preparing', 'prepare again or discard', { reason: `the brief (version ${String(m.brief_version)}) was rejected by decision ${d.id}` });
  tx.emit('prototype.brief_rejected', { project: it.project, iteration: it.id }, { decision: d.id, brief_record: m.brief_record });
}

// ---- 3. the first plan (R1) -------------------------------------------------------------

export interface BoundsVerdict {
  within: boolean;
  // What is outside the bounds, each said plainly; empty when within.
  outside: string[];
  facts: { phases: number; plan_phase: number | null; expected_phase: number; stages: number; adrs: number; requirements_uncovered: string[]; permissions: string[] };
}

// What the bounds are judged against (slice E5, the owner's ruling S4: "one
// bounded phase per iteration"): the approved brief's requirement keys; the
// phase this iteration's plan is for (the project's completed phases plus
// one: 1 for a first iteration); the requirements the completed phases'
// stages implemented; and the approved module map, so that only what the
// plan adds is new.
export interface BoundsContext {
  requirement_keys: string[];
  phase?: number;
  earlier_implemented?: string[];
  approved_modules?: { name: string; platform_permissions?: { permission: string; target: string }[]; asset_paths?: unknown[]; tier_override?: unknown }[] | null;
  // D1 (DECISIONS item 57): an approved architecture exists whose module map
  // the engine cannot read, so what the plan adds to it cannot be established.
  approved_modules_unreadable?: boolean;
}

// The one place the prototype policy's bounds are defined (R1; slice E5's
// S4, "one bounded phase per iteration. Each iteration remains within its
// approved brief, with at most two stages. Wider scope still asks me."): a
// bundle whose plan is the iteration's own single phase (the next phase of
// the project: phase 1 for a first iteration, and for a later one the phase
// after those completed, the roadmap's last, so nothing is deferred to a
// phase after it), at most two stages, implementing only requirements of
// the approved brief and every one of them the completed phases did not (its
// coverage preserved), adding no platform permission, asset path or tier
// override the approved module map does not already hold, and checked
// `within_baseline`. The bundle names no environment, provider or model (a
// plan cannot: they are the specification's and the policy's), so those
// cannot change through it. Ordinary implementation choices (modules,
// interfaces, ADRs consistent with the brief) are the Architect's.
export function withinPrototypeBounds(content: Pick<BundleContent, 'roadmap' | 'plan' | 'modules' | 'adrs'>, brief: BoundsContext, check?: Pick<PlanCheckResult, 'conformance' | 'uncertain'> | null): BoundsVerdict {
  const outside: string[] = [];
  const expected = brief.phase ?? 1;
  const roadmapPhases = content.roadmap?.phases ?? [];
  const phases = roadmapPhases.length;
  const plan = content.plan;
  const stages = plan?.stages.length ?? 0;
  if (expected === 1) {
    if (phases !== PROTOTYPE_BOUNDS.phases) outside.push(`the roadmap has ${phases} phase(s); a prototype's has exactly ${PROTOTYPE_BOUNDS.phases}`);
  } else if (phases !== expected || roadmapPhases.some((p) => p.number > expected)) {
    outside.push(`the roadmap has ${phases} phase(s) (${roadmapPhases.map((p) => p.number).join(', ')}); a prototype adds exactly ${PROTOTYPE_BOUNDS.phases} phase per iteration: phase ${expected}, after the ${expected - 1} completed, and none after it`);
  }
  if (plan === null || plan === undefined) outside.push('the bundle carries no phase plan');
  else if (plan.phase !== expected) outside.push(`the plan is for phase ${plan.phase}, not phase ${expected}`);
  if (stages > PROTOTYPE_BOUNDS.max_stages) outside.push(`the plan has ${stages} stages; a prototype's has at most ${PROTOTYPE_BOUNDS.max_stages}`);
  if (plan && stages === 0) outside.push('the plan has no stage');
  const implemented = new Set((plan?.stages ?? []).flatMap((s) => s.implements));
  const earlier = new Set(brief.earlier_implemented ?? []);
  const uncovered = brief.requirement_keys.filter((k) => !implemented.has(k) && !earlier.has(k)).sort();
  if (uncovered.length > 0) {
    outside.push(expected === 1 ? `requirement(s) ${uncovered.join(', ')} of the approved brief are implemented by no stage of the one phase` : `requirement(s) ${uncovered.join(', ')} of the approved brief are implemented by no stage of phase ${expected} nor of the ${expected - 1} completed`);
  }
  const beyond = [...implemented].filter((k) => !brief.requirement_keys.includes(k)).sort();
  if (beyond.length > 0) outside.push(`the plan implements ${beyond.join(', ')}, beyond the approved brief's requirements`);
  const approved = brief.approved_modules ?? [];
  const held = new Set(approved.flatMap((m) => (m.platform_permissions ?? []).map((p) => `${m.name}: ${p.permission} (${p.target})`)));
  const planModules = Array.isArray((content.modules as { modules?: unknown } | null | undefined)?.modules) ? content.modules.modules : [];
  const permissions = planModules.flatMap((m) => (m.platform_permissions ?? []).map((p) => `${m.name}: ${p.permission} (${p.target})`)).filter((p) => !held.has(p));
  if (permissions.length > 0) outside.push(`the module map asks for platform permission(s): ${permissions.join('; ')}`);
  const sameAssets = (m: { name: string; asset_paths?: unknown[] | undefined }) => JSON.stringify(approved.find((a) => a.name === m.name)?.asset_paths ?? []) === JSON.stringify(m.asset_paths ?? []);
  const assets = planModules.filter((m) => (m.asset_paths ?? []).length > 0 && !sameAssets(m)).map((m) => m.name);
  if (assets.length > 0) outside.push(`module(s) ${assets.join(', ')} declare asset paths (design is off for a prototype)`);
  const tiers = planModules.filter((m) => m.tier_override !== undefined && approved.find((a) => a.name === m.name)?.tier_override !== m.tier_override).map((m) => `${m.name} (${String(m.tier_override)})`);
  if (tiers.length > 0) outside.push(`module(s) ${tiers.join(', ')} override the prototype's tier`);
  // D1 (DECISIONS item 57, the owner's ruling of 2026-11-26: "Judge the plan
  // against the approved brief using the actual changes"): what the plan
  // check computed is uncertain (phase_size and the like) routes to the
  // owner; the Architect's declared `conformance` is recorded in the basis
  // and never routed on.
  if (check && (check.uncertain ?? []).length > 0) outside.push(`the plan check found it uncertain: ${(check.uncertain ?? []).join('; ')}`);
  // "Ask me when ... the engine cannot establish that it fits": never
  // treated as within.
  const cannot: string[] = [];
  if (brief.approved_modules_unreadable === true) cannot.push('the approved module map cannot be read');
  if (brief.requirement_keys.length === 0) cannot.push("the approved brief's requirements cannot be read");
  if (!Array.isArray((content.modules as { modules?: unknown } | null | undefined)?.modules)) cannot.push("the plan's module map cannot be read");
  if (cannot.length > 0) outside.push(`the engine cannot establish that the plan fits the approved brief: ${cannot.join('; ')}`);
  return { within: outside.length === 0, outside, facts: { phases, plan_phase: plan?.phase ?? null, expected_phase: expected, stages, adrs: Object.keys(content.adrs ?? {}).length, requirements_uncovered: uncovered, permissions } };
}

// What an iteration's plan is judged against now (S4): the approved brief's
// requirements, the phase after those the project completed, what their
// stages implemented, and the approved module map.
export function boundsContextOf(db: Db, project: string): BoundsContext {
  const done = (db.prepare(`SELECT COALESCE(MAX("phase_number"), 0) AS n FROM "phase_plans" WHERE "project" = ? AND "status" = 'completed'`).get(project) as { n: number }).n;
  const earlier = new Set<string>();
  const rows = db
    .prepare(`SELECT s."implements" FROM "stages" s JOIN "phase_plans" p ON p."id" = s."phase_plan" WHERE s."project" = ? AND p."status" = 'completed' AND s."cancelled_at" IS NULL`)
    .all(project) as { implements: string }[];
  // A stage records the requirements it implements by their ids; the brief
  // names them by their keys.
  const keyOf = new Map((db.prepare('SELECT "id", "key" FROM "requirements" WHERE "project" = ?').all(project) as { id: string; key: string }[]).map((r) => [r.id, r.key]));
  for (const r of rows) {
    try {
      for (const k of JSON.parse(r.implements) as unknown[]) if (typeof k === 'string') earlier.add(keyOf.get(k) ?? k);
    } catch {
      // an unreadable list adds nothing: its requirements count as not implemented
    }
  }
  const arch = db.prepare('SELECT "module_map" FROM "architecture_revisions" WHERE "project" = ? ORDER BY "version" DESC LIMIT 1').get(project) as { module_map: string } | undefined;
  let approved: BoundsContext['approved_modules'] = null;
  try {
    approved = arch ? ((JSON.parse(arch.module_map) as { modules?: BoundsContext['approved_modules'] }).modules ?? null) : null;
  } catch {
    approved = null;
  }
  // D1: an approved architecture whose module map is not a list of modules.
  const unreadable = arch !== undefined && !Array.isArray(approved);
  return { requirement_keys: briefRequirementKeys(db, project), phase: done + 1, earlier_implemented: [...earlier].sort(), approved_modules: unreadable ? null : approved, ...(unreadable ? { approved_modules_unreadable: true } : {}) };
}

// Whether a replan's run is a prototype's first plan, and its iteration.
export function firstPlanOf(db: Db, run: string): { iteration: string; work_item: string } | null {
  const r = db.prepare(`SELECT w."id", w."trigger_source", w."trigger_id" FROM "runs" r JOIN "work_items" w ON w."id" = r."work_item" WHERE r."id" = ? AND w."kind" = 'replan'`).get(run) as { id: string; trigger_source: string; trigger_id: string } | undefined;
  return r && r.trigger_source === FIRST_PLAN_SOURCE ? { iteration: r.trigger_id, work_item: r.id } : null;
}

export function isFirstPlanItem(db: Db, item: string): boolean {
  return (db.prepare('SELECT "trigger_source" FROM "work_items" WHERE "id" = ?').get(item) as { trigger_source: string } | undefined)?.trigger_source === FIRST_PLAN_SOURCE;
}

// The approved brief's requirement keys: the iteration's approved spec
// revision's live requirements.
function briefRequirementKeys(db: Db, project: string): string[] {
  return (db.prepare(`SELECT "key" FROM "requirements" WHERE "project" = ? AND "withdrawn_at" IS NULL ORDER BY "key"`).all(project) as { key: string }[]).map((r) => r.key);
}

// The first plan's bundle recorded and its check passed (plan/bundle.ts
// finalizeReplan): published by the prototype policy when within its bounds,
// else the ordinary pair raised for the owner with the iteration
// awaiting_owner, its next step naming what was outside. `publish` is the
// bundle's publication with the policy's authority. Returns what was done.
export function routeFirstPlan(
  tx: Tx,
  args: { project: string; run: string; bundle: string; content: BundleContent; check: PlanCheckResult; publish: () => string | null; raiseOwner: () => void },
): 'published' | 'owner' | 'stale' {
  const first = firstPlanOf(tx.db, args.run);
  const it = first === null ? undefined : iterationById(tx.db, first.iteration);
  const verdict = withinPrototypeBounds(args.content, boundsContextOf(tx.db, args.project), args.check);
  if (it) tx.db.prepare('UPDATE "prototype_iterations" SET "plan_bundle" = ? WHERE "id" = ?').run(args.bundle, it.id);
  if (verdict.within && it && isPrototype(tx.db, args.project)) {
    // D1 (DECISIONS item 57: "Record the basis when it proceeds
    // automatically"): the approved brief the plan was judged against and
    // what the engine computed of the plan's actual changes; the Architect's
    // declared conformance recorded as declared, not routed on.
    const basis = planBasis(tx.db, it, args.check, verdict);
    const approvals = { policy_authorized: { policy: 'rapid_prototype', iteration: it.id, bounds: PROTOTYPE_BOUNDS, policy_revision: policyRevision(tx.db, args.project), basis } };
    tx.db.prepare('UPDATE "plan_bundles" SET "approvals" = ? WHERE "id" = ?').run(JSON.stringify(approvals), args.bundle);
    const plan = args.publish();
    if (plan === null) return 'stale';
    tx.db.prepare('UPDATE "prototype_iterations" SET "phase_plan" = ? WHERE "id" = ?').run(plan, it.id);
    const roadmap = (tx.db.prepare('SELECT r."version" FROM "phase_plans" p JOIN "roadmap_revisions" r ON r."id" = p."roadmap_revision" WHERE p."id" = ?').get(plan) as { version: number } | undefined)?.version ?? null;
    const published = { ...basis, computed: { ...(basis.computed as Record<string, unknown>), roadmap_version: roadmap } };
    if (roadmap !== null) tx.db.prepare('UPDATE "plan_bundles" SET "approvals" = ? WHERE "id" = ?').run(JSON.stringify({ policy_authorized: { ...approvals.policy_authorized, basis: published } }), args.bundle);
    recordDelegatedAction(tx, {
      project: args.project,
      iteration: it.id,
      kind: 'plan_published',
      subject_type: 'plan_bundle',
      subject_id: args.bundle,
      authorized_by_kind: 'decision',
      authorized_by: it.brief_decision,
      performed_by: POLICY_PUBLISHER,
      scope: { bounds: PROTOTYPE_BOUNDS, phase: verdict.facts.expected_phase, phase_plan: plan },
      basis: published,
    });
    const now = iterationById(tx.db, it.id)!;
    setStatus(tx, now, 'building', 'none: building');
    tx.emit('prototype.plan_policy_authorized', { project: args.project, iteration: it.id, plan_bundle: args.bundle, phase_plan: plan }, { routing: POLICY_ROUTING, approved_by: POLICY_PUBLISHER, bounds: PROTOTYPE_BOUNDS, ...verdict.facts, basis: published });
    return 'published';
  }
  args.raiseOwner();
  if (it) {
    const now = iterationById(tx.db, it.id)!;
    setStatus(tx, now, 'awaiting_owner', `approve the plan (architecture_approval and plan_approval): outside the prototype bounds: ${verdict.outside.join('; ')}`);
    tx.emit('prototype.plan_routed_to_owner', { project: args.project, iteration: it.id, plan_bundle: args.bundle }, { outside: verdict.outside, ...verdict.facts });
  }
  return 'owner';
}

// D1: the basis a plan published by the policy is recorded with: the brief
// decision and its specification revision, the brief's record and digest,
// what the plan check computed of the plan's changes, the Architect's
// declared conformance (recorded, not routed on: the computed changes and
// uncertainty route), and the bounds' facts.
function planBasis(db: Db, it: IterationLite, check: PlanCheckResult, verdict: BoundsVerdict): Record<string, unknown> {
  const row = db.prepare('SELECT "brief_spec_revision" FROM "prototype_iterations" WHERE "id" = ?').get(it.id) as { brief_spec_revision: string | null } | undefined;
  const record = it.brief_record === null ? undefined : (db.prepare('SELECT "sha256" FROM "records" WHERE "id" = ?').get(it.brief_record) as { sha256: string | null } | undefined);
  const ch = check.changes;
  return {
    brief_decision: it.brief_decision,
    spec_revision: row?.brief_spec_revision ?? null,
    brief_record: it.brief_record,
    brief_digest: record?.sha256 ?? null,
    computed: {
      architecture_changed: ch?.changes_architecture.changed ?? null,
      architecture_subjects: ch?.changes_architecture.subjects ?? null,
      modules_changed: ch ? ch.changes_architecture.subjects.includes('modules') : null,
      adrs: ch?.changes_adrs ?? null,
      roadmap: ch?.changes_roadmap ?? null,
      roadmap_version: null,
      uncertain: check.uncertain ?? [],
    },
    declared_conformance: check.declared?.conformance ?? null,
    declared_is: 'the Architect\'s declaration, recorded as declared; the engine routes on what it computed of the plan\'s actual changes',
    facts: verdict.facts,
  };
}

// ---- 4. the iteration's status (R2) -----------------------------------------------------

// The owner's questions that hold a building prototype, each with the next
// step it names.
const OWNER_KINDS: Record<string, string> = {
  check_correction_tightening: 'review automated-check changes',
  check_correction_loosening: 'review automated-check changes',
  check_correction_unclassifiable: 'review automated-check changes',
  architecture_approval: 'approve the plan',
  plan_approval: 'approve the plan',
  blocker: 'answer the blocker',
  finding_disposition: 'disposition the finding',
  severity_lower: 'answer the severity change',
  finding_applicability_exclusion: 'answer the applicability exclusion',
  out_of_band_change: 'answer the out-of-band change',
  rollout_partial: 'answer the partial rollout',
  policy_widening: 'answer the policy widening',
  spec_change: 'answer the specification change',
};
const SYNCED = ['building', 'awaiting_owner', 'failed'];

// At each tick (scheduler/holds.ts) and after each answer that moves the
// work: the current iteration of each rapid_prototype project, while it is
// building, awaiting the owner or failed, takes the status its work says:
// failed while a work item of the project is parked (the reason from its
// blocker and its last run), awaiting_owner while one of the owner's
// questions is open (the next step naming it), building otherwise. A failed
// iteration is ended until the owner's retry returns the work.
export function syncIterationStatuses(tx: Tx): number {
  const rows = tx.db
    .prepare(`SELECT p.* FROM "prototype_iterations" p JOIN "projects" j ON j."id" = p."project" WHERE j."mode" = 'rapid_prototype' AND p."approved_at" IS NOT NULL AND p."status" IN ('building', 'awaiting_owner', 'failed')`)
    .all() as IterationLite[];
  let n = 0;
  for (const it of rows) {
    if (currentOf(tx.db, it.project)?.id !== it.id) continue;
    // C2k: a provider-refusal hold whose work was resumed otherwise (POST
    // …/work/:w/resume) or is no longer the refused run's ends now.
    if (it.provider_hold_since && providerHoldOf(tx.db, it) === null) endProviderHold(tx, it);
    // A first plan the owner approved (routed outside the bounds): its
    // publication, once made, is the iteration's plan.
    if (it.plan_bundle !== null && (it as IterationLite & { phase_plan?: string | null }).phase_plan == null) {
      const published = tx.db.prepare(`SELECT "id" FROM "phase_plans" WHERE "bundle" = ? ORDER BY rowid DESC LIMIT 1`).get(it.plan_bundle) as { id: string } | undefined;
      if (published) tx.db.prepare('UPDATE "prototype_iterations" SET "phase_plan" = ? WHERE "id" = ?').run(published.id, it.id);
    }
    const parked = tx.db
      .prepare(`SELECT w."id", w."kind", w."blocker" FROM "work_items" w WHERE w."project" = ? AND w."status" = 'parked' AND w."id" IN (SELECT "work_item" FROM "runs" WHERE "iteration" = ? AND "work_item" IS NOT NULL) ORDER BY w."seq" LIMIT 1`)
      .get(it.project, it.id) as { id: string; kind: string; blocker: string | null } | undefined;
    let want: { status: string; next: string; reason: string | null; ended: boolean };
    if (parked) {
      let why = 'parked';
      try {
        why = String((JSON.parse(parked.blocker ?? '{}') as { reason?: unknown }).reason ?? 'parked');
      } catch {
        why = 'parked';
      }
      const last = tx.db.prepare(`SELECT "id", "outcome", "reason_class", "reason_text" FROM "runs" WHERE "work_item" = ? ORDER BY "seq" DESC LIMIT 1`).get(parked.id) as { id: string; outcome: string | null; reason_class: string | null; reason_text: string | null } | undefined;
      const runText = last ? `; its last run ${last.id} ended ${last.outcome ?? 'unknown'}${last.reason_class && last.reason_class !== 'none' ? ` (${last.reason_class})` : ''}${last.reason_text ? `: ${last.reason_text}` : ''}` : '';
      want = { status: 'failed', next: 'retry or cancel the parked work (its blocker), or discard', reason: `${parked.kind} work ${parked.id} parked: ${why}${runText}`, ended: true };
    } else if (providerHoldOf(tx.db, it) !== null) {
      // C2k (the owner's ruling B of 2026-10-30): its work held by a
      // provider refusal: the refusal is the stop condition, and the retry
      // its next step (store/transitions/prototype.ts retryIteration).
      const h = providerHoldOf(tx.db, it)!;
      want = { status: 'awaiting_owner', next: PROVIDER_REFUSAL_NEXT_STEP, reason: providerRefusalReason(h.run, h.refusal), ended: false };
    } else if (heldOf(tx.db, it) !== null) {
      // Slice E5 (gap 2): work of the iteration held after its run ended
      // without completing (an engine restart recovered it, or the owner
      // stopped the run) waits for the owner's resume: the next step names it.
      const h = heldOf(tx.db, it)!;
      want = { status: 'awaiting_owner', next: `resume the held work (POST /v1/projects/${it.project}/work/${h.id}/resume: ${h.kind}, its run ${h.run} ended ${h.outcome ?? 'unknown'}), or discard`, reason: null, ended: false };
    } else {
      const open = tx.db
        .prepare(`SELECT "kind" FROM "decisions" WHERE "project" = ? AND "status" = 'open' AND "kind" IN (${Object.keys(OWNER_KINDS).map(() => '?').join(', ')}) ORDER BY "seq" LIMIT 1`)
        .get(it.project, ...Object.keys(OWNER_KINDS)) as { kind: string } | undefined;
      if (open) {
        // The plan's question keeps the next step its routing named.
        const keep = (open.kind === 'architecture_approval' || open.kind === 'plan_approval') && it.status === 'awaiting_owner' && (it.next_step ?? '').startsWith('approve the plan');
        want = { status: 'awaiting_owner', next: keep ? it.next_step! : OWNER_KINDS[open.kind]!, reason: null, ended: false };
      } else {
        // A first plan that cannot land (the defect of 2026-11-23): never
        // "building" with nothing said; what was refused, and the owner's
        // way on, are its next step.
        const unpublished = firstPlanUnpublished(tx.db, it);
        want = { status: 'building', next: unpublished === null ? 'none: building' : firstPlanUnpublishedStep(unpublished), reason: null, ended: false };
      }
    }
    // D5 (DECISIONS item 57): the clock's parked and stall intervals follow.
    syncClockExclusions(tx, it, parked ? { id: parked.id, blocker: parked.blocker } : null);
    if (it.status === want.status && it.next_step === want.next && (it.outcome_reason ?? null) === want.reason) continue;
    if (!SYNCED.includes(it.status)) continue;
    setStatus(tx, it, want.status, want.next, { reason: want.reason, ended: want.ended });
    n++;
  }
  return n;
}

// Whether an approved iteration's first plan can no longer be published
// (the defect observed on 2026-11-23, before Iterate closed the
// predecessor's open plan): the iteration has no plan, every `replan` its
// brief's approval raised has ended (complete or cancelled), none of their
// proposals is published or awaiting the owner, and the latest is `stale`.
// Returns that proposal and its stale reason; null otherwise, including
// whenever any of it is not known (no proposal recorded: nothing is claimed).
export function firstPlanUnpublished(db: Db, it: Pick<IterationLite, 'id' | 'project' | 'approved_at' | 'plan_bundle'> & { phase_plan?: string | null }): { bundle: string; reason: string } | null {
  if (it.approved_at === null || (it.phase_plan ?? null) !== null) return null;
  const items = db.prepare(`SELECT "id", "status" FROM "work_items" WHERE "project" = ? AND "kind" = 'replan' AND "trigger_source" = ? AND "trigger_id" = ? ORDER BY "seq"`).all(it.project, FIRST_PLAN_SOURCE, it.id) as { id: string; status: string }[];
  if (items.length === 0 || items.some((w) => w.status !== 'complete' && w.status !== 'cancelled')) return null;
  const bundles = db
    .prepare(`SELECT b."id", b."status", b."stale_reason" FROM "plan_bundles" b JOIN "runs" r ON r."id" = b."run" WHERE r."work_item" IN (SELECT value FROM json_each(?)) ORDER BY b.rowid DESC`)
    .all(JSON.stringify(items.map((w) => w.id))) as { id: string; status: string; stale_reason: string | null }[];
  if (bundles.some((b) => b.status === 'published' || b.status === 'proposed')) return null;
  const last = bundles[0];
  if (!last || last.status !== 'stale') return null;
  return { bundle: last.id, reason: last.stale_reason ?? `its proposal ${last.id} is stale` };
}

// The next step of an iteration whose first plan cannot land: nothing of it
// can be dispatched; Stop, then Iterate (which closes the open plan), or
// Discard.
export const firstPlanUnpublishedStep = (u: { bundle: string; reason: string }): string =>
  `none can be dispatched: the first plan (bundle ${u.bundle}) was not published: ${u.reason}; stop this iteration and iterate, or discard`;

// The first held work item whose last run is the iteration's, with that run.
function heldOf(db: Db, it: IterationLite): { id: string; kind: string; run: string; outcome: string | null } | null {
  return (
    (db
      .prepare(
        `SELECT w."id", w."kind", r."id" AS "run", r."outcome" FROM "work_items" w JOIN "runs" r ON r."id" = (SELECT x."id" FROM "runs" x WHERE x."work_item" = w."id" ORDER BY x."seq" DESC LIMIT 1)
         WHERE w."project" = ? AND w."status" = 'held' AND r."iteration" = ? ORDER BY w."seq" LIMIT 1`,
      )
      .get(it.project, it.id) as { id: string; kind: string; run: string; outcome: string | null } | undefined) ?? null
  );
}

// ---- the preparation run's package (invoke/sandbox/context.ts) ---------------------------

export interface BriefPreparationFacts {
  iteration: string;
  iteration_seq: number;
  idea_path: '.surety/idea.md';
  idea_version: number | null;
  objectives: { min: number; max: number };
  model_fields: readonly string[];
  engine_fields: readonly string[];
  // What a preparation of the same iteration last ended with, when one did
  // (a refused brief, a rejected one): what to do differently.
  previous: { run: string; outcome: string | null; reason_text: string | null } | null;
  // Slice E4 (R7): the iteration this one continues, the owner's change, and
  // the latest approved brief of its predecessors; null for a first iteration.
  continues: Continuation | null;
}

export function briefPreparationFacts(db: Db, item: { id: string; project: string; subject: string }): BriefPreparationFacts | null {
  const it = preparationIterationOf(db, item);
  if (!it) return null;
  const p = db.prepare('SELECT "idea_version" FROM "projects" WHERE "id" = ?').get(item.project) as { idea_version: number | null };
  const prev = db
    .prepare(`SELECT r."id", r."outcome", r."reason_text" FROM "runs" r JOIN "work_items" w ON w."id" = r."work_item" WHERE r."iteration" = ? AND w."kind" = 'brief_preparation' AND r."state" = 'ended' AND w."id" <> ? ORDER BY r."seq" DESC LIMIT 1`)
    .get(it.id, item.id) as { id: string; outcome: string | null; reason_text: string | null } | undefined;
  return { iteration: it.id, iteration_seq: it.seq, idea_path: '.surety/idea.md', idea_version: p.idea_version, objectives: { ...OBJECTIVES }, model_fields: MODEL_FIELDS, engine_fields: ENGINE_FIELDS, previous: prev ? { run: prev.id, outcome: prev.outcome, reason_text: prev.reason_text } : null, continues: continuationOf(db, it.id) };
}

export const BRIEF_TASK = "Prepare this rapid prototype's brief: read the idea (.surety/idea.md), write the minimal specification into .surety/spec/spec.md, and report the brief's idea-derived fields in your result's `brief`. You approve nothing: the owner approves the brief.";

// The path the engine reads the prepared specification from (runs/accept.ts
// briefOf), and the template's sections in the heading form the parser reads
// (spec/semantics.ts H2: `## <n>. <title>`, the full stop required). The
// minimal specification is an ordinary one, approved through spec_approval
// (the rapid prototype proposal's table: "the brief is the minimal spec's
// plain-language rendering"), so nothing of the template's form is omitted.
export const BRIEF_SPEC_PATH = '.surety/spec/spec.md';
export const BRIEF_SPEC_SECTIONS: readonly (readonly [number, string])[] = [
  [1, 'Purpose'],
  [2, 'Non-goals'],
  [3, 'Users and situations'],
  [SPEC_SECTIONS.requirements, 'Requirements'],
  [SPEC_SECTIONS.index, 'Requirement index'],
  [SPEC_SECTIONS.modules, 'Modules and protected paths'],
  [SPEC_SECTIONS.environments, 'Environments'],
  [8, 'Constraints'],
  [9, 'Interfaces and data'],
  [SPEC_SECTIONS.questions, 'Open questions'],
  [SPEC_SECTIONS.change_log, 'Change log'],
];
const heading = ([n, title]: readonly [number, string]): string => `## ${n}. ${title}`;

// What the prompt states of the specification's form (the first trial's
// preparation, 2026-10-30, wrote `## 4 Requirements` and `### R1 — <title>`
// with numbered criteria and no index, and was refused whole: the package
// had stated no form). The exact forms follow under "What the engine reads".
export function briefSpecFormText(f: Pick<BriefPreparationFacts, 'objectives'>): string[] {
  const [VERSION, STATUS, TIER, OWNER] = SPEC_HEADER_FIELDS;
  const req = BRIEF_SPEC_SECTIONS.find(([n]) => n === SPEC_SECTIONS.requirements)!;
  const idx = BRIEF_SPEC_SECTIONS.find(([n]) => n === SPEC_SECTIONS.index)!;
  return [
    `The specification's form. The engine reads ${BRIEF_SPEC_PATH} (exactly that path) with the same parser as every specification, and refuses the brief whole if the parser cannot read it or finds anything that would block its approval:`,
    `- The header, one line each after the title: \`**${VERSION}:** 1\` (one more than the current version when continuing, below), \`**${STATUS}:** draft\`, \`**${TIER}:** T1\` (a rapid prototype's tier), \`**${OWNER}:** <a name>\`.`,
    `- The sections, each heading exactly \`## <n>. <title>\` (the number, a full stop, a space, the title; \`## 4 Requirements\` without the full stop is not read), in this order: ${BRIEF_SPEC_SECTIONS.map((x) => `\`${heading(x)}\``).join(', ')}. A specification without \`${heading(req)}\` and \`${heading(idx)}\` is not a specification to the engine.`,
    `- Section ${req[0]}: ${f.objectives.min} to ${f.objectives.max} requirements, keyed R1, R2, … in order (when continuing, each key the previous specification gives keeps its requirement), each one subsection headed exactly \`### R<n>. <title>\` (not \`### R<n> — <title>\`); under it the statement as one paragraph, the line \`${SPEC_AREAS_LABEL} none\` (or identifiers of the closed list), then each acceptance criterion as a list item \`- R<n>.<m> <text>\` (not a numbered list), each one someone can check by using the running prototype.`,
    `- Section ${idx[0]}: one table with the columns ${INDEX_COLUMNS.map((c) => `\`${c}\``).join(', ')}, then the separator row, then one row per requirement of section ${req[0]} (Phase 1; the Criteria cell lists exactly that requirement's criterion keys, comma-separated), agreeing with section ${req[0]} exactly.`,
  ];
}

export function briefPreparationText(f: BriefPreparationFacts): string[] {
  return [
    '',
    '## The prototype brief',
    '',
    `Iteration ${f.iteration_seq} of a rapid prototype. The idea is ${f.idea_path} (version ${f.idea_version ?? 'unknown'}) in your workspace, as the owner typed or imported it.`,
    `1. Write the minimal specification into ${BRIEF_SPEC_PATH} in the template's form (sections 1 to 11, stated below): ${f.objectives.min} to ${f.objectives.max} requirements, each an observable objective with acceptance criteria someone can check by using the running prototype; one environment in section 7 (the prototype runs as a local service on this host); open questions: none, or each with its phase hint.`,
    `2. Write your result to /surety/out/result.json as /surety/context/result-schema.json states: \`status\`, \`summary\` and \`brief\`. Report in its \`brief\` exactly these fields: ${f.model_fields.join(', ')}. \`app\`, \`for\` and \`experience\` are short sentences; the others are lists of short sentences; \`objectives\` lists one objective per requirement, each naming its requirement key (for example "R1: ..."); \`estimates\` is {runs, tokens, usd, minutes}, each a number or a [low, high] pair, your estimate of the build.`,
    `3. If the idea does not fit ${f.objectives.max} objectives, propose a smaller scope: keep the objectives that show the idea best, and list everything you leave out in \`left_out\`. Never drop a requirement silently; what is mocked goes in \`mocked\`, what you assume in \`assumptions\`, the prototype's known limits in \`limitations\`, and the idea's constraints in \`constraints\`.`,
    `Do not report ${f.engine_fields.join(', ')}: the engine fills them from what it serves (the target and its exposure, the models, the limits, the preparation, the stop conditions). A brief that is not in this form is refused and nothing is approved.`,
    '',
    ...briefSpecFormText(f),
    ...(f.previous ? ['', `The iteration's last preparation run (${f.previous.run}) ended ${f.previous.outcome ?? 'unknown'}${f.previous.reason_text ? `: ${f.previous.reason_text}` : ''}.`] : []),
    ...(f.continues ? continuationText(f.continues) : []),
  ];
}

// Slice E4 (R7): what a preparation of an iteration that continues another
// is told: the previous approved brief (whole, in /surety/context/
// prototype-brief.json as `continues.previous_brief`) and the owner's change.
export function continuationText(c: Continuation): string[] {
  return [
    '',
    '## Continuing from the previous iteration',
    '',
    `This iteration continues from iteration ${c.predecessor_seq}. The owner's change request: ${c.change === null ? '(none given: keep the scope, and correct what the previous iteration left unfinished)' : JSON.stringify(c.change)}.`,
    c.previous_brief === null
      ? 'No earlier brief was approved: prepare the brief from the idea, with the change.'
      : `The previous approved brief (iteration ${c.previous_brief_iteration_seq}) is in /surety/context/prototype-brief.json under continues.previous_brief, and the specification it approved is .surety/spec/spec.md in your workspace. Start from them: change what the change request asks, keep the rest, and write the whole specification again as its next version (its Spec version one more than the current one, its change log naming the change). The brief you report is the whole brief for this iteration, not a difference.`,
  ];
}

// The `brief` field of the preparation's result (its result schema).
export const BRIEF_RESULT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  description: "The brief's idea-derived fields; the engine fills the rest.",
  additionalProperties: false,
  required: [...MODEL_FIELDS],
  properties: {
    ...Object.fromEntries(MODEL_TEXT_FIELDS.map((k) => [k, { type: 'string', minLength: 1 }])),
    ...Object.fromEntries(MODEL_LIST_FIELDS.map((k) => [k, { type: 'array', items: { type: 'string', minLength: 1 }, ...(k === 'objectives' ? { minItems: OBJECTIVES.min, maxItems: OBJECTIVES.max } : {}) }])),
    estimates: {
      type: 'object',
      additionalProperties: false,
      required: [...ESTIMATE_KEYS],
      properties: Object.fromEntries(ESTIMATE_KEYS.map((k) => [k, { oneOf: [{ type: 'number', minimum: 0 }, { type: 'array', items: { type: 'number', minimum: 0 }, minItems: 2, maxItems: 2 }] }])),
    },
  },
};
