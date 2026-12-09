// The gate function for the two gate kinds M1 computes, `stage` and
// `alpha_authorize` (D1 §9; RN R1, R7; build spec §3 and §6 corrections 4,
// 8, 9, 17, 18; Review B01, B02, B03; SEAM.md §§70-75). One evaluation is one
// transaction: the scope is built, every required check's state derived from
// recorded executions, every input read, the reasons computed, and the scope
// and the evaluation written with `gate.scope_built` and `gate.evaluated`.
// What a satisfied evaluation does follows in the same transaction: a stage's
// work completes; an Alpha authorization is issued; a finding a passing
// check verified is resolved, and the fix that names it completes; a tier's
// review is queued. Nothing here reads git: the ancestry the scope needs is
// recorded beforehand (evidence.ts), and the protected fingerprint of the
// integration branch's head is handed in.

import { activeStages } from '../../plan/active.js';
import { type ConformanceFacts, conformanceAfterEvaluation, conformanceSnapshot, dueConformanceGates, isConformanceStage, recordCandidateDigest, sourceMoved } from '../../adopt/conformance.js';
import { assertEdge } from './lifecycle.js';
import { nowIso } from '../../clock.js';
import { Refusal } from '../../refusal.js';
import { canonical, notFound, parseJson, sha256 } from './common.js';
import { type CandidateRow, type CheckRow, TIER_RANK, candidateContent, contentHash, getCandidate, heldByAncestry, isAncestorRecorded, markStale, predecessors, requiredSet, stagesHeld } from './evidence.js';
import { type Missing, missingSubjects } from '../../checks/scope.js';
import { unfinishedOperations } from './journal.js';
import { type VersionRow, effectiveVersion } from './protected.js';
import { discoveryErrorsOf, readDue, registerDue } from './checks.js';
import { movingRefs } from './accept.js';
import { type OobRow, blockingObservation, candidateObservation, nominationRef, recordObservation } from './repo.js';
import type { Tx } from './tx.js';
import { type DecisionRow, invalidateDecision } from './decisions.js';
import { type WorkRow, getWorkItem, observeTrigger, originOfItem, transitionWork } from './work.js';
import { currentCandidate, findingVerifiable, isObjection, phaseScopeChecks, verifiesByCheck, verifiesCriterion } from './repair.js';
import { authoringShortfall, unplannedRequirements } from '../../plan/phase.js';
import { candidateOutputKind, deploymentRequirementMet, missingDeploymentKind } from './serving.js';
import { afterCompletion, deploymentVerdict, getEnv, identityMethodOf, qualificationFor, supersedeUnattempted } from './deploy.js';
import { assetFixStages } from '../../design/asset-bindings.js';
import { assetInputsCurrent } from '../../design/asset-inputs.js';

type Db = Tx['db'];

export const COMPUTED_GATES = ['stage', 'alpha_authorize', 'alpha_complete'] as const;
// `phase` is no longer among them (D6 §5.8; K5): evaluated by the engine's
// phase step and by the route for a named plan.
export const UNBUILT_GATES = ['beta_authorize', 'beta_complete', 'live_authorize', 'live_complete'] as const;
// `phase` (D6 §5.8; K5; M5 slice 31b): evaluated by the engine's own phase
// step (plan/phase.ts) on the phase's candidate, never through the gate route.
export type GateKind = (typeof COMPUTED_GATES)[number] | 'phase';

export type CheckState = 'missing' | 'stale' | 'skipped' | 'failed' | 'passed';
export interface Reason {
  code: string;
  subjects: string[];
}

interface ResultRow {
  id: string;
  check: string;
  candidate: string;
  source_revision: string;
  protected_version: string;
  runner_class: string;
  environment: string | null;
  artifact_digest: string | null;
  execution_seq: number;
  execution_established: number;
  signaled: number;
  deadline_hit: number;
  exit_status: number | null;
  output: string | null;
  invalidated_at: string | null;
  execution: string | null;
  not_run_reason: string | null;
  orphans: number | null;
}

export interface FindingRow {
  id: string;
  project: string;
  seq: number;
  scope: 'project' | 'lineage' | 'candidate' | 'plan';
  candidate: string | null;
  source_run: string | null;
  category: string;
  check: string | null;
  // The criterion of the index it names as broken (D3 §2.11).
  criterion?: string | null;
  effective_severity: 'critical' | 'high' | 'medium' | 'low';
  severity_history: string;
  sensitive_area: string | null;
  status: 'open' | 'dispositioned' | 'resolved';
  disposition: 'fix' | 'defer' | 'accept' | null;
  disposition_authority: string | null;
  disposition_seq: number | null;
  linked_issue: string | null;
  defer_target: string | null;
  reevaluations: string;
  alpha_exception: string | null;
  resolution_verification: string | null;
  proposed_disposition: string | null;
  proposed_severity_change: string | null;
  proposed_alpha_exception?: string | null;
  // D6 (migration 0053): a `plan` finding's plan and specification revision.
  bound_plan?: string | null;
  bound_spec_revision?: string | null;
}

// ---- scope ---------------------------------------------------------------------

export interface Scope {
  candidate: CandidateRow;
  kind: GateKind;
  stage: string | null;
  tier: string;
  effective: VersionRow;
  delivered: string[];
  partial: string[];
  required: CheckRow[];
  // What D3 §4.3 finds missing: uncovered criteria, uncertain requirements,
  // kinds, areas and unread facts (checks/scope.ts).
  missing: Missing;
  categories: string[];
  environment: string | null;
  artifact: string | null;
  signoffs: { role: string; scope: string; module?: string }[];
  contentHash: string;
}

// The sign-offs a Reviewer of a candidate is asked for: those its scopes
// require together, from the same rule as each gate's (D3 §4.1; B04).
// Sign-offs depend on the scopes' tiers and modules, not on the checks: with
// no effective version they are computed over no check.
export function candidateSignoffs(db: Db, project: string, candidate: CandidateRow): Scope['signoffs'] {
  const effective = effectiveVersion(db, project);
  return candidateContent(db, project, candidate, effective?.id ?? '').signoffs;
}

export function buildScope(db: Db, args: { project: string; candidate: CandidateRow; kind: GateKind; stage: string | null; environment: string | null; artifact: string | null; phasePlan?: string | null }): Scope {
  const project = db.prepare('SELECT "tier" FROM "projects" WHERE "id" = ?').get(args.project) as { tier: string } | undefined;
  if (!project) throw notFound('project', args.project);
  const effective = effectiveVersion(db, args.project);
  if (!effective) throw new Refusal(409, 'illegal_transition', `Project ${args.project} has no effective protected version.`, 'Nothing was evaluated.', { project: args.project });
  const { required, delivery, tier, scope } = requiredSet(db, { project: args.project, candidate: args.candidate, kind: args.kind, stage: args.stage, version: effective.id, phasePlan: args.phasePlan ?? null });
  return {
    candidate: args.candidate,
    kind: args.kind,
    stage: args.stage,
    tier,
    effective,
    delivered: delivery.delivered,
    partial: delivery.partial,
    required,
    missing: scope.missing,
    categories: scope.categories,
    environment: args.environment,
    artifact: args.artifact,
    signoffs: scope.signoffs,
    contentHash: contentHash(db, args.project, args.candidate),
  };
}

// ---- check states (D1 §9.2; E8; SEAM.md §71) ------------------------------------------

interface Execution extends ResultRow {
  reused: boolean;
}

function executionsOf(db: Db, project: string, check: CheckRow, candidate: string): Execution[] {
  const own = db
    .prepare(`SELECT r.* FROM "check_results" r JOIN "checks" c ON c."id" = r."check" WHERE r."project" = ? AND r."candidate" = ? AND c."key" = ?`)
    .all(project, candidate, check.key) as ResultRow[];
  // A reuse entry counts only if it is assessed and names a result of the
  // same check (correction 18; SEAM.md §73), and never a result an engine
  // execution recorded after its candidate was superseded (D3 §2.5, T15:
  // such a result authorizes nothing; slice 16 review m3). Ordered by the
  // event sequence, never by a timestamp. A fixture result is an
  // observation of a past execution and is not affected (SEAM.md §189).
  const reused = db
    .prepare(
      `SELECT r.* FROM "evidence_reuse" e JOIN "check_results" r ON r."id" = e."check_result" JOIN "checks" c ON c."id" = r."check"
       WHERE e."project" = ? AND e."candidate" = ? AND e."assessed" = 1 AND e."check_result" IS NOT NULL AND c."key" = ?
       AND (r."execution" IS NULL OR NOT EXISTS (
         SELECT 1 FROM "events" sup JOIN "events" rec ON rec."type" = 'check.result' AND json_extract(rec."subject", '$.check_result') = r."id"
         WHERE sup."type" = 'candidate.superseded' AND json_extract(sup."subject", '$.candidate') = r."candidate" AND sup."seq" < rec."seq"))`,
    )
    .all(project, candidate, check.key) as ResultRow[];
  const seen = new Set(own.map((r) => r.id));
  return [...own.map((r) => ({ ...r, reused: false })), ...reused.filter((r) => !seen.has(r.id)).map((r) => ({ ...r, reused: true }))];
}

// A registration of the check at the scope's bindings (L7).
interface Registration {
  id: string;
  status: string;
  execution_seq: number;
  result: string | null;
}

// The gate read's history beside a deciding execution (N03; SEAM.md §191).
export interface History {
  count: number;
  executions: { execution: string; execution_seq: number; trigger: unknown; status: string; state: CheckState | null }[];
  link: string;
}

export interface StateOf {
  state: CheckState;
  decider: Execution | null;
  // The latest registration, when it has no usable result (L7).
  pending: { execution: string; status: string } | null;
  history: History | null;
}

// D1 §9.2 step 3, with L4, for one result row.
export function resultState(r: Pick<ResultRow, 'execution_established' | 'signaled' | 'deadline_hit' | 'orphans' | 'exit_status'>): CheckState {
  if (r.execution_established === 0) return 'skipped';
  // L4: other processes alive at the check's own exit fail it too.
  if (r.signaled === 1 || r.deadline_hit === 1 || r.orphans !== 0 || r.exit_status === null || r.exit_status !== 0) return 'failed';
  return 'passed';
}

function registrationsOf(db: Db, check: CheckRow, scope: Pick<Scope, 'candidate' | 'effective' | 'environment' | 'artifact'>): Registration[] {
  const requires = JSON.parse(check.requires) as string[];
  const rows = db
    .prepare(
      `SELECT "id", "status", "execution_seq", "result", "environment", "artifact_digest" FROM "check_executions"
       WHERE "candidate" = ? AND "key" = ? AND "source_revision" = ? AND "protected_version" = ? AND "runner_class" = ? ORDER BY "execution_seq"`,
    )
    .all(scope.candidate.id, check.key, scope.candidate.revision, scope.effective.id, check.runner_class) as (Registration & { environment: string | null; artifact_digest: string | null })[];
  return rows.filter(
    (x) => (!requires.includes('environment') || x.environment === scope.environment) && (!requires.includes('artifact_digest') || x.artifact_digest === scope.artifact),
  );
}

