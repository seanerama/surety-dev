// The prototype iteration reads (Rapid prototype, slice E1; the owner's
// rulings R7 and R9 of 2026-10-28). A projection of rows that exist, in one
// snapshot: it writes nothing, appends no event and calls no adapter.
//
//   GET /v1/projects/:p/iterations                 every iteration, oldest first
//   GET /v1/projects/:p/iterations/:i              one, with its usage, limits and Alpha
//   GET /v1/projects/:p/iterations/:i/receipt.json the same, as a downloadable receipt
//
// What belongs to an iteration is what was attributed to it when it
// happened (runs.iteration, fixed at dispatch; the iteration's own candidate
// and deployment request, fixed at Alpha), never a time window. Unknown is
// never zero: a figure the ledger does not know is null, with what says why
// beside it, and usage still arriving is `pending`. The usage is the
// ledger's own (store/transitions/ledger.ts: fold, observedSoFar,
// outstandingReservation); intervals are pace's (plan/pace.ts: between).

import type { Database } from 'better-sqlite3';

import { nowIso } from '../clock.js';
import { PROTOTYPE_LIMIT_KEYS } from '../config/schema.js';
import { between } from '../plan/pace.js';
import { notFound, parseJson } from '../store/transitions/common.js';
import { type Account, type Amounts, type LedgerRow, type RequestedEstimate, REQUESTED_ESTIMATE_BASIS, REQUESTED_ESTIMATE_RULE, billable, fold, observedSoFar, outstandingReservation, refusalOfRaw } from '../store/transitions/ledger.js';
import { projectNotFound } from '../store/transitions/project.js';
import { chargedAt, clockOf } from '../store/transitions/prototype-clock.js';
import { ENFORCEMENT, OPEN_ITERATION_STATUSES, currentDeploymentRequest, runningDeployment, currentIteration, effectiveAllowanceOf, heldSeconds, iterationAccount, iterationControls, iterationVerdict, providerHoldOf, receiptAllowance, unknownAccountingText } from '../store/transitions/prototype.js';
import { projectPolicy } from '../store/transitions/settings.js';
import { type PreviewVerdict, previewVerdict } from '../store/transitions/deploy.js';
import { observedRead } from '../store/transitions/observe.js';
import { redactValue } from '../records/redact.js';
import { answerPerformed, delegatedActionsOf, performedOf } from '../store/transitions/delegation.js';
import { nextIteratePreparation, preparationAuthorityOf, servedBrief } from './brief.js';

type Db = Database;

const envelope = (db: Db) => ({
  served_at: nowIso(),
  snapshot_seq: (db.prepare('SELECT COALESCE(MAX("seq"), 0) AS n FROM "events"').get() as { n: number }).n,
});

interface IterationRow {
  id: string;
  created_at: string;
  project: string;
  seq: number;
  predecessor: string | null;
  mode: string;
  status: string;
  brief_spec_revision: string | null;
  brief_decision: string | null;
  plan_bundle: string | null;
  phase_plan: string | null;
  candidate: string | null;
  deployment_request: string | null;
  limits_json: string;
  outcome_reason: string | null;
  next_step: string | null;
  approved_at: string | null;
  alpha_at: string | null;
  ended_at: string | null;
  brief_record: string | null;
  brief_json: string | null;
  change_text: string | null;
  // C2k (migration 0051): the provider-refusal hold.
  provider_hold_since: string | null;
  provider_hold_run: string | null;
  provider_hold_ms: number;
}

// The providers whose normalized categories are mutually exclusive, so that
// billable_in + cached_in + out counts no token twice (R9; ledger.ts):
//   scripted  input_tokens, cache_read_tokens and output_tokens as reported;
//   claude    billable_in = input + cache creation, cached_in = cache reads,
//             out = output (cache writes inside billable_in);
//   codex     billable_in = input - cached input, cached_in = cached input,
//             out = output, reasoning included in output by the provider and
//             kept only in the raw usage, never added again.
// Any other provider's total is not stated.
const EXCLUSIVE_CATEGORIES: Record<string, string> = {
  scripted: 'scripted-1: input, cache reads and output as reported, each counted once',
  claude: 'claude-stream-json-1: billable_in = input + cache creation (cache writes inside it), cached_in = cache reads, out = output',
  codex: 'codex-exec-json-2: billable_in = input - cached input, cached_in = cached input, out = output (reasoning tokens included in output by the provider, kept in raw_categories, never added again)',
};

// Work kinds that prepare a brief (slice E3 adds the run; until then no row
// has one, and the preparation subtotal counts no row).
const PREPARATION_WORK_KINDS = ['brief_preparation'];

const mustProject = (db: Db, project: string): void => {
  if (!db.prepare('SELECT 1 FROM "projects" WHERE "id" = ?').get(project)) throw projectNotFound(project);
};

function iterationRow(db: Db, project: string, iteration: string): IterationRow {
  mustProject(db, project);
  const row = db.prepare('SELECT * FROM "prototype_iterations" WHERE "id" = ? AND "project" = ?').get(iteration, project) as IterationRow | undefined;
  if (!row) throw notFound('iteration', iteration);
  return row;
}

function briefVersion(r: IterationRow): number | null {
  const b = parseJson<{ version?: unknown }>(r.brief_json);
  return typeof b?.version === 'number' ? b.version : null;
}

// The owner's approvals of the iteration's work (R5: the initial paid flow
// has three: preparation, brief and check), by stable relationship, never a
// time window: a decision about the iteration itself, about one of its runs,
// or about a protected proposal one of its runs made; consumed with
// `approve`. Plans published by the prototype policy are no approval.
function ownerApprovals(db: Db, it: IterationRow) {
  const rows = db
    .prepare(
      `SELECT d."id", d."kind", d."consumed_at", d."answer" FROM "decisions" d
       WHERE d."project" = ? AND d."status" = 'consumed' AND (
         (d."subject_type" = 'prototype_iteration' AND d."subject_id" = ?)
         OR (d."subject_type" = 'run' AND d."subject_id" IN (SELECT "id" FROM "runs" WHERE "iteration" = ?))
         OR (d."kind" LIKE 'check_correction_%' AND d."subject_id" IN (SELECT p."id" FROM "protected_proposals" p JOIN "runs" r ON r."id" = p."run" WHERE r."iteration" = ?)))
       ORDER BY d."seq"`,
    )
    .all(it.project, it.id, it.id, it.id) as { id: string; kind: string; consumed_at: string | null; answer: string | null }[];
  const approved = rows.filter((r) => parseJson<{ option?: unknown }>(r.answer)?.option === 'approve');
  const byKind: Record<string, number> = {};
  for (const r of approved) byKind[r.kind] = (byKind[r.kind] ?? 0) + 1;
  return { count: approved.length, by_kind: byKind, decisions: approved.map((r) => ({ id: r.id, kind: r.kind, consumed_at: r.consumed_at })) };
}

// The iteration's span in the store order (S7): from its creation event to
// the next iteration's (null: none yet). What the project as a whole is
// answered or acted on (a policy widening, a pause) belongs to the
// iteration that was current when it happened, read by event seq, never by
// a time window.
function spanOf(db: Db, it: IterationRow): { from: number; to: number | null } {
  const created = (id: string): number | null =>
    (db.prepare(`SELECT "seq" FROM "events" WHERE "type" = 'prototype.iteration_created' AND json_extract("subject", '$.iteration') = ? ORDER BY "seq" LIMIT 1`).get(id) as { seq: number } | undefined)?.seq ?? null;
  const next = db.prepare('SELECT "id" FROM "prototype_iterations" WHERE "project" = ? AND "seq" > ? ORDER BY "seq" LIMIT 1').get(it.project, it.seq) as { id: string } | undefined;
  return { from: created(it.id) ?? 0, to: next ? created(next.id) : null };
}

// D7 (DECISIONS item 57; item 62): who performed an answer or an act, as
// recorded, by the shared rule the decision read serves too (answerPerformed,
// performedOf): recorded before migration 0053, null with the basis
// `not_recorded`, never inferred as the owner's or an agent's.

