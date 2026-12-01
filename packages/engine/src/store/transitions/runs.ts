// Runs, from dispatch to end (D1 §§2.6, 2.7, 3.2, 4.1, 4.5, 8.1 step 9, 8.3,
// 13.1, 15.1, 16; build spec §6 corrections 1, 2, 10, 12, 13). Each function
// here is one transition, run inside one store transaction by the caller.
// None of them waits on a process, git or a stream: the main thread does
// that between transitions and hands each result to the next one.

import { notePeakDomains } from '../../plan/pace.js';
import { IN_FLIGHT, type PendingPrerequisite, pendingPrerequisites, replanTarget } from '../../plan/bundle.js';
import { PREREQUISITES_PENDING } from '../../plan/check.js';
import { correctionApplied, correctionFailed, correctionRequestOf, requestFailed } from '../../spec/change.js';
import type { EgressEvidence } from '../../invoke/proxy/egress.js';
import { seamLeaseRead } from '../../testing/seam.js';
import { canonical, illegal, nextSeq, notFound, parseJson, sha256 } from './common.js';
import { assertEdge } from './lifecycle.js';
import { type DecisionRow, invalidateDecision } from './decisions.js';
import { raiseQuestion } from './queue.js';
import { contentHash, getCandidate } from './evidence.js';
import { deploymentEvidenceOf, gapCriteriaOwedByPlan, gapSupersededReason } from './alpha-gap.js';
import { attemptProfileMax, effectiveProfileMax, engineSettings, projectPolicy } from './settings.js';
import { requestedModelOf } from './requested-model.js';
import { settleOpenTurns } from '../../sessions/session.js';
import type { Tx } from './tx.js';
import { journalBlocks } from './journal.js';
import { chargeInvocation, exhaustedLimits, providerRefusalOf } from './ledger.js';
import { type Baseline, blockingObservation, integrationRef, projectRepoRow, rebaselineRunCheckout, registryRow } from './repo.js';
import { type AttemptRow, type Resolution, getAttempt, resolveBackend, revokeDrifted } from './trust.js';
import { closeLaunch } from './boundary.js';
import { envelopeHold } from './envelope.js';
import { boundaryFalls } from '../../scheduler/autonomy.js';
import { TEMPLATES, type TemplatePurpose, credentialRef, keyVariables, purposeOfTemplateVersion, templateOf } from '../../invoke/adapters/templates.js';
import { RUN_OWNING, type WorkStatus } from './work-table.js';
import { type Milestone, type WorkRow, getWorkItem, transitionWork } from './work.js';
import { checkOutputsFor, reconcileRepairs, recordObjections, repairUnderway } from './repair.js';
import { designUnmet } from '../../design/readiness.js';
import { type EffectiveAllowance, PROTOTYPE_LIMIT, askOfItem, dispatchAllowance, enforceIterationLimit, holdForProviderRefusal, iterationForDispatch, prototypeBlocker } from './prototype.js';
import { PREPARATION_WORK, preparationEnded, preparationModelMismatch } from '../../prototype/brief.js';

export type RunState = 'created' | 'claimed' | 'executing' | 'validating' | 'proposal_captured' | 'finalizing' | 'ended';
export type Outcome = 'completed' | 'failed' | 'refused' | 'timed_out' | 'stopped' | 'abandoned' | 'recovered';
export type ReasonClass =
  | 'none'
  | 'invalid_result'
  | 'infra_error'
  | 'preflight_refused'
  | 'deadline'
  | 'human_stop'
  | 'human_abandon'
  | 'recovered'
  | 'diff_violation'
  | 'ref_violation'
  | 'integration_conflict'
  | 'budget';
export type DomainStatus = 'allocated' | 'launched' | 'terminated' | 'quarantined';
export type InvocationStatus = 'dispatch_started' | 'refused' | 'launched' | 'ended' | 'unknown';

export interface RunRow {
  id: string;
  created_at: string;
  project: string;
  seq: number;
  // null for a session run (D6 §2.1; migration 0023).
  work_item: string | null;
  role: string;
  kind: string;
  state: RunState;
  outcome: Outcome | null;
  reason_class: ReasonClass | null;
  backend: string;
  model_requested: string;
  grant: string | null;
  workspace: string | null;
  base_revision: string;
  deadline_at: string;
  parent_run: string | null;
  quarantined: number;
  reason_text: string | null;
  reason_detail: string | null;
  chain: number;
  transcript: string | null;
  result: string | null;
}

export interface LeaseRow {
  id: string;
  resource_kind: string;
  resource_id: string;
  generation: number;
  renewed_at: string;
  expires_at: string;
  released_at: string | null;
  closing: number;
}

const FOREVER = '9999-12-31T23:59:59.999Z';

const addSeconds = (iso: string, seconds: number) => new Date(Date.parse(iso) + seconds * 1000).toISOString();

export function getRun(tx: Tx, id: string): RunRow | undefined {
  return tx.db.prepare('SELECT * FROM "runs" WHERE "id" = ?').get(id) as RunRow | undefined;
}

function mustRun(tx: Tx, id: string): RunRow {
  const run = getRun(tx, id);
  if (!run) throw notFound('run', id);
  return run;
}

// The unreleased execution lease of a run, if any.
function runLease(tx: Tx, run: string): LeaseRow | undefined {
  return tx.db
    .prepare(`SELECT * FROM "leases" WHERE "resource_kind" = 'run' AND "resource_id" = ? AND "released_at" IS NULL`)
    .get(run) as LeaseRow | undefined;
}

// A lease past its expiry is expired, and expiry is final: it is never
// renewed again and no callback presenting it is accepted (D1 §8.3; E26
// item 1). Timestamps share one format, so they compare as strings.
const expired = (lease: LeaseRow, at: string): boolean => lease.expires_at <= at;

// Execution authority for a run at `at`: the run lease, unreleased, not
// closing, of this generation, and not expired (D1 §8.3).
function liveLease(tx: Tx, run: string, generation: number): LeaseRow | null {
  const lease = runLease(tx, run);
  if (!lease || lease.closing === 1 || lease.generation !== generation || expired(lease, tx.at)) return null;
  return lease;
}

const runSubject = (run: RunRow) => ({ project: run.project, run: run.id, work_item: run.work_item });

function setRunState(tx: Tx, run: RunRow, to: RunState, extra: Record<string, unknown> = {}): void {
  assertEdge('RunState', run.state, to, { run: run.id });
  const sets = Object.keys(extra).map((k) => `"${k}" = ?`);
  tx.db.prepare(`UPDATE "runs" SET ${['"state" = ?', ...sets].join(', ')} WHERE "id" = ?`).run(to, ...Object.values(extra), run.id);
}

function statuses(tx: Tx, invocation: string): InvocationStatus[] {
  return (tx.db.prepare('SELECT "status" FROM "invocation_status_observations" WHERE "invocation" = ? ORDER BY "seq"').all(invocation) as { status: InvocationStatus }[]).map(
    (r) => r.status,
  );
}

function observe(tx: Tx, run: RunRow, invocation: string, status: InvocationStatus, exit: { exit_class: string | null; exit_evidence: string | null } | null = null): void {
  observeInvocation(tx, invocation, status, exit, run);
}