// Every execution registered before the deciding one at its own bindings,
// failed attempts included, in sequence (N03). A later pass relabels none.
function historyOf(db: Db, project: string, decider: Execution): History | null {
  if (decider.execution === null) return null;
  const rows = db
    .prepare(
      `SELECT x."id", x."execution_seq", x."trigger", x."status", r."execution_established", r."signaled", r."deadline_hit", r."orphans", r."exit_status", r."id" AS "result_id"
       FROM "check_executions" x JOIN "check_executions" d ON d."id" = ?
       LEFT JOIN "check_results" r ON r."id" = x."result"
       WHERE x."project" = ? AND x."candidate" = d."candidate" AND x."key" = d."key" AND x."source_revision" = d."source_revision"
       AND x."protected_version" = d."protected_version" AND x."runner_class" = d."runner_class" AND x."execution_seq" < d."execution_seq"
       ORDER BY x."execution_seq"`,
    )
    .all(decider.execution, project) as (Pick<ResultRow, 'execution_established' | 'signaled' | 'deadline_hit' | 'orphans' | 'exit_status'> & {
    id: string;
    execution_seq: number;
    trigger: string;
    status: string;
    result_id: string | null;
  })[];
  return {
    count: rows.length,
    executions: rows.map((x) => ({
      execution: x.id,
      execution_seq: x.execution_seq,
      trigger: JSON.parse(x.trigger) as unknown,
      status: x.status,
      state: x.result_id === null ? null : resultState(x),
    })),
    link: `/v1/projects/${encodeURIComponent(project)}/candidates/${encodeURIComponent(decider.candidate)}/checks`,
  };
}

// Selection by registration (D1 §9.2 with L7, B03; SEAM.md §§71, 191). The
// registrations and the results at the scope's bindings are ordered by the
// project's one sequence, a registration and its result sharing a number;
// the latest decides, never a timestamp. A latest registration with no
// usable result leaves the check `missing`, naming it: no earlier pass or
// reuse entry is fallen back to, and nothing stands in for its result.
export function checkState(db: Db, project: string, check: CheckRow, scope: Pick<Scope, 'candidate' | 'effective' | 'environment' | 'artifact'>): StateOf {
  const all = executionsOf(db, project, check, scope.candidate.id);
  const registrations = registrationsOf(db, check, scope);
  const requires = JSON.parse(check.requires) as string[];
  const matching = all.filter(
    (r) =>
      r.invalidated_at === null &&
      // A result of a check reading assets is evidence about the slot@version
      // it read only (D7 §6.5; G14): never counted once that slot's effective
      // version has moved, reused or not.
      assetInputsCurrent(db, project, (r as { asset_inputs?: string | null }).asset_inputs ?? null) &&
      (r.reused || r.source_revision === scope.candidate.revision) &&
      r.protected_version === scope.effective.id &&
      r.runner_class === check.runner_class &&
      (!requires.includes('environment') || r.environment === scope.environment) &&
      (!requires.includes('artifact_digest') || r.artifact_digest === scope.artifact),
  );
  const usable = new Set(matching.map((r) => r.id));
  type Item = { seq: number; result?: Execution; registration?: Registration };
  const items: Item[] = matching.map((r) => ({ seq: r.execution_seq, result: r }));
  for (const x of registrations) if (x.result === null || !usable.has(x.result)) items.push({ seq: x.execution_seq, registration: x });
  if (items.length === 0) return { state: all.length === 0 ? 'missing' : 'stale', decider: null, pending: null, history: null };
  const latest = (list: Item[]) => list.reduce((a, b) => (b.seq > a.seq ? b : a));
  // The candidate's own latest registration with no usable result blocks,
  // whatever number a reuse entry's result has: a reuse entry never decides
  // over it (slice 16 review m3). Otherwise the latest of all decides.
  const own = items.filter((i) => i.registration !== undefined || i.result?.reused === false);
  const ownTop = own.length > 0 ? latest(own) : null;
  const top = ownTop?.registration !== undefined ? ownTop : latest(items);
  if (top.registration !== undefined) {
    // Its result exists and was invalidated: what it established no longer holds.
    if (top.registration.status === 'recorded') return { state: 'stale', decider: null, pending: null, history: null };
    return { state: 'missing', decider: null, pending: { execution: top.registration.id, status: top.registration.status }, history: null };
  }
  const decider = top.result!;
  return { state: resultState(decider), decider, pending: null, history: historyOf(db, project, decider) };
}

// ---- findings (D1 §§9.3(5), 9.4; F §§6.1-6.3; E19; SEAM.md §74) --------------------

// Does a finding apply to a candidate? A project finding always; another on
// the candidate it was raised on and every successor along the lineage
// chain, unless an approved assessment excludes this candidate.
//
// D-1 (objection 209; Sean's ruling of 2026-10-23, errata E180; SEAM.md
// §562): a row stored with a lineage or candidate scope and no candidate
// (the shape a role's finding from a run naming no candidate was stored in
// before D-1) applies as a project finding. This is where it is read so:
// the row itself and every evaluation made before are left as they are. A
// Builder's objection keeps its own route (D3 §5 X2) and applies to none.
export function findingApplies(db: Db, f: FindingRow & { source_role?: string | null }, candidate: CandidateRow): boolean {
  if (f.scope === 'plan') {
    if (!planFindingApplies(db, f, candidate)) return false;
  } else if (f.scope !== 'project') {
    if (f.candidate === null) {
      if (f.source_role === undefined || isObjection({ source_role: f.source_role, category: f.category })) return false;
    } else if (f.candidate !== candidate.id && !predecessors(db, candidate).includes(f.candidate)) return false;
  }
  const excluded = db
    .prepare(`SELECT 1 FROM "applicability_assessments" WHERE "finding" = ? AND "candidate" = ? AND "status" = 'approved' LIMIT 1`)
    .get(f.id, candidate.id);
  return excluded === undefined;
}

// D6 (DECISIONS item 57; migration 0053): a finding of scope `plan`
// reports coverage a phase plan's checks lack, bound to that plan
// (`bound_plan`). It applies to a candidate of that plan: one in which a
// stage of the plan is integrated, and no stage of a plan published after
// it (a later phase's plan, or the plan that replaced it). Unread
// (no bound plan): it applies to none, never to all.
export function planFindingApplies(db: Db, f: Pick<FindingRow, 'project'> & { bound_plan?: string | null }, candidate: CandidateRow): boolean {
  const plan = f.bound_plan ?? null;
  if (plan === null) return false;
  const order = db.prepare('SELECT rowid AS "n" FROM "phase_plans" WHERE "id" = ?').get(plan) as { n: number } | undefined;
  if (!order) return false;
  const integrated = db
    .prepare(`SELECT s."phase_plan", s."integrated_revision", p.rowid AS "n" FROM "stages" s JOIN "phase_plans" p ON p."id" = s."phase_plan" WHERE s."project" = ? AND s."integrated_revision" IS NOT NULL`)
    .all(f.project) as { phase_plan: string; integrated_revision: string; n: number }[];
  const inCandidate = integrated.filter((s) => isAncestorRecorded(db, f.project, s.integrated_revision, candidate.revision));
  return inCandidate.some((s) => s.phase_plan === plan) && !inCandidate.some((s) => s.n > order.n);
}

// A `plan` finding whose plan is no longer the one its coverage is owed by
// (D6: "Re-evaluate it when the plan is approved, replaced, or
// abandoned"): the plan replaced (status replaced or stale, or no longer
// active) or abandoned (the iteration that published it, or in which the
// finding was raised, discarded) closes it, `resolved` with cause
// `plan_replaced`, recorded on the finding (resolution_verification) and in
// its finding.resolved; an open question about it is withdrawn. Returns the
// findings closed. Read from durable rows at each phase step, so a restart
// changes nothing.
export function closePlanFindings(tx: Tx, project: string): string[] {
  const rows = tx.db
    .prepare(`SELECT f."id", f."bound_plan", f."source_run", p."status" AS "plan_status", p."active", p."replaced_by" FROM "findings" f LEFT JOIN "phase_plans" p ON p."id" = f."bound_plan"
              WHERE f."project" = ? AND f."scope" = 'plan' AND f."status" IN ('open', 'dispositioned') ORDER BY f."seq"`)
    .all(project) as { id: string; bound_plan: string | null; source_run: string | null; plan_status: string | null; active: number | null; replaced_by: string | null }[];
  const closed: string[] = [];
  for (const f of rows) {
    if (f.bound_plan === null) continue;
    let why: string | null = null;
    if (f.plan_status === 'replaced' || f.plan_status === 'stale' || f.active === 0) why = `plan ${f.bound_plan} was replaced${f.replaced_by ? ` by ${f.replaced_by}` : ''}`;
    else {
      const discarded = tx.db
        .prepare(
          `SELECT i."id", i."seq" FROM "prototype_iterations" i WHERE i."project" = ? AND i."status" = 'discarded'
             AND (i."phase_plan" = ? OR i."id" = (SELECT r."iteration" FROM "runs" r WHERE r."id" = ?)) ORDER BY i."seq" DESC LIMIT 1`,
        )
        .get(project, f.bound_plan, f.source_run) as { id: string; seq: number } | undefined;
      if (discarded) why = `plan ${f.bound_plan} was abandoned: iteration ${discarded.seq} (${discarded.id}) was discarded`;
    }
    if (why === null) continue;
    const proof = { cause: 'plan_replaced', phase_plan: f.bound_plan, replaced_by: f.replaced_by, reason: why };
    tx.db.prepare(`UPDATE "findings" SET "status" = 'resolved', "resolution_verification" = ? WHERE "id" = ?`).run(JSON.stringify(proof), f.id);
    tx.emit('finding.resolved', { project, finding: f.id }, proof);
    for (const d of tx.db.prepare(`SELECT * FROM "decisions" WHERE "subject_type" = 'finding' AND "subject_id" = ? AND "status" = 'open'`).all(f.id) as DecisionRow[]) invalidateDecision(tx, d, why);
    closed.push(f.id);
  }
  if (closed.length > 0) markStale(tx, { project });
  return closed;
}

export const BLOCKING_SEVERITIES = ['critical', 'high'];