// S7, D7: every answer of the owner's about the iteration's work (an
// approval, a retry, a disposition, a widening, a confirmation), whoever
// performed it; by stable relationship: a decision about the iteration, one
// of its runs, a work item one of its runs worked, a protected proposal or a
// finding one of its runs made, one whose manifest names the iteration; and
// a decision about the project as a whole answered during the iteration's
// span (spanOf).
function ownerAnswers(db: Db, it: IterationRow) {
  const span = spanOf(db, it);
  const rows = db
    .prepare(
      `SELECT d."id", d."kind", d."subject_type", d."subject_id", d."consumed_at", d."answer",
         (SELECT e."seq" FROM "events" e WHERE e."type" = 'decision.consumed' AND json_extract(e."subject", '$.decision') = d."id" LIMIT 1) AS "consumed_seq"
       FROM "decisions" d
       WHERE d."project" = ? AND d."status" = 'consumed' AND json_extract(d."answer", '$.actor') = 'human' AND (
         (d."subject_type" = 'prototype_iteration' AND d."subject_id" = ?)
         OR json_extract(d."dependency_manifest", '$.iteration') = ?
         OR (d."subject_type" = 'run' AND d."subject_id" IN (SELECT "id" FROM "runs" WHERE "iteration" = ?))
         OR (d."subject_type" = 'work_item' AND d."subject_id" IN (SELECT "work_item" FROM "runs" WHERE "iteration" = ? AND "work_item" IS NOT NULL))
         OR (d."subject_type" = 'finding' AND d."subject_id" IN (SELECT f."id" FROM "findings" f JOIN "runs" r ON r."id" = f."source_run" WHERE r."iteration" = ?))
         OR (d."kind" LIKE 'check_correction_%' AND d."subject_id" IN (SELECT p."id" FROM "protected_proposals" p JOIN "runs" r ON r."id" = p."run" WHERE r."iteration" = ?))
         OR (d."subject_type" = 'project' AND d."id" IN (SELECT json_extract(e."subject", '$.decision') FROM "events" e WHERE e."type" = 'decision.consumed' AND e."seq" > ? AND (? IS NULL OR e."seq" < ?))))
       ORDER BY d."seq"`,
    )
    .all(it.project, it.id, it.id, it.id, it.id, it.id, it.id, span.from, span.to, span.to) as {
    id: string;
    kind: string;
    subject_type: string;
    subject_id: string;
    consumed_at: string | null;
    answer: string | null;
    consumed_seq: number | null;
  }[];
  const seen = new Set<string>();
  return rows
    .filter((r) => (seen.has(r.id) ? false : (seen.add(r.id), true)))
    .map((r) => {
      // The stored answer's own record, as the decision read serves it (item
      // 62): an answer recorded before 0053 has no delegation, whatever its
      // approval row holds.
      const a = parseJson<{ option?: unknown }>(r.answer);
      const performed = answerPerformed(a);
      return { decision: r.id, kind: r.kind, subject: { type: r.subject_type, id: r.subject_id }, option: typeof a?.option === 'string' ? a.option : null, consumed_at: r.consumed_at, ...performed };
    });
}

// S7, D7: the owner's acts on the iteration (Iterate, retry, resume, stop,
// discard, prepare, restore) and on the project during its span (pause,
// resume, a deployment requested, the relay opened or closed, a policy
// change, a work item resumed), each a mutating request the engine
// accepted (its api.act record, 2xx), with who performed it. Answers are
// owner_answers'.
function ownerActs(db: Db, it: IterationRow) {
  const span = spanOf(db, it);
  const base = `/v1/projects/${it.project}/`;
  const creating = (db.prepare(`SELECT "tx" FROM "events" WHERE "type" = 'prototype.iteration_created' AND json_extract("subject", '$.iteration') = ? LIMIT 1`).get(it.id) as { tx: string } | undefined)?.tx ?? null;
  const rows = db
    .prepare(`SELECT "seq", "at", "actor_id", "payload", "tx" FROM "events" WHERE "type" = 'api.act' AND "actor_kind" = 'human' AND "seq" >= ? AND (? IS NULL OR "seq" < ?) ORDER BY "seq"`)
    .all(span.from, span.to, span.to) as { seq: number; at: string; actor_id: string | null; payload: string; tx: string }[];
  const PROJECT_ACTS = /^(pause|resume|deployments|policy|environments\/[^/]+\/relay|work\/[^/]+\/resume)$/;
  const out: Record<string, unknown>[] = [];
  for (const r of rows) {
    const p = parseJson<{ method?: string; path?: string; status?: number; delegation?: unknown }>(r.payload);
    if (!p || typeof p.path !== 'string' || typeof p.status !== 'number' || p.status < 200 || p.status >= 300 || !p.path.startsWith(base)) continue;
    const rest = p.path.slice(base.length);
    const mine = rest.startsWith(`iterations/${it.id}/`) || r.tx === creating;
    if (!mine && !PROJECT_ACTS.test(rest)) continue;
    out.push({ at: r.at, seq: r.seq, method: p.method ?? null, path: p.path, status: p.status, actor_id: r.actor_id, ...performedOf(p.delegation) });
  }
  return out;
}

// Approval of each preparation to its run's end (R5), summed over the
// preparations whose run ended; null while none has.
function preparationSeconds(db: Db, it: IterationRow): number | null {
  // D8: a preparation under the allowance is authorized when its work is
  // created (the iteration's creation).
  const rows = db
    .prepare(
      `SELECT * FROM (
         SELECT d."consumed_at", r."finished_at", r."seq" FROM "decisions" d
         JOIN "work_items" w ON w."kind" = 'brief_preparation' AND json_extract(w."subject", '$.decision') = d."id"
         JOIN "runs" r ON r."work_item" = w."id"
         WHERE d."kind" = 'prototype_preparation_approval' AND d."subject_id" = ? AND d."status" = 'consumed' AND r."finished_at" IS NOT NULL
         UNION ALL
         SELECT w."created_at" AS "consumed_at", r."finished_at", r."seq" FROM "work_items" w JOIN "runs" r ON r."work_item" = w."id"
         WHERE w."kind" = 'brief_preparation' AND w."trigger_source" = 'prototype_preparation' AND w."trigger_id" = 'allowance:' || ? AND r."finished_at" IS NOT NULL)
       ORDER BY "seq"`,
    )
    .all(it.id, it.id) as { consumed_at: string | null; finished_at: string }[];
  let total: number | null = null;
  for (const r of rows) {
    const s = between(r.consumed_at, r.finished_at, ['the preparation authorized', 'its run ended']);
    if (typeof s === 'number') total = (total ?? 0) + s;
  }
  return total;
}

function summaryOf(r: IterationRow, db?: Db, state?: AlphaCurrentState) {
  return {
    id: r.id,
    seq: r.seq,
    mode: r.mode,
    status: r.status,
    predecessor: r.predecessor,
    // Slice E4: the owner's change request an Iterate gave (null for a
    // first iteration or none given).
    change: r.change_text,
    brief: { spec_revision: r.brief_spec_revision, decision: r.brief_decision, record: r.brief_record, version: briefVersion(r) },
    next_step: state !== undefined ? servedNextStep(r.next_step, state) : db && r.next_step === 'open_alpha' ? servedNextStep(r.next_step, alphaStateOf(db, r).state) : r.next_step,
    created_at: r.created_at,
    approved_at: r.approved_at,
    alpha_at: r.alpha_at,
    ended_at: r.ended_at,
  };
}

// GET /v1/projects/:p/iterations
export function listIterations(db: Db, args: { project: string }) {
  mustProject(db, args.project);
  const head = envelope(db);
  const rows = db.prepare('SELECT * FROM "prototype_iterations" WHERE "project" = ? ORDER BY "seq"').all(args.project) as IterationRow[];
  // D8: what Iterate would do of the next preparation, disclosed before it.
  // Row M654: each iteration's Alpha now, from one reading at one time: the
  // environment's preview verdict (the environment read's object), the
  // state the single read serves, and next_step from that same state.
  const now = nowIso();
  const iterations = rows.map((r) => {
    const a = alphaStateOf(db, r, now);
    return { ...summaryOf(r, db, a.state), alpha: { preview: a.preview, current_state: a.state, current_reason: a.reason } };
  });
  return { ...head, iterations, next_iterate: { preparation: nextIteratePreparation(db, args.project) } };
}

const addKnown = (a: number | null, b: number | null): number | null => (b === null ? a : a === null ? b : a + b);
const money = (v: number): number => Math.round(v * 1e9) / 1e9;

type UsageState = 'complete' | 'pending' | 'incomplete' | 'not_launched';