// One status observation of an invocation, of its receipt's account (migration
// 0039): a project invocation's carries its project and names its run; the
// workspace assistant's carries neither.
export function observeInvocation(
  tx: Tx,
  invocation: string,
  status: InvocationStatus,
  exit: { exit_class: string | null; exit_evidence: string | null } | null = null,
  run: Pick<RunRow, 'project' | 'id'> | null = null,
): void {
  const receipt = tx.db.prepare('SELECT "account", "project", "run" FROM "invocation_receipts" WHERE "id" = ?').get(invocation) as { account: string; project: string | null; run: string | null } | undefined;
  const assistant = receipt?.account === 'workspace_assistant';
  const project = assistant ? null : (run?.project ?? receipt?.project ?? null);
  const runId = assistant ? null : (run?.id ?? receipt?.run ?? null);
  const { n } = tx.db.prepare('SELECT COALESCE(MAX("seq"), 0) + 1 AS n FROM "invocation_status_observations" WHERE "invocation" = ?').get(invocation) as { n: number };
  tx.db
    .prepare(
      'INSERT INTO "invocation_status_observations" ("id", "created_at", "project", "invocation", "seq", "status", "at", "exit_class", "exit_evidence", "incarnation", "account") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    )
    .run(tx.newId('iso_'), tx.at, project, invocation, n, status, tx.at, exit?.exit_class ?? null, exit?.exit_evidence ?? null, engineSettings().incarnation ?? null, assistant ? 'workspace_assistant' : 'project');
  tx.emit(
    'invocation.status',
    assistant ? { account: 'workspace_assistant', invocation } : { project, run: runId, invocation },
    { status, seq: n, ...(exit?.exit_class ? { exit_class: exit.exit_class } : {}) },
  );
}

const TERMINAL_OBSERVATIONS: InvocationStatus[] = ['ended', 'unknown', 'refused'];

// ---- dispatch ---------------------------------------------------------------

// The role that performs each dispatched kind (F §4.1; E24 item 5).
export const ROLE_OF: Record<string, string> = {
  stage_build: 'builder',
  fix: 'builder',
  verification: 'verifier',
  check_correction: 'verifier',
  // D6 K7: the phase's check authoring is the Verifier's.
  check_authoring: 'verifier',
  // D6 §5.8: the phase's verification is the Verifier's; D6 §4.3 (K8): the
  // proposed specification change is the Spec Writer's one-shot.
  phase_verification: 'verifier',
  spec_change: 'spec_writer',
  // Rapid prototype, slice E3 (R5): the brief's preparation is the Spec
  // Writer's one-shot.
  brief_preparation: 'spec_writer',
  review: 'reviewer',
  replan: 'architect',
  assessment: 'architect',
};

export interface ClaimArgs {
  project: string;
  workItem: string;
  incarnation: string;
  // The scripted backend's version where this engine has it (harness mode
  // with a scripted directory), else null.
  scripted: string | null;
  // The provider-side cap held with each secret reference that has one
  // (D2 §4.2, Q2; SEAM.md §120).
  providerCaps?: Record<string, number>;
  // The incarnation's scope, when the run's domain is a cgroup of the real
  // boundary (D2 §§3.1, 3.2): the domain is allocated with its path under it.
  scope?: string | null;
  // A qualification attempt's own dispatch of one of its canaries (D2 §7.2,
  // K10): the only way a canary's item is run.
  attempt?: string | null;
  // The main thread's check of the entry this claim would dispatch to, made
  // just before it (D2 §§1.2, 7.3): the binary's SHA-256 and its help hash
  // as found (null where they could not be read). A mismatch is a refusal
  // before launch, decided here, before any domain is admitted (D2 §3.7).
  preflight?: { entry: string; found_sha256: string | null; found_help: string | null } | null;
}

export interface Claim {
  run: string;
  project: string;
  // null for a session turn (D6 §2.1: a session run has no work item); the
  // turn is named under `session`.
  work_item: string | null;
  work_kind: string;
  role: string;
  invocation: string;
  domain: string;
  generation: number;
  deadline_at: string;
  base_revision: string;
  // When the run lease was taken, on the engine clock.
  lease_renewed_at: string;
  // The domain's cgroup under the incarnation's scope; null on the scripted
  // boundary.
  cgroup_path: string | null;
  // The sandbox profile (D2 §§2.8, 3.8).
  profile: string;
  // The memory maximum the domain was admitted at (D6 K2, B09): what its
  // cgroup's memory.max is written as.
  memory_max?: number | null;
  // The backend the run is dispatched to (D2 §4.1): the trust entry that
  // authorizes it, if any; or why it is refused before any domain or
  // process (`backend_refused`, `isolation_unqualified`,
  // `budget_boundary_unenforceable`).
  backend: string;
  trust_entry: string | null;
  // What the choke point launches for a real backend: the entry's binary.
  // `purpose`: the template's (a project role's, or the workspace
  // assistant's: an assistant qualification attempt's canaries, the
  // assistant design §3); a role's when absent.
  entry: { backend: string; auth_mode: string; binary_path: string; binary_sha256: string; help_sha256: string; model: string; key_ref: string; egress_hosts: string[]; purpose?: TemplatePurpose } | null;
  // A canary run: the attempt whose authority dispatched it and its kind.
  attempt: { id: string; kind: string } | null;
  // A refusal in its form (code, reason, what_to_do, subject), recorded
  // with the run's end (SEAM.md §116).
  refusal: { code: string; reason: string; what_to_do: string; subject: Record<string, unknown> } | null;
  // A stage_build's or a fix's run: every repair check failed at its item's
  // current candidate when it is dispatched, with the deciding result and
  // its output record (D3 §2.10; D2 §1.3; SEAM.md §229). Absent for other kinds.
  check_outputs?: { key: string; check: string; check_result: string; output: string | null }[];
  // A session turn (sessions/session.ts): its number, role and the idle
  // generation it was admitted at.
  session?: { turn: number; role: string; idle_generation: number };
}

// Why an item may not be dispatched now (D1 §8.1 step 8), or null if it may.
// `check`: false for a projection, which reads the budget without being a
// budget check (D1 §6.6 governs the check, not the read).
// The dispatch blocker of a replan held for its prerequisite results (M543):
// a dependency hold (scheduler/holds.ts), its interval naming the results.
export { PREREQUISITES_PENDING };

// A replan's prerequisite results still to come (plan/bundle.ts
// pendingPrerequisites), for the phase the item plans; null for any other
// item or when nothing is pending.
// A run of the item that ended held on its prerequisite results (the
// run-end fallback, below) holds the item until every execution it named
// has left the in-flight set, whatever the approved roadmap reads: the
// commit it ran on may have named a dependency the roadmap does not, and
// dispatching again at once would pay for a run that ends held again (the
// review's finding 1).
export function replanPendingPrerequisites(db: Tx['db'], item: Pick<WorkRow, 'id' | 'project' | 'kind'>): PendingPrerequisite[] | null {
  if (item.kind !== 'replan') return null;
  const target = replanTarget(db, item);
  const pending = [...((target === null ? null : pendingPrerequisites(db, item.project, target.depends_on)) ?? [])];
  const last = db.prepare(`SELECT "reason_detail" FROM "runs" WHERE "work_item" = ? AND "state" = 'ended' ORDER BY "seq" DESC LIMIT 1`).get(item.id) as { reason_detail: string | null } | undefined;
  let held: { hold?: string; pending?: PendingPrerequisite[] } = {};
  try {
    held = last?.reason_detail ? (JSON.parse(last.reason_detail) as typeof held) : {};
  } catch {
    held = {};
  }
  if (held.hold === 'prerequisite_results' && Array.isArray(held.pending)) {
    for (const p of held.pending) {
      if (pending.some((x) => x.execution === p.execution)) continue;
      const x = db.prepare('SELECT "status" FROM "check_executions" WHERE "id" = ?').get(p.execution) as { status: string } | undefined;
      if (x && IN_FLIGHT.includes(x.status)) pending.push({ ...p, status: x.status });
    }
  }
  return pending.length > 0 ? pending : null;
}

// The plan under way a deployment-gap authoring naming criteria waits on
// (M641; DECISIONS item 57, D6: "When a replan parks, surface the
// dependency immediately and keep the obsolete task out of dispatch.
// Elapsed time alone must never release it."): a replan of the project not
// ended (parked included: `status` as it is, `decision` its blocker
// question when one is open), else a bundle of a phase awaiting its
// approval (`decision` the open approval). null when neither is. No
// deadline or hold bound releases it; only the plan's outcome does.
export interface PlanHold {
  replan: string | null;
  bundle: string | null;
  status: string;
  decision: string | null;
}
export function planUnderWay(db: Tx['db'], project: string): PlanHold | null {
  const replan = db.prepare(`SELECT "id", "status", "blocker" FROM "work_items" WHERE "project" = ? AND "kind" = 'replan' AND "status" NOT IN ('complete', 'cancelled') ORDER BY "seq" LIMIT 1`).get(project) as
    | { id: string; status: string; blocker: string | null }
    | undefined;
  if (replan) {
    let decision: string | null = null;
    try {
      const d = (JSON.parse(replan.blocker ?? 'null') as { decision?: unknown } | null)?.decision;
      decision = typeof d === 'string' ? d : null;
    } catch {
      decision = null;
    }
    const open = db.prepare(`SELECT "id" FROM "decisions" WHERE "project" = ? AND "subject_type" = 'work_item' AND "subject_id" = ? AND "status" = 'open' ORDER BY "seq" LIMIT 1`).get(project, replan.id) as { id: string } | undefined;
    if (decision !== null && db.prepare(`SELECT 1 FROM "decisions" WHERE "id" = ? AND "status" = 'open'`).get(decision) === undefined) decision = null;
    return { replan: replan.id, bundle: null, status: replan.status, decision: decision ?? open?.id ?? null };
  }
  const bundle = db
    .prepare(
      `SELECT b."id", (SELECT d."id" FROM "decisions" d WHERE d."scope" = b."id" AND d."kind" IN ('architecture_approval', 'plan_approval') AND d."status" = 'open' ORDER BY d."seq" LIMIT 1) AS "decision"
       FROM "plan_bundles" b WHERE b."project" = ? AND b."status" = 'proposed' AND b."phase_number" IS NOT NULL
         AND EXISTS (SELECT 1 FROM "decisions" d WHERE d."scope" = b."id" AND d."kind" IN ('architecture_approval', 'plan_approval') AND d."status" = 'open') ORDER BY b.rowid LIMIT 1`,
    )
    .get(project) as { id: string; decision: string | null } | undefined;
  return bundle ? { replan: null, bundle: bundle.id, status: 'awaiting_approval', decision: bundle.decision } : null;
}

// What holds a work item behind a plan under way, served at once (D6;
// M643 (d)): a deployment-gap authoring naming criteria no published plan
// owes yet, while a plan is under way; null for any other item.
export function heldByPlan(db: Tx['db'], item: WorkRow & { trigger_evidence?: string | null }): PlanHold | null {
  if (item.kind !== 'check_authoring' || item.trigger_source !== 'authoring_gap') return null;
  if (item.status === 'complete' || item.status === 'cancelled') return null;
  let ev: ReturnType<typeof deploymentEvidenceOf> = null;
  try {
    ev = deploymentEvidenceOf(item.trigger_evidence ?? null);
  } catch {
    ev = null;
  }
  if (ev === null || !Array.isArray(ev.missing.criteria) || ev.missing.criteria.length === 0) return null;
  if (db.prepare('SELECT 1 FROM "runs" WHERE "work_item" = ? LIMIT 1').get(item.id)) return null;
  const owed = gapCriteriaOwedByPlan(db, { project: item.project, kind: item.kind, trigger_source: item.trigger_source, trigger_evidence: item.trigger_evidence ?? null });
  if (owed !== null && owed.moved.length > 0) return null;
  return planUnderWay(db, item.project);
}

// `ignorePause`: what would hold the item were the project not paused
// (NOW's `resume`, store/projections.ts); the pause itself is not read.
export function dispatchBlocker(db: Tx['db'], item: WorkRow, opts: { check?: boolean; canary?: boolean; ignorePause?: boolean } = {}): string | null {
  // A canary's item is run only by its attempt's own dispatch (K10).
  if ((item as WorkRow & { qualification_attempt?: string | null }).qualification_attempt && !opts.canary) return 'qualification canary';
  const project = db.prepare('SELECT "paused", "registration_state" FROM "projects" WHERE "id" = ?').get(item.project) as { paused: number; registration_state: string } | undefined;
  if (!project) return 'project missing';
  if (project.paused === 1 && opts.ignorePause !== true) return 'project paused';
  if (project.registration_state !== 'registered') return 'project not registered';
  // Nothing of a project is dispatched while its integration branch or its
  // repository has an unreconciled observation (SEAM.md §32), or its journal
  // holds an ambiguous operation (SEAM.md §45).
  if (blockingObservation(db, item.project)) return 'out-of-band change';
  if (journalBlocks(db, item.project)) return 'journal blocked';
  if (item.status !== 'eligible') return `status ${item.status}`;
  if (item.dispatch_hold === 1) return 'dispatch hold';
  if (!ROLE_OF[item.kind]) return `kind ${item.kind} is not dispatched`;
  // A spec_change is dispatched only for an owner's change request (D6
  // §4.2); one a finding's `change_spec` raised is not built in this slice
  // and is never dispatched (the 31b review's S5).
  if (item.kind === 'spec_change') {
    let request: unknown;
    try {
      request = (JSON.parse(item.subject) as { request?: unknown }).request;
    } catch {
      request = undefined;
    }
    if (typeof request !== 'string' || !db.prepare('SELECT 1 FROM "spec_change_requests" WHERE "id" = ? AND "project" = ?').get(request, item.project)) {
      return 'a spec_change names no change request (a finding\'s spec change is not dispatched)';
    }
    // One proposal at a time per project (D6 §4.2; D6-C01): while another
    // request is dispatched, or its proposal awaits the owner's decision,
    // this one waits eligible, so every impact is computed against one
    // current version and no second proposal is approved meanwhile.
    const pending = db
      .prepare(
        `SELECT r."seq" FROM "spec_change_requests" r LEFT JOIN "work_items" w ON w."id" = r."work_item"
         WHERE r."project" = ? AND r."id" <> ? AND (r."status" = 'proposed' OR (r."status" = 'requested' AND w."status" IN ('claimed', 'executing', 'awaiting_decision')))
         ORDER BY r."seq" LIMIT 1`,
      )
      .get(item.project, request) as { seq: number } | undefined;
    if (pending) return `spec_change_pending: specification change ${pending.seq} is dispatched or awaits its decision`;
    // A project's specification change and its protected writers exclude
    // each other (the driver's ruling on Q2, slice 37; ruling 1's family): no
    // proposal of a change is made, so no owner's question raised, while a
    // protected writer runs or a protected proposal is in the engine's or
    // the Reviewer's hands (captured and not yet classified, a tightening
    // classified for the Reviewer, or approved and not yet applied). Only a
    // proposal awaiting the owner's answer (awaiting_human) is exempt, the
    // owner's to order (the driver's rulings, slice 37). Held, not failed.
    const writing = (db.prepare(`SELECT COUNT(*) AS n FROM "runs" r JOIN "work_items" w ON w."id" = r."work_item" WHERE r."project" = ? AND r."state" <> 'ended' AND w."kind" IN ('check_correction', 'check_authoring')`).get(item.project) as { n: number }).n;
    if (writing > 0) return 'depends on a protected-path writer running';
    const unapplied = (
      db
        .prepare(
          `SELECT COUNT(*) AS n FROM "protected_proposals" p WHERE p."project" = ? AND (p."status" IN ('captured', 'approved')
             OR (p."status" = 'classified' AND EXISTS (SELECT 1 FROM "work_items" w WHERE w."project" = p."project" AND w."kind" = 'review' AND w."trigger_source" = 'protected_proposal' AND w."trigger_id" = p."id" AND w."status" NOT IN ('complete', 'cancelled'))))`,
        )
        .get(item.project) as { n: number }
    ).n;
    if (unapplied > 0) return 'depends on a protected proposal not yet applied or rejected';
  }
  // A phase verification of a superseded candidate is never run (M545;
  // INK-2): the phase step retires it (plan/phase.ts
  // retireSupersededVerifications); until then it is not dispatched.
  if (item.kind === 'phase_verification') {
    let candidate: unknown;
    try {
      candidate = (JSON.parse(item.subject) as { candidate?: unknown }).candidate;
    } catch {
      candidate = undefined;
    }
    const c = typeof candidate === 'string' ? (db.prepare('SELECT "superseded_by" FROM "candidates" WHERE "id" = ?').get(candidate) as { superseded_by: string | null } | undefined) : undefined;
    if (c && c.superseded_by !== null) return `candidate ${String(candidate)} was superseded by candidate ${c.superseded_by}`;
  }
  // A deployment-gap authoring naming criteria (DECISIONS item 57; M641):
  // while a plan of the project is under way (a replan not ended, parked
  // included, or a bundle awaiting its approval) those criteria may become
  // the plan's own, and it waits; once a published plan owes some of them it
  // is never run, and the phase step retires it (plan/phase.ts
  // retireObsoleteGapAuthorings; a publication the tick makes after its
  // phase step is covered here).
  if (item.kind === 'check_authoring' && item.trigger_source === 'authoring_gap') {
    const evidence = (item as WorkRow & { trigger_evidence?: string | null }).trigger_evidence ?? null;
    let ev: ReturnType<typeof deploymentEvidenceOf> = null;
    try {
      ev = deploymentEvidenceOf(evidence);
    } catch {
      // Unreadable evidence names no criterion this hold could read.
      ev = null;
    }
    if (ev !== null && Array.isArray(ev.missing.criteria) && ev.missing.criteria.length > 0) {
      const owed = gapCriteriaOwedByPlan(db, { project: item.project, kind: item.kind, trigger_source: item.trigger_source, trigger_evidence: evidence });
      if (owed !== null && owed.moved.length > 0) return gapSupersededReason(owed);
      const hold = planUnderWay(db, item.project);
      if (hold !== null) {
        return `depends on the plan under way: ${hold.replan !== null ? `replan ${hold.replan} is ${hold.status}` : `bundle ${hold.bundle!} awaits its approval`}; ${ev.missing.criteria.join(', ')} may be its own`;
      }
    }
  }
  const live = (sql: string, ...p: unknown[]) => (db.prepare(sql).get(...p) as { n: number }).n;
  // D6 §2.7 (D6-S08): one session per project, and no one-shot beside it.
  // D7 §3.1, G12: a Designer session admits one-shot runs beside it.
  if (live(`SELECT COUNT(*) AS n FROM "runs" WHERE "project" = ? AND "kind" = 'session' AND "state" <> 'ended' AND "role" <> 'designer'`, item.project) > 0) return 'session_busy';
  // D6 K2 (E139 item 4; B09): no run count caps admission at either scope.
  // What stays: one run per work item; integration serial under its lease
  // (runs/accept.ts); the session's exclusivity above; and, so that D3's
  // protected process keeps the order one run per project gave it (the
  // driver's ruling 1, slice 37), at most one protected-path writer
  // (`check_correction`, `check_authoring`) run of a project at a time and
  // none while a review of a protected proposal is eligible or running.
  if (live(`SELECT COUNT(*) AS n FROM "runs" WHERE "work_item" = ? AND "state" <> 'ended'`, item.id) > 0) return 'work item has a run';
  // A quarantined run's project is one the engine cannot act on (D1 §§4.5
  // step 3, 12.3): nothing is dispatched onto it while a writer of that run
  // may survive. The project run count K2 removes had kept this; K2 does not
  // lift it.
  if (live(`SELECT COUNT(*) AS n FROM "runs" WHERE "project" = ? AND "quarantined" = 1 AND "state" <> 'ended'`, item.project) > 0) return 'project has a quarantined run';
  // And while a quarantine is pending (the driver's ruling on M115, slice
  // 37): a run of the project ending whose domains' termination is not yet
  // established (allocated, launched or quarantined) may still have a
  // writer; whether it becomes a quarantine is not known yet.
  if (
    live(
      `SELECT COUNT(*) AS n FROM "runs" r WHERE r."project" = ? AND r."state" = 'finalizing'
         AND EXISTS (SELECT 1 FROM "execution_domains" d WHERE d."run" = r."id" AND d."status" <> 'terminated')`,
      item.project,
    ) > 0
  )
    return 'project has a run whose termination is not established';
  // At most one replan run of a project at a time (the driver's ruling,
  // slice 37, extending ruling 1): every replan writes the phase plan's
  // files, so two at once would make the second's integration conflict
  // with the first's (M430). The next is dispatched once the one under way
  // has ended.
  if (item.kind === 'replan') {
    const replanning = live(
      `SELECT COUNT(*) AS n FROM "runs" r JOIN "work_items" w ON w."id" = r."work_item"
       WHERE r."project" = ? AND r."state" <> 'ended' AND w."kind" = 'replan'`,
      item.project,
    );
    if (replanning > 0) return 'depends on a replan running';
    // A specification change's replan (the driver's ruling (a) on M434,
    // slice 37): held, not failed, while the same request's check
    // correction is unfinished, and until the phase checks its new protected
    // version re-queued have results. Run beside them (D6 K2), its plan check
    // would read the completed phase's evidence as unknown on the newest
    // candidate and refuse the plan; unknown still never counts as held. A
    // correction parked for the owner (M433 S3: it resolved part of what it
    // was given) is not under way: the replan goes on, and its plan check
    // reads the evidence as it is (M430's M4).
    let request: unknown;
    try {
      request = (JSON.parse(item.subject) as { request?: unknown }).request;
    } catch {
      request = undefined;
    }
    if (typeof request === 'string') {
      const correcting = live(
        `SELECT COUNT(*) AS n FROM "work_items" WHERE "project" = ? AND "kind" = 'check_correction' AND json_extract("subject", '$.request') = ? AND "status" NOT IN ('complete', 'cancelled', 'parked')`,
        item.project,
        request,
      );
      if (correcting > 0) return `depends on the check correction of specification change request ${request}`;
      const requeued = live(
        `SELECT COUNT(*) AS n FROM "check_executions" x
           JOIN "protected_proposals" p ON p."id" = json_extract(x."trigger", '$.id')
           JOIN "runs" r ON r."id" = p."run" JOIN "work_items" w ON w."id" = r."work_item"
         WHERE x."project" = ? AND json_extract(x."trigger", '$.source') = 'protected_application'
           AND w."kind" = 'check_correction' AND json_extract(w."subject", '$.request') = ?
           AND x."status" IN ('queued', 'materializing', 'running', 'quarantined', 'collecting')`,
        item.project,
        request,
      );
      if (requeued > 0) return `depends on the checks the correction of specification change request ${request} re-queued`;
    }
    // Held, not refused, while the results the plan check's dependency
    // clause would read are still to come (M543; M444F-1): run now, the
    // check would read them `unknown` and spend the replan's repair on a
    // result not yet observed. A lack no execution in flight will settle is
    // not held: the plan check refuses it as built.
    const pending = replanPendingPrerequisites(db, item);
    if (pending !== null) return `${PREREQUISITES_PENDING}: ${pending.map((x) => `${x.key} (${x.status}) on ${x.candidate}`).join(', ')}`;
  }
  if (PROTECTED_WRITERS.includes(item.kind)) {
    const writer = live(
      `SELECT COUNT(*) AS n FROM "runs" r JOIN "work_items" w ON w."id" = r."work_item"
       WHERE r."project" = ? AND r."state" <> 'ended' AND w."kind" IN ('check_correction', 'check_authoring')`,
      item.project,
    );
    if (writer > 0) return 'depends on a protected-path writer running';
    const review = live(
      `SELECT COUNT(*) AS n FROM "work_items" WHERE "project" = ? AND "kind" = 'review' AND json_extract("subject", '$.proposal') IS NOT NULL
         AND "status" IN ('eligible', 'claimed', 'executing')`,
      item.project,
    );
    if (review > 0) return 'depends on the review of a protected proposal';
    // And, the other way (the driver's ruling on Q2): no protected writer
    // while a specification change of the project is being proposed, or
    // proposed and not yet applied (its status `proposed` until its
    // application's finalizer approves it). The request's own correction,
    // which follows its application, is not held by it.
    let own: unknown;
    try {
      own = (JSON.parse(item.subject) as { request?: unknown }).request;
    } catch {
      own = undefined;
    }
    const changing = db
      .prepare(
        `SELECT r."seq" FROM "spec_change_requests" r LEFT JOIN "work_items" w ON w."id" = r."work_item"
         WHERE r."project" = ? AND r."id" IS NOT ? AND (r."status" = 'proposed' OR (r."status" = 'requested' AND w."status" IN ('claimed', 'executing', 'awaiting_decision')))
         ORDER BY r."seq" LIMIT 1`,
      )
      .get(item.project, typeof own === 'string' ? own : null) as { seq: number } | undefined;
    if (changing) return `depends on specification change ${changing.seq}, being proposed or not yet applied`;
  }
  // A project whose day has passed a day limit is not dispatched (D1 §13.3;
  // SEAM.md §55). The check reads the ledger; a read that fails throws, and
  // nothing is dispatched on it (D1 §6.6).
  // A Designer turn held on the day limits goes before any one-shot of its
  // project that has not yet been dispatched (the driver's decision on
  // objection 156, item 3): one-shots already in flight run out, and those
  // still eligible wait until the turn is released.
  // Its reason names the cause (the review's N3): the limits and the runs
  // whose reservations pass them.
  const heldTurn = db
    .prepare(
      `SELECT h."run", h."number", h."limits", h."waiting_on" FROM "session_held_turns" h JOIN "runs" r ON r."id" = h."run"
       WHERE h."project" = ? AND h."released_at" IS NULL AND r."state" <> 'ended' AND r."session_state" = 'turn_running' AND r."turn_count" = h."number"
       ORDER BY h."created_at" LIMIT 1`,
    )
    .get(item.project) as { run: string; number: number; limits: string; waiting_on: string } | undefined;
  if (heldTurn) {
    const limits = parseJson<string[]>(heldTurn.limits) ?? [];
    const waiting = (parseJson<{ run: string; role: string }[]>(heldTurn.waiting_on) ?? []).map((w) => `${w.role} run ${w.run}`);
    return `depends on turn ${heldTurn.number} of Designer session ${heldTurn.run}, held on ${limits.join(', ')}${waiting.length > 0 ? ` while ${waiting.join(', ')} reserve the day` : ''}; it starts first`;
  }
  if (exhaustedLimits(db, item.project, { check: opts.check ?? true, dispatch: true }).length > 0) return 'budget exhausted';
  // A rapid prototype's iteration limits (R4; slice E2): the iteration's
  // committed tokens (settled, unknown allowances, and what its runs under
  // way observed and still reserve) plus this run's reservation, its
  // estimated cost, its repairs and its runtime. A canary is its attempt's,
  // never an iteration's to admit.
  if (!opts.canary) {
    const proto = prototypeBlocker(db, item.project, askOfItem(db, item));
    if (proto !== null) return proto;
  }
  // One Builder per failure (real loop run 3, L3-1): a fix waits while the
  // stage's own Builder is being sent back for its finding's check at its
  // finding's candidate (repair.ts).
  if (item.kind === 'fix') {
    const repairing = repairUnderway(db, item);
    if (repairing !== null) return `depends on the repair of ${repairing}, sent back for the same failed check`;
  }
  // A stage an early replacement superseded is never dispatched again (D6
  // §5.7; the review's N2): its work is settled by the phase step.
  if (item.kind === 'stage_build') {
    const stage = (JSON.parse(item.subject) as { stage?: string }).stage;
    if (stage && db.prepare('SELECT 1 FROM "stages" WHERE "id" = ? AND "cancelled_at" IS NOT NULL').get(stage)) return 'stage superseded';
  }
  for (const dep of JSON.parse(item.depends_on ?? '[]') as (string | Milestone)[]) {
    if (typeof dep === 'string') {
      const row = db.prepare('SELECT "status" FROM "work_items" WHERE "id" = ?').get(dep) as { status: string } | undefined;
      if (!row || row.status !== 'complete') return `depends on ${dep}`;
      continue;
    }
    // D6 §6.4 (B07, B08; SEAM.md §347): the phase's authoring readiness, and
    // the stage-code milestone of each stage depended on (its active
    // generation integrated, neither cancelled nor parked).
    const unmet = milestoneUnmet(db, dep);
    if (unmet !== null) return unmet;
  }
  const holding = db
    .prepare(
      `SELECT 1 FROM "decisions" d, json_each(json_extract(d."blocked_while_open", '$.work_items')) w
       WHERE d."project" = ? AND d."status" = 'open' AND w."value" = ? LIMIT 1`,
    )
    .get(item.project, item.id);
  if (holding) return 'held by an open decision';
  // Refused for requalification (D2 §4.1; real loop run 4): retrying cannot
  // clear it, so the item is not dispatched again until an entry this
  // host's mechanism qualifies is active for its role.
  const stale = requalificationHold(db, item);
  if (stale !== null) return `waits for the requalification of trust entry ${stale.trust_entry}`;
  // D1 §8.1 step 8, D1-34, as D6 K3 reads it: the autonomy profile decides
  // where the boundary falls; max_chained_roles bounds inherited chain depth.
  if (boundaryFalls(db, item)) return CHAIN_BOUNDARY;
  return null;
}

// What holds an eligible item on a requalification (D2 §4.1; real loop run
// 4), or null: its latest run was refused because the entry its role
// resolved to was qualified under another mechanism, and its role resolves
// so still. An active entry of the current mechanism releases it; so does
// any other resolution (another backend named, the entry revoked), which
// the next dispatch then meets as it is.
export interface RequalificationHold {
  trust_entry: string;
  run: string;
  reason: string;
  what_to_do: string;
  requalify: string | null;
}
export function requalificationHold(db: Tx['db'], item: Pick<WorkRow, 'id' | 'project' | 'kind' | 'status'>): RequalificationHold | null {
  if (item.status !== 'eligible') return null;
  const role = ROLE_OF[item.kind];
  if (!role) return null;
  const last = db.prepare('SELECT "id", "outcome", "reason_detail" FROM "runs" WHERE "work_item" = ? ORDER BY "seq" DESC LIMIT 1').get(item.id) as
    | { id: string; outcome: string | null; reason_detail: string | null }
    | undefined;
  if (!last || last.outcome !== 'refused' || last.reason_detail === null) return null;
  if (!refusalOf(last.reason_detail)?.subject?.requalification_required) return null;
  const now = resolveBackend(db, { project: item.project, role, scripted: 'any-scripted-version' });
  if (now.kind !== 'refused' || now.subject.requalification_required !== true || typeof now.subject.trust_entry !== 'string') return null;
  return { trust_entry: now.subject.trust_entry, run: last.id, reason: now.reason, what_to_do: now.what_to_do, requalify: typeof now.subject.requalify === 'string' ? now.subject.requalify : null };
}

// A refused run's refusal form (D1 §15.1; the run's `reason_detail`).
export function refusalOf(detail: string | null): { code?: string; reason?: string; what_to_do?: string; subject?: Record<string, unknown> } | null {
  if (detail === null) return null;
  try {
    const v = JSON.parse(detail) as unknown;
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as { code?: string; reason?: string; what_to_do?: string; subject?: Record<string, unknown> }) : null;
  } catch {
    return null;
  }
}