// Is the finding blocking at this gate kind? Critical always; High unless,
// at Alpha, its exception is recorded and it is in no sensitive area. An
// exception the human granted on a Reviewer's proposal is bound to a
// candidate and its acceptance content hash (D2 §5 C1): it counts only for
// that candidate while its content is that; given no candidate to judge by,
// it is taken as recorded.
export function blocks(
  f: Pick<FindingRow, 'effective_severity' | 'alpha_exception' | 'sensitive_area'>,
  kind: GateKind,
  at?: { candidate: string; contentHash: string },
): boolean {
  if (f.effective_severity === 'critical') return true;
  if (f.effective_severity !== 'high') return false;
  if (kind === 'alpha_authorize' && f.alpha_exception !== null && f.sensitive_area === null) {
    const bound = JSON.parse(f.alpha_exception) as { candidate?: unknown; acceptance_content_hash?: unknown };
    if (at === undefined || bound.candidate === undefined) return false;
    return !(bound.candidate === at.candidate && bound.acceptance_content_hash === at.contentHash);
  }
  return true;
}

// Which severities a deferral's authority covers (F §6.2; O3).
const DEFER_COVERS: Record<string, string[]> = { reviewer: ['low'], human: ['low', 'medium'] };

// ---- the evaluation ------------------------------------------------------------------

export interface EvaluateArgs {
  project: string;
  candidate: string;
  kind: string;
  stage?: unknown;
  authorization?: unknown;
  // `alpha_complete` (D4 §5.5): the deploy operation it is evaluated with.
  operation?: unknown;
  // `phase` (D6 §5.8): the phase plan whose gate it is.
  phase_plan?: unknown;
  // `alpha_authorize` with no authorization (DECISIONS item 43): the owner
  // asks for the checks the gate lacks for this environment (its id), and
  // no deployment is requested. Set only by that route's transaction
  // (request-checks.ts), never from a request body: the evaluation is
  // recorded with no authorization, and issues none.
  checks_environment?: string;
  // Item 74 (M660 (b)): the owner's recovery of an environment's verified
  // candidate, established by the caller (deploy.ts recoveryException);
  // only for that candidate, it lifts CANDIDATE_SUPERSEDED and nothing else.
  recovery_exception?: { verified_candidate: string } | null;
  // The protected fingerprint of the integration branch's head, under the
  // effective roots, as the main thread read it; null if not read.
  headFingerprint?: string | null;
  head?: string | null;
  // What the main thread could not read (E41 item 2).
  unreadable?: { head?: boolean; ancestry?: boolean; records?: string[] } | undefined;
  // The gate's own reads of its registered refs (D3 §5 X1, A.2 RefRead):
  // absent when nothing was read, which is unread, never unchanged.
  refs?: RefFact[] | undefined;
  // An adopted project's application-source projection digests (D6 §8.1
  // step 5; B11), as the main thread read them; absent is unread.
  conformance?: ConformanceFacts | undefined;
}

export interface RefFact {
  ref: string;
  read: 'value' | 'absent' | 'unread';
  oid: string | null;
}

export interface EvaluationBody {
  id: string;
  gate_kind: GateKind;
  outcome: 'satisfied' | 'not_satisfied';
  reasons: Reason[];
  check_states: Record<string, CheckState>;
  checks: Record<string, CheckEntry>;
  scope: string;
  stale: boolean;
  // D3 §2.11; SEAM.md §231.
  missing_verifications: { finding: string; criterion: string | null; check: string | null }[];
}

// The gate read's entry for one required check (SEAM.md §§183, 191).
export interface CheckEntry {
  key: string;
  state: CheckState;
  deciding: { execution: string | null; result: string; execution_seq: number } | null;
  not_run_reason: string | null;
  pending: { execution: string; status: string } | null;
  // An unknown stored mark is carried as stored (fails closed).
  due: { trigger: unknown; at: string } | unknown;
  history: History | null;
}

function checkEntries(scope: Scope, selected: Record<string, StateOf>, due: CheckEntry['due']): Record<string, CheckEntry> {
  const out: Record<string, CheckEntry> = {};
  for (const c of scope.required) {
    const s = selected[c.id]!;
    const d = s.decider;
    out[c.id] = {
      key: c.key,
      state: s.state,
      deciding: d === null ? null : { execution: d.execution ?? null, result: d.id, execution_seq: d.execution_seq },
      not_run_reason: d?.not_run_reason ?? null,
      pending: s.pending,
      due,
      history: s.history,
    };
  }
  return out;
}

interface AuthorizationRow {
  id: string;
  project: string;
  candidate: string;
  environment: string;
  artifact_digest: string;
  status: string;
}

export function evaluationTarget(
  db: Db,
  args: EvaluateArgs,
): { candidate: CandidateRow; kind: GateKind; stage: string | null; authorization: AuthorizationRow | null; operation: { id: string; environment: string; artifact: string } | null; phasePlan?: string; environment?: string } {
  // The `phase` gate is the engine's own (plan/phase.ts names the plan).
  if (args.kind === 'phase') {
    const candidate = getCandidate(db, args.candidate);
    if (!candidate || candidate.project !== args.project) throw notFound('candidate', args.candidate);
    // The plan the phase gate is evaluated for: named, and the project's.
    const plan =
      typeof args.phase_plan === 'string' ? (db.prepare('SELECT "id", "project" FROM "phase_plans" WHERE "id" = ?').get(args.phase_plan) as { id: string; project: string } | undefined) : undefined;
    if (!plan || plan.project !== args.project) {
      throw new Refusal(400, 'invalid_value', typeof args.phase_plan === 'string' ? `"phase_plan" ${args.phase_plan} is not a phase plan of project ${args.project}.` : '"phase_plan" is required for the phase gate.', 'Name the phase plan whose gate is evaluated.', { field: 'phase_plan' });
    }
    return { candidate, kind: 'phase', stage: null, authorization: null, operation: null, phasePlan: plan.id };
  }
  if ((UNBUILT_GATES as readonly string[]).includes(args.kind) || !(COMPUTED_GATES as readonly string[]).includes(args.kind)) {
    throw new Refusal(501, 'unsupported', `The ${args.kind} gate is outside milestone M1 and is not evaluated by this engine.`, 'Nothing was evaluated. This gate kind needs a later design and milestone.', {
      gate_kind: args.kind,
    });
  }
  const kind = args.kind as GateKind;
  const candidate = getCandidate(db, args.candidate);
  if (!candidate || candidate.project !== args.project) throw notFound('candidate', args.candidate);
  if (kind === 'stage') {
    if (typeof args.stage !== 'string') throw new Refusal(400, 'invalid_value', '"stage" must name a stage.', 'Send {"stage": "stage_<id>"}.', { field: 'stage' });
    const stage = db.prepare('SELECT "id", "project" FROM "stages" WHERE "id" = ?').get(args.stage) as { id: string; project: string } | undefined;
    if (!stage || stage.project !== args.project) throw notFound('stage', args.stage);
    return { candidate, kind, stage: stage.id, authorization: null, operation: null };
  }
  if (kind === 'alpha_complete') {
    if (typeof args.operation !== 'string') {
      throw new Refusal(400, 'invalid_value', '"operation" must name the deploy operation of the candidate.', 'Send {"operation": "op_<id>"}.', { field: 'operation' });
    }
    const op = db.prepare(`SELECT "id", "project", "kind", "finalizer_inputs" FROM "operations" WHERE "id" = ?`).get(args.operation) as
      | { id: string; project: string; kind: string; finalizer_inputs: string }
      | undefined;
    const frozen = op ? (JSON.parse(op.finalizer_inputs) as { candidate?: string; environment?: { id: string }; artifact?: { digest: string } | null }) : null;
    if (!op || op.project !== args.project || op.kind !== 'deploy' || frozen?.candidate !== candidate.id) throw notFound('operation', args.operation);
    return { candidate, kind, stage: null, authorization: null, operation: { id: op.id, environment: frozen.environment!.id, artifact: frozen.artifact?.digest ?? '' } };
  }
  if (args.authorization === undefined && typeof args.checks_environment === 'string') {
    const env = db.prepare('SELECT "id", "project" FROM "environments" WHERE "id" = ?').get(args.checks_environment) as { id: string; project: string } | undefined;
    if (!env || env.project !== args.project) throw notFound('environment', args.checks_environment);
    return { candidate, kind, stage: null, authorization: null, operation: null, environment: env.id };
  }
  if (typeof args.authorization !== 'string') {
    throw new Refusal(400, 'invalid_value', '"authorization" must name a proposed authorization of the candidate.', 'Send {"authorization": "dauth_<id>"}.', { field: 'authorization' });
  }
  const auth = db.prepare('SELECT * FROM "deployment_authorizations" WHERE "id" = ?').get(args.authorization) as AuthorizationRow | undefined;
  if (!auth || auth.candidate !== candidate.id) throw notFound('authorization', args.authorization);
  return { candidate, kind, stage: null, authorization: auth, operation: null };
}