interface InvocationView {
  id: string;
  turn: string | null;
  status: string | null;
  usage: { state: UsageState; billable_in: number | null; cached_in: number | null; out: number | null; normalization_version: string | null; raw_categories: Record<string, unknown> | null; corrections: number };
  // C2k (the owner's ruling A of 2026-10-30): `estimated_from_requested`
  // beside an unknown cost (ledger.ts requestedModelEstimate), never in
  // place of status or usd; `provider_refusal` on a provider_refused one
  // (ruling B).
  cost: {
    status: string;
    usd: number | null;
    pricing_basis: string | null;
    estimated_from_requested: RequestedEstimate | null;
    estimated_from_requested_reason: string | null;
    provider_refusal: { kind: string; message: string } | null;
  };
  unknown_allowance_tokens: number | null;
  // What a pending invocation still reserves beyond what it observed (the
  // ledger's outstanding reservation); null once it is charged.
  reserved_tokens: number | null;
  model_requested: string;
  model_observed: string | null;
  provider: string;
  // Slice E5 (S5): the effective allowance fixed on the receipt at dispatch,
  // the lower of the per-run limit and what the iteration had left (for a
  // session turn, the session's cumulative bound), and which one limited it;
  // null on a receipt that fixed none.
  effective_limit_tokens: number | null;
  limited_by: 'run' | 'iteration' | 'preparation' | null;
  run_limit_tokens: number | null;
}

// One invocation as the ledger knows it: its rows folded (ledger.ts fold)
// once charged; what it observed so far while under way (`pending`); and
// `not_launched` when it was refused before launch, which the ledger charges
// nothing and records no row for (runs.ts finishRun).
function invocationOf(db: Db, project: string, receipt: { id: string; turn: string | null; provider: string; model_requested: string }): InvocationView {
  const statusRow = db.prepare('SELECT "status" FROM "invocation_status_observations" WHERE "invocation" = ? ORDER BY rowid DESC LIMIT 1').get(receipt.id) as { status: string } | undefined;
  const status = statusRow?.status ?? null;
  const rows = db.prepare('SELECT * FROM "ledger_rows" WHERE "invocation" = ? ORDER BY rowid').all(receipt.id) as LedgerRow[];
  const original = rows.find((r) => r.corrects === null);
  const allowance = receiptAllowance(db, receipt.id);
  const base = {
    id: receipt.id,
    turn: receipt.turn,
    status,
    model_requested: receipt.model_requested,
    provider: receipt.provider,
    effective_limit_tokens: allowance?.effective_limit_tokens ?? null,
    limited_by: allowance?.limited_by ?? null,
    run_limit_tokens: allowance?.run_limit_tokens ?? null,
  };
  if (original) {
    const a: Account = fold(rows);
    const estimated = a.cost_status === 'estimated';
    const plus = original.normalization_version.indexOf('+');
    return {
      ...base,
      usage: {
        state: a.usage_complete ? 'complete' : 'incomplete',
        billable_in: a.billable_in,
        cached_in: a.cached_in,
        out: a.out,
        normalization_version: original.normalization_version,
        raw_categories: parseJson<Record<string, unknown>>(original.raw_usage),
        corrections: rows.length - 1,
      },
      cost: {
        status: a.cost_status,
        usd: a.cost_usd,
        pricing_basis: estimated ? (plus >= 0 ? original.normalization_version.slice(plus + 1) : original.normalization_version) : null,
        estimated_from_requested: a.estimated_from_requested,
        estimated_from_requested_reason: a.estimated_from_requested_reason,
        provider_refusal: a.cost_status === 'provider_refused' ? refusalOfRaw(original.raw_usage) : null,
      },
      unknown_allowance_tokens: a.unknown_allowance_tokens,
      reserved_tokens: null,
      model_observed: rows.at(-1)!.model_observed ?? original.model_observed,
    };
  }
  if (status === 'refused') {
    return {
      ...base,
      usage: { state: 'not_launched', billable_in: null, cached_in: null, out: null, normalization_version: null, raw_categories: null, corrections: 0 },
      cost: { status: 'not_launched', usd: null, pricing_basis: null, estimated_from_requested: null, estimated_from_requested_reason: null, provider_refusal: null },
      unknown_allowance_tokens: null,
      reserved_tokens: null,
      model_observed: null,
    };
  }
  // Under way: what it observed so far, a lower bound; its cost unknown
  // until charged (only a reported figure is shown as it arrives, as the
  // day check counts it).
  const so = observedSoFar(db, receipt.id);
  const raw = (db.prepare('SELECT "semantics", "raw" FROM "usage_observations" WHERE "invocation" = ? ORDER BY "seq"').all(receipt.id) as { semantics: string; raw: string }[]).length;
  return {
    ...base,
    usage: { state: 'pending', billable_in: so.billable_in, cached_in: so.cached_in, out: so.out, normalization_version: raw === 0 ? null : so.normalization_version, raw_categories: null, corrections: 0 },
    cost: {
      ...(so.cost_status === 'reported' ? { status: 'reported', usd: so.cost_usd } : { status: 'unknown', usd: null }),
      pricing_basis: null,
      estimated_from_requested: null,
      estimated_from_requested_reason: so.cost_status === 'reported' ? null : 'under way: no estimate before its usage is final',
      provider_refusal: null,
    },
    unknown_allowance_tokens: null,
    reserved_tokens: outstandingReservation(db, receipt.id, project, so),
    model_observed: so.model_observed,
  };
}

interface RunRow {
  id: string;
  role: string;
  kind: string;
  work_item: string | null;
  work_kind: string | null;
  outcome: string | null;
  reason_class: string | null;
  started_at: string | null;
  finished_at: string | null;
}

const durationMs = (from: string | null, to: string | null): number | null => {
  const s = between(from, to, ['the run started', 'the run finished']);
  return typeof s === 'number' ? Math.round(s * 1000) : null;
};

function tokenTotals(invs: InvocationView[]) {
  let billableIn: number | null = null;
  let cachedIn: number | null = null;
  let out: number | null = null;
  for (const i of invs) {
    billableIn = addKnown(billableIn, i.usage.billable_in);
    cachedIn = addKnown(cachedIn, i.usage.cached_in);
    out = addKnown(out, i.usage.out);
  }
  const counted = invs.filter((i) => i.usage.state !== 'not_launched');
  const providers = [...new Set(counted.map((i) => i.provider))].sort();
  const notExclusive = providers.filter((p) => !EXCLUSIVE_CATEGORIES[p]);
  const partial = counted.filter((i) => i.usage.state !== 'complete').length;
  let total: number | null = null;
  let totalReason: string | null = null;
  if (notExclusive.length > 0) totalReason = `the categories of ${notExclusive.join(', ')} are not known to be mutually exclusive, so no total is stated`;
  else if (billableIn === null && cachedIn === null && out === null) totalReason = counted.length === 0 ? 'no invocation has run' : 'no token count of any invocation is known';
  else if (billableIn === null || cachedIn === null || out === null) totalReason = 'a category is known for no invocation, so its part of the total is not known';
  else total = billableIn + cachedIn + out;
  return {
    billable_in: billableIn,
    cached_in: cachedIn,
    out,
    // billable_in + cached_in + out, only where every provider's categories
    // are mutually exclusive (R9); a lower bound while any invocation is
    // pending or incomplete (its unknown allowance is apart, below).
    total,
    total_reason: totalReason,
    total_is: total === null ? null : partial > 0 ? 'lower_bound' : 'complete',
    normalization: Object.fromEntries(providers.filter((p) => EXCLUSIVE_CATEGORIES[p]).map((p) => [p, EXCLUSIVE_CATEGORIES[p]])),
  };
}

function costTotals(invs: InvocationView[]) {
  let reported: number | null = null;
  let estimated: number | null = null;
  for (const i of invs) {
    if ((i.cost.status === 'reported' || i.cost.status === 'measured_zero') && i.usage.state !== 'pending') reported = addKnown(reported, i.cost.usd);
    if (i.cost.status === 'estimated') estimated = addKnown(estimated, i.cost.usd);
  }
  // C2k (ruling A): the estimates from the requested model of the
  // unknown-cost invocations, apart: never in reported_usd or estimated_usd.
  const unknownSettled = invs.filter((i) => i.usage.state !== 'pending' && i.cost.status === 'unknown');
  let fromRequested: number | null = null;
  for (const i of unknownSettled) if (i.cost.estimated_from_requested !== null) fromRequested = addKnown(fromRequested, i.cost.estimated_from_requested.usd);
  const withEstimate = unknownSettled.filter((i) => i.cost.estimated_from_requested !== null).length;
  return {
    reported_usd: reported === null ? null : money(reported),
    estimated_usd: estimated === null ? null : money(estimated),
    unknown_invocations: unknownSettled.length,
    pending_invocations: invs.filter((i) => i.usage.state === 'pending').length,
    pricing_bases: [...new Set(invs.map((i) => i.cost.pricing_basis).filter((b): b is string => b !== null))].sort(),
    estimated_from_requested: {
      usd: fromRequested === null ? null : money(fromRequested),
      invocations: withEstimate,
      without_estimate: unknownSettled.length - withEstimate,
      basis: REQUESTED_ESTIMATE_BASIS,
      price_versions: [...new Set(unknownSettled.map((i) => i.cost.estimated_from_requested?.price_version).filter((v): v is string => typeof v === 'string'))].sort(),
    },
    provider_refused_invocations: invs.filter((i) => i.cost.status === 'provider_refused').length,
  };
}