// The eligible items of a project held on the requalification of `entry`.
export function heldOnRequalification(db: Tx['db'], project: string, entry: string): string[] {
  const items = db.prepare(`SELECT * FROM "work_items" WHERE "project" = ? AND "status" = 'eligible' ORDER BY "seq"`).all(project) as WorkRow[];
  return items.filter((w) => requalificationHold(db, w)?.trust_entry === entry).map((w) => w.id);
}

// Why a milestone is unmet (D6 §6.4), or null.
export function milestoneUnmet(db: Tx['db'], m: Milestone): string | null {
  // D7 §8.2, G6: the third milestone of a UI stage.
  if (m.milestone === 'design_ready') return designUnmet(db, m.stage);
  if (m.milestone === 'spec_change_requests') {
    for (const id of m.requests) {
      const r = db.prepare('SELECT "status" FROM "spec_change_requests" WHERE "id" = ?').get(id) as { status: string } | undefined;
      if (!r) return `request ${id} missing`;
      if (r.status === 'requested' || r.status === 'proposed') return `waits for the owner's decision on spec change request ${id}`;
    }
    return null;
  }
  if (m.milestone === 'authoring_ready') {
    // The active generation's readiness (D6 §5.7; the review's S2): a plan
    // an early replacement replaced is followed to the generation that
    // replaced it.
    let plan = db.prepare('SELECT "authoring_ready_at", "active", "replaced_by" FROM "phase_plans" WHERE "id" = ?').get(m.phase_plan) as { authoring_ready_at: string | null; active: number; replaced_by: string | null } | undefined;
    for (let hops = 0; plan && plan.active !== 1 && plan.replaced_by && hops < 64; hops++) {
      plan = db.prepare('SELECT "authoring_ready_at", "active", "replaced_by" FROM "phase_plans" WHERE "id" = ?').get(plan.replaced_by) as typeof plan;
    }
    if (!plan) return `plan ${m.phase_plan} missing`;
    if (plan.active !== 1) return 'plan not active';
    if (plan.authoring_ready_at === null) return 'authoring not ready';
    return null;
  }
  const d = db
    .prepare('SELECT s."status", s."parked_at", s."cancelled_at", w."status" AS "work_status" FROM "stages" s LEFT JOIN "work_items" w ON w."id" = s."work_item" WHERE s."id" = ?')
    .get(m.stage) as { status: string; parked_at: string | null; cancelled_at: string | null; work_status: string | null } | undefined;
  // A stage whose work is parked (a blocker: its repair limits, an
  // objection) is parked: its historical integration releases nothing for
  // later dispatch (D6 §6.6; B08).
  if (!d || (d.status !== 'integrated' && d.status !== 'verified') || d.parked_at !== null || d.cancelled_at !== null || d.work_status === 'parked' || d.work_status === 'cancelled') {
    return `depends on stage ${m.stage}`;
  }
  return null;
}