export function evaluateGate(tx: Tx, args: EvaluateArgs): { evaluation: EvaluationBody } {
  const db = tx.db;
  const target = evaluationTarget(db, args);
  // A registration owed to a trigger whose facts are now read is made first
  // (L2): the evaluation never consumes evidence older than it.
  registerDue(tx, { project: args.project });
  const { kind } = target;
  const candidate = getCandidate(db, target.candidate.id)!;
  const now = nowIso();
  const scope = buildScope(db, {
    project: args.project,
    candidate,
    kind,
    stage: target.stage,
    phasePlan: target.phasePlan ?? null,
    environment: target.authorization?.environment ?? target.operation?.environment ?? target.environment ?? null,
    artifact: target.authorization?.artifact_digest ?? target.operation?.artifact ?? null,
  });
  const reasons: Reason[] = [];
  const add = (code: string, subjects: string[]) => reasons.push({ code, subjects });

  // (0) The target (Q9 (a); SEAM.md §192): an evaluation of a superseded
  // candidate is made and recorded, and refused naming its successor. It
  // issues, completes and resolves nothing.
  const superseded = candidate.superseded_by ?? null;
  const excepted = kind === 'alpha_authorize' && args.recovery_exception?.verified_candidate === candidate.id;
  if (superseded !== null && !excepted) add('CANDIDATE_SUPERSEDED', [superseded]);

  // An evaluation made without these facts (a request from inside the
  // store) cannot establish them: unknown, not a pass (E41 item 2).
  const unreadable = args.unreadable ?? { head: args.headFingerprint === undefined || args.headFingerprint === null, ancestry: false, records: [] };

  // (1) The scope is complete. Delivery whose ancestry git could not tell
  // is not known, so the scope is not complete.
  // While the effective version has discovery errors every gate names them
  // (D3 §1.4; SEAM.md §178).
  // D3 §4.3 (L3, B04; SEAM.md §221): every criterion of every obligation
  // requirement named by a required acceptance-origin check, a requirement
  // with no criterion uncertain, the tier's kind inventory, a floor for
  // every category, and every fact the scope needs read.
  const discoveryPaths = [...new Set(discoveryErrorsOf(db, scope.effective.id).map((e) => e.path))];
  // A check with an unresolved spec-change obligation (D6 §4.5, B05) is
  // named until the correction lands: the scope is not complete.
  const missingNamed = [...missingSubjects(scope.missing), ...obligationsHolding(db, args.project, scope)];
  const scopeComplete = scope.required.length > 0 && missingNamed.length === 0 && unreadable.ancestry !== true && discoveryPaths.length === 0;
  if (!scopeComplete) add('ACCEPTANCE_SCOPE_INCOMPLETE', [...missingNamed, ...discoveryPaths]);
  // The `phase` gate's own (D6 §5.8; A.4; K5, B07): an assigned requirement
  // no active stage implements, and planned obligations the actual
  // protected checks do not meet.
  if (kind === 'phase' && target.phasePlan) {
    const unplanned = unplannedRequirements(db, target.phasePlan);
    if (unplanned.length > 0) add('PLAN_REQUIREMENT_UNPLANNED', unplanned);
    const shortfall = authoringShortfall(db, target.phasePlan, scope.effective.id);
    if (shortfall.length > 0) add('AUTHORING_INCOMPLETE', shortfall);
    // D6 §4.5, reading 6 (A.4): a requirement a change added that no
    // approved roadmap revision has placed blocks every phase gate, shown by
    // key, until one does; never dropped.
    const roadmap = db.prepare('SELECT 1 FROM "roadmap_revisions" WHERE "project" = ? LIMIT 1').get(args.project) !== undefined;
    if (roadmap) {
      const unassigned = (db.prepare('SELECT "key" FROM "requirements" WHERE "project" = ? AND "assigned_phase" IS NULL AND "withdrawn_at" IS NULL ORDER BY "key"').all(args.project) as { key: string }[]).map((r) => r.key);
      if (unassigned.length > 0) add('REQUIREMENT_UNASSIGNED', unassigned);
    }
  }
  // `alpha_authorize` (D6 §6.2; B07; the driver's ruling 2 of slice 37,
  // carried from slice 35's ruling 9): the planned and deferred authoring
  // obligations of the phases whose stages the candidate delivers, as the
  // phase gate reads them; nothing is waived by building first.
  if (kind === 'alpha_authorize') {
    const delivered = new Set(scope.delivered);
    const keys = new Map((db.prepare('SELECT "id", "key" FROM "requirements" WHERE "project" = ?').all(args.project) as { id: string; key: string }[]).map((r) => [r.key, r.id]));
    const plans = db.prepare(`SELECT "id" FROM "phase_plans" WHERE "project" = ? AND "active" = 1 AND "status" IN ('published', 'completed') ORDER BY "phase_number"`).all(args.project) as { id: string }[];
    const shortfall: string[] = [];
    for (const plan of plans) {
      const delivers = activeStages<{ implements: string | null }>(db, plan.id).some((st) =>
        (parseJson<string[]>(st.implements) ?? []).some((r) => delivered.has(r) || delivered.has(keys.get(r) ?? '')),
      );
      if (delivers) shortfall.push(...authoringShortfall(db, plan.id, scope.effective.id));
    }
    if (shortfall.length > 0) add('AUTHORING_INCOMPLETE', [...new Set(shortfall)]);
  }

  // (2) The protected path is authorized and effective. A protected set
  // that could not be read is not shown authorized.
  // An effective version whose fingerprint is not over the manifest (L6) is
  // compared with nothing (Q11): recorded under the mode-free scheme, or
  // unreadable at the migration, the head's set is not shown authorized,
  // and no change is claimed detected.
  const pending = unfinishedOperations(db, args.project);
  const comparable = scope.effective.fingerprint_scheme === 'manifest';
  if (!comparable) add('PROTECTED_PATH_UNAUTHORIZED', [scope.effective.id]);
  else if (pending.length === 0 && unreadable.head === true) add('PROTECTED_PATH_UNAUTHORIZED', [scope.effective.id]);
  if (comparable && pending.length === 0 && typeof args.headFingerprint === 'string' && args.headFingerprint !== scope.effective.fingerprint) {
    add('PROTECTED_PATH_UNAUTHORIZED', [scope.effective.id]);
    const seen = (db.prepare(`SELECT "payload" FROM "events" WHERE "type" = 'protected.unauthorized_detected' AND json_extract("subject", '$.project') = ?`).all(args.project) as { payload: string }[]).some(
      (e) => (JSON.parse(e.payload) as { fingerprint?: string }).fingerprint === args.headFingerprint,
    );
    if (!seen) {
      tx.emit('protected.unauthorized_detected', { project: args.project, candidate: candidate.id }, { fingerprint: args.headFingerprint, head: args.head ?? null, effective: scope.effective.id });
    }
  }

  // (3) No out-of-band change and no pending journal operation: of the
  // integration branch or the repository, for every gate of the project; of
  // the candidate's own nomination ref, for that candidate's gates (row M24).
  const observations = [blockingObservation(db, args.project), candidateObservation(db, args.project, candidate.seq)].filter((o): o is OobRow => o !== undefined);
  if (observations.length > 0) add('OUT_OF_BAND_CHANGE', observations.map((o) => o.id));
  // A ref the evaluation could not read (N02): refused, naming it, and
  // never recorded as a change. A changed or deleted one was recorded
  // before this transaction (gates/prepare.ts) and is an observation above.
  const unreadRefs =
    args.refs === undefined
      ? [`refs/heads/${(db.prepare('SELECT "integration_branch" FROM "projects" WHERE "id" = ?').get(args.project) as { integration_branch: string }).integration_branch}`, nominationRef(candidate.seq)]
      : args.refs.filter((r) => r.read === 'unread').map((r) => r.ref);
  if (unreadRefs.length > 0) add('REF_UNREAD', unreadRefs);
  // An evaluation that could not read its refs establishes nothing about
  // the candidate's revision: it resolves no finding and completes no work
  // (slice 16 review m4).
  const refUnread = unreadRefs.length > 0;
  if (pending.length > 0) add('GIT_JOURNAL_PENDING', pending.map((op) => op.id));
  // The candidate's projection digest, recorded once read (B11).
  recordCandidateDigest(tx, { candidate: candidate.id, facts: args.conformance });
  // (3a) A conformance stage (K11; B11): the application source is A's in
  // the candidate, on the integration branch and in the stage's binding.
  const conformance = kind === 'stage' && isConformanceStage(db, target.stage);
  if (conformance) {
    const moved = sourceMoved(db, { project: args.project, stage: target.stage!, facts: args.conformance });
    if (moved.length > 0) add('CONFORMANCE_SOURCE_MOVED', moved);
  }

  // (4) Every required check passed.
  const states: Record<string, CheckState> = {};
  const deciders: Record<string, Execution | null> = {};
  const selected: Record<string, StateOf> = {};
  // A registration the candidate is owed (L2): its checks are missing.
  const due = (db.prepare('SELECT "checks_due" FROM "candidates" WHERE "id" = ?').get(candidate.id) as { checks_due: string | null }).checks_due;
  // A mark in a form this engine did not write owes everything, its entries'
  // `due` the stored value (slice 20 review, minor 7: fails closed).
  const mark = readDue(due);
  const dueEntry: CheckEntry['due'] = mark === null ? null : mark.unknown ? (mark.value ?? 'unknown') : mark.owed[0] ? { trigger: mark.owed[0].trigger, at: mark.owed[0].at } : null;
  for (const c of scope.required) {
    const s: StateOf = dueEntry !== null ? { state: 'missing', decider: null, pending: null, history: null } : checkState(db, args.project, c, scope);
    selected[c.id] = s;
    states[c.id] = s.state;
    deciders[c.id] = s.decider;
  }
  // `alpha_complete` (D4 §5.5; J5, J9): its checks are the deciding round's
  // and nothing else, their results re-read now (AR B05); its deployment
  // reasons are the verification row's of that round.
  const verdict = kind === 'alpha_complete' ? deploymentVerdict(db, { operation: target.operation!.id }) : null;
  if (verdict !== null) {
    for (const c of scope.required) {
      // By the check row only: a result of another version's definition of
      // the same key is never selected (D4-V01).
      const v = verdict.results.find((x) => x.check === c.id);
      const row = v?.result ? (db.prepare('SELECT * FROM "check_results" WHERE "id" = ?').get(v.result) as ResultRow | undefined) : undefined;
      const state: CheckState = v === undefined ? 'missing' : (v.state as CheckState);
      selected[c.id] = { state, decider: row ? { ...row, reused: false } : null, pending: null, history: null };
      states[c.id] = state;
      deciders[c.id] = selected[c.id]!.decider;
    }
  }
  const entries = checkEntries(scope, selected, dueEntry);
  // D6 §4.5 (B05; A.4; the driver's ruling Q12): a check with a
  // `spec_changed` obligation whose latest result on this candidate was
  // registered under an earlier spec-evidence generation is decided by no
  // current evidence; it is named.
  const generationStale = scope.required
    .filter((c) => {
      const g = (db.prepare(`SELECT MAX("generation") AS g FROM "check_obligations" WHERE "project" = ? AND "key" = ? AND "reason" = 'spec_changed'`).get(args.project, c.key) as { g: number | null }).g;
      if (g === null) return false;
      const latest = db
        .prepare(
          `SELECT x."spec_generation" AS sg FROM "check_results" r JOIN "checks" k ON k."id" = r."check" LEFT JOIN "check_executions" x ON x."id" = r."execution"
           WHERE r."project" = ? AND r."candidate" = ? AND k."key" = ? ORDER BY r."execution_seq" DESC, r.rowid DESC LIMIT 1`,
        )
        .get(args.project, candidate.id, c.key) as { sg: number | null } | undefined;
      return latest !== undefined && (latest.sg ?? 0) < g;
    })
    .map((c) => c.id);
  if (generationStale.length > 0) add('EVIDENCE_GENERATION_STALE', generationStale);
  const notPassed = scope.required.filter((c) => states[c.id] !== 'passed').map((c) => c.id);
  if (notPassed.length > 0) {
    add('CHECK_NOT_PASSED', notPassed);
    // A conformance stage's gate names the checks by key and criterion, so
    // the owner sees which confirmed behaviour the adopted code does not
    // meet (D6 §8.1 step 5: "the gate names the check").
    if (conformance) {
      const reason = reasons.at(-1)! as Reason & { checks?: { check: string; key: string; state: string; criteria: string[] }[] };
      reason.checks = scope.required.filter((c) => states[c.id] !== 'passed').map((c) => ({ check: c.id, key: c.key, state: states[c.id]!, criteria: JSON.parse((c as { criteria?: string }).criteria ?? '[]') as string[] }));
    }
  }
  for (const r of verdict?.reasons ?? []) add(r.code, r.subjects);

  // J4 (D4 §4.1; E121): `alpha_authorize` is not satisfied unless the
  // completion's obligations can be met: a current qualification of the
  // environment's adapter, an identity method declared, and a required
  // `post_deploy_behavior` check in the `alpha_complete` scope.
  if (kind === 'alpha_authorize') {
    const envId = target.authorization?.environment ?? target.environment!;
    const env = getEnv(db, envId);
    if (!env || qualificationFor(db, env) === undefined) add('ADAPTER_UNQUALIFIED', [envId]);
    if (!env || identityMethodOf(db, env) === null) add('IDENTITY_METHOD_MISSING', [envId]);
    const completion = buildScope(db, { project: args.project, candidate, kind: 'alpha_complete', stage: null, environment: scope.environment, artifact: scope.artifact });
    // For a static site, the engine's serving check meets it too (the
    // owner's ruling of 2026-10-29; serving.ts).
    const output = candidateOutputKind(db, args.project, candidate.revision);
    if (!deploymentRequirementMet(completion.required.map((c) => c.kind), output)) add('ACCEPTANCE_SCOPE_INCOMPLETE', [missingDeploymentKind(output)]);
  }

  // (8) Referenced evidence exists and verifies: what a decider's evidence
  // lacks, named by its record (or by the result when it names none).
  const evidenceMissing = (decider: Execution | null | undefined): string | null => {
    const record = decider?.output;
    if (!record) {
      // An established result of an execution names its output record, an
      // empty one when the check wrote nothing (D3 §2.6): one that names
      // none (refused by the secret screen, or lost) is missing evidence,
      // named by the result (T09; SEAM.md §207). A harness fixture result
      // has no execution and is not held to it.
      const r = decider as (Execution & { execution?: string | null; execution_established?: number }) | null | undefined;
      return r && r.execution && r.execution_established === 1 ? r.id : null;
    }
    const row = db.prepare('SELECT "path", "post_scan", "missing_at", "published" FROM "records" WHERE "id" = ?').get(record) as
      | { path: string | null; post_scan: string; missing_at: string | null; published: number }
      | undefined;
    return !row || row.published !== 1 || row.path === null || row.missing_at !== null || row.post_scan === 'hit' || (unreadable.records ?? []).includes(record) ? record : null;
  };
  const evidence: string[] = [];
  for (const c of scope.required) {
    const missing = evidenceMissing(deciders[c.id]);
    if (missing !== null) evidence.push(missing);
  }
  // D3 §2.11 (4), the same rule for a resolving pass: a pass whose evidence
  // is missing resolves nothing. Its reason is added in its place, (8).
  const intact = (d: Execution): boolean => evidenceMissing(d) === null;

  // (5) Findings.
  const findings = (db.prepare(`SELECT * FROM "findings" WHERE "project" = ? AND "status" IN ('open', 'dispositioned') ORDER BY "seq"`).all(args.project) as FindingRow[]).filter((f) =>
    findingApplies(db, f, candidate),
  );
  const blocking: string[] = [];
  const unsatisfied: string[] = [];
  const expired: string[] = [];
  const reevaluated: FindingRow[] = [];
  const resolving: { finding: FindingRow; result: string }[] = [];
  // The findings dispositioned fix whose named check cannot verify their
  // criterion in this scope (D3 §2.11; SEAM.md §231): named by the
  // evaluation, as the gate read shows it. No reason code of their own.
  const missingVerifications: { finding: string; criterion: string | null; check: string | null }[] = [];
  // Condition 2 as Sean ruled on S2 (2026-10-08): the named check is a
  // required acceptance-origin check covering the criterion in one of the
  // candidate's scopes (the union candidateContent gives, as registration
  // uses it), so the gate of each scope sees the finding resolved.
  const requiredByKey = new Map(candidateContent(db, args.project, candidate, scope.effective.id).checks.map((c) => [c.key, c]));
  // E152 item 3 (D3 §2.11 as amended): a finding naming no criterion is
  // verified by its named check when that check covers no criterion and is
  // required in the scope evaluated here (a phase-only check at the phase
  // gate).
  const inScopeByKey = new Map(scope.required.map((c) => [c.key, c]));
  // A finding whose verifying check is required in another scope of the
  // candidate and not in this one (a check an earlier phase's stages
  // required, read at a later phase's stage gate) is resolved here by that
  // check's pass all the same, as S2 reads condition 2 (the gate of each
  // scope sees the finding resolved): otherwise nothing would ever resolve
  // it and every later gate would stall on it (real loop run 6). The pool
  // is the candidate's scopes together and its phase scopes, the
  // definitions of the effective version; read only when needed.
  let wider: CheckRow[] | null = null;
  const widerPool = (): CheckRow[] => (wider ??= [...requiredByKey.values(), ...phaseScopeChecks(db, args.project, candidate, scope.effective.id)]);
  for (const f of findings) {
    // F2 (c), L8: a fix is resolved by this evaluation only through its
    // named check, being a required acceptance-origin check of the scope
    // covering the finding's criterion (or, naming none, covering none and
    // required in this scope), passed here by an execution registered after
    // the disposition (its number above the watermark), with its evidence
    // intact.
    if (f.disposition === 'fix') {
      const criterion = f.criterion ?? null;
      const byCheck = criterion === null && f.check !== null;
      let named = f.check === null ? undefined : byCheck ? inScopeByKey.get(f.check) : requiredByKey.get(f.check);
      let verifies = byCheck ? verifiesByCheck(named) : verifiesCriterion(named, criterion);
      if (!verifies && f.check !== null && (byCheck || criterion !== null)) {
        const other = widerPool().find((c) => c.key === f.check && (byCheck ? verifiesByCheck(c) : verifiesCriterion(c, criterion)));
        if (other !== undefined) {
          named = other;
          verifies = true;
        }
      }
      if (!verifies) {
        // A check that verifies it in another scope of the candidate (a
        // phase-only check at a stage gate) is no missing verification.
        if (!(byCheck && findingVerifiable(db, f, scope.effective.id))) missingVerifications.push({ finding: f.id, criterion, check: f.check });
      } else if (superseded === null && !refUnread) {
        const s = selected[named!.id] ?? checkState(db, args.project, named!, scope);
        if (s.state === 'passed' && s.decider && s.decider.execution_seq > (f.disposition_seq ?? 0) && intact(s.decider)) {
          resolving.push({ finding: f, result: s.decider.id });
          continue;
        }
      }
    }
    if (blocks(f, kind, { candidate: candidate.id, contentHash: scope.contentHash })) {
      blocking.push(f.id);
      continue;
    }
    if (f.disposition === 'accept' && f.disposition_authority === 'human') continue;
    if (f.disposition === 'defer' && f.linked_issue && f.defer_target && (DEFER_COVERS[f.disposition_authority ?? ''] ?? []).includes(f.effective_severity)) {
      if (Date.parse(f.defer_target) > Date.parse(now)) {
        reevaluated.push(f);
        continue;
      }
      expired.push(f.id);
      continue;
    }
    unsatisfied.push(f.id);
  }
  if (blocking.length > 0) add('FINDING_BLOCKING', blocking);
  if (unsatisfied.length > 0) add('FINDING_UNSATISFIED', unsatisfied);
  if (expired.length > 0) add('FINDING_DEFER_EXPIRED', expired);

  // (6) Sign-offs the tier requires, bound to the acceptance content.
  const signoffs = db.prepare('SELECT * FROM "signoffs" WHERE "candidate" = ? AND "acceptance_content_hash" = ?').all(candidate.id, scope.contentHash) as {
    id: string;
    role: string;
    scope: string;
    module: string | null;
  }[];
  const missing = scope.signoffs.filter((need) => !signoffs.some((s) => s.role === need.role && s.scope === need.scope && (need.module === undefined || s.module === need.module)));
  if (missing.length > 0) add('SIGNOFF_MISSING', [candidate.id]);

  if (evidence.length > 0) add('EVIDENCE_MISSING', evidence);

  const outcome = reasons.length === 0 ? 'satisfied' : 'not_satisfied';
  const scopeId = tx.newId('scope_');
  const required = scope.required.map((c) => c.id);
  const scopeBody = {
    candidate: candidate.id,
    gate_kind: kind,
    stage: scope.stage,
    effective_protected_version: scope.effective.id,
    source_revision: candidate.revision,
    delivered: scope.delivered,
    partial: scope.partial,
    sensitivity_categories: scope.categories,
    required,
    signoffs: scope.signoffs,
    environment: scope.environment,
    artifact: scope.artifact,
  };
  const policy = db.prepare('SELECT "policy_revision" FROM "projects" WHERE "id" = ?').get(args.project) as { policy_revision: string | null };
  // The approved specification the scope is built under, as it is now (D6
  // §4.6; D1 §9.1): a candidate nominated before a change keeps its own
  // `spec_revision` as history; its evaluations after it are under the new
  // version (M433 (e)). Null before any approved specification.
  const specNow = (db.prepare('SELECT "id" FROM "spec_revisions" WHERE "project" = ? ORDER BY "version" DESC LIMIT 1').get(args.project) as { id: string } | undefined)?.id ?? null;
  tx.db
    .prepare(
      `INSERT INTO "acceptance_scopes" ("id", "created_at", "project", "candidate", "gate_kind", "stage", "policy_revision", "effective_protected_version", "source_revision",
         "delivered_requirement_ids", "partial_requirement_ids", "sensitivity_categories", "required_check_ids", "runner_classes", "required_signoffs",
         "environment", "artifact_digest", "evidence_reuse", "validated", "scope_hash", "acceptance_content_hash", "spec_revision")
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      scopeId,
      tx.at,
      args.project,
      candidate.id,
      kind,
      scope.stage,
      policy.policy_revision,
      scope.effective.id,
      candidate.revision,
      JSON.stringify(scope.delivered),
      JSON.stringify(scope.partial),
      JSON.stringify(scope.categories),
      JSON.stringify(required),
      JSON.stringify(Object.fromEntries(scope.required.map((c) => [c.id, c.runner_class]))),
      JSON.stringify(scope.signoffs),
      scope.environment,
      scope.artifact,
      JSON.stringify(Object.values(deciders).filter((d): d is Execution => d !== null && d.reused).map((d) => ({ check_result: d.id, applicability: null }))),
      scopeComplete ? 1 : 0,
      sha256(canonical(scopeBody)),
      scope.contentHash,
      specNow,
    );
  tx.emit('gate.scope_built', { project: args.project, candidate: candidate.id, scope: scopeId }, { gate_kind: kind, stage: scope.stage, required, delivered: scope.delivered });

  const id = tx.newId('gate_');
  const snapshot = {
    results: Object.fromEntries(Object.entries(deciders).map(([c, d]) => [c, d?.id ?? null])),
    findings: findings.map((f) => f.id),
    signoffs: signoffs.map((s) => s.id),
    head_fingerprint: args.headFingerprint ?? null,
    // A conformance stage's source as this evaluation read it (B11): what
    // makes its gate due again when it moves (adopt/conformance.ts).
    ...(conformance ? { conformance: conformanceSnapshot(db, target.stage!, args.conformance) } : {}),
  };
  tx.db
    .prepare(
      `INSERT INTO "gate_evaluations" ("id", "created_at", "project", "scope", "candidate", "gate_kind", "computed_at", "inputs_hash", "inputs_snapshot", "check_states",
         "outcome", "reasons", "satisfiers", "stale", "stage", "authorization", "checks", "missing_verifications")
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', 0, ?, ?, ?, ?)`,
    )
    .run(
      id,
      tx.at,
      args.project,
      scopeId,
      candidate.id,
      kind,
      tx.at,
      sha256(canonical(snapshot)),
      JSON.stringify(snapshot),
      JSON.stringify(states),
      outcome,
      JSON.stringify(reasons),
      scope.stage,
      target.authorization?.id ?? null,
      JSON.stringify(entries),
      JSON.stringify(missingVerifications),
    );
  // Serving verified (the owner's ruling of 2026-10-29; serving.ts): what a
  // satisfied completion of a static site rests on, recorded with it.
  const serving = kind === 'alpha_complete' && outcome === 'satisfied' ? (verdict?.serving ?? null) : null;
  if (serving !== null) db.prepare('UPDATE "gate_evaluations" SET "serving" = ? WHERE "id" = ?').run(JSON.stringify(serving), id);
  if (target.phasePlan) {
    const g = (db.prepare('SELECT "generation" FROM "phase_plans" WHERE "id" = ?').get(target.phasePlan) as { generation: number }).generation;
    db.prepare('UPDATE "gate_evaluations" SET "phase_plan" = ?, "plan_generation" = ? WHERE "id" = ?').run(target.phasePlan, g, id);
  }

  // What the evaluation itself records about the findings it read.
  for (const f of reevaluated) {
    const list = JSON.parse(f.reevaluations) as unknown[];
    list.push({ evaluation: id, effective_severity: f.effective_severity, at: tx.at });
    tx.db.prepare('UPDATE "findings" SET "reevaluations" = ? WHERE "id" = ?').run(JSON.stringify(list), f.id);
  }
  for (const { finding: f, result } of resolving) {
    tx.db
      .prepare(`UPDATE "findings" SET "status" = 'resolved', "resolution_verification" = ? WHERE "id" = ?`)
      .run(JSON.stringify({ evaluation: id, check_result: result }), f.id);
    tx.emit('finding.resolved', { project: args.project, finding: f.id }, { evaluation: id, check_result: result });
    // A fix's work completes with its finding's resolution (E36 item 4).
    const fixes = db
      .prepare(`SELECT "id" FROM "work_items" WHERE "project" = ? AND "kind" = 'fix' AND json_extract("subject", '$.finding') = ? AND "status" = 'verifying'`)
      .all(args.project, f.id) as { id: string }[];
    for (const w of fixes) transitionWork(tx, getWorkItem(tx, w.id)!, 'complete', {}, { evaluation: id, finding: f.id });
  }

  if (outcome === 'satisfied' && kind === 'stage' && !refUnread) completeStageWork(tx, candidate, scope.stage!, id);
  // The conformance stage's lifecycle (A.5): conformed on a satisfied gate;
  // blocked on a failed required check, a moved source or a blocking
  // finding; verifying otherwise.
  if (conformance && superseded === null) {
    const failed = scope.required.some((c) => states[c.id] === 'failed');
    const blockedBy = reasons.some((r) => r.code === 'CONFORMANCE_SOURCE_MOVED' || r.code === 'FINDING_BLOCKING' || r.code === 'FINDING_UNSATISFIED') || failed;
    conformanceAfterEvaluation(tx, { stage: target.stage!, satisfied: outcome === 'satisfied' && !refUnread, blocked: blockedBy, evaluation: id, sourceMoved: reasons.some((r) => r.code === 'CONFORMANCE_SOURCE_MOVED') });
  }
  if (outcome === 'satisfied' && kind === 'alpha_authorize' && target.authorization !== null) issueAuthorization(tx, target.authorization, id);
  if (kind === 'alpha_complete') {
    afterCompletion(tx, { operation: target.operation!.id, candidate: candidate.id, satisfied: outcome === 'satisfied' && !refUnread, evaluation: id, reasons: reasons.map((r) => r.code) });
  }
  if (kind === 'stage' && superseded === null) queueReview(tx, candidate, scope, states);

  const evaluated = tx.emit('gate.evaluated', { project: args.project, candidate: candidate.id, evaluation: id, scope: scopeId }, { gate_kind: kind, outcome, reasons: reasons.map((r) => r.code) });
  // The evaluation in the store order (DECISIONS item 51; migration 0052):
  // its own gate.evaluated event's seq.
  tx.db.prepare('UPDATE "gate_evaluations" SET "seq" = ? WHERE "id" = ?').run(evaluated.seq, id);
  return { evaluation: { id, gate_kind: kind, outcome, reasons, check_states: states, checks: entries, scope: scopeId, stale: false, missing_verifications: missingVerifications, ...(serving !== null ? { serving } : {}) } };
}