// C2k (the owner's ruling B of 2026-10-30): the iteration's provider
// refusals, in their own line, apart from usage (no counts), from the
// unknown allowances (none charged) and from the reservations.
export const PROVIDER_REFUSALS_RULE =
  "provider_refusals lists the runs whose provider refused their turn (a quota or rate limit) before any of it ran: each invocation reported no usage and was charged no unknown allowance (cost.status provider_refused). They are not consumption and not an allowance: nothing of them is in the token totals, unknown_allowance_tokens or the committed figure, and what they used, if anything, is not reported, so never read as 0 (the measured figure stays a lower bound). While the iteration is held by one (held: true) nothing more is dispatched and its runtime does not run; the owner's retry (POST …/iterations/:i/retry) re-dispatches the refused work without raising a limit.";

function providerRefusalsOf(db: Db, it: IterationRow, runs: { id: string; role: string; work_item: string | null; work_kind: string | null; invocations: InvocationView[] }[]) {
  const listed = runs.flatMap((r) => r.invocations.filter((i) => i.cost.status === 'provider_refused').map((i) => ({ run: r.id, invocation: i.id, role: r.role, work_item: r.work_item, work_kind: r.work_kind, kind: i.cost.provider_refusal?.kind ?? 'usage_limit', message: i.cost.provider_refusal?.message ?? null })));
  const hold = providerHoldOf(db, it);
  return {
    count: listed.length,
    runs: listed,
    held: hold !== null,
    hold: hold === null ? null : { run: hold.run, work_item: hold.work_item, since: hold.since },
    // The time held so far, not counted against the runtime limit.
    held_seconds: heldSeconds(it, Date.parse(it.alpha_at ?? it.ended_at ?? nowIso())),
    rule: PROVIDER_REFUSALS_RULE,
  };
}

// Whether an Alpha deployment is available now (R7): the iteration's
// candidate still `alpha_deployed`, the deployment running in the
// environment now its candidate's (slice E5: a later iteration's deployment
// that replaced it, or a teardown, leaves no claim), the environment's
// preview verdict not refusing for lost supervision or no running service
// (row M654), and the environment read's observation of its current
// generation fresh or stale. Otherwise null: never inferred from the
// historical outcome.
// What the iteration's Alpha is now, apart from its history (the owner's
// ruling of 2026-10-29: "Keep historical deployment evidence separate from
// current availability. Teardown or replacement must remove any claim that
// the old candidate is currently available."): `available` (alpha.current
// served), `not_observed` (still the deployment running there, but no fresh
// observation of its current generation), `torn_down`, `replaced` (a newer
// deployment runs in the environment), or `none` (no Alpha reached). Each
// with the reason in words; a projection, writing nothing.
// `available` only while the observation of the current generation (fresh
// or stale) is healthy and the preview verdict does not refuse for lost
// supervision (`unknown`) or no running service (`down`) (row M654 (c);
// DECISIONS item 73); an observation of another condition is served as that
// condition, never as available (row M653 (c)).
export type AlphaCurrentState = 'available' | 'degraded' | 'down' | 'unknown' | 'not_observed' | 'torn_down' | 'replaced' | 'none';

// What a detail code the observation recorded (deploy/environment.ts
// judgeCondition) says, for current_reason; a code not listed here is named
// as recorded, with no gloss.
const OBSERVATION_DETAIL: Record<string, string> = {
  supervision_unknown: 'the engine restarted, or lost the service\'s control channel, and no longer supervises the unit; the unit may still run, but no relay can be opened on it until a new deployment replaces it',
  out_of_band: 'a change the engine did not make was found in the environment',
  unexpected_unit: 'an active unit carrying the environment\'s prefix that the engine cannot account for',
  not_as_expected: 'what runs is not the instance the engine recorded for this generation',
  read_failed: 'the environment could not be read',
  state_unread: 'a required state of the environment was not read',
  identity_unread: 'the running application\'s identity could not be read',
};

function alphaState(
  db: Db,
  it: IterationRow,
  environment: { id: string; name: string } | null,
  observation: AlphaObservation | null,
  preview: PreviewVerdict | null,
): { state: AlphaCurrentState; reason: string | null } {
  if (it.candidate === null || environment === null) return { state: 'none', reason: 'this iteration reached no Alpha' };
  // Row M654 (c) (DECISIONS item 73): while its deployment is the one
  // running there (`preview` is given only then), the preview verdict rules
  // before any observation. Lost supervision is `unknown`: an earlier
  // healthy observation cannot establish availability. No running service
  // is `down`.
  if (preview !== null && preview.state === 'not_openable' && (preview.reason === 'redaction_unavailable' || preview.reason === 'no_running_service')) {
    const seen =
      observation === null
        ? 'no observation of its current generation is fresh or stale'
        : `the last observation of its current generation ${observation.deployment_generation} (observed ${observation.observed_at}, ${observation.freshness}) reports ${observation.condition}${observation.detail_code === null ? '' : ` (${observation.detail_code})`}`;
    return preview.reason === 'redaction_unavailable'
      ? {
          state: 'unknown',
          reason: `redaction_unavailable: ${preview.reason_text} Its deployment is the one running in environment ${environment.name}, and ${seen}; an observation cannot establish that a preview the engine cannot open is available: availability not known now, so not claimed`,
        }
      : {
          state: 'down',
          reason: `no_running_service: ${preview.reason_text} Its deployment is the one recorded in environment ${environment.name}, and ${seen}: not available now, so not claimed`,
        };
  }
  if (observation !== null) {
    if (observation.condition === 'healthy') return { state: 'available', reason: null };
    const state: AlphaCurrentState = observation.condition === 'degraded' || observation.condition === 'down' ? observation.condition : 'unknown';
    const code = observation.detail_code;
    const why = code === null ? 'no detail code recorded' : `${code}${OBSERVATION_DETAIL[code] ? `: ${OBSERVATION_DETAIL[code]}` : ''}`;
    return {
      state,
      reason: `${why}. Its deployment is the one running in environment ${environment.name}, and the environment's observation of its current generation ${observation.deployment_generation} (observed ${observation.observed_at}, ${observation.freshness}) reports ${observation.condition}: not available now, so not claimed`,
    };
  }
  const ended = db
    .prepare(
      `SELECT "type", "at", "payload" FROM "events" WHERE "type" IN ('candidate.alpha_withdrawn', 'candidate.alpha_replaced') AND json_extract("subject", '$.candidate') = ?
         AND json_extract("payload", '$.environment') = ? ORDER BY "seq" DESC LIMIT 1`,
    )
    .get(it.candidate, environment.id) as { type: string; at: string; payload: string } | undefined;
  const c = db.prepare('SELECT "progress" FROM "candidates" WHERE "id" = ?').get(it.candidate) as { progress: string } | undefined;
  const r = runningDeployment(db, environment.id);
  const running = r?.request ?? null;
  const runningCandidate = r?.candidate ?? null;
  if (c?.progress !== 'alpha_deployed' && ended) {
    const p = parseJson<{ operation?: string; replaced_by?: string | null }>(ended.payload) ?? {};
    return ended.type === 'candidate.alpha_replaced'
      ? { state: 'replaced', reason: `not currently available: a newer deployment${p.replaced_by ? ` of candidate ${p.replaced_by}` : ''} (operation ${p.operation ?? 'unknown'}) replaced candidate ${it.candidate} in environment ${environment.name} at ${ended.at}; its Alpha is history` }
      : { state: 'torn_down', reason: `not currently available: environment ${environment.name} was torn down (operation ${p.operation ?? 'unknown'}) at ${ended.at}; its Alpha is history` };
  }
  if (running === null) return { state: 'torn_down', reason: `not currently available: nothing is deployed to environment ${environment.name} now; its Alpha is history` };
  if (runningCandidate !== it.candidate) return { state: 'replaced', reason: `not currently available: the deployment running in environment ${environment.name} is request ${running}${runningCandidate ? ` of candidate ${runningCandidate}` : ''}, not this iteration's; its Alpha is history` };
  if (c?.progress !== 'alpha_deployed') return { state: 'replaced', reason: `not currently available: candidate ${it.candidate} is ${c?.progress ?? 'not recorded'}, no longer alpha_deployed; its Alpha is history` };
  return { state: 'not_observed', reason: `its deployment is the one running in environment ${environment.name}, but the environment's observation of its current generation is not fresh or stale (none, expired, or ended by a later deployment or teardown), so nothing says it is up: availability not known now, so not claimed` };
}