// The active entry a dispatch of this item would resolve to, for the main
// thread's check of its binary and help before the claim (claimDispatch's
// `preflight`); null where the item's backend has none.
export function dispatchEntryProbe(db: Tx['db'], args: { project: string; workItem: string }): { entry: string; backend: string; binary_path: string } | null {
  const item = db.prepare('SELECT "project", "kind" FROM "work_items" WHERE "id" = ?').get(args.workItem) as { project: string; kind: string } | undefined;
  if (!item || item.project !== args.project) return null;
  const role = ROLE_OF[item.kind];
  if (!role) return null;
  const r = resolveBackend(db, { project: item.project, role, scripted: null });
  return r.kind === 'entry' ? { entry: r.entry.id, backend: r.backend, binary_path: r.entry.binary_path } : null;
}

// Whether the envelope would hold this item's dispatch now, its backend not
// refused by the store (the tick's pre-check; the claim decides again).
export function envelopeHoldsDispatch(db: Tx['db'], args: { project: string; workItem: string }): boolean {
  const item = db.prepare('SELECT "kind", "project" FROM "work_items" WHERE "id" = ?').get(args.workItem) as { kind: string; project: string } | undefined;
  if (!item || item.project !== args.project) return false;
  const role = ROLE_OF[item.kind];
  if (role && resolveBackend(db, { project: item.project, role, scripted: 'any-scripted-version' }).kind === 'refused') return false;
  return envelopeHold(db, { kind: 'role', project: item.project }) !== null;
}

export const CHAIN_BOUNDARY = 'chaining boundary';
// The kinds that write the protected path through a proposal (D3 §3).
export const PROTECTED_WRITERS = ['check_correction', 'check_authoring'];
export const RESOURCE_ENVELOPE = 'resource_envelope';