export { heldByAncestry };

// A satisfied stage gate completes its stage's work, held by the candidate
// by ancestry (SEAM.md §70; E43).
function completeStageWork(tx: Tx, candidate: CandidateRow, stage: string, evaluation: string): void {
  const held = heldByAncestry(tx.db, candidate);
  const row = tx.db.prepare('SELECT "work_item" FROM "stages" WHERE "id" = ?').get(stage) as { work_item: string | null } | undefined;
  if (!row?.work_item || !held.includes(row.work_item)) return;
  const item = getWorkItem(tx, row.work_item);
  if (!item || item.status !== 'verifying' || item.kind !== 'stage_build') return;
  transitionWork(tx, item, 'complete', {}, { candidate: candidate.id, evaluation });
  // The stage is verified with its satisfied gate (D6 §5.8: a phase waits for
  // every stage `verified` at T2 and T3).
  tx.db.prepare(`UPDATE "stages" SET "status" = 'verified' WHERE "id" = ? AND "status" = 'integrated'`).run(stage);
}

// The unresolved `spec_changed` obligations that hold a scope (D6 §4.5;
// B05; the driver's ruling on M401's T1 run, slice 37): one on a check the
// scope requires, named by the check's id; and one on a check this gate
// kind does not require (a stage check, at the phase gate or
// alpha_authorize or alpha_complete) whose criteria are of a requirement the
// candidate delivers, named `obligation:<key>`.
export function obligationsHolding(db: Db, project: string, scope: { required: { id: string; key: string }[]; delivered: string[] }): string[] {
  const owed = db.prepare(`SELECT DISTINCT "key", "criteria" FROM "check_obligations" WHERE "project" = ? AND "reason" = 'spec_changed' AND "resolved_at" IS NULL`).all(project) as { key: string; criteria: string }[];
  if (owed.length === 0) return [];
  const owedKeys = new Set(owed.map((o) => o.key));
  const obligated = scope.required.filter((c) => owedKeys.has(c.key)).map((c) => c.id);
  const requiredKeys = new Set(scope.required.map((c) => c.key));
  const delivered = new Set(scope.delivered);
  const owner = new Map<string, string[]>();
  for (const r of db.prepare('SELECT "id", "key", "criteria" FROM "requirements" WHERE "project" = ?').all(project) as { id: string; key: string; criteria: string | null }[]) {
    for (const c of parseJson<string[]>(r.criteria) ?? []) owner.set(c, [r.id, r.key]);
  }
  const elsewhere = owed
    .filter((o) => !requiredKeys.has(o.key) && (parseJson<string[]>(o.criteria) ?? []).some((c) => (owner.get(c) ?? []).some((x) => delivered.has(x))))
    .map((o) => `obligation:${o.key}`);
  return [...obligated, ...new Set(elsewhere)];
}