// Served in place of a stored `open_alpha` once the iteration's Alpha is no
// longer deployed (torn down or replaced): the stored next step is kept as
// recorded; a read never offers to open an Alpha that is not there.
export const ALPHA_GONE_NEXT_STEP = 'its Alpha is no longer deployed (torn down or replaced): iterate from the current iteration, or discard';
const servedNextStep = (stored: string | null, state: AlphaCurrentState | null): string | null =>
  stored === 'open_alpha' && (state === 'torn_down' || state === 'replaced') ? ALPHA_GONE_NEXT_STEP : stored;

// The event types whose transactions write an iteration's status, outcome
// reason or next step (prototype.ts and prototype/brief.ts): each such
// UPDATE emits one of them, about the iteration, in its own transaction.
// `prototype.iteration_limits_changed` writes them only when it reopens the
// iteration (payload.reopened).
const OUTCOME_WRITING_EVENTS = [
  'prototype.iteration_created',
  'prototype.iteration_status_changed',
  'prototype.brief_prepared',
  'prototype.brief_approved',
  'prototype.iteration_alpha_ready',
  'prototype.iteration_limit_reached',
  'prototype.iteration_stopped',
  'prototype.iteration_discarded',
  'prototype.iteration_resumed',
];

// When the stored outcome was last written: the time of the newest event of
// a transaction that wrote it; null when none is found (not known, never a
// guess).
function outcomeRecordedAt(db: Db, it: IterationRow): string | null {
  const row = db
    .prepare(
      `SELECT "at" FROM "events" WHERE json_extract("subject", '$.iteration') = ?
         AND ("type" IN (${OUTCOME_WRITING_EVENTS.map(() => '?').join(', ')})
              OR ("type" = 'prototype.iteration_limits_changed' AND json_extract("payload", '$.reopened') = 1))
       ORDER BY "seq" DESC LIMIT 1`,
    )
    .get(it.id, ...OUTCOME_WRITING_EVENTS) as { at: string } | undefined;
  return row?.at ?? null;
}

// The note served with `outcome` (the owner's ruling of 2026-10-29: "next_step
// means current guidance. Historical outcomes remain preserved separately."):
// which of its fields is current guidance and which is the record.
export const OUTCOME_NOTE =
  'status and reason are the iteration\'s outcome as recorded; next_step is current guidance: what the owner can do now (a recorded open_alpha is served as no longer available once the Alpha was torn down or replaced). recorded is the stored outcome verbatim, history never rewritten by a read: status, reason and next_step as the engine wrote them, and recorded_at, when they were last written (null when that is not known).';

// The note served with `alpha`: which of its fields are history and which
// is current availability.
export const ALPHA_HISTORY_NOTE =
  'candidate, deployment_request, environment and deployed_at are history: the Alpha this iteration reached, kept as recorded whatever happens later. preview is the environment\'s answer to "can this preview be opened now?", the same object the environment read serves (open, openable or not_openable with the relay route\'s reason); null when the iteration reached no environment. current (with current_state and current_reason) is availability now: current is the environment read\'s own observation (its freshness the environment read\'s), non-null only while the iteration\'s candidate is still alpha_deployed, its deployment is the one running in the environment and that observation is of the environment\'s current generation and fresh or stale; a teardown or a replacing deployment makes it null. current_state is unknown when the preview cannot be opened because the engine no longer supervises the service (redaction_unavailable: an earlier healthy observation cannot establish availability), down when no service runs (no_running_service); otherwise available while that observation is healthy; degraded, down or unknown when it reports that condition (current.healthy false, current_reason naming the detail code the engine recorded), not_observed when it is not fresh or stale; torn_down, replaced or none when the Alpha is gone or was never reached.';

// The environment's observation as the environment read serves it
// (environment_records.observed through observedRead: one source, one
// freshness rule; row M654 (c)) while the iteration's candidate is the one
// deployed there and still alpha_deployed, of the environment's current
// generation, fresh or stale and not ended; null otherwise.
type AlphaObservation = { observed_at: string; condition: string; detail_code: string | null; deployment_generation: number; freshness: 'fresh' | 'stale' };

// Whether the iteration's Alpha is the deployment running in the
// environment now: its candidate still alpha_deployed and the one the
// environment's current deployment request names.
function alphaRunsThere(db: Db, it: IterationRow, environment: string | null): boolean {
  if (it.candidate === null || environment === null) return false;
  const c = db.prepare('SELECT "progress" FROM "candidates" WHERE "id" = ?').get(it.candidate) as { progress: string } | undefined;
  if (c?.progress !== 'alpha_deployed') return false;
  const running = currentDeploymentRequest(db, environment);
  const runningCandidate = running === null ? null : ((db.prepare('SELECT "candidate" FROM "deployment_requests" WHERE "id" = ?').get(running) as { candidate: string } | undefined)?.candidate ?? null);
  return runningCandidate === it.candidate;
}

function alphaObservation(db: Db, project: string, it: IterationRow, environment: { id: string; name: string } | null, now: string): AlphaObservation | null {
  if (environment === null || !alphaRunsThere(db, it, environment.id)) return null;
  const env = db.prepare('SELECT "current_generation" FROM "environments" WHERE "id" = ?').get(environment.id) as { current_generation: number | null } | undefined;
  const rec = db.prepare('SELECT "observed" FROM "environment_records" WHERE "environment" = ?').get(environment.id) as { observed: string | null } | undefined;
  if (!env || !rec?.observed) return null;
  const read = observedRead(db, { project, observed: rec.observed, now, environment: environment.id, name: environment.name });
  if ((read.freshness !== 'fresh' && read.freshness !== 'stale') || read.ended_by !== undefined) return null;
  const generation = read.deployment_generation;
  if (typeof generation !== 'number' || generation !== env.current_generation || typeof read.observed_at !== 'string' || typeof read.condition !== 'string') return null;
  const code = (read.detail as { code?: unknown } | null | undefined)?.code;
  return { observed_at: read.observed_at, condition: read.condition, detail_code: typeof code === 'string' ? code : null, deployment_generation: generation, freshness: read.freshness };
}

// `alpha.current`: the observation's time, condition, whether it is healthy
// and its freshness, the environment read's (row M654 (c)).
const servedCurrent = (o: AlphaObservation | null) => (o === null ? null : { observed_at: o.observed_at, healthy: o.condition === 'healthy', condition: o.condition, freshness: o.freshness });

// The iteration's Alpha now, from one reading of the store at `now`: its
// environment, the environment's preview verdict (the same object the
// environment read serves; null with no environment), the observation, and
// the state with its reason.
function alphaNow(db: Db, it: IterationRow, environment: { id: string; name: string } | null, now: string) {
  const preview = environment === null ? null : previewVerdict(db, environment.id);
  const observation = alphaObservation(db, it.project, it, environment, now);
  const runs = environment !== null && alphaRunsThere(db, it, environment.id);
  const { state, reason } = alphaState(db, it, environment, observation, runs ? preview : null);
  return { preview, observation, state, reason };
}

// The statement served with `app_totals` (slice E4; R7, R9): what is summed
// and how, so that nothing is read as more than it is.
export const DELEGATION_RULE =
  "owner_answers: every consumed decision of the iteration's work answered by the owner's request; owner_acts: every accepted owner request on the iteration or, during its span, on the project; each with `delegation` as the request stated it ({performed_by: owner} for the owner's own act, {performed_by: agent:<name>, instructed_by: owner, instruction} for an agent on the owner's instruction; the engine records the statement and cannot authenticate it), or null with basis not_recorded when recorded before migration 0053. delegated_actions: what the engine performed under the approved brief or the preparation allowance, with what authorized it, who performed it and its scope.";

export const CUMULATIVE_RULE =
  "The app's totals: every run attributed to any iteration of this project (runs.iteration, fixed when each run was dispatched), each counted once, whatever the iteration's status; the categories, the token total, the cost statuses and the unknown allowances by the same rules as one iteration's totals (a total only where every provider's categories are mutually exclusive, a lower bound while any invocation's usage is pending or incomplete; unknown never 0). A run dispatched while no iteration was open is in no iteration and not counted. Each iteration's own totals exclude its predecessors. The token categories and total are measured consumption (what the backends reported); unknown_allowance_tokens is an estimated allowance charged conservatively in place of usage that is not known, kept apart and never added to the total.";