// D1 §8.1 step 9, one transaction: the run (claimed), its work item claimed,
// the run lease, the grant, the invocation receipt, the execution domain
// (allocated) and its process ownership with pid null. Returns null, and
// writes nothing, if the item may not be dispatched now.
export function claimDispatch(tx: Tx, args: ClaimArgs): Claim | null {
  const item = getWorkItem(tx, args.workItem);
  if (!item || item.project !== args.project) return null;
  const canaryOf = (item as WorkRow & { qualification_attempt?: string | null; canary_kind?: string | null });
  const canary = args.attempt !== undefined && args.attempt !== null && canaryOf.qualification_attempt === args.attempt;
  if (args.attempt && !canary) return null;
  const blocker = dispatchBlocker(tx.db, item, { canary });
  if (blocker !== null) {
    // In the dispatch transaction (R4): a dispatch the iteration's limit
    // refuses records the iteration `limit_reached`, so that two claims can
    // never both pass against the same remaining allowance and the refusal
    // is the iteration's state, not only this claim's.
    if (!canary && blocker.startsWith(PROTOTYPE_LIMIT)) enforceIterationLimit(tx, item.project, askOfItem(tx.db, item));
    return null;
  }
  // A rapid prototype's run is given its effective allowance (slice E5, the
  // owner's ruling S5): the lower of its per-run limit and what its
  // iteration has left, fixed on its receipt below. The check above refused
  // a dispatch that would get none; read again here, in the claim's own
  // transaction, so two claims never both reserve the same remainder.
  // DECISIONS item 68: a brief preparation's under its own run limit, the
  // lower of the per-run limit and prototype_preparation_run_tokens, under
  // the allowance or the owner's approval alike: its reservation, its
  // unknown allowance and its mid-run stop.
  const allowance = canary
    ? undefined
    : dispatchAllowance(tx.db, item.project, projectPolicy(tx.db, item.project).budget_run_billable_tokens!, { preparation: item.kind === 'brief_preparation' });
  if (allowance === null) return null;
  // The run's base: the checkpoint the work continues from (D1 §7.4), or the
  // commit the registry expects the integration branch at.
  const p = projectRepoRow(tx, item.project);
  const registered = registryRow(tx, item.project, integrationRef(p.integration_branch));
  const baseRevision = item.continue_from ?? registered?.expected_oid ?? null;
  if (baseRevision === null) return null;
  const role = ROLE_OF[item.kind]!;
  const policy = projectPolicy(tx.db, item.project);
  // A canary's deadline is its attempt's, per kind (D2 §7.2).
  const canaryDeadline = (() => {
    if (!canary) return undefined;
    const a = getAttempt(tx.db, args.attempt!);
    try {
      const d = (JSON.parse(a?.canary_deadlines ?? '{}') as Record<string, number>)[canaryOf.canary_kind ?? ''];
      return d !== undefined && Number.isSafeInteger(d) && d > 0 ? d : undefined;
    } catch {
      return undefined;
    }
  })();
  // A Spec Writer's one-shot (D6 §4.3) takes `deadline_spec_writer` (D6 A.7).
  const deadlineSeconds = canaryDeadline ?? policy[`deadline_${role}`] ?? policy.deadline_architect!;
  // The backend, from the policy and the trust table (D2 §4.1). A refusal is
  // recorded with the run it refuses, before any domain is placed or any
  // process started.
  // An entry whose qualification no longer holds is revoked first (D2 §7.3).
  revokeDrifted(tx);
  const attempt = canary ? getAttempt(tx.db, args.attempt!) : undefined;
  if (canary && (!attempt || attempt.status !== 'running')) return null;
  let backend: Resolution | { kind: 'attempt'; backend: string; version: string; model: string; attempt: AttemptRow } = attempt
    ? { kind: 'attempt', backend: attempt.backend, version: attempt.version, model: attempt.model, attempt }
    : resolveBackend(tx.db, { project: item.project, role, scripted: args.scripted });
  // An entry whose binary or help no longer is what was qualified (as the
  // main thread found it just now) is revoked and the dispatch refused
  // before launch (D2 §§1.2, 7.3), before admission: a dispatch that would
  // be refused takes no domain, so it is never held behind one.
  if (backend.kind === 'entry' && args.preflight && args.preflight.entry === backend.entry.id) {
    const e = backend.entry;
    const pf = args.preflight;
    const helpChanged = pf.found_help !== null && pf.found_help !== e.help_sha256;
    if (pf.found_sha256 !== e.binary_sha256 || helpChanged) {
      const binary = pf.found_sha256 !== e.binary_sha256;
      revokeDrifted(tx, binary ? { entry: e.id, binaries: { [e.binary_path]: pf.found_sha256 } } : { entry: e.id, helps: { [e.binary_path]: pf.found_help } });
      backend = {
        kind: 'refused',
        backend: backend.backend,
        version: backend.version,
        model: backend.model,
        code: 'backend_refused',
        reason: binary
          ? `The binary at ${e.binary_path} ${pf.found_sha256 === null ? 'cannot be read' : 'is not the one the trust entry names'}.`
          : `The help of ${e.binary_path} is not the one the qualification recorded.`,
        what_to_do: binary ? 'Qualify the binary that is installed, or restore the one the entry names.' : 'Qualify the binary that is installed.',
        subject: binary
          ? { trust_entry: e.id, binary_path: e.binary_path, expected_sha256: e.binary_sha256, found_sha256: pf.found_sha256 }
          : { trust_entry: e.id, binary_path: e.binary_path, expected_help_sha256: e.help_sha256, found_help_sha256: pf.found_help },
      };
    }
  }
  // The model the run requests (D6 A.7, E139 Q6): its role's `model_<role>`
  // key, Claude Code's alias, recorded on the run and its ledger row and
  // passed to a real backend's launch; a canary's is its attempt's. The one
  // function every owner-facing read of it uses (requested-model.ts;
  // DECISIONS item 45).
  const requestedModel = requestedModelOf(tx.db, item.project, role, backend).model;
  // A brief preparation runs only under an approval of the model it would
  // request (DECISIONS item 45: "An approval for model A must not authorize
  // a run requesting model B"): otherwise no run, its work cancelled, and a
  // new approval naming the model asked (prototype/brief.ts).
  if (!canary && item.kind === PREPARATION_WORK && preparationModelMismatch(tx, item, requestedModel)) return null;
  // The resource envelope (D2 §3.7): a domain is admitted only within
  // max_concurrent_domains and the host's reserves; otherwise the work stays
  // eligible, nothing is written, and its read shows the hold. A dispatch
  // refused before launch admits no domain and is not held.
  // The domain's memory maximum, fixed now and never resized (D6 §6.4, K2,
  // B09): the project's effective `role_memory_max`, or, for a canary, the
  // profile its attempt qualifies.
  const memoryMax = canary ? attemptProfileMax(tx.db, args.attempt!) : effectiveProfileMax(tx.db, item.project, 'role');
  if (backend.kind !== 'refused' && envelopeHold(tx.db, { kind: 'role', project: item.project, memory: memoryMax }) !== null) return null;
  const leaseTtl = engineSettings().lease_ttl;

  // A Resume, or a retry after a timeout, is a new run linked to the one it
  // continues (D1 §15.3).
  const previous = tx.db
    .prepare('SELECT "id", "outcome" FROM "runs" WHERE "work_item" = ? ORDER BY "seq" DESC LIMIT 1')
    .get(item.id) as { id: string; outcome: Outcome | null } | undefined;
  // A continuation from a checkpoint is linked to the run that made it (D1 §7.4).
  const continues = previous?.outcome === 'completed' && item.continue_from !== null;
  const parent = previous && (['stopped', 'timed_out', 'recovered'].includes(previous.outcome ?? '') || continues) ? previous.id : null;
  // The roles of the chain this run belongs to (D1-34; E24 item 1).
  const chain = item.chain + 1;

  const run = tx.newId('run_');
  const seq = nextSeq(tx, item.project, 'runs');
  const deadlineAt = addSeconds(tx.at, deadlineSeconds);
  tx.db
    .prepare(
      `INSERT INTO "runs" ("id", "created_at", "project", "seq", "work_item", "role", "kind", "state", "backend", "backend_version",
         "model_requested", "base_revision", "deadline_at", "parent_run", "quarantined", "chain")
       VALUES (?, ?, ?, ?, ?, ?, 'one_shot', 'claimed', ?, ?, ?, ?, ?, ?, 0, ?)`,
    )
    .run(run, tx.at, item.project, seq, item.id, role, backend.backend, backend.version, requestedModel, baseRevision, deadlineAt, parent, chain);
  // The prototype iteration the run is attributed to, fixed now, in the
  // transaction that creates it (R7; slice E1): the project's current
  // iteration while it is open, else none. A session's run is attributed
  // the same way where it is created (sessions/session.ts).
  const iteration = iterationForDispatch(tx.db, item.project);
  if (iteration !== null) tx.db.prepare('UPDATE "runs" SET "iteration" = ? WHERE "id" = ?').run(iteration, run);
  // The acceptance content the run is given, fixed now (E41 item 4).
  const candidateId = (JSON.parse(item.subject) as { candidate?: string }).candidate;
  const candidateRow = candidateId ? getCandidate(tx.db, candidateId) : undefined;
  if (candidateRow) tx.db.prepare('UPDATE "runs" SET "content_hash" = ? WHERE "id" = ?').run(contentHash(tx.db, item.project, candidateRow), run);
  const subject = { project: item.project, run, work_item: item.id };
  tx.emit('run.created', subject, { seq, role, backend: backend.backend, base_revision: baseRevision, parent_run: parent });
  tx.emit('run.claimed', subject, {});

  // An automatic re-dispatch after a failed run counts one repair (D1 §4.3).
  const repairs = item.repair_due === 1 ? item.repair_attempts + 1 : item.repair_attempts;
  transitionWork(tx, item, 'claimed', { prior_status: 'eligible', repair_attempts: repairs, repair_due: 0 }, { run });
  tx.db.prepare('UPDATE "work_items" SET "held" = NULL WHERE "id" = ?').run(item.id);
  // D1 A.5 StageStatus: a stage whose Builder is first claimed is
  // `building` (D6 §5.7 tells a building stage from a planned one).
  if (item.kind === 'stage_build') {
    const stage = (JSON.parse(item.subject) as { stage?: string }).stage;
    if (stage) tx.db.prepare(`UPDATE "stages" SET "status" = 'building' WHERE "id" = ? AND "status" = 'planned'`).run(stage);
  }

  const lease = tx.newId('lease_');
  tx.db
    .prepare(
      `INSERT INTO "leases" ("id", "created_at", "resource_kind", "resource_id", "owner_incarnation", "generation", "acquired_at", "renewed_at",
         "expires_at", "closing", "cleanup_authority")
       VALUES (?, ?, 'run', ?, ?, 1, ?, ?, ?, 0, 0)`,
    )
    .run(lease, tx.at, run, args.incarnation, tx.at, tx.at, addSeconds(tx.at, leaseTtl));

  // A real backend's grant names its provider key's reference and the
  // variable the adapter's template delivers it in; the key's provider-side
  // cap, if one is held with it, is recorded as configured evidence, never
  // as the engine's enforcement (D2 §§2.5, 4.2; SEAM.md §§116, 120).
  // The credential is the one of the entry's (or the attempt's) mode, never
  // the other's (E74 item 1).
  const authMode = backend.kind === 'entry' ? backend.entry.auth_mode : backend.kind === 'attempt' ? backend.attempt.auth_mode : 'api_key';
  const keyRef = credentialRef(backend.backend, authMode);
  const real = backend.kind === 'entry' || (backend.kind === 'attempt' && backend.backend !== 'scripted');
  const cap = real && authMode === 'api_key' ? args.providerCaps?.[keyRef] : undefined;
  const grant = tx.newId('grant_');
  tx.db
    .prepare(
      `INSERT INTO "capability_grants" ("id", "created_at", "project", "run", "capabilities", "env_allowlist", "secret_refs", "issued_at", "expires_at", "provider_cap")
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      grant,
      tx.at,
      item.project,
      run,
      JSON.stringify(['workspace_write']),
      JSON.stringify(['PATH', 'LANG', 'SURETY_DOMAIN', 'SURETY_INVOCATION', ...(real ? [...keyVariables(backend.backend, authMode), ...Object.keys(templateOf(backend.backend, { authMode })?.env ?? {})] : [])]),
      JSON.stringify(real ? [keyRef] : []),
      tx.at,
      deadlineAt,
      cap === undefined ? null : JSON.stringify({ status: 'configured', usd: cap, reference: keyRef }),
    );
  tx.db.prepare('UPDATE "runs" SET "grant" = ? WHERE "id" = ?').run(grant, run);

  const trustEntry = backend.kind === 'entry' ? backend.entry.id : null;
  const invocation = allocateReceipt(tx, run, {
    trustEntry,
    qualificationAttempt: backend.kind === 'attempt' ? backend.attempt.id : null,
    // An attempt that names its per-canary limit (the assistant's: its
    // turn limit, the assistant design §3 under B2) fixes it on the receipt.
    runLimit: backend.kind === 'attempt' ? attemptCanaryLimit(backend.attempt) : null,
    allowance: allowance ?? null,
  });
  const domain = tx.newId('dom_');
  // D2 §3.2: the dispatch transaction allocates the domain `authorizable`,
  // with its cgroup path when the real boundary will hold it.
  const cgroupPath = args.scope ? `${args.scope}/${domain}` : null;
  const profile = item.profile ?? 'role';
  tx.db
    .prepare(
      `INSERT INTO "execution_domains" ("id", "created_at", "project", "run", "invocation", "status", "profile", "cgroup_path", "launch_state", "memory_max")
       VALUES (?, ?, ?, ?, ?, 'allocated', ?, ?, 'authorizable', ?)`,
    )
    // The memory maximum it is admitted at, the value the envelope counts
    // (D6 A.3; K2; B09).
    .run(domain, tx.at, item.project, run, invocation, profile, cgroupPath, memoryMax);
  tx.db
    .prepare(`INSERT INTO "process_ownership" ("id", "created_at", "project", "domain", "invocation", "incarnation") VALUES (?, ?, ?, ?, ?, ?)`)
    .run(tx.newId('proc_'), tx.at, item.project, domain, invocation, args.incarnation);
  // The peak number of domains at once (D6 §7.6; N01).
  notePeakDomains(tx);

  // What the run is told of its failed repair checks, read at dispatch.
  const outputs = canary ? undefined : checkOutputsFor(tx.db, item);
  return {
    run,
    project: item.project,
    work_item: item.id,
    work_kind: item.kind,
    role,
    invocation,
    domain,
    generation: 1,
    deadline_at: deadlineAt,
    base_revision: baseRevision,
    lease_renewed_at: tx.at,
    ...(outputs === undefined ? {} : { check_outputs: outputs }),
    cgroup_path: cgroupPath,
    profile,
    memory_max: memoryMax,
    backend: backend.backend,
    trust_entry: trustEntry,
    attempt: backend.kind === 'attempt' ? { id: backend.attempt.id, kind: canaryOf.canary_kind ?? 'positive' } : null,
    entry:
      backend.kind === 'attempt'
        ? {
            backend: backend.attempt.backend,
            auth_mode: backend.attempt.auth_mode,
            binary_path: backend.attempt.binary_path,
            binary_sha256: backend.attempt.binary_sha256,
            help_sha256: backend.attempt.help_sha256,
            model: backend.attempt.model,
            key_ref: keyRef,
            // The attempt's candidate list (D2 §2.4): the canaries' only
            // destinations; an off-list one is refused and reported.
            egress_hosts: JSON.parse(backend.attempt.candidate_egress) as string[],
            purpose: purposeOfTemplateVersion(backend.attempt.template_version),
          }
        : backend.kind === 'entry'
        ? {
            backend: backend.backend,
            auth_mode: backend.entry.auth_mode,
            binary_path: backend.entry.binary_path,
            binary_sha256: backend.entry.binary_sha256,
            help_sha256: backend.entry.help_sha256,
            // The role's model (the driver's ruling (c), 2026-10-13).
            // The entry the role's model selected (the review's M1).
            model: backend.entry.model,
            key_ref: keyRef,
            // The destinations the entry's egress list allows (D2 §2.4).
            egress_hosts: (() => {
              try {
                return JSON.parse(backend.entry.egress_hosts) as string[];
              } catch {
                return [];
              }
            })(),
          }
        : null,
    refusal:
      backend.kind === 'refused'
        ? {
            code: backend.code,
            reason: backend.reason,
            what_to_do: backend.what_to_do,
            subject: backend.code === 'budget_boundary_unenforceable' ? { ...backend.subject, overshoot: { bounded_by: 'deadline', deadline_at: deadlineAt } } : backend.subject,
          }
        : null,
  };
}

// The per-canary limit an attempt names in its spend (the assistant's
// attempt: its turn limit, the assistant design §3 under B2), or null for
// the fixture project's own budget_run_billable_tokens.
export function attemptCanaryLimit(a: { spend: string }): number | null {
  try {
    const v = (JSON.parse(a.spend) as { canary_limit_tokens?: unknown }).canary_limit_tokens;
    return typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : null;
  } catch {
    return null;
  }
}

// The scheduler's receipt allocation (D1 §2.6; correction 10): create or read
// the one null-turn receipt of a one-shot run.
export function allocateReceipt(tx: Tx, runId: string, opts: { trustEntry?: string | null; qualificationAttempt?: string | null; runLimit?: number | null; allowance?: EffectiveAllowance | null } = {}): string {
  const run = mustRun(tx, runId);
  const existing = tx.db.prepare('SELECT "id" FROM "invocation_receipts" WHERE "run" = ? AND "turn" IS NULL').get(runId) as { id: string } | undefined;
  if (existing) return existing.id;
  if (run.state === 'ended' || run.state === 'finalizing') throw illegal(`Allocating a receipt for a ${run.state} run`, { run: runId, state: run.state });
  if (!run.grant) throw illegal('Allocating a receipt for a run without a grant', { run: runId });
  const id = tx.newId('inv_');
  const policy = projectPolicy(tx.db, run.project);
  // A prototype run's limit is its effective allowance (slice E5, S5): its
  // reservation, the bound of its unknown allowance (ledger.ts runLimit) and
  // its mid-run stop (ledger.ts budgetCheck), with what it was made of.
  const budget = {
    budget_run_billable_tokens: opts.allowance ? opts.allowance.effective_limit_tokens : (opts.runLimit ?? policy.budget_run_billable_tokens),
    budget_day_verified_usd: policy.budget_day_verified_usd,
    budget_day_unknown_tokens: policy.budget_day_unknown_tokens,
    ...(opts.allowance ? { prototype_allowance: opts.allowance } : {}),
  };
  // The provider session id, derived from this receipt's own id and bound to
  // it here, in the dispatch transaction, before any domain is placed (D2
  // §1.7): a resumed run is a new receipt with its own.
  const session = TEMPLATES[run.backend]?.sessionIdOf?.(id) ?? null;
  tx.db
    .prepare(
      `INSERT INTO "invocation_receipts" ("id", "created_at", "project", "run", "turn", "provider", "model_requested", "grant", "budget_snapshot", "trust_entry", "qualification_attempt", "provider_session_id", "deadline_at")
       VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, tx.at, run.project, runId, run.backend, run.model_requested, run.grant, JSON.stringify(budget), opts.trustEntry ?? null, opts.qualificationAttempt ?? null, session, run.deadline_at);
  if (session !== null) tx.db.prepare('UPDATE "runs" SET "provider_session_id" = ? WHERE "id" = ?').run(session, runId);
  tx.emit('invocation.receipt', { project: run.project, run: runId, invocation: id }, { provider: run.backend, ...(session ? { provider_session_id: session } : {}) });
  return id;
}

// The choke point appends dispatch_started immediately before it spawns
// (D1 §15.1), while the run lease is still active.
export function dispatchStarted(tx: Tx, args: { run: string; invocation: string }): boolean {
  const run = mustRun(tx, args.run);
  const lease = runLease(tx, run.id);
  if (!lease || lease.closing === 1 || expired(lease, tx.at)) return false;
  if (!statuses(tx, args.invocation).includes('dispatch_started')) observe(tx, run, args.invocation, 'dispatch_started');
  return true;
}

export function leaseActive(tx: Tx, args: { run: string; generation: number }): boolean {
  seamLeaseRead();
  return liveLease(tx, args.run, args.generation) !== null;
}

// ---- launch and callbacks ---------------------------------------------------------

function completeOwnership(tx: Tx, run: RunRow, args: { domain: string; invocation: string; pid: number; pgid: number; startTime: string | null }): void {
  tx.db
    .prepare('UPDATE "process_ownership" SET "pid" = ?, "pgid" = ?, "pid_start_time" = ? WHERE "domain" = ? AND "pid" IS NULL')
    .run(args.pid, args.pgid, args.startTime, args.domain);
  if (!statuses(tx, args.invocation).includes('launched')) observe(tx, run, args.invocation, 'launched');
  tx.db.prepare(`UPDATE "execution_domains" SET "status" = 'launched' WHERE "id" = ? AND "status" = 'allocated'`).run(args.domain);
}

// After the spawn (D1 §15.1): ownership completed, `launched`, the domain
// launched; and, unless the run was stopped meanwhile, the run and its work
// item executing.
export function recordLaunch(tx: Tx, args: { run: string; invocation: string; domain: string; pid: number; pgid: number; startTime: string | null }): void {
  const run = mustRun(tx, args.run);
  completeOwnership(tx, run, args);
  const lease = runLease(tx, run.id);
  if (run.state === 'claimed' && lease && lease.closing === 0 && !expired(lease, tx.at)) {
    setRunState(tx, run, 'executing', { started_at: tx.at });
    tx.emit('run.started', runSubject(run), {});
    const item = run.work_item === null ? undefined : getWorkItem(tx, run.work_item);
    if (item && item.status === 'claimed') transitionWork(tx, item, 'executing', {}, { run: run.id });
  }
}

// Recovery found a live process of a domain whose ownership was never
// completed (a crash between spawn and ownership, D1 §3.2): it records what it
// found, so the launch is never reported as one that did not happen.
export function recordFoundProcess(tx: Tx, args: { run: string; invocation: string; domain: string; pid: number; pgid: number; startTime: string }): void {
  completeOwnership(tx, mustRun(tx, args.run), args);
}

// One renewal of a live run lease: renewed now, expiring lease_ttl from now,
// with run.heartbeat (D1 §4.1, §8.3). Returns the renewal time, or null if the
// lease is not live: released, closing, of another generation, or expired.
function renew(tx: Tx, args: { run: string; generation: number }, by: 'role' | 'engine'): string | null {
  const lease = liveLease(tx, args.run, args.generation);
  if (!lease) return null;
  const run = mustRun(tx, args.run);
  if (run.state === 'finalizing' || run.state === 'ended') return null;
  tx.db.prepare('UPDATE "leases" SET "renewed_at" = ?, "expires_at" = ? WHERE "id" = ?').run(tx.at, addSeconds(tx.at, engineSettings().lease_ttl), lease.id);
  tx.emit('run.heartbeat', runSubject(run), { generation: lease.generation, by });
  return tx.at;
}