// The candidate's verification work: the item its nomination registered.
export function verificationOf(db: Db, candidate: string): { id: string; status: string; chain: number } | undefined {
  return db
    .prepare(`SELECT "id", "status", "chain" FROM "work_items" WHERE "kind" = 'verification' AND "trigger_source" = 'nomination' AND "trigger_id" = ? AND "trigger_generation" = 1`)
    .get(candidate) as { id: string; status: string; chain: number } | undefined;
}

// The generation of a candidate's review trigger (slice 37): a review whose
// sign-offs are all bound to acceptance content the candidate no longer has
// (a protected version applied while it ran: under D6 K2 a check
// correction and the review run side by side) is asked again, once per
// content, as the next generation. A review that signed nothing, or one
// still under way, is not repeated.
export function reviewGeneration(db: Db, project: string, candidate: string, contentHash: string): number {
  const latest = db
    .prepare(`SELECT "id", "status", "trigger_generation" FROM "work_items" WHERE "project" = ? AND "kind" = 'review' AND "trigger_source" = 'verification' AND "trigger_id" = ? ORDER BY "trigger_generation" DESC LIMIT 1`)
    .get(project, candidate) as { id: string; status: string; trigger_generation: number } | undefined;
  if (!latest) return 1;
  if (latest.status !== 'complete') return latest.trigger_generation;
  const signed = db
    .prepare(`SELECT s."acceptance_content_hash" AS "hash" FROM "signoffs" s JOIN "runs" r ON r."id" = s."run" WHERE r."work_item" = ? AND s."candidate" = ?`)
    .all(latest.id, candidate) as { hash: string }[];
  return signed.length > 0 && !signed.some((x) => x.hash === contentHash) ? latest.trigger_generation + 1 : latest.trigger_generation;
}

// Whether the candidate's tier queues the engine's review (E36 item 3):
// T2 or T3, the highest across its scopes under the version. The one rule
// queueReview applies, and what the owed-disposition sweep reads for "no
// review will come" (store/transitions/findings.ts askUndispositioned).
export function tierQueuesReview(db: Db, candidate: CandidateRow, version: string): boolean {
  return TIER_RANK[candidateContent(db, candidate.project, candidate, version).tier]! >= 2;
}

// The engine queues the review a tier requires (E36 item 3; E38; SEAM.md
// §70): at T2 and T3, once the candidate's verification work is complete and
// every check its stage scope requires has passed. One per candidate; it is
// chained work, created on the outcome of the Verifier's run. The tier is the
// highest across the candidate's scopes, so a T1 stage with a T2 module
// present at Alpha still queues the sign-off Alpha needs (slice 20 review,
// minor 6; D3 §4.1).
function queueReview(tx: Tx, candidate: CandidateRow, scope: Scope, states: Record<string, CheckState>): void {
  if (!tierQueuesReview(tx.db, candidate, scope.effective.id)) return;
  if (scope.required.length === 0 || scope.required.some((c) => states[c.id] !== 'passed')) return;
  const verification = verificationOf(tx.db, candidate.id);
  if (!verification || verification.status !== 'complete') return;
  const run = tx.db.prepare(`SELECT "chain" FROM "runs" WHERE "work_item" = ? AND "outcome" = 'completed' ORDER BY "seq" DESC LIMIT 1`).get(verification.id) as { chain: number } | undefined;
  const generation = reviewGeneration(tx.db, candidate.project, candidate.id, scope.contentHash);
  observeTrigger(
    tx,
    { project: candidate.project, kind: 'review', trigger_source: 'verification', trigger_id: candidate.id, trigger_generation: generation, subject: { candidate: candidate.id }, chain: run?.chain ?? verification.chain + 1, chain_origin: originOfItem(tx.db, verification.id) },
    {},
  );
}