// The rules served beside the figures (the owner's ruling of 2026-10-29:
// "Preserve unknown usage and conservative allowances. Clearly distinguish
// estimated allowance from measured consumption.").
export const TOTALS_RULE =
  "tokens (billable_in, cached_in, out and total) are measured consumption: what the backends reported, summed over this iteration's invocations; a lower bound (total_is lower_bound) while any invocation's usage is pending or incomplete, and null, never 0, where nothing is known. unknown_allowance_tokens is an estimated allowance, not consumption: for each incomplete invocation, its effective limit less what it was observed to use, charged conservatively in place of the usage that is not known; it is kept apart and never added to the token total. preparation.tokens is the measured consumption of the brief preparation runs. cost.reported_usd is cost the provider reported; cost.estimated_usd is measured tokens priced at the price table, an estimate of cost, not an allowance.";
export const COMMITTED_RULE =
  'total_tokens = measured_tokens + estimated_allowance_tokens, the conservative figure the token limit is checked against, not consumption. measured_tokens = settled_tokens + under_way_observed_tokens: billable tokens the backends reported, a lower bound while measured_is is lower_bound. estimated_allowance_tokens = unknown_allowance_tokens + under_way_reserved_tokens: unknown-usage allowances charged for incomplete invocations, and what runs under way may still spend of their effective allowances. total_tokens is null, never a partial sum, while a charged invocation has unknown billable tokens and no allowance.';
export const REMAINING_TOKENS_RULE =
  'tokens = prototype_budget_tokens less committed.total_tokens (measured consumption plus estimated allowances), so it is what is left after conservative allowances, not the limit less consumption alone; null while what was committed is unknown (tokens_reason says why). next_run_reservation_tokens and run_limit_tokens are limits, estimated allowances a run would be given, not usage.';
export const ACCOUNTING_BASIS = {
  measured_consumption: {
    meaning: 'Tokens and cost the backend reported for an invocation, as the ledger recorded them: observed, never estimated. A lower bound while any invocation is pending or incomplete; unknown is null, never 0.',
    fields: [
      'usage.runs[].invocations[].usage',
      'usage.runs[].invocations[].cost.usd where cost.status is reported or measured_zero',
      'usage.totals.tokens',
      'usage.totals.cost.reported_usd',
      'usage.totals.preparation.tokens',
      'app_totals.tokens',
      'app_totals.cost.reported_usd',
      'remaining.committed.settled_tokens',
      'remaining.committed.under_way_observed_tokens',
      'remaining.committed.measured_tokens',
    ],
  },
  estimated_allowance: {
    meaning: 'Tokens set aside, limited or charged in place of usage that is not known: a reservation, a per-run or effective limit, or a conservative unknown-usage allowance. Never a measurement of what was used.',
    fields: [
      'usage.runs[].invocations[].unknown_allowance_tokens',
      'usage.runs[].invocations[].reserved_tokens',
      'usage.runs[].invocations[].effective_limit_tokens',
      'usage.runs[].invocations[].run_limit_tokens',
      'usage.totals.unknown_allowance_tokens',
      'app_totals.unknown_allowance_tokens',
      'remaining.committed.unknown_allowance_tokens',
      'remaining.committed.under_way_reserved_tokens',
      'remaining.committed.estimated_allowance_tokens',
      'remaining.next_run_reservation_tokens',
      'remaining.run_limit_tokens',
      'iteration.limits',
    ],
  },
  estimated_cost: {
    meaning: 'Measured tokens priced at the price table (pricing_basis names it): an estimate of what measured usage cost, neither a reported cost nor an allowance.',
    fields: [
      'usage.runs[].invocations[].cost.usd where cost.status is estimated',
      'usage.totals.cost.estimated_usd',
      'app_totals.cost.estimated_usd',
      "usage.runs[].invocations[].cost.estimated_from_requested where cost.status is unknown: priced at the requested model's row, Standard tier, the provider having reported no model or tier (configuration, not evidence); never in estimated_usd",
      'usage.totals.cost.estimated_from_requested (apart from estimated_usd)',
      'app_totals.cost.estimated_from_requested (apart from estimated_usd)',
    ],
  },
  combined: {
    meaning: 'Figures that add measured consumption and estimated allowances (or reported and estimated cost), each with the rule that names its parts: conservative, never consumption alone.',
    fields: ['remaining.committed.total_tokens (remaining.committed.rule)', 'remaining.tokens (remaining.tokens_rule)', 'remaining.usd_estimated (remaining.usd_label)', 'usage.totals.preparation.usd'],
  },
} as const;

// The app's totals over every iteration of the project (slice E4): the
// project's attributed runs' invocations, each once.
function appTotals(db: Db, project: string) {
  const runRows = db
    .prepare(`SELECT r."id", r."role" FROM "runs" r JOIN "prototype_iterations" p ON p."id" = r."iteration" WHERE p."project" = ? ORDER BY r."seq"`)
    .all(project) as { id: string; role: string }[];
  const all: InvocationView[] = [];
  for (const r of runRows) {
    const receipts = db.prepare('SELECT "id", "turn", "provider", "model_requested" FROM "invocation_receipts" WHERE "run" = ? ORDER BY rowid').all(r.id) as { id: string; turn: string | null; provider: string; model_requested: string }[];
    for (const x of receipts) all.push(invocationOf(db, project, x));
  }
  const roles: string[] = [];
  for (const r of runRows) if (!roles.includes(r.role)) roles.push(r.role);
  const completeness = { complete: 0, pending: 0, incomplete: 0, not_launched: 0 };
  for (const i of all) completeness[i.usage.state] += 1;
  const cost = costTotals(all);
  const iterations = (db.prepare('SELECT COUNT(*) AS n FROM "prototype_iterations" WHERE "project" = ?').get(project) as { n: number }).n;
  return {
    iterations,
    agent_runs: runRows.length,
    roles_used: roles,
    invocations: all.length,
    tokens: tokenTotals(all),
    completeness,
    cost: { reported_usd: cost.reported_usd, estimated_usd: cost.estimated_usd, unknown_invocations: cost.unknown_invocations, pending_invocations: cost.pending_invocations, pricing_bases: cost.pricing_bases, estimated_from_requested: cost.estimated_from_requested },
    unknown_allowance_tokens: all.reduce<number | null>((s, i) => addKnown(s, i.unknown_allowance_tokens), null),
    // C2k (ruling B): apart from usage and the allowances.
    provider_refused_invocations: cost.provider_refused_invocations,
    cumulative_rule: CUMULATIVE_RULE,
  };
}

// The iteration's Alpha now, with its environment (for the list read).
function alphaEnvironmentOf(db: Db, it: IterationRow): { id: string; name: string } | null {
  return it.deployment_request === null
    ? null
    : ((db.prepare('SELECT d."environment" AS "id", e."name" FROM "deployment_requests" d JOIN "environments" e ON e."id" = d."environment" WHERE d."id" = ?').get(it.deployment_request) as { id: string; name: string } | undefined) ?? null);
}

function alphaStateOf(db: Db, it: IterationRow, now: string = nowIso()) {
  return alphaNow(db, it, alphaEnvironmentOf(db, it), now);
}