// A role heartbeat renews the run lease while it is live (D1 §8.3).
export function heartbeat(tx: Tx, args: { run: string; generation: number }): string | null {
  return renew(tx, args, 'role');
}

// The engine renews the lease of a run whose live process it supervises, at
// least every lease_ttl/3, heartbeat or not (D1 §8.3; E25 item 1). Like a
// heartbeat, it cannot bring back a lease that has expired.
export function renewLease(tx: Tx, args: { run: string; generation: number }): string | null {
  return renew(tx, args, 'engine');
}

// A usage observation (D1§3.6, §13.1). Accepted while the lease is unreleased,
// closing included (cleanup may append usage, D1 §4.5 step 1), and until the
// invocation has its terminal observation.
export function recordUsage(tx: Tx, args: { run: string; generation: number; invocation: string; semantics: 'cumulative' | 'delta'; raw: unknown }): boolean {
  const lease = runLease(tx, args.run);
  if (!lease || lease.generation !== args.generation) return false;
  if (statuses(tx, args.invocation).some((s) => TERMINAL_OBSERVATIONS.includes(s))) return false;
  const run = mustRun(tx, args.run);
  const { n } = tx.db.prepare('SELECT COALESCE(MAX("seq"), 0) + 1 AS n FROM "usage_observations" WHERE "invocation" = ?').get(args.invocation) as { n: number };
  tx.db
    .prepare('INSERT INTO "usage_observations" ("id", "created_at", "project", "invocation", "seq", "semantics", "raw", "at") VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(tx.newId('uo_'), tx.at, run.project, args.invocation, n, args.semantics, JSON.stringify(args.raw), tx.at);
  tx.emit('invocation.usage', { project: run.project, run: run.id, invocation: args.invocation }, { seq: n, semantics: args.semantics });
  return true;
}

// The role's structured result arrived (D1 §4.1): the run is validating. A
// result is a role effect: refused once the lease is closing or has expired
// (D1 §8.3), so a success that arrives after Stop, a deadline or the expiry
// of the lease has no effect.
export function recordResult(
  tx: Tx,
  args: { run: string; generation: number; valid: boolean; result?: Record<string, unknown> | null; record?: string | null; pending?: boolean },
): boolean {
  // `pending`: a lease that expired while the engine was paused, whose fresh
  // challenge found the backend exited (D2 §3.5; SEAM.md §130): the result it
  // sent before its exit takes effect with that exit. The lease must still be
  // unreleased, not closing and of the generation.
  if (args.pending) {
    const lease = runLease(tx, args.run);
    if (!lease || lease.closing === 1 || lease.generation !== args.generation) return false;
  } else if (!liveLease(tx, args.run, args.generation)) return false;
  const run = mustRun(tx, args.run);
  if (run.state !== 'executing') return false;
  // The result record is referenced only once it is published (SEAM.md §56).
  const record = args.record
    ? (tx.db.prepare(`SELECT "id" FROM "records" WHERE "id" = ? AND "run" = ? AND "kind" = 'result' AND "published" = 1`).get(args.record, run.id) as { id: string } | undefined)
    : undefined;
  setRunState(tx, run, 'validating', {
    ...(args.valid && args.result ? { result_value: JSON.stringify(args.result) } : {}),
    ...(record ? { result: record.id } : {}),
  });
  tx.emit('run.validating', runSubject(run), { valid: args.valid });
  return true;
}

// ---- the run-end protocol (D1 §4.5) ------------------------------------------------

// Step 1, and the outcome: the run lease becomes closing and the run enters
// finalizing with its outcome, which is set exactly once. Idempotent: a run
// already finalizing or ended keeps what it has.
//
// `decidedAt` is when the engine decided this end, which may be earlier than
// this transaction: the engine retries an end whose first attempt failed
// (E27 item 5). If the run lease, not yet closing, had expired by then, the
// expiry came first and nothing had decided the run's outcome before it: the
// run is recovered, whatever the engine saw afterwards (E27 item 3). Without
// `decidedAt` (a Stop or Abandon command, startup recovery) the given
// outcome is recorded as it is.
export function beginEnd(
  tx: Tx,
  args: { run: string; outcome: Outcome; reason: ReasonClass; reasonText?: string; decidedAt?: string; detail?: Record<string, unknown> },
): { run: string; state: RunState; outcome: Outcome } {
  const run = mustRun(tx, args.run);
  if (run.state === 'finalizing' || run.state === 'ended') return { run: run.id, state: run.state, outcome: run.outcome! };
  const lease = runLease(tx, run.id);
  let { outcome, reason, reasonText } = args;
  if (args.decidedAt !== undefined && lease && lease.closing === 0 && expired(lease, args.decidedAt)) {
    outcome = 'recovered';
    reason = 'recovered';
    reasonText = 'lease_expired';
  }
  if (lease) tx.db.prepare('UPDATE "leases" SET "closing" = 1, "cleanup_authority" = 1 WHERE "id" = ?').run(lease.id);
  setRunState(tx, run, 'finalizing', {
    outcome,
    reason_class: reason,
    reason_text: reasonText ?? null,
    reason_detail: args.detail !== undefined && outcome === args.outcome ? JSON.stringify(args.detail) : null,
  });
  const payload: Record<string, unknown> = { outcome, reason_class: reason, from: run.state };
  if (reasonText !== undefined) payload.reason_text = reasonText;
  tx.emit('run.finalizing', runSubject(run), payload);
  return { run: run.id, state: 'finalizing', outcome };
}

// D1 §8.1 step 1: a run lease past its expiry is reconciled through the
// run-end protocol, whether or not the engine that owns it is alive. This is
// step 1 for such a run. An outcome already recorded is kept; an end the
// engine decided before the expiry stands (beginEnd checks `decidedAt`); a
// run with neither is recovered (E27 item 3). Returns null if the lease is
// not expired (or no longer exists), in which case nothing is written.
export function expireRun(tx: Tx, args: { run: string; outcome: Outcome; reason: ReasonClass; decidedAt?: string }): { run: string; state: RunState } | null {
  const lease = runLease(tx, args.run);
  if (!lease || !expired(lease, tx.at)) return null;
  const decidedAt = args.outcome === 'recovered' ? undefined : args.decidedAt;
  const ended = decidedAt !== undefined
    ? beginEnd(tx, { run: args.run, outcome: args.outcome, reason: args.reason, decidedAt })
    : beginEnd(tx, { run: args.run, outcome: 'recovered', reason: 'recovered', reasonText: 'lease_expired' });
  return { run: ended.run, state: ended.state };
}

// Unreleased run leases past their expiry, with their runs (D1 §8.1 step 1).
export function expiredRunLeases(db: Tx['db'], at: string): { run: string; project: string; state: RunState }[] {
  return db
    .prepare(
      `SELECT r."id" AS "run", r."project", r."state" FROM "leases" l JOIN "runs" r ON r."id" = l."resource_id"
       WHERE l."resource_kind" = 'run' AND l."released_at" IS NULL AND l."expires_at" <= ?
         AND NOT (r."kind" = 'session' AND r."session_state" IN ('allocated', 'open_idle', 'saving'))
         -- A Designer turn held on the day limits owns no process: its
         -- lease starts again at its release (sessions/session.ts).
         AND NOT EXISTS (SELECT 1 FROM "session_held_turns" h WHERE h."run" = r."id" AND h."released_at" IS NULL AND h."number" = r."turn_count")
       ORDER BY r.rowid, r."id"`,
    )
    .all(at) as { run: string; project: string; state: RunState }[];
}

// Step 2's result for one domain: termination established, by the boundary's
// observation, or because the running engine knows it never spawned into it.
//
// When termination rests on the engine's knowledge that it never spawned into
// the domain (`observed` false), that knowledge is made durable here, in the
// same transaction: the domain's invocation is recorded `refused`, never
// launched. A later step of the run-end protocol, repeated after a failure,
// then reads it from the store and cannot charge an invocation that never ran
// (SEAM.md §24).
export function domainTerminated(tx: Tx, args: { domain: string; observed: boolean; evidence?: Record<string, unknown> | null; observedAt?: string }): void {
  const d = tx.db.prepare('SELECT * FROM "execution_domains" WHERE "id" = ?').get(args.domain) as
    | { id: string; run: string | null; project: string | null; status: DomainStatus; invocation: string; launch_state: string; exit_class: string | null; exit_evidence: string | null }
    | undefined;
  if (!d) throw notFound('domain', args.domain);
  if (d.status === 'terminated') return;
  assertEdge('DomainStatus', d.status, 'terminated', { domain: d.id });
  // D2 A.4: a domain is terminated only with its launch closed. On the real
  // boundary closure has its own transaction, before any signal; on the
  // scripted boundary of the kernel lane, where no launcher exists, it is
  // recorded here.
  closeLaunch(tx, { domain: d.id, cause: 'termination' });
  // D6 §6.4, §7.6 (K2; N01): a domain's peak is recorded before its
  // termination; one not read by then is unknown, never zero.
  recordPeak(tx, { domain: d.id, memory_peak: null, why: 'memory.peak was not read before the domain was removed (no cgroup of the real boundary, or its record lost)' });
  // `observed_at` is when emptiness was read, which a barrier may hold apart
  // from this record (SEAM.md §126).
  tx.db
    .prepare(`UPDATE "execution_domains" SET "status" = 'terminated', "terminated_at" = ?, "observation" = 'terminated', "observed_at" = ? WHERE "id" = ?`)
    .run(tx.at, args.observedAt ?? tx.at, d.id);
  tx.db.prepare('UPDATE "process_ownership" SET "termination_confirmed_at" = ? WHERE "domain" = ?').run(tx.at, d.id);
  const payload: Record<string, unknown> = { from: d.status, observed: args.observed };
  if (args.evidence) payload.evidence = args.evidence;
  if (d.exit_class) payload.exit_class = d.exit_class;
  if (d.exit_evidence) payload.exit_evidence = JSON.parse(d.exit_evidence) as unknown;
  tx.emit('domain.terminated', { project: d.project, domain: d.id, run: d.run }, payload);
  if (!args.observed) {
    const seen = statuses(tx, d.invocation);
    // A workspace assistant's domain has no run (migration 0039): its
    // invocation's observation is of the assistant account.
    if (!seen.includes('launched') && !seen.some((s) => TERMINAL_OBSERVATIONS.includes(s))) {
      if (d.run === null) observeInvocation(tx, d.invocation, 'refused');
      else observe(tx, mustRun(tx, d.run), d.invocation, 'refused');
    }
  }
}

// D6 §6.4, §7.6, A.2 (K2; N01; SEAM.md §432): a domain's `memory.peak`,
// read before its cgroup is removed, bound to the domain and its
// observation time; null with why when it could not be read. Once per
// domain: a later record of it changes nothing.
export function recordPeak(tx: Tx, args: { domain: string; memory_peak: number | null; why?: string; observed_at?: string }): void {
  const d = tx.db.prepare('SELECT "id", "project", "run", "peak_recorded_at" FROM "execution_domains" WHERE "id" = ?').get(args.domain) as
    | { id: string; project: string; run: string | null; peak_recorded_at: string | null }
    | undefined;
  if (!d) throw notFound('domain', args.domain);
  if (d.peak_recorded_at !== null) return;
  const value = Number.isSafeInteger(args.memory_peak) && (args.memory_peak as number) > 0 ? (args.memory_peak as number) : null;
  tx.db.prepare('UPDATE "execution_domains" SET "memory_peak" = ?, "peak_recorded_at" = ? WHERE "id" = ?').run(value, tx.at, d.id);
  tx.emit('domain.peak_recorded', { project: d.project, domain: d.id, run: d.run }, {
    memory_peak: value ?? { unknown: args.why ?? 'memory.peak could not be read' },
    observed_at: args.observed_at ?? tx.at,
  });
}

// A check execution's domain whose termination is unknown (L1; SEAM.md
// §205): nonterminal, quarantined, as a role's is.
export function quarantineDomain(tx: Tx, args: { domain: string; subject: Record<string, unknown> }): void {
  const d = tx.db.prepare('SELECT "status", "project" FROM "execution_domains" WHERE "id" = ?').get(args.domain) as { status: DomainStatus; project: string } | undefined;
  if (!d || (d.status !== 'allocated' && d.status !== 'launched')) return;
  assertEdge('DomainStatus', d.status, 'quarantined', { domain: args.domain });
  tx.db.prepare(`UPDATE "execution_domains" SET "status" = 'quarantined' WHERE "id" = ?`).run(args.domain);
  tx.emit('domain.quarantined', { project: d.project, domain: args.domain, ...args.subject }, { from: d.status });
}

// Step 3: termination could not be established. The run stays finalizing and
// quarantined; nothing is released or discarded; the run lease becomes a
// quarantine reservation, which is never execution authority; the grant is
// revoked; a blocker names what is wrong (D1 §4.5 step 3; corrections 1, 2).
export function quarantineRun(tx: Tx, args: { run: string; domains: string[]; processes: string[]; incarnation: string }): void {
  const run = mustRun(tx, args.run);
  if (run.state !== 'finalizing') throw illegal(`Quarantining a ${run.state} run`, { run: run.id });
  for (const id of args.domains) {
    const d = tx.db.prepare('SELECT "status" FROM "execution_domains" WHERE "id" = ?').get(id) as { status: DomainStatus } | undefined;
    if (!d || (d.status !== 'allocated' && d.status !== 'launched')) continue;
    assertEdge('DomainStatus', d.status, 'quarantined', { domain: id });
    tx.db.prepare(`UPDATE "execution_domains" SET "status" = 'quarantined' WHERE "id" = ?`).run(id);
    tx.emit('domain.quarantined', { project: run.project, domain: id, run: run.id }, { from: d.status });
  }
  if (run.quarantined === 0) {
    tx.db.prepare('UPDATE "runs" SET "quarantined" = 1 WHERE "id" = ?').run(run.id);
    tx.emit('run.quarantined', runSubject(run), { outcome: run.outcome, domains: args.domains });
    tx.emit('engine.quarantine', { project: run.project, run: run.id }, { domains: args.domains });
  }
  tx.db.prepare(`UPDATE "workspaces" SET "disposition" = 'quarantined' WHERE "run" = ? AND "disposition" = 'active'`).run(run.id);
  const lease = runLease(tx, run.id);
  if (lease) tx.db.prepare('UPDATE "leases" SET "released_at" = ? WHERE "id" = ?').run(tx.at, lease.id);
  const reservation = tx.db.prepare(`SELECT 1 FROM "leases" WHERE "resource_kind" = 'quarantine' AND "resource_id" = ? AND "released_at" IS NULL`).get(run.id);
  if (!reservation) {
    tx.db
      .prepare(
        `INSERT INTO "leases" ("id", "created_at", "resource_kind", "resource_id", "owner_incarnation", "generation", "acquired_at", "renewed_at",
           "expires_at", "closing", "cleanup_authority")
         VALUES (?, ?, 'quarantine', ?, ?, 1, ?, ?, ?, 0, 1)`,
      )
      .run(tx.newId('lease_'), tx.at, run.id, args.incarnation, tx.at, tx.at, FOREVER);
  }
  tx.db.prepare('UPDATE "capability_grants" SET "revoked_at" = ? WHERE "run" = ? AND "revoked_at" IS NULL').run(tx.at, run.id);
  raiseQuestion(tx, {
    project: run.project,
    kind: 'blocker',
    subjectType: 'run',
    subjectId: run.id,
    question:
      `Run ${run.id} cannot be ended: the execution boundary has not reported its domain${args.domains.length === 1 ? '' : 's'} ` +
      `${args.domains.join(', ')} terminated` +
      (args.processes.length > 0 ? ` (processes seen: ${args.processes.join(', ')})` : '') +
      '. It stays quarantined until termination is observed; nothing of it is reused or discarded meanwhile.',
  });
}

// Steps 5 to 7, one transaction: every invocation gets its terminal
// observation and, if it was launched, its one original ledger row; the
// workspace is disposed of; the grant revoked; every lease naming the run
// released; the run ended; the work item moved as its outcome requires.
// Idempotent: a run already ended is left as it is.
export function finishRun(
  tx: Tx,
  args: { run: string; invocations: Record<string, 'ended' | 'unknown' | 'refused'>; recovery: string | null; baseline?: Baseline | null; egress?: EgressEvidence[] },
): { ended: boolean } {
  const run = mustRun(tx, args.run);
  if (run.state === 'ended') return { ended: false };
  if (run.state !== 'finalizing' || run.outcome === null) throw illegal(`Ending a ${run.state} run`, { run: run.id });
  const open = tx.db.prepare(`SELECT "id", "status" FROM "execution_domains" WHERE "run" = ? AND "status" <> 'terminated'`).all(run.id) as { id: string }[];
  if (open.length > 0) throw illegal('Ending a run whose domains are not terminated', { run: run.id, domains: open.map((d) => d.id) });

  const receipts = tx.db.prepare('SELECT "id", "turn" FROM "invocation_receipts" WHERE "run" = ? ORDER BY "id"').all(run.id) as { id: string; turn: string | null }[];
  for (const receipt of receipts) {
    const seen = statuses(tx, receipt.id);
    if (seen.some((s) => TERMINAL_OBSERVATIONS.includes(s))) continue;
    let terminal = args.invocations[receipt.id];
    // On the real boundary a launch is authorized, and recorded `launched`,
    // in one transaction (SEAM.md §125): an invocation whose domain's launch
    // was never authorized never ran, however its domain's termination was
    // reached (directly, or through a quarantine and its clearance). It is
    // `refused`, and charged nothing.
    const neverAuthorized = tx.db
      .prepare(`SELECT 1 FROM "execution_domains" WHERE "invocation" = ? AND "cgroup_path" IS NOT NULL AND "launch_binding" IS NULL`)
      .get(receipt.id);
    if (terminal === undefined && neverAuthorized && !seen.includes('launched')) terminal = 'refused';
    if (terminal === undefined) terminal = seen.includes('launched') ? 'ended' : seen.includes('dispatch_started') ? 'unknown' : 'refused';
    if (seen.includes('launched') && terminal === 'refused') terminal = 'unknown';
    // How the backend ended, as the boundary established it (D2 §1.6, A.3).
    const exit = tx.db.prepare('SELECT "exit_class", "exit_evidence" FROM "execution_domains" WHERE "invocation" = ? ORDER BY rowid DESC LIMIT 1').get(receipt.id) as
      | { exit_class: string | null; exit_evidence: string | null }
      | undefined;
    observe(tx, run, receipt.id, terminal, terminal === 'refused' ? null : (exit ?? null));
    if (terminal !== 'refused') chargeInvocation(tx, run, receipt, args.egress ?? []);
  }

  // A session's turn its run ended before it settled (D6 §2.1; B01): settled
  // `unknown` on its own row now that its domain's termination is
  // established and its invocation charged above, with no late reply.
  if (run.kind === 'session') settleOpenTurns(tx, run.id);

  // A run whose role ran on the real boundary and whose end recorded no
  // collection lost its volatile filesystem before collection (an engine
  // crash): its result and provider files are recorded missing, never as an
  // empty success (D2 §1.4, AR B08).
  const ranReal = tx.db.prepare(`SELECT 1 FROM "execution_domains" WHERE "run" = ? AND "cgroup_path" IS NOT NULL AND "launch_binding" IS NOT NULL`).get(run.id);
  const collection = (tx.db.prepare('SELECT "collection" FROM "runs" WHERE "id" = ?').get(run.id) as { collection: string | null }).collection;
  if (ranReal && collection === null && args.recovery !== null) {
    tx.db
      .prepare('UPDATE "runs" SET "collection" = ? WHERE "id" = ?')
      .run(
        JSON.stringify({
          result_collection: { outcome: 'missing', reason: null, bytes_read: null },
          provider_files_collection: { outcome: 'missing', record: null },
          why: "the engine restarted before collection: the domain's volatile filesystem was lost with it",
        }),
        run.id,
      );
  }
  tx.db
    .prepare(`UPDATE "workspaces" SET "disposition" = 'retained' WHERE "run" = ? AND "disposition" IN ('active', 'quarantined')`)
    .run(run.id);
  // What the role left is the retained workspace's baseline from now on.
  if (args.baseline) rebaselineRunCheckout(tx, run.id, args.baseline);
  tx.db.prepare('UPDATE "capability_grants" SET "revoked_at" = ? WHERE "run" = ? AND "revoked_at" IS NULL').run(tx.at, run.id);
  tx.db.prepare('UPDATE "leases" SET "released_at" = ? WHERE "resource_id" = ? AND "released_at" IS NULL').run(tx.at, run.id);
  // The run's transcript, once it is a published record (SEAM.md §56). A
  // stream that was not published is never named.
  const transcript = tx.db
    .prepare(`SELECT "id" FROM "records" WHERE "run" = ? AND "kind" = 'transcript' AND "published" = 1 ORDER BY rowid DESC, "id" DESC LIMIT 1`)
    .get(run.id) as { id: string } | undefined;
  setRunState(tx, run, 'ended', { finished_at: tx.at, quarantined: 0, ...(transcript ? { transcript: transcript.id } : {}) });
  const payload: Record<string, unknown> = { outcome: run.outcome, reason_class: run.reason_class };
  if (args.recovery !== null) payload.recovery = { incarnation: args.recovery };
  const ended = tx.emit('run.ended', runSubject(run), payload);
  // The run's end in the store order (DECISIONS item 51; migration 0052):
  // its own run.ended event's seq.
  tx.db.prepare('UPDATE "runs" SET "finished_seq" = ? WHERE "id" = ?').run(ended.seq, run.id);

  // The decisions a session's close raised about its product stay open: they
  // are answered from the queue after the run has ended (D6 §3.4).
  const blockers = tx.db
    .prepare(`SELECT * FROM "decisions" WHERE "subject_type" = 'run' AND "subject_id" = ? AND "status" = 'open' AND "kind" NOT IN ('idea_accept', 'spec_approval', 'architecture_approval', 'plan_approval')`)
    .all(run.id) as DecisionRow[];
  for (const d of blockers) invalidateDecision(tx, d, 'the run has ended');

  // A Builder's objections, before anything its end moves (D3 §5 X2): a
  // conflict it reports wins over a repair its item would take.
  // A session run owns no work item: nothing of its end moves work (D6 §2.1).
  if (run.work_item !== null) {
    recordObjections(tx, run as RunRow & { work_item: string });
    workAfterRun(tx, run);
  }
  // The item's run has ended: a repair its check failures owe is taken now
  // (D3 §2.10; reconcileRepair waits for the run that holds the item). Every
  // item of the project, since a correction ending releases another's hold.
  reconcileRepairs(tx, run.project);
  return { ended: true };
}

// How many earlier runs of the work item (not `run`) ended on a rebase
// conflict with a moved integration branch (E152 item 4): the item is sent
// back to its Builder for one, once.
export function rebaseReturns(db: Tx['db'], item: string, run: string): number {
  return (
    db
      .prepare(
        `SELECT COUNT(*) AS n FROM "runs" WHERE "work_item" = ? AND "id" <> ? AND "reason_class" = 'integration_conflict'
           AND json_valid("reason_detail") AND json_extract("reason_detail", '$.conflict') = 'rebase'`,
      )
      .get(item, run) as { n: number }
  ).n;
}

// What a run's outcome does to its work item (D1 §4.3, §8.4; SEAM.md §§15,
// 16, 28–30, 40, 47). Only an item the run still owns is moved, and only by
// its latest run. What the journal still has in hand is the journal's: work
// whose integration is journaled and not yet settled is left integrating, and
// integrated work stays integrated after a recovery (SEAM.md §45).
function workAfterRun(tx: Tx, run: RunRow): void {
  if (run.work_item === null) return;
  const item = getWorkItem(tx, run.work_item);
  if (!item || !RUN_OWNING.includes(item.status)) return;
  const latest = tx.db.prepare('SELECT "id" FROM "runs" WHERE "work_item" = ? ORDER BY "seq" DESC LIMIT 1').get(item.id) as { id: string };
  if (latest.id !== run.id) return;
  const policy = projectPolicy(tx.db, run.project);
  const cause = { run: run.id, outcome: run.outcome };
  const integration = tx.db
    .prepare(
      `SELECT s."state" FROM "operations" o JOIN "git_journal_state" s ON s."operation" = o."id"
       WHERE json_extract(o."finalizer_inputs", '$.run') = ? AND json_extract(o."finalizer_inputs", '$.purpose') = 'integration' ORDER BY o."seq" DESC LIMIT 1`,
    )
    .get(run.id) as { state: string } | undefined;
  const integrationPending = integration !== undefined && integration.state !== 'failed';
  // A Stop or an Abandon confirmed after the backend's own exit (Q13; the
  // review of 662cd7f, S2): it applied to the work. Whatever the run's
  // outcome, the work is held (Stop) or under its dispatch hold (Abandon),
  // as a Stop or an Abandon during validating leaves it (SEAM.md §47).
  const afterExit = stopAfterExitOf(tx.db, run.id);
  if (afterExit && item.status !== 'verifying' && !['stopped', 'abandoned'].includes(run.outcome ?? '')) {
    if (afterExit.kind === 'stop_confirm') transitionWork(tx, item, 'held', {}, { ...cause, cause: 'stop_after_exit' });
    else transitionWork(tx, item, (item.prior_status ?? 'eligible') as WorkStatus, { dispatch_hold: 1 }, { ...cause, cause: 'abandon_after_exit' });
    return;
  }
  // A rapid prototype's brief preparation (slice E3; R5): its authorization
  // was for exactly one run, so a run that ended other than completed is
  // never repaired or retried: its work is cancelled and the iteration's
  // next step is to prepare again (prototype/brief.ts). An integration the
  // journal still holds is the journal's, as for any integrating kind.
  if (item.kind === 'brief_preparation' && run.outcome !== 'completed' && !((item.status === 'integrating' && integrationPending) || item.status === 'integrated')) {
    preparationEnded(tx, item, run);
    return;
  }
  switch (run.outcome) {
    case 'completed':
      // A specification change's correction whose run captured a proposal
      // waits for it (the driver's ruling Q13): applied, it completes;
      // rejected, it takes its repair, then parks (spec/change.ts).
      // A phase's check authoring likewise (D6 §6.2; B07; K7): readiness is
      // the applied version, and a rejected proposal is repaired, then parks
      // with its blocker (M435 (d)).
      if (item.status === 'executing' && (correctionRequestOf(tx.db, item.id) !== null || item.kind === 'check_authoring')) {
        const p = tx.db.prepare('SELECT "id", "status" FROM "protected_proposals" WHERE "run" = ? ORDER BY rowid DESC, "id" DESC LIMIT 1').get(run.id) as { id: string; status: string } | undefined;
        if (p && p.status === 'rejected') {
          correctionFailed(tx, item, { ...cause, proposal: p.id, cause: 'proposal_rejected' });
          return;
        }
        if (p && p.status !== 'applied') {
          transitionWork(tx, item, 'awaiting_decision', { blocker: JSON.stringify({ reason: 'correction_proposed', raised_at: tx.at, proposal: p.id }) }, { ...cause, proposal: p.id });
          return;
        }
        // Applied already, or assessed only: complete only with every
        // obligation resolved (the slice-36 review's S3).
        correctionApplied(tx, item, { run: run.id, ...(p ? { proposal: p.id } : {}) });
        return;
      }
      // A Verifier's or a Reviewer's work is complete with its accepted run.
      // A candidate's verification no longer completes the work it holds: a
      // stage's work completes with its stage gate, a fix's with its finding's
      // resolution (SEAM.md §§70, 74).
      if (item.status === 'executing' && !KIND_INTEGRATES.includes(item.kind)) transitionWork(tx, item, 'complete', {}, cause);
      return;
    case 'failed': {
      if ((item.status === 'integrating' && integrationPending) || item.status === 'integrated' || item.status === 'verifying') return;
      // C2k (the owner's ruling B of 2026-10-30): the provider refused the
      // run's turn (a quota or rate limit; ledger.ts providerRefusalOf).
      // Retrying at once would meet the same refusal, and the attempt was
      // never the role's to repair: the work is held, no repair spent, until
      // the owner retries it (POST …/iterations/:i/retry for a prototype
      // iteration, which the refusal also holds; POST …/work/:w/resume for
      // any work).
      const refusal = providerRefusalOf(run.reason_detail);
      if (refusal !== null) {
        transitionWork(tx, item, 'held', {}, { ...cause, cause: 'provider_refusal', provider_refusal: refusal });
        holdForProviderRefusal(tx, run, refusal);
        return;
      }
      // D6 §8.3 (B10; SEAM.md §383): a retrofit replan whose plan was refused
      // while the requests for criteria its result made are open waits for
      // the owner's decision on them, spending no repair attempt: planning
      // cannot proceed on the request alone, and the owner's answer is not
      // the Architect's to race.
      if (item.kind === 'replan' && (tx.db.prepare('SELECT "adoption" FROM "projects" WHERE "id" = ?').get(item.project) as { adoption: string | null } | undefined)?.adoption != null) {
        const open = (tx.db.prepare(`SELECT "id" FROM "spec_change_requests" WHERE "run" = ? AND "source" = 'replan' AND "status" IN ('requested', 'proposed') ORDER BY "seq"`).all(run.id) as { id: string }[]).map((r) => r.id);
        if (open.length > 0) {
          transitionWork(tx, item, 'eligible', { repair_due: 0 }, { ...cause, cause: 'awaiting_spec_change', requests: open });
          const deps = JSON.parse(item.depends_on ?? '[]') as (string | Milestone)[];
          deps.push({ milestone: 'spec_change_requests', requests: open });
          tx.db.prepare('UPDATE "work_items" SET "depends_on" = ? WHERE "id" = ?').run(JSON.stringify(deps), item.id);
          return;
        }
      }
      // A replan whose plan check read its prerequisite results still to come
      // (M543; M444F-1): not refused and no repair spent; back to wait,
      // held while they are in flight (dispatchBlocker), and checked again
      // once they are recorded.
      if (item.kind === 'replan' && run.reason_detail) {
        const detail = JSON.parse(run.reason_detail) as { hold?: string; pending?: unknown };
        if (detail.hold === 'prerequisite_results') {
          transitionWork(tx, item, 'eligible', { repair_due: 0 }, { ...cause, cause: 'prerequisite_results_pending', pending: detail.pending ?? [] });
          return;
        }
      }
      if (run.reason_class === 'integration_conflict') {
        const detail = run.reason_detail ? (JSON.parse(run.reason_detail) as { park?: string; worktree?: string; conflict?: string; head?: string; files?: string[] }) : {};
        // D1 §7.5 and D1-19 as amended (E152 item 4): a Builder's changes
        // that no longer apply to the moved integration branch (a rebase
        // conflict, not a compare-and-swap failure) send the item back to
        // its Builder once, on the new head (no checkpoint to continue
        // from), within repair_attempts_max; its context names the files
        // and the head (store/reads.ts rebaseConflictFacts). A second such
        // conflict of the item, a spent budget, or a compare-and-swap
        // failure parks it, as before.
        if (detail.conflict === 'rebase' && run.role === 'builder' && rebaseReturns(tx.db, item.id, run.id) === 0 && item.repair_attempts < policy.repair_attempts_max!) {
          transitionWork(tx, item, 'eligible', { repair_due: 1, continue_from: null }, { ...cause, cause: 'rebase_conflict', head: detail.head ?? null, files: detail.files ?? [] });
          return;
        }
        parkWork(tx, item, detail.park ?? 'integration_conflict', cause, {}, detail.worktree);
        return;
      }
      // The progress key over the snapshot tree of an attempt that failed
      // validation (D1 §4.3; SEAM.md §28). Findings join it in slice 5.
      let progress: { no_progress_count?: number; progress_key?: string | null } = {};
      if (run.reason_class === 'diff_violation' || run.reason_class === 'ref_violation') {
        const ws = tx.db.prepare('SELECT "snapshot_tree" FROM "workspaces" WHERE "run" = ?').get(run.id) as { snapshot_tree: string | null } | undefined;
        if (ws?.snapshot_tree) {
          const key = sha256(canonical({ tree: ws.snapshot_tree, findings: [] }));
          if (key === item.progress_key) {
            const count = item.no_progress_count + 1;
            if (count >= policy.no_progress_max!) {
              parkWork(tx, item, 'no_progress_max', cause, { no_progress_count: count });
              return;
            }
            progress = { no_progress_count: count };
          } else progress = { progress_key: key };
        }
      }
      // A replan takes one automatic repair, then parks for the owner (D6
      // §5.6; M424 (d); the coordinator's ruling): never more than
      // repair_attempts_max allows.
      const repairs = item.kind === 'replan' ? Math.min(1, policy.repair_attempts_max!) : policy.repair_attempts_max!;
      if (item.repair_attempts >= repairs) parkWork(tx, item, 'repair_attempts_max', cause, progress);
      else transitionWork(tx, item, 'eligible', { repair_due: 1, ...progress }, cause);
      return;
    }
    case 'refused': {
      const refusals = item.preflight_refusals + 1;
      if (refusals >= policy.preflight_refusals_max!) parkWork(tx, item, 'preflight_refusals_max', cause, { preflight_refusals: refusals });
      else {
        transitionWork(tx, item, 'eligible', { preflight_refusals: refusals }, cause);
        // A refusal for requalification (D2 §4.1) is not cleared by
        // retrying: the item is held on it (dispatchBlocker), not refused
        // again into a park, and the owner is asked, once per project and
        // entry, to requalify the entry; the hold is released when an
        // entry of this host's mechanism is active (real loop run 4).
        const held = requalificationHold(tx.db, getWorkItem(tx, item.id)!);
        if (held !== null) raiseQuestion(tx, { project: item.project, kind: 'blocker', subjectType: 'trust_entry', subjectId: held.trust_entry });
      }
      return;
    }
    case 'timed_out':
      if ((item.status === 'integrating' && integrationPending) || item.status === 'integrated' || item.status === 'verifying') return;
      parkWork(tx, item, 'deadline', cause);
      return;
    case 'recovered':
      if (integrationPending && (item.status === 'integrating' || item.status === 'integrated')) return;
      if (item.status === 'verifying') return;
      transitionWork(tx, item, 'held', {}, cause);
      return;
    case 'stopped':
      if (item.status === 'verifying') return;
      // A budget stops the run at its enforceable boundary; the work parks
      // behind a blocker that names the limit (D1 §13.3; SEAM.md §55).
      if (run.reason_class === 'budget') {
        parkWork(tx, item, run.reason_text ?? 'budget', cause);
        return;
      }
      transitionWork(tx, item, 'held', {}, cause);
      return;
    case 'abandoned':
      if (item.status === 'verifying') return;
      transitionWork(tx, item, (item.prior_status ?? 'eligible') as WorkStatus, { dispatch_hold: 1 }, { ...cause, cause: 'abandon' });
      return;
    default:
      return;
  }
}

// The first Stop or Abandon of a run confirmed as applying to its work, by
// insertion order, never by `consumed_at` (the slice-36 review's N1).
export function stopAfterExitOf(db: Tx['db'], run: string): { kind: string } | undefined {
  return db
    .prepare(
      `SELECT "kind" FROM "decisions" WHERE "subject_type" = 'run' AND "subject_id" = ? AND "kind" IN ('stop_confirm', 'abandon_confirm') AND "status" = 'consumed'
         AND json_extract("answer", '$.applied_to') = 'work' ORDER BY rowid LIMIT 1`,
    )
    .get(run) as { kind: string } | undefined;
}

const KIND_INTEGRATES: readonly string[] = ['stage_build', 'fix', 'replan', 'assessment', 'brief_preparation'];

// A limit was reached, or a person must act: the item parks with a visible
// blocker and an open `blocker` decision that holds it (D1 §4.3, §10.6;
// SEAM.md §§15, 30).
export function parkWork(
  tx: Tx,
  item: WorkRow,
  reason: string,
  cause: Record<string, unknown>,
  extra: { preflight_refusals?: number; no_progress_count?: number; progress_key?: string | null } = {},
  worktree?: string,
): void {
  // The item parks with its blocker first; the decision is raised about the
  // parked item, as it stands, and the blocker names it.
  const blocker = JSON.stringify({ reason, raised_at: tx.at, decision: null, ...(worktree ? { worktree } : {}) });
  transitionWork(tx, item, 'parked', { blocker, ...extra }, { ...cause, reason });
  raiseQuestion(tx, { project: item.project, kind: 'blocker', subjectType: 'work_item', subjectId: item.id });
  // A spec change whose Spec Writer could not propose fails visibly (D6
  // §4.2): the request names why (the coordinator's ruling on the 31b review).
  if (item.kind === 'spec_change') requestFailed(tx, { workItem: item.id, reason });
}

// ---- reads for the run-end protocol and recovery -----------------------------------

export interface EndFacts {
  run: RunRow;
  repo: string;
  lease: LeaseRow | null;
  domains: {
    id: string;
    status: DomainStatus;
    invocation: string;
    pid: number | null;
    pgid: number | null;
    pid_start_time: string | null;
    cgroup_path: string | null;
    cgroup_inode: number | null;
    launch_binding: string | null;
    incarnation: string;
  }[];
  receipts: { id: string; statuses: InvocationStatus[] }[];
  workspace: { id: string; path: string; disposition: string; base_revision: string; current_base: string; snapshot_tree: string | null; metadata_baseline: string | null } | null;
}

export function endFacts(tx: Tx, runId: string): EndFacts {
  const run = mustRun(tx, runId);
  const repo = (tx.db.prepare('SELECT "dev_repo_path" FROM "projects" WHERE "id" = ?').get(run.project) as { dev_repo_path: string }).dev_repo_path;
  const domains = tx.db
    .prepare(
      `SELECT d."id", d."status", d."invocation", o."pid", o."pgid", o."pid_start_time", d."cgroup_path", d."cgroup_inode", d."launch_binding", o."incarnation"
       FROM "execution_domains" d LEFT JOIN "process_ownership" o ON o."domain" = d."id" WHERE d."run" = ? ORDER BY d."id"`,
    )
    .all(runId) as EndFacts['domains'];
  const receipts = (tx.db.prepare('SELECT "id" FROM "invocation_receipts" WHERE "run" = ? ORDER BY "id"').all(runId) as { id: string }[]).map((r) => ({
    id: r.id,
    statuses: statuses(tx, r.id),
  }));
  const columns = '"id", "path", "disposition", "base_revision", "current_base", "snapshot_tree", "metadata_baseline"';
  const workspace = (run.workspace
    ? tx.db.prepare(`SELECT ${columns} FROM "workspaces" WHERE "id" = ?`).get(run.workspace)
    : tx.db.prepare(`SELECT ${columns} FROM "workspaces" WHERE "run" = ?`).get(runId)) as EndFacts['workspace'] | undefined;
  return { run, repo, lease: runLease(tx, runId) ?? null, domains, receipts, workspace: workspace ?? null };
}

// Runs that have not ended, oldest first.
export function unendedRuns(tx: Tx): RunRow[] {
  return tx.db.prepare(`SELECT * FROM "runs" WHERE "state" <> 'ended' ORDER BY rowid, "id"`).all() as RunRow[];
}