// A satisfied `alpha_authorize` evaluation issues the one proposed
// authorization it was made for (RN R1; correction 4; SEAM.md §75). An
// earlier issued authorization of the candidate for the environment is
// superseded.
function issueAuthorization(tx: Tx, auth: AuthorizationRow, evaluation: string): void {
  if (auth.status !== 'proposed') return;
  const earlier = tx.db
    .prepare(`SELECT "id" FROM "deployment_authorizations" WHERE "candidate" = ? AND "environment" = ? AND "status" = 'issued' AND "id" <> ?`)
    .all(auth.candidate, auth.environment, auth.id) as { id: string }[];
  for (const e of earlier) {
    assertEdge('AuthorizationStatus', 'issued', 'superseded', { authorization: e.id });
    tx.db.prepare(`UPDATE "deployment_authorizations" SET "status" = 'superseded' WHERE "id" = ?`).run(e.id);
    tx.emit('authorization.superseded', { project: auth.project, candidate: auth.candidate, authorization: e.id }, { by: auth.id });
  }
  // A consumed one whose deploy has made no attempt yet is superseded too:
  // its effect has not begun, and its precondition then fails (D4 §4.1).
  supersedeUnattempted(tx, auth);
  assertEdge('AuthorizationStatus', auth.status, 'issued', { authorization: auth.id });
  tx.db.prepare(`UPDATE "deployment_authorizations" SET "status" = 'issued', "evaluation" = ? WHERE "id" = ?`).run(evaluation, auth.id);
  tx.emit('authorization.issued', { project: auth.project, candidate: auth.candidate, authorization: auth.id }, { evaluation, environment: auth.environment });
}

// ---- authorizations ------------------------------------------------------------------

// POST /v1/projects/:p/candidates/:c/authorizations (SEAM.md §75): the
// prospective authorization, recorded proposed with its exact binding. The
// same binding again is the same row.
export function proposeAuthorization(tx: Tx, args: { project: string; candidate: string; body: unknown }): { status: number; body: unknown } {
  const candidate = getCandidate(tx.db, args.candidate);
  if (!candidate || candidate.project !== args.project) throw notFound('candidate', args.candidate);
  const b = args.body;
  if (typeof b !== 'object' || b === null || Array.isArray(b)) throw new Refusal(400, 'invalid_value', 'The body must be a JSON object.', 'Send the binding.', { field: null });
  const body = b as Record<string, unknown>;
  for (const key of Object.keys(body)) {
    if (!['environment', 'artifact_digest', 'config_identity', 'target_set'].includes(key)) {
      throw new Refusal(400, 'unknown_field', `"${key}" is not a field of an authorization.`, 'Send environment, artifact_digest, config_identity and target_set.', { field: key });
    }
  }
  for (const field of ['environment', 'artifact_digest', 'config_identity']) {
    if (typeof body[field] !== 'string' || (body[field] as string).length === 0) throw new Refusal(400, 'invalid_value', `"${field}" must be a non-empty string.`, 'Correct the binding.', { field });
  }
  const targets = body.target_set;
  if (!Array.isArray(targets) || targets.length === 0 || targets.some((t) => typeof t !== 'string')) {
    throw new Refusal(400, 'invalid_value', '"target_set" must be a non-empty array of targets.', 'Correct the binding.', { field: 'target_set' });
  }
  const env = tx.db.prepare('SELECT "id", "project" FROM "environments" WHERE "id" = ?').get(body.environment) as { id: string; project: string } | undefined;
  if (!env || env.project !== args.project) throw notFound('environment', body.environment as string);
  const binding = { environment: env.id, artifact_digest: body.artifact_digest, config_identity: body.config_identity, target_set: [...(targets as string[])].sort() };
  const hash = sha256(canonical(binding));
  const existing = tx.db.prepare('SELECT * FROM "deployment_authorizations" WHERE "candidate" = ? AND "binding_hash" = ?').get(candidate.id, hash) as
    | { id: string; status: string; generation: number }
    | undefined;
  if (existing) return { status: 200, body: { authorization: { id: existing.id, status: existing.status, generation: existing.generation } } };
  const effective = effectiveVersion(tx.db, args.project);
  if (!effective) throw new Refusal(409, 'illegal_transition', 'The project has no effective protected version.', 'Nothing was recorded.', { project: args.project });
  const { n } = tx.db.prepare('SELECT COUNT(*) + 1 AS n FROM "deployment_authorizations" WHERE "candidate" = ? AND "environment" = ?').get(candidate.id, env.id) as { n: number };
  const policy = tx.db.prepare('SELECT "policy_revision" FROM "projects" WHERE "id" = ?').get(args.project) as { policy_revision: string | null };
  const id = tx.newId('dauth_');
  tx.db
    .prepare(
      `INSERT INTO "deployment_authorizations" ("id", "created_at", "project", "candidate", "environment", "artifact_digest", "source_delivery_mapping", "config_identity",
         "target_set", "policy_revision", "protected_version", "evaluation", "status", "generation", "binding_hash")
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'proposed', ?, ?)`,
    )
    .run(
      id,
      tx.at,
      args.project,
      candidate.id,
      env.id,
      body.artifact_digest,
      JSON.stringify({ dev_revision: candidate.revision, delivery_commit: null, artifact_digest: body.artifact_digest }),
      body.config_identity,
      JSON.stringify(targets),
      policy.policy_revision,
      effective.id,
      n,
      hash,
    );
  return { status: 201, body: { authorization: { id, status: 'proposed', generation: n } } };
}

// ---- what the engine evaluates by itself ------------------------------------------------

// The stage gates the engine evaluates at a tick (SEAM.md §70): of every
// candidate whose verification work is complete, each stage whose work the
// candidate holds by ancestry (E43) and is still verifying, when it has no
// evaluation yet or its latest is stale.
export function dueStageGates(db: Db, args: { project: string }): { candidate: string; stage: string }[] {
  const out: { candidate: string; stage: string }[] = [];
  const candidates = db.prepare('SELECT * FROM "candidates" WHERE "project" = ? ORDER BY "seq"').all(args.project) as CandidateRow[];
  for (const c of candidates) {
    // A superseded candidate's evaluation is refused (Q9): not evaluated by itself.
    if (c.superseded_by) continue;
    const v = verificationOf(db, c.id);
    if (!v || v.status !== 'complete') continue;
    for (const w of heldByAncestry(db, c)) {
      const item = db.prepare('SELECT "kind", "status", "subject" FROM "work_items" WHERE "id" = ?').get(w) as { kind: string; status: string; subject: string } | undefined;
      if (!item || item.kind !== 'stage_build' || item.status !== 'verifying') continue;
      const stage = parseJson<{ stage?: string }>(item.subject)?.stage;
      if (!stage) continue;
      const latest = db
        .prepare(`SELECT "stale" FROM "gate_evaluations" WHERE "candidate" = ? AND "gate_kind" = 'stage' AND "stage" = ? ORDER BY rowid DESC, "id" DESC LIMIT 1`)
        .get(c.id, stage) as { stale: number } | undefined;
      if (!latest || latest.stale === 1) out.push({ candidate: c.id, stage });
    }
    // An `asset_updated` fix held by the candidate (D7 §6.5): the stage gates
    // of the stages it updates, on this candidate, as for any work.
    for (const w of heldByAncestry(db, c)) {
      const item = db.prepare('SELECT "kind", "status", "subject" FROM "work_items" WHERE "id" = ?').get(w) as { kind: string; status: string; subject: string } | undefined;
      if (!item || item.kind !== 'fix' || item.status !== 'verifying') continue;
      const subject = parseJson<{ cause?: string; slot?: unknown; bindings?: unknown }>(item.subject) ?? {};
      if (subject.cause !== 'asset_updated') continue;
      for (const stage of assetFixStages(db, args.project, subject)) {
        if (out.some((o) => o.candidate === c.id && o.stage === stage)) continue;
        const latest = db
          .prepare(`SELECT "stale" FROM "gate_evaluations" WHERE "candidate" = ? AND "gate_kind" = 'stage' AND "stage" = ? ORDER BY rowid DESC, "id" DESC LIMIT 1`)
          .get(c.id, stage) as { stale: number } | undefined;
        if (!latest || latest.stale === 1) out.push({ candidate: c.id, stage });
      }
    }
    // A conformance stage's gate (K11): due through its own lifecycle.
    for (const stage of dueConformanceGates(db, c)) out.push({ candidate: c.id, stage });
  }
  // D-2 (objection 209; Sean's ruling of 2026-10-23, errata E180; SEAM.md
  // §562): a plain fix in `verifying` is judged as an `asset_updated` one
  // is (D7 §6.5): the stage gates, on its current candidate, of the stages
  // whose scope requires its finding's named check (fixStageGates).
  const fixes = db.prepare(`SELECT "id", "project", "kind", "status", "subject" FROM "work_items" WHERE "project" = ? AND "kind" = 'fix' AND "status" = 'verifying' ORDER BY "seq"`).all(args.project) as FixItem[];
  for (const item of fixes) {
    const judged = fixStageGates(db, item);
    if (judged === null) continue;
    for (const stage of judged.stages) {
      if (out.some((o) => o.candidate === judged.candidate.id && o.stage === stage)) continue;
      const latest = db
        .prepare(`SELECT "stale" FROM "gate_evaluations" WHERE "candidate" = ? AND "gate_kind" = 'stage' AND "stage" = ? ORDER BY rowid DESC, "id" DESC LIMIT 1`)
        .get(judged.candidate.id, stage) as { stale: number } | undefined;
      if (!latest || latest.stale === 1) out.push({ candidate: judged.candidate.id, stage });
    }
  }
  return out;
}

type FixItem = Pick<WorkRow, 'id' | 'project' | 'kind' | 'status' | 'subject'>;

// A plain fix (not `asset_updated`) in `verifying`, its finding, and the
// check that resolves it; null for any other item. Only a finding that is
// open or dispositioned `fix` and names a check is judged here: one that
// names none, or whose check cannot verify it, takes D3 §2.11's
// check_correction route.
function plainFix(db: Db, item: FixItem): FindingRow & { source_role: string | null; check: string } | null {
  if (item.kind !== 'fix' || item.status !== 'verifying') return null;
  const subject = parseJson<{ finding?: string; cause?: string }>(item.subject) ?? {};
  if (typeof subject.finding !== 'string' || subject.cause === 'asset_updated') return null;
  const f = db.prepare('SELECT * FROM "findings" WHERE "id" = ? AND "project" = ?').get(subject.finding, item.project) as (FindingRow & { source_role: string | null }) | undefined;
  if (!f || f.check === null) return null;
  if (f.status !== 'open' && !(f.status === 'dispositioned' && f.disposition === 'fix')) return null;
  return f as FindingRow & { source_role: string | null; check: string };
}