// GET /v1/projects/:p/iterations/:i
export function readIteration(db: Db, args: { project: string; iteration: string }) {
  const it = iterationRow(db, args.project, args.iteration);
  const head = envelope(db);
  const limits = parseJson<Record<string, number>>(it.limits_json) ?? {};

  const runRows = db
    .prepare(
      `SELECT r."id", r."role", r."kind", r."work_item", w."kind" AS "work_kind", r."outcome", r."reason_class", r."started_at", r."finished_at"
       FROM "runs" r LEFT JOIN "work_items" w ON w."id" = r."work_item" WHERE r."iteration" = ? ORDER BY r."seq"`,
    )
    .all(it.id) as RunRow[];
  const all: InvocationView[] = [];
  const prep: InvocationView[] = [];
  const runs = runRows.map((r) => {
    const receipts = db.prepare('SELECT "id", "turn", "provider", "model_requested" FROM "invocation_receipts" WHERE "run" = ? ORDER BY rowid').all(r.id) as { id: string; turn: string | null; provider: string; model_requested: string }[];
    const invocations = receipts.map((x) => invocationOf(db, args.project, x));
    all.push(...invocations);
    if (r.work_kind !== null && PREPARATION_WORK_KINDS.includes(r.work_kind)) prep.push(...invocations);
    return {
      id: r.id,
      role: r.role,
      kind: r.kind,
      work_item: r.work_item,
      work_kind: r.work_kind,
      outcome: r.outcome,
      reason_class: r.reason_class,
      started_at: r.started_at,
      finished_at: r.finished_at,
      duration_ms: durationMs(r.started_at, r.finished_at),
      invocations,
    };
  });

  const roles: string[] = [];
  for (const r of runRows) if (!roles.includes(r.role)) roles.push(r.role);
  const completeness = { complete: 0, pending: 0, incomplete: 0, not_launched: 0 };
  for (const i of all) completeness[i.usage.state] += 1;
  const allowance = all.reduce<number | null>((s, i) => addKnown(s, i.unknown_allowance_tokens), null);
  const tokens = tokenTotals(all);
  const cost = costTotals(all);
  const prepRuns = runRows.filter((r) => r.work_kind !== null && PREPARATION_WORK_KINDS.includes(r.work_kind)).length;
  const prepTokens = tokenTotals(prep);
  const prepCost = costTotals(prep);

  // Remaining (R4): the limit less what the iteration committed, by the one
  // account the dispatch check uses (store/transitions/prototype.ts
  // iterationAccount): each charged invocation its billable tokens and its
  // unknown allowance in force; each invocation under way what it observed
  // plus what it still reserves (ledger.ts outstandingReservation). A
  // charged invocation whose billable tokens are unknown and carries no
  // allowance leaves the remainder unknown, never full.
  const account = iterationAccount(db, args.project, it.id);
  const spentUsd = money((account.reported_usd ?? 0) + (account.estimated_usd ?? 0));
  const now = nowIso();
  const runtimeEnd = it.alpha_at ?? it.ended_at ?? now;
  // C2k: the time held by a provider refusal is not counted (prototype.ts
  // heldSeconds).
  const runtimeSpan = it.approved_at === null ? null : between(it.approved_at, runtimeEnd, ['the brief approved', 'now']);
  // D5 (DECISIONS item 57): what the limit charges (prototype-clock.ts).
  const runtimeUsed = typeof runtimeSpan === 'number' ? (chargedAt(db, it, Date.parse(runtimeEnd)).charged_seconds ?? runtimeSpan) : runtimeSpan;
  const limit = (k: (typeof PROTOTYPE_LIMIT_KEYS)[number]) => (typeof limits[k] === 'number' ? limits[k]! : null);
  const tokensLimit = limit('prototype_budget_tokens');
  const usdLimit = limit('prototype_budget_usd_estimated');
  const runtimeLimit = limit('prototype_runtime_seconds');
  const repairsLimit = limit('prototype_repairs_per_iteration');
  const policy = projectPolicy(db, args.project);
  // What the next dispatch of a run would meet now (a one-shot's ask: its
  // run limit, no repair), only while the iteration is the project's current
  // and open one: the check itself (prototype.ts iterationVerdict).
  const current = currentIteration(db, args.project);
  const nextAsk = { reservation: policy.budget_run_billable_tokens!, repair: false, item_repairs: 0, work_item: null };
  const open = current?.id === it.id && OPEN_ITERATION_STATUSES.includes(current.status);
  const verdict = open ? iterationVerdict(db, it as Parameters<typeof iterationVerdict>[1], nextAsk, account) : null;
  // Slice E5 (S5): what a run dispatched now would be given.
  const nextAllowance = open ? effectiveAllowanceOf(db, it as Parameters<typeof effectiveAllowanceOf>[1], nextAsk.reservation, account) : null;
  const unknown = unknownAccountingText(account);
  const remaining = {
    tokens: tokensLimit === null ? null : unknown !== null ? null : tokensLimit - account.committed_tokens,
    // Slice E5 (S2): what is unknown, named.
    tokens_reason: unknown,
    // What the tokens remaining is the limit less: settled, the unknown
    // allowances apart, and what runs under way observed and still reserve.
    committed: {
      settled_tokens: account.settled_tokens,
      unknown_allowance_tokens: account.unknown_allowance_tokens,
      under_way_observed_tokens: account.under_way_observed_tokens,
      under_way_reserved_tokens: account.outstanding_reservation_tokens,
      total_tokens: account.unknown_billable_invocations > 0 ? null : account.committed_tokens,
      // The owner's ruling of 2026-10-29: the committed figure by kind.
      // Measured consumption: settled + under way observed (what the
      // backends reported), a lower bound while any invocation is not fully
      // measured. Estimated allowance: unknown allowances + under way
      // reserved, never consumption.
      measured_tokens: account.measured_tokens,
      measured_is: account.partially_measured_invocations > 0 ? 'lower_bound' : 'complete',
      estimated_allowance_tokens: account.estimated_allowance_tokens,
      rule: COMMITTED_RULE,
    },
    tokens_rule: REMAINING_TOKENS_RULE,
    // Slice E5 (S5): what a run dispatched now would be given and reserve
    // of it, its effective allowance (the lower of the per-run limit and
    // what the iteration has left); null when it would get none (or the
    // iteration is not open), next_dispatch saying why.
    next_run_reservation_tokens: nextAllowance?.effective_limit_tokens ?? null,
    next_run_limited_by: nextAllowance?.limited_by ?? null,
    run_limit_tokens: nextAsk.reservation,
    // Settled reported and estimated cost only: an invocation under way adds
    // what it costs once charged; one whose cost is unknown leaves the
    // remainder unknown. A threshold, never a billing cap.
    usd_estimated: usdLimit === null ? null : account.unknown_cost_invocations > 0 ? null : money(usdLimit - spentUsd),
    usd_reason: account.unknown_cost_invocations > 0 ? `${account.unknown_cost_invocations} invocation(s) have unknown cost` : account.under_way_invocations > 0 ? `${account.under_way_invocations} invocation(s) under way are not yet costed` : null,
    usd_label: 'an estimated-cost threshold checked at dispatch, not a billing cap',
    // Approval to Alpha, wall clock; the whole limit before the brief is
    // approved (the runtime has not started).
    runtime_seconds: runtimeLimit === null ? null : runtimeUsed === null ? runtimeLimit : typeof runtimeUsed === 'number' ? runtimeLimit - runtimeUsed : null,
    // The engine's own repair counter of the iteration's work items (D1 §4.3).
    repairs_iteration: repairsLimit === null ? null : repairsLimit - account.repairs_used,
    // Per work item: the lower of this and repair_attempts_max, the hard
    // per-item cap, applies.
    repairs_per_stage: limit('prototype_repairs_per_stage') === null ? null : Math.min(limit('prototype_repairs_per_stage')!, policy.repair_attempts_max!),
    // What the dispatch check says of the next run now: null when it is
    // admitted (or the iteration is not open); `settling` while only the
    // reservations of runs under way stand in its way.
    next_dispatch: verdict === null ? null : { kind: verdict.kind, limit: verdict.limit, reason: verdict.reason },
    ...ENFORCEMENT,
  };

  const request = it.deployment_request === null
    ? null
    : (db.prepare('SELECT d."id", d."environment", e."name" FROM "deployment_requests" d JOIN "environments" e ON e."id" = d."environment" WHERE d."id" = ?').get(it.deployment_request) as
        | { id: string; environment: string; name: string }
        | undefined);
  const alphaEnv = request ? { id: request.environment, name: request.name } : null;
  const alphaNowState = alphaNow(db, it, alphaEnv, now);
  const alphaCurrent = servedCurrent(alphaNowState.observation);
  const interval = (a: string | null, b: string | null, what: [string, string]) => {
    const s = between(a, b, what);
    return typeof s === 'number' ? s : null;
  };

  return {
    ...head,
    iteration: { ...summaryOf(it, db, alphaNowState.state), limits: { ...Object.fromEntries(PROTOTYPE_LIMIT_KEYS.map((k) => [k, limit(k)])), budget_run_billable_tokens: typeof limits.budget_run_billable_tokens === 'number' ? limits.budget_run_billable_tokens : null } },
    usage: {
      runs,
      totals: {
        agent_runs: runRows.length,
        roles_used: roles,
        invocations: all.length,
        tokens,
        completeness,
        cost: {
          reported_usd: cost.reported_usd,
          estimated_usd: cost.estimated_usd,
          unknown_invocations: cost.unknown_invocations,
          pending_invocations: cost.pending_invocations,
          pricing_bases: cost.pricing_bases,
          estimated_from_requested: cost.estimated_from_requested,
          // C2k (ruling B): neither unknown cost nor an allowance.
          provider_refused_invocations: cost.provider_refused_invocations,
        },
        unknown_allowance_tokens: allowance,
        // Counts of rows: with no preparation run (none exists before slice
        // E3) nothing was spent preparing, which is 0 by count, not an
        // unknown usage shown as zero.
        preparation: prepRuns === 0 ? { runs: 0, tokens: 0, usd: 0 } : { runs: prepRuns, tokens: prepTokens.total, usd: prepCost.unknown_invocations > 0 || prepCost.pending_invocations > 0 ? null : money((prepCost.reported_usd ?? 0) + (prepCost.estimated_usd ?? 0)) },
        setup_qualification: { note: 'charged to the qualification fixture, not to this iteration' },
        rule: TOTALS_RULE,
        estimated_from_requested_rule: REQUESTED_ESTIMATE_RULE,
      },
      // C2k (ruling B): the provider refusals, in their own line.
      provider_refusals: providerRefusalsOf(db, it, runs),
    },
    remaining,
    // Slice E4: the whole app's totals, every iteration of the project once.
    app_totals: appTotals(db, args.project),
    // The owner's ruling of 2026-10-29: which served figure is measured
    // consumption, which an estimated allowance, which an estimated cost,
    // and which a figure that adds them.
    accounting_basis: ACCOUNTING_BASIS,
    // The first plan (R1): its bundle and how it was published.
    plan: planOf(db, it),
    // Kept as before for compatibility (R5's count of approvals).
    owner_approvals: ownerApprovals(db, it),
    // S7, D7 (DECISIONS item 57): every answer and act of the owner's, with
    // who performed it, and every act the engine performed under an
    // authority the owner gave beforehand.
    owner_answers: ownerAnswers(db, it),
    // D8: what authorized the iteration's preparation: the allowance (its
    // snapshot: policy revision, provider, model, run token limit, estimated
    // cost) or the owner's decision; null when not yet authorized.
    preparation: preparationAuthorityOf(db, it.id),
    owner_acts: ownerActs(db, it),
    delegated_actions: delegatedActionsOf(db, it.project, it.id),
    delegation_rule: DELEGATION_RULE,
    time: {
      preparation_seconds: preparationSeconds(db, it),
      approval_to_alpha_seconds: interval(it.approved_at, it.alpha_at, ['the brief approved', 'Alpha reached']),
      elapsed_seconds: interval(it.created_at, it.ended_at ?? now, ['the iteration created', 'now']),
      runtime_limit_seconds: runtimeLimit,
      // C2k: the time a provider refusal held the iteration since its brief
      // was approved, which the runtime limit does not count.
      provider_hold_seconds: it.approved_at === null ? 0 : heldSeconds(it, Date.parse(runtimeEnd)),
      // D5 (DECISIONS item 57; M639): wall time, the excluded intervals with
      // their reasons, the time charged to the limit, and its basis.
      clock: clockOf(db, it, runtimeLimit),
    },
    // Slice E4 (demonstration 9): the iteration's brief, whole, as prepared
    // (and approved, when approved_at is set); null before one is prepared.
    // S7: a brief prepared before DECISIONS item 57 is served with the fields
    // it lacks as null, named in brief_absent (basis not_in_brief_version).
    brief: servedBrief(parseJson<Record<string, unknown>>(it.brief_json)).brief,
    brief_absent: servedBrief(parseJson<Record<string, unknown>>(it.brief_json)).absent,
    // What the receipt keeps of the prototype's limits, and what it never
    // claims: Alpha ready means the automated checks passed and the
    // deployment was verified by them; no person's acceptance of the
    // prototype (its use, its look) is recorded by the engine.
    limitations: {
      brief: briefList(it.brief_json, 'limitations'),
      left_out: briefList(it.brief_json, 'left_out'),
      mocked: briefList(it.brief_json, 'mocked'),
      human_acceptance: 'not_recorded',
      statement:
        'Surety records no human acceptance of this prototype. Alpha ready means its automated checks passed and its deployment was verified by them; whether the prototype is acceptable to use or to look at is the owner\'s judgement, not recorded here.',
    },
    outcome: {
      status: it.status,
      reason: it.outcome_reason,
      // Current guidance (the owner's ruling of 2026-10-29).
      next_step: servedNextStep(it.next_step, alphaNowState.state),
      // The outcome as stored, beside it: history, never rewritten.
      recorded: { status: it.status, reason: it.outcome_reason, next_step: it.next_step, recorded_at: outcomeRecordedAt(db, it) },
      note: OUTCOME_NOTE,
    },
    // What Stop and Discard would do now (slice E2; R4, R8): the console
    // shows these consequences, the confirmation's preview binds them.
    controls: iterationControls(db, it.id),
    alpha: {
      candidate: it.candidate,
      deployment_request: it.deployment_request,
      environment: alphaEnv,
      deployed_at: it.alpha_at,
      // Row M654 (DECISIONS item 73): can this preview be opened now, the
      // environment read's own verdict; null with no environment.
      preview: alphaNowState.preview,
      current: alphaCurrent,
      // The owner's ruling of 2026-10-29: availability now apart from the
      // history above, with why it is not available when it is not.
      current_state: alphaNowState.state,
      current_reason: alphaNowState.reason,
      history_note: ALPHA_HISTORY_NOTE,
      // WO1 Q1 (DECISIONS item 57): the latest restore of this iteration's
      // Alpha, as requested and as it ended; null when never restored. A
      // restore is no later iteration's Alpha.
      restored: restoreOfIteration(db, it.id),
    },
  };
}