// The stages held by the candidate whose `stage` scope, under the version,
// requires the finding's named check as a check that verifies it (its
// criterion, or for a finding naming none a check covering none). No scope
// is widened to make one (Sean's D-2: "Do not ... expand check coverage
// merely to manufacture an evaluation").
function stagesRequiring(db: Db, project: string, candidate: CandidateRow, f: FindingRow & { check: string }, version: string): string[] {
  const out: string[] = [];
  for (const stage of stagesHeld(db, candidate)) {
    const named = requiredSet(db, { project, candidate, kind: 'stage', stage, version }).required.find((c) => c.key === f.check);
    const verifies = (f.criterion ?? null) === null ? verifiesByCheck(named) : verifiesCriterion(named, f.criterion ?? null);
    if (named !== undefined && verifies) out.push(stage);
  }
  return out;
}

// D-2: the stage gates a plain verifying fix is judged at: on its current
// candidate (D-4: the latest candidate not superseded holding it, itself or
// by ancestry; repair.ts currentCandidate), once that candidate's
// verification work is complete, for a finding that applies to it, each
// stage it holds whose scope requires the named check. null when there is
// none to make (fixJudgement says why).
export function fixStageGates(db: Db, item: FixItem): { candidate: CandidateRow; stages: string[] } | null {
  const f = plainFix(db, item);
  if (f === null) return null;
  const candidate = currentCandidate(db, item);
  if (!candidate || candidate.superseded_by) return null;
  if (verificationOf(db, candidate.id)?.status !== 'complete') return null;
  if (!findingApplies(db, f, candidate)) return null;
  const version = effectiveVersion(db, item.project);
  if (!version) return null;
  const stages = stagesRequiring(db, item.project, candidate, f, version.id);
  return stages.length === 0 ? null : { candidate, stages };
}

// D-3 (`fix_unjudged`, Sean's ruling of 2026-10-23, errata E180; SEAM.md
// §562): what can judge a plain verifying fix now.
// - `judgeable`: D-2 has stage gates for it (due, or evaluated and current).
// - `in_flight`: ordinary work will still move it: a run of it not ended; a
//   nomination due; a verification, review or phase verification of its
//   current candidate not complete or cancelled; a stage's own work that
//   candidate holds not complete or cancelled; a stage gate due on it.
// - `unjudged`: none of these, and no supported evaluation can judge it:
//   no candidate not superseded holds it; its candidate's verification is
//   not complete; its finding does not apply there; or no stage scope of
//   it requires the named check. `missing` names the prerequisite.
// - null: not a plain verifying fix of a finding its check can verify
//   (another route owns it), or unknown (no effective version): never
//   called unjudged.
export type FixJudgement =
  | { state: 'judgeable'; candidate: string; stages: string[] }
  | { state: 'in_flight'; candidate: string | null; why: string }
  | { state: 'unjudged'; candidate: string | null; finding: string; check: string; missing: string };

export function fixJudgement(db: Db, item: FixItem): FixJudgement | null {
  const f = plainFix(db, item);
  if (f === null) return null;
  const version = effectiveVersion(db, item.project);
  if (!version || !findingVerifiable(db, f, version.id)) return null;
  if (db.prepare(`SELECT 1 FROM "runs" WHERE "work_item" = ? AND "state" <> 'ended' LIMIT 1`).get(item.id) !== undefined) return { state: 'in_flight', candidate: null, why: 'a run of it has not ended' };
  const nomination = db.prepare('SELECT "nomination_due" FROM "projects" WHERE "id" = ?').get(item.project) as { nomination_due: string | null } | undefined;
  if (nomination?.nomination_due) return { state: 'in_flight', candidate: null, why: 'a nomination is due' };
  const unjudged = (candidate: string | null, missing: string): FixJudgement => ({ state: 'unjudged', candidate, finding: f.id, check: f.check, missing });
  const candidate = currentCandidate(db, item);
  if (!candidate || candidate.superseded_by) return unjudged(null, 'no candidate that is not superseded holds the fix, itself or by ancestry');
  const pending = db
    .prepare(
      `SELECT "id", "kind" FROM "work_items" WHERE "project" = ? AND "kind" IN ('verification', 'review', 'phase_verification') AND json_extract("subject", '$.candidate') = ?
         AND "status" NOT IN ('complete', 'cancelled') ORDER BY "seq" LIMIT 1`,
    )
    .get(item.project, candidate.id) as { id: string; kind: string } | undefined;
  if (pending) return { state: 'in_flight', candidate: candidate.id, why: `${pending.kind} ${pending.id} of ${candidate.id} is not complete` };
  for (const w of heldByAncestry(db, candidate)) {
    const held = db.prepare('SELECT "kind", "status" FROM "work_items" WHERE "id" = ?').get(w) as { kind: string; status: string } | undefined;
    if (held?.kind === 'stage_build' && held.status !== 'complete' && held.status !== 'cancelled') return { state: 'in_flight', candidate: candidate.id, why: `the stage work ${w} it holds is ${held.status}` };
  }
  const verification = verificationOf(db, candidate.id);
  if (verification?.status !== 'complete') {
    return unjudged(
      candidate.id,
      verification === undefined ? `candidate ${candidate.id} has no verification work, so no stage gate of it is ever due` : `the verification ${verification.id} of candidate ${candidate.id} is ${verification.status}, so no stage gate of it is due`,
    );
  }
  if (dueStageGates(db, { project: item.project }).some((g) => g.candidate === candidate.id)) return { state: 'in_flight', candidate: candidate.id, why: `a stage gate of ${candidate.id} is due` };
  if (!findingApplies(db, f, candidate)) return unjudged(candidate.id, `finding ${f.id} does not apply to candidate ${candidate.id} (an approved applicability assessment excludes it)`);
  const stages = stagesRequiring(db, item.project, candidate, f, version.id);
  if (stages.length > 0) return { state: 'judgeable', candidate: candidate.id, stages };
  // Where the check is required instead, as the owner reads it.
  const at: string[] = [];
  if (requiredSet(db, { project: item.project, candidate, kind: 'alpha_authorize', stage: null, version: version.id }).required.some((c) => c.key === f.check)) {
    at.push('at alpha_authorize, which the engine evaluates only for a proposed deployment authorization');
  }
  if (phaseScopeChecks(db, item.project, candidate, version.id).some((c) => c.key === f.check)) at.push('at the phase gate, which the engine evaluates only at the phase completion');
  return unjudged(
    candidate.id,
    `no stage scope of candidate ${candidate.id} requires check ${f.check}${at.length > 0 ? `; it is required only ${at.join(' and ')}` : ''}, so no stage gate the engine evaluates can resolve finding ${f.id}`,
  );
}

// What the main thread reads before an evaluation (gates/prepare.ts): the
// repository and the commit the integration branch is at, the effective
// roots, and the records the candidate's executions name.
export function gateFactsRead(db: Db, args: { project: string; candidate: string }) {
  const p = db.prepare('SELECT "dev_repo_path", "integration_branch" FROM "projects" WHERE "id" = ?').get(args.project) as { dev_repo_path: string; integration_branch: string } | undefined;
  if (!p) throw notFound('project', args.project);
  const head = db.prepare('SELECT "expected_oid" FROM "ref_registry" WHERE "project" = ? AND "ref" = ?').get(args.project, `refs/heads/${p.integration_branch}`) as
    | { expected_oid: string }
    | undefined;
  const effective = effectiveVersion(db, args.project);
  const records = db
    .prepare(
      `SELECT DISTINCT rec."id", rec."path", rec."sha256", rec."bytes", rec."missing_at" FROM "records" rec
       WHERE rec."published" = 1 AND rec."id" IN (
         SELECT r."output" FROM "check_results" r WHERE r."candidate" = ? AND r."output" IS NOT NULL
         UNION SELECT r."output" FROM "evidence_reuse" e JOIN "check_results" r ON r."id" = e."check_result" WHERE e."candidate" = ? AND r."output" IS NOT NULL)`,
    )
    .all(args.candidate, args.candidate) as { id: string; path: string | null; sha256: string | null; bytes: number | null; missing_at: string | null }[];
  return { repo: p.dev_repo_path, head: head?.expected_oid ?? null, roots: effective ? (JSON.parse(effective.roots) as string[]) : null, records };
}

// ---- the gate's own ref reads (D3 §5 X1; Q4, N02; SEAM.md §193) -------------------------

// One registered ref the evaluation reads, and the registry's generation of
// it: the value it expects and the values an unfinished journaled ref update
// of the engine's own is moving it to.
export interface RegisteredRef {
  registry: string;
  ref: string;
  expected: string;
  moving: string[];
}

// The integration branch's ref and the candidate's nomination ref, where
// registered, as the registry has them now.
export function gateRefRegistry(db: Db, args: { project: string; candidate: string }): RegisteredRef[] {
  const p = db.prepare('SELECT "integration_branch" FROM "projects" WHERE "id" = ?').get(args.project) as { integration_branch: string } | undefined;
  if (!p) throw notFound('project', args.project);
  const c = getCandidate(db, args.candidate);
  const names = [`refs/heads/${p.integration_branch}`, ...(c && c.project === args.project ? [nominationRef(c.seq)] : [])];
  const moving = movingRefs(db, args.project);
  const out: RegisteredRef[] = [];
  for (const ref of names) {
    const row = db.prepare('SELECT "id", "expected_oid" FROM "ref_registry" WHERE "project" = ? AND "ref" = ?').get(args.project, ref) as { id: string; expected_oid: string } | undefined;
    if (row) out.push({ registry: row.id, ref, expected: row.expected_oid, moving: moving[ref] ?? [] });
  }
  return out;
}

// What an evaluation's reads found changed, recorded before its transaction
// as an integrity observation (D1 §7.6; SEAM.md §32). Reconciled against the
// registry as it is now: if its expected value has moved since the read, or
// what was found is now the engine's own journaled write, nothing is
// recorded (the next read tells). Recorded once (recordObservation).
export function observeGateRefs(tx: Tx, args: { project: string; changes: { registry: string; expected: string; found: string | null }[] }): { observed: number } {
  let observed = 0;
  const moving = movingRefs(tx.db, args.project);
  for (const c of args.changes) {
    const row = tx.db.prepare('SELECT "ref", "expected_oid" FROM "ref_registry" WHERE "id" = ? AND "project" = ?').get(c.registry, args.project) as { ref: string; expected_oid: string } | undefined;
    if (!row || row.expected_oid !== c.expected || c.found === row.expected_oid) continue;
    if (c.found !== null && (moving[row.ref] ?? []).includes(c.found)) continue;
    recordObservation(tx, args.project, { subject: 'ref', ref: c.registry, expected: c.expected, found: c.found });
    observed++;
  }
  return { observed };
}