// One list of the brief's (null when no brief, or the field is not a list).
function briefList(text: string | null, key: string): string[] | null {
  const b = parseJson<Record<string, unknown>>(text);
  const v = b?.[key];
  return Array.isArray(v) && v.every((x) => typeof x === 'string') ? (v as string[]) : null;
}

// The iteration's first plan: its bundle, its phase plan, and who
// published it (`policy_authorized` by the prototype policy, or the owner's
// approval), as recorded.
function planOf(db: Db, it: IterationRow) {
  if (it.plan_bundle === null) return null;
  const b = db.prepare('SELECT "status", "approvals" FROM "plan_bundles" WHERE "id" = ?').get(it.plan_bundle) as { status: string; approvals: string } | undefined;
  const p = it.phase_plan === null ? undefined : (db.prepare('SELECT "routing", "approved_by" FROM "phase_plans" WHERE "id" = ?').get(it.phase_plan) as { routing: string | null; approved_by: string | null } | undefined);
  return { bundle: it.plan_bundle, bundle_status: b?.status ?? null, approvals: parseJson<Record<string, unknown>>(b?.approvals ?? null), phase_plan: it.phase_plan, routing: p?.routing ?? null, approved_by: p?.approved_by ?? null };
}

function restoreOfIteration(db: Db, iteration: string) {
  const r = db
    .prepare(`SELECT d."id", d."created_at", d."outcome", d."restore", e."name" FROM "deployment_requests" d JOIN "environments" e ON e."id" = d."environment" WHERE json_extract(d."restore", '$.iteration_id') = ? ORDER BY d.rowid DESC LIMIT 1`)
    .get(iteration) as { id: string; created_at: string; outcome: string; restore: string; name: string } | undefined;
  if (!r) return null;
  const done = db.prepare(`SELECT o."finalized_at" FROM "operations" o JOIN "deployment_requests" d ON d."authorization" = o."authorization" WHERE d."id" = ? ORDER BY o.rowid DESC LIMIT 1`).get(r.id) as { finalized_at: string | null } | undefined;
  return { request: r.id, environment: r.name, requested_at: r.created_at, outcome: r.outcome, restored_at: r.outcome === 'deployed' ? (done?.finalized_at ?? null) : null, ...parseJson<Record<string, unknown>>(r.restore) };
}

// GET /v1/projects/:p/iterations/:i/receipt.json: the iteration read with
// the receipt's own identity. It holds no credential: no key, reference,
// grant or budget snapshot is read into it (and the route redacts every
// secret the engine holds before it is sent).
export function iterationReceipt(db: Db, args: { project: string; iteration: string }) {
  const read = readIteration(db, args);
  return { receipt_version: 1, generated_at: read.served_at, project: args.project, iteration_id: args.iteration, ...read };
}

// The receipt route's answer (on the main thread, where the engine holds its
// secrets): every secret the engine holds redacted, whatever the receipt
// read (which reads none) would carry, and sent as a download.
export function receiptResponse(receipt: unknown, iteration: string): { status: number; body: unknown; headers: Record<string, string> } {
  const safe = iteration.replace(/[^A-Za-z0-9_-]/g, '_');
  return { status: 200, body: redactValue(receipt), headers: { 'content-disposition': `attachment; filename="surety-receipt-${safe}.json"` } };
}
