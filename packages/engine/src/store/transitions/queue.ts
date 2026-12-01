// The attention queue's eleven kinds (build spec §3; D1 §§3.4, 4.6, 9.7, 10;
// RN R4; build spec §6 correction 22; Review B12; SEAM.md §§76-82). For each
// kind: what its preview binds (the dependency manifest, ../contract in the
// tests), its options with their effect plans and blockers, whether the
// question still stands, what a positive answer does, and what withdrawing
// an invalidated effect undoes. Every answer is checked against what the
// engine computes now, from current rows and the current time; the tick's
// decision step invalidates a decision whose dependency changed and, where
// the question stands, raises its next generation; and it escalates a
// decision past its target.

import { type AlphaDisposition, type RunFate, iterationControlManifest, runsUnderWay } from './prototype.js';
import { recordAuthoringPending } from '../../plan/deferral.js';
import { authoredAgainst } from '../../spec/change.js';
import { recordMetMilestones } from '../../scheduler/milestones.js';
import { inConformancePhase } from '../../adopt/conformance.js';
import { executionSeqHigh, proposalDiscovery, proposalHasErrors } from './checks.js';
import { configuredAuthority, discoveryHash } from './classification.js';
import { runningClassifierVersion } from '../../checks/classify.js';
import type { Discovery } from '../../checks/discovery.js';
import { type Policy, wideningKeys } from '../../config/project-policy.js';
import { nowIso } from '../../clock.js';
import { Refusal } from '../../refusal.js';
import { specRevision } from './baseline.js';
import { canonical, illegal, notFound, parseJson, sha256 } from './common.js';
import type { CommandResult, Effect } from './control.js';
import {
  type DecisionKind,
  type DecisionRow,
  type DecisionSpec,
  type OptionSpec,
  consumeDecision,
  currentPreview,
  getDecision,
  invalidateDecision,
  openDecision,
  raiseDecision,
  stale,
} from './decisions.js';
import { contentHash, getCandidate, markStale, predecessors, requiredSet } from './evidence.js';
import { BLOCKING_SEVERITIES, type FindingRow, blocks, findingApplies, fixJudgement } from './gates.js';
import { intendOperation, opDetail } from './journal.js';
import { answerRolloutPartial, deployBlockerPreview, preemptTeardown, refusedCompletionFacts, requestVerification, rolloutPartialPreview } from './deploy.js';
import { ENV_OOB_OPTIONS, answerEnvironmentChange, changeRow, envChangeManifest } from './observe.js';
import { CORRECTION_KIND, approveProposal, effectiveVersion, getProposal, invalidateResults, settleProposalFindings, withdrawApproval } from './protected.js';
import { type OobRow, type RegistryRow, integrationRef, nextCounter, projectRepoRow, recordRevision, registerRef, registryRow } from './repo.js';
import { getRun, heldByPlan, heldOnRequalification, refusalOf, requalificationHold } from './runs.js';
import { deploymentEvidenceOf } from './alpha-gap.js';
import { engineSettings, policyRevision, projectEffective } from './settings.js';
import { type Tx, delegationOf } from './tx.js';
import { canaryKindsOf } from '../../trust/canaries.js';
import { priceRunLimit } from './preparation-price.js';
import { requestedModelOf } from './requested-model.js';
import { admissionRefusal, attemptAdmission } from './qualification-budget.js';
import { activateEntry, attemptManifest, authorizeAttempt, currentHostQualification, entryManifest, getAttempt, getEntry, getHostRow } from './trust.js';
import { type WorkRow, getWorkItem, observeTrigger, originOfItem, originOfRun, transitionWork } from './work.js';
import { answerConflict, conflictPreview, correctionFor, findingVerification, routeMissingVerification, settleConflicts } from './repair.js';
import { REPLAN_OPTION, answerReplan, replanOffered, requestEarlyReplan } from '../../plan/replace.js';
import { hostIdentity } from '../../trust/host.js';
import { CHANGE_SPEC_CATEGORIES } from '../../runs/report.js';
import { correctCommand, correctionOpenKeys, correctionProposalDecided, correctionRequestOf, requestFromFinding, requestsFromFindings, specChangeKind } from '../../spec/change.js';
import { ADOPTION_MODE, ADOPTION_MODE_KEYS, REQUIREMENT_CONFIRM, REQUIREMENT_CONFIRM_KEYS } from '../../adopt/records.js';
import { ARCHITECTURE_APPROVAL, BUNDLE_KEYS, IDEA_ACCEPT, IDEA_ACCEPT_KEYS, PLAN_APPROVAL, PLAN_KEYS, SPEC_APPROVAL, SPEC_APPROVAL_KEYS } from '../../sessions/decisions.js';
import { DESIGN_DUE, DESIGN_DUE_KEYS, requestDesignerSession } from '../../design/due.js';
import { designBatchKeyOf } from '../../design/batch-key.js';
import { DESIGN_APPROVAL, DESIGN_APPROVAL_KEYS, DESIGN_VERDICTS, DESIGN_VERDICTS_KEYS } from '../../design/approval.js';
import { DESIGN_CONFLICT, DESIGN_CONFLICT_SCOPE } from '../../design/findings.js';
import { PREPARATION_KEYS, PROTOTYPE_PREPARATION_APPROVAL } from '../../prototype/brief.js';
import { DEPLOYMENT_TARGET_APPROVAL, DEPLOYMENT_TARGET_KEYS } from './deploy-target.js';

type Db = Tx['db'];

// What the main thread read afresh for an answer or an effect (D1 §10.5;
// SEAM.md §79): the integration branch's head as the repository has it, and
// what an observed ref or checkout holds now.
export interface Facts {
  head?: string | null;
  found?: string | null;
  // A Stop's or an Abandon's run: its backend had already exited on its own
  // (Q13), as the running engine knows it.
  exited?: boolean;
  // A Stop or a Discard of a prototype iteration (slice E2): of its runs
  // under way, those whose backend had already exited on its own, and those
  // whose end the running engine has already decided, as it knows them.
  exited_runs?: string[];
  decided_runs?: string[];
  // A protected application's revalidation (D3 §3.3; SEAM.md §218): the
  // class and the proposal's discovery as the classifier gives them again.
  classification?: string | null;
  discovery?: Discovery | null;
}

export type { KindSpec, Subject };
export { consumed, recordApproval, recordIntent };

export interface Preview {
  manifest: Record<string, unknown>;
  options: OptionSpec[];
  question: string;
  evidence?: DecisionSpec['evidence'];
  blockedWorkItems?: string[];
  blockedOperation?: string;
  // Facts recorded with the question when it is raised, never bound by it
  // (decision.raised's payload).
  raised?: Record<string, unknown>;
}

type Subject = Pick<DecisionRow, 'project' | 'kind' | 'subject_type' | 'subject_id' | 'scope' | 'options'>;

interface KindSpec {
  // The question as it stands now; null if it no longer stands.
  preview(tx: Tx, d: Subject, facts?: Facts): Preview | null;
  // What the decision is bound to now, whether or not the question stands:
  // what an effect's preconditions are compared with.
  manifest(tx: Tx, d: Subject, facts?: Facts): Record<string, unknown>;
  // The tick raises the next generation itself when a dependency changed
  // (not for a question a command raises: SEAM.md §76).
  reraise: boolean;
  answer(tx: Tx, d: DecisionRow, option: string, note: string | null, facts: Facts, extra?: AnswerExtra): CommandResult;
  // Before anything else of an answer (D6 §5.5; M448 (d)): a refusal the
  // kind's subject itself gives, committed with what it records (a bundle
  // marked stale), or null to go on. Asked of an open or invalidated
  // decision only.
  guard?(tx: Tx, d: DecisionRow, option: string): CommandResult | null;
  // An effect of this kind was invalidated: undo the consumption's local
  // transition; return whether the question is raised again.
  withdraw?(tx: Tx, d: DecisionRow): boolean;
}

// What an answer carries beside its option and note: the `build_first`
// exception's reason and independent review (D6 §6.2; F §5.1).
export interface AnswerExtra {
  reason?: unknown;
  review?: unknown;
  // D7 §6.4 (SEAM.md §486): the slots an owner holds with design_approval's approve.
  assets_held?: unknown;
  // D7 §11 (SEAM.md §514): the time `later` asks design_due again at.
  until?: unknown;
  // D7 §10.3 (SEAM.md §525): design_verdicts' confirmation, the verdicts the
  // owner edits and strikes, and the severity of the defects it files.
  edits?: unknown;
  strikes?: unknown;
  severity?: unknown;
}

const consumed = (d: DecisionRow, effects: Effect[] = []): CommandResult => ({ status: 200, body: { decision: { id: d.id, status: 'consumed' } }, effects });

const policyRevisionId = (db: Db, project: string): string | null =>
  (db.prepare('SELECT "policy_revision" FROM "projects" WHERE "id" = ?').get(project) as { policy_revision: string | null } | undefined)?.policy_revision ?? null;

// ---- approvals and effect intents --------------------------------------------------

function recordApproval(tx: Tx, d: DecisionRow, args: { consequence: string; subjectType: string; subjectId: string; contentHash?: string | null; resultHash?: string | null }): string {
  const id = tx.newId('appr_');
  tx.db
    .prepare(
      `INSERT INTO "approvals" ("id", "created_at", "project", "decision", "actor", "consequence", "subject_type", "subject_id", "acceptance_content_hash", "result_hash",
         "policy_revision", "consumed_at", "delegation")
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      tx.at,
      d.project,
      d.id,
      tx.actor.actor_kind,
      args.consequence,
      args.subjectType,
      args.subjectId,
      args.contentHash ?? null,
      args.resultHash ?? null,
      d.project === null ? null : policyRevisionId(tx.db, d.project),
      tx.at,
      // D7 (migration 0053): who performed the approval and its scope.
      canonical({ ...delegationOf(tx.actor), scope: { decision: d.id, kind: d.kind, subject_type: d.subject_type, subject_id: d.subject_id } }),
    );
  return id;
}

function recordIntent(tx: Tx, d: DecisionRow, args: { approval: string | null; kind: string; plan: Record<string, unknown> }): Effect {
  const preconditions = KINDS[d.kind as DecisionKind]!.manifest(tx, d);
  const id = tx.newId('eff_');
  tx.db
    .prepare(
      `INSERT INTO "effect_intents" ("id", "created_at", "project", "decision", "approval", "operation", "preconditions", "status", "kind", "plan")
       VALUES (?, ?, ?, ?, ?, NULL, ?, 'pending', ?, ?)`,
    )
    .run(id, tx.at, d.project, d.id, args.approval, JSON.stringify(preconditions), args.kind, JSON.stringify(args.plan));
  tx.emit('intent.recorded', { project: d.project, decision: d.id, intent: id }, { kind: args.kind });
  return { kind: 'effect', intent: id };
}

// The open requirement_conflict findings an Architect's runs of a replan
// reported (D6 §5.4).
function replanConflicts(db: Db, item: { id: string; kind: string }): string[] {
  if (item.kind !== 'replan') return [];
  return (
    db
      .prepare(`SELECT f."id" FROM "findings" f JOIN "runs" r ON r."id" = f."source_run" WHERE r."work_item" = ? AND f."category" = 'requirement_conflict' AND f."status" <> 'resolved' ORDER BY f."seq"`)
      .all(item.id) as { id: string }[]
  ).map((r) => r.id);
}

// ---- blocker --------------------------------------------------------------------------

const BLOCKER_EVIDENCE: unknown[] = [];

// What a record a preview rests on is now: whether a detector has matched it
// since (quarantined) and whether its bytes are gone (missing). A scan still
// pending is not a change (SEAM.md §77).
export function recordState(db: Db, id: string | null): { record: string | null; quarantined: boolean | null; missing: boolean | null } {
  if (id === null) return { record: null, quarantined: null, missing: null };
  const row = db.prepare('SELECT "post_scan", "missing_at" FROM "records" WHERE "id" = ?').get(id) as { post_scan: string; missing_at: string | null } | undefined;
  return { record: id, quarantined: row ? row.post_scan === 'hit' : null, missing: row ? row.missing_at !== null : true };
}

// The evidence a blocked work item's question rests on (Review B12, "the
// blocker cause, dependent evidence"): the run whose end blocked it and the
// records that run left, its result and its transcript, as they are now.
function workEvidence(tx: Tx, itemId: string): Record<string, unknown> {
  const run = tx.db.prepare('SELECT "id", "result", "transcript" FROM "runs" WHERE "work_item" = ? ORDER BY "seq" DESC LIMIT 1').get(itemId) as
    | { id: string; result: string | null; transcript: string | null }
    | undefined;
  // D6 (DECISIONS item 57; M643 (d)): a replan's question lists the work
  // held behind it (runs.ts heldByPlan), when any is.
  const held = heldBehindReplan(tx.db, itemId);
  const dependents = held.length > 0 ? { held_dependents: held } : {};
  if (!run) return { run: null, result: recordState(tx.db, null), transcript: recordState(tx.db, null), ...dependents };
  return { run: run.id, result: recordState(tx.db, run.result), transcript: recordState(tx.db, run.transcript), ...dependents };
}

function heldBehindReplan(db: Db, itemId: string): { work_item: string; kind: string; criteria: string[] }[] {
  const replan = db.prepare(`SELECT "project", "kind" FROM "work_items" WHERE "id" = ?`).get(itemId) as { project: string; kind: string } | undefined;
  if (!replan || replan.kind !== 'replan') return [];
  const items = db.prepare(`SELECT * FROM "work_items" WHERE "project" = ? AND "kind" = 'check_authoring' AND "trigger_source" = 'authoring_gap' AND "status" NOT IN ('complete', 'cancelled') ORDER BY "seq"`).all(replan.project) as WorkRow[];
  return items
    .filter((w) => heldByPlan(db, w)?.replan === itemId)
    .map((w) => ({ work_item: w.id, kind: w.kind, criteria: deploymentEvidenceOf((w as WorkRow & { trigger_evidence?: string | null }).trigger_evidence ?? null)?.missing.criteria ?? [] }));
}

// A specification change's correction parked with its obligations open
// (the driver's ruling Q13): the question names their checks.
// S3 (SEAM.md §557): the question, and its cancel option, name the owner's
// command that registers the correction again after a cancel.
function obligationText(db: Db, item: { id: string; kind: string; project: string }): string {
  if (item.kind !== 'check_correction') return '';
  const keys = correctionOpenKeys(db, item.id);
  const command = correctionCommand(db, item);
  return keys.length === 0 || command === null
    ? ''
    : ` Nothing was applied and nothing assessed: the specification change's obligations on ${keys.join(', ')} stay open, and every gate names them until a correction or the Verifier's assessment resolves them. If you cancel it, \`${command}\` registers the correction again.`;
}

// The owner's command for a specification change's correction that leaves
// obligations open (S3); null for any other item.
function correctionCommand(db: Db, item: { id: string; kind: string; project: string }): string | null {
  if (item.kind !== 'check_correction') return null;
  const request = correctionRequestOf(db, item.id);
  if (request === null || correctionOpenKeys(db, item.id).length === 0) return null;
  return correctCommand(item.project, request);
}

const CANCEL_CONSEQUENCE = 'The item is cancelled and never dispatched again.';
const cancelConsequence = (db: Db, item: { id: string; kind: string; project: string }): string => {
  const command = correctionCommand(db, item);
  return command === null ? CANCEL_CONSEQUENCE : `${CANCEL_CONSEQUENCE} The specification change's obligations stay open; \`${command}\` registers its correction again.`;
};

// ---- fix_unjudged (D-3; objection 209; Sean's ruling of 2026-10-23, errata E180; SEAM.md §562) ----

// The scope of the one blocker a plain verifying fix gets when no
// evaluation the engine supports can judge it (gates.ts fixJudgement): apart
// from the item's other blockers, so neither replaces the other.
export const FIX_UNJUDGED_SCOPE = 'fix_unjudged';

// The question stands while the fix is in that state. The manifest names the
// fix, its finding, the named check, the current candidate and the missing
// prerequisite; nothing in it moves while the state holds, so the open
// question keeps its generation (no duplicate on ticks).
function fixUnjudgedPreview(tx: Tx, item: WorkRow): Preview | null {
  const j = fixJudgement(tx.db, item);
  if (j === null || j.state !== 'unjudged') return null;
  return {
    manifest: {
      work_item: item.id,
      subject_status: item.status,
      cause: 'fix_unjudged',
      finding: j.finding,
      check: j.check,
      candidate: j.candidate,
      missing: j.missing,
      quarantined: false,
      evidence: workEvidence(tx, item.id),
      continuation: null,
    },
    options: [
      {
        key: 'retry',
        label: 'Retry',
        consequence:
          'Nothing is dispatched and no Builder runs: the fix stays verifying and the engine judges again, at its next tick, whether a gate it evaluates can resolve the finding. If one can, that gate is evaluated; if none can yet, you are asked again.',
        effect: { work_item: item.id, judge: 'again' },
      },
      {
        key: 'cancel',
        label: 'Cancel',
        consequence: `The fix ${item.id} is cancelled, and nothing else. Finding ${j.finding} stays unresolved: its fix disposition is withdrawn and you are asked again how to disposition it.`,
        effect: { work_item: item.id, to: 'cancelled', finding: j.finding },
      },
    ],
    question:
      `Fix ${item.id} for finding ${j.finding} (check ${j.check}) is verifying, and no gate the engine evaluates${j.candidate ? ` on ${j.candidate}` : ''} can judge it: ${j.missing}. ` +
      'Retry to judge it again, or cancel the fix (the finding stays unresolved and its disposition is asked again).',
    blockedWorkItems: [item.id],
  };
}

// At the tick, after the gates (scheduler/tick.ts): each plain verifying fix
// no supported evaluation can judge gets one fix_unjudged blocker, never a
// second while one is open. An answered one is not raised again by itself:
// `retry` leaves the fix as it is, so the next tick asks once more only if it
// is still unjudged; `cancel` ends the fix. Returns the questions raised.
export function askUnjudgedFixes(tx: Tx, args: { project: string }): number {
  const fixes = tx.db.prepare(`SELECT "id" FROM "work_items" WHERE "project" = ? AND "kind" = 'fix' AND "status" = 'verifying' ORDER BY "seq"`).all(args.project) as { id: string }[];
  let n = 0;
  for (const { id } of fixes) {
    const open = tx.db
      .prepare(`SELECT 1 FROM "decisions" WHERE "kind" = 'blocker' AND "subject_type" = 'work_item' AND "subject_id" = ? AND "scope" = ? AND "status" = 'open' LIMIT 1`)
      .get(id, FIX_UNJUDGED_SCOPE);
    if (open) continue;
    if (fixJudgement(tx.db, getWorkItem(tx, id)!)?.state !== 'unjudged') continue;
    if (raiseQuestion(tx, { project: args.project, kind: 'blocker', subjectType: 'work_item', subjectId: id, scope: FIX_UNJUDGED_SCOPE })) n++;
  }
  return n;
}

// `cancel`: the fix only. Its finding is not resolved: the `fix`
// disposition the cancelled work carried out is withdrawn (the finding
// open again, `finding.reopened`), and the disposition it owes is put to the
// owner again (scope disposition_owed). Nothing is dispatched.
function cancelUnjudgedFix(tx: Tx, item: WorkRow, decision: string): void {
  const finding = parseJson<{ finding?: string }>(item.subject)?.finding ?? null;
  transitionWork(tx, item, 'cancelled', {}, { decision, cause: 'fix_unjudged', finding });
  const f = finding === null ? undefined : findingRow(tx.db, finding);
  if (!f) return;
  if (f.status === 'dispositioned' && f.disposition === 'fix') {
    tx.db
      .prepare(
        `UPDATE "findings" SET "status" = 'open', "disposition" = NULL, "disposition_authority" = NULL, "disposition_by" = NULL, "disposition_at" = NULL, "disposition_seq" = NULL,
           "linked_issue" = NULL, "defer_target" = NULL WHERE "id" = ?`,
      )
      .run(f.id);
    tx.emit('finding.reopened', { project: f.project, finding: f.id }, { cause: 'fix_cancelled', work_item: item.id, decision, disposition: 'fix' });
    markStale(tx, { project: f.project });
  }
  raiseQuestion(tx, { project: f.project, kind: 'finding_disposition', subjectType: 'finding', subjectId: f.id, scope: OWED_SCOPE });
}

function blockerPreview(tx: Tx, d: Subject): Preview | null {
  if (d.subject_type === 'work_item') {
    const item = getWorkItem(tx, d.subject_id);
    if (item && d.scope === FIX_UNJUDGED_SCOPE) return fixUnjudgedPreview(tx, item);
    const blocker = parseJson<{ reason: string; worktree?: string; replan?: string }>(item?.blocker ?? null);
    if (!item || !blocker) return null;
    // Answered `replan` (D6 §5.7): the item waits for the replacement; no
    // question stands.
    if (blocker.replan) return null;
    // D3 §5 X2: a conflict stopped the item's repair (repair.ts).
    const conflict = conflictPreview(item, tx.db);
    if (conflict !== null) return { ...conflict, blockedWorkItems: [item.id] };
    if (item.status === 'parked') {
      const what =
        blocker.reason === 'integration_branch_checked_out'
          ? `its integration was refused: the integration branch is checked out in the worktree ${blocker.worktree ?? '(unknown)'}, which the engine does not own. Switch that worktree to another branch, or detach it, then retry`
          : blocker.reason === 'preflight_refusals_max'
            ? `${PARK_TEXT.preflight_refusals_max}${lastRefusalText(tx.db, item.id)}`
            : (PARK_TEXT[blocker.reason] ?? blocker.reason);
      return {
        // The continuation an answer allows (SEAM.md §105): the status a retry
        // resumes the item to, and the revision its next run starts from as
        // the item stores it (its checkpoint, D1 §7.4; null: the head). A
        // changed checkpoint is another consequence of the same answer
        // (build spec §6 correction 22).
        manifest: {
          work_item: item.id,
          subject_status: 'parked',
          cause: blocker.reason,
          quarantined: false,
          evidence: workEvidence(tx, item.id),
          continuation: { status: 'eligible', from: item.continue_from },
        },
        options: [
          { key: 'retry', label: 'Retry', consequence: 'The item becomes eligible and is dispatched again by the scheduler.', effect: { work_item: item.id, to: 'eligible' } },
          // D6 §5.7, A.2: a stage's work parked by its repair limits.
          ...((blocker.reason === 'repair_attempts_max' || blocker.reason === 'no_progress_max') && replanOffered(tx.db, item) ? [REPLAN_OPTION(item)] : []),
          // D7 §8.3 (SEAM.md §513): a replan refused for design coverage
          // after its repair: a repair cannot add screens, a design can.
          ...(item.kind === 'replan' && replanDesignRefused(tx.db, item.id)
            ? [
                {
                  key: 'replan',
                  label: 'Replan',
                  consequence: 'The Architect plans the phase again from the start, its repairs counted afresh; the plan check reads the design then current.',
                  effect: { work_item: item.id, to: 'eligible', replan: true },
                },
                {
                  key: 'design',
                  label: 'Design',
                  consequence: 'A Designer session is opened for you (no process before your first turn); the replan stays parked, asked again here, until a design covering it is approved and you retry it.',
                  effect: { work_item: item.id, open: 'designer' },
                },
              ]
            : []),
          // D6 §5.4: a replan whose Architect reported a requirement it
          // cannot plan routes the conflict to a specification change (D3 X2).
          ...(replanConflicts(tx.db, item).length > 0
            ? [{ key: 'change_spec', label: 'Change the spec', consequence: 'spec_change work is raised for each conflict the Architect reported; nothing of the spec changes until it is approved. This replan is cancelled: the approved change replans.', effect: { work_item: item.id, register: 'spec_change', findings: replanConflicts(tx.db, item) } }]
            : []),
          { key: 'cancel', label: 'Cancel', consequence: cancelConsequence(tx.db, item), effect: { work_item: item.id, to: 'cancelled' } },
          // D6 §6.2, A.2 (F §5.1): a phase's authoring parked, the owner may
          // let its Builders build first, with a reason and an independent
          // review; nothing of the coverage is waived.
          ...(item.kind === 'check_authoring'
            ? [
                {
                  key: 'build_first',
                  label: 'Build first',
                  consequence:
                    "The phase's Builders are released before its checks exist: the answer records your reason, an independent review (a person's or a Reviewer run's) and the phase it binds; the authoring obligations stay, and the phase and deployment gates carry AUTHORING_INCOMPLETE until the checks exist and pass.",
                  effect: { work_item: item.id, exception: 'build_first' },
                },
              ]
            : []),
        ],
        question:
          item.kind === 'replan'
            ? `Work item ${item.id} (replan) is parked: ${what}${replanRefusal(tx, item.id)}. Retry it, or cancel it; or plan the phase yourself in an Architect session (POST /v1/projects/${item.project}/sessions with role architect; surety session open architect), whose published plan supersedes this item.`
            : `Work item ${item.id} (${item.kind}) is parked: ${what}.${obligationText(tx.db, item)} Retry it, or cancel it.`,
        blockedWorkItems: [item.id],
      };
    }
    // A deploy whose completion was refused (D4 §4.7; the driver's ruling 2
    // on M401, slice 37): re-verification when it can succeed, the
    // preempting teardown, or abandonment of the completion.
    const refused = refusedCompletionFacts(tx.db, item);
    if (refused !== null) {
      return {
        manifest: {
          work_item: item.id,
          operation: refused.operation,
          subject_status: item.status,
          cause: refused.cause,
          quarantined: false,
          evidence: workEvidence(tx, item.id),
          continuation: { reverify: refused.reverify },
        },
        options: [
          ...(refused.reverify
            ? [{ key: 'reverify', label: 'Verify again', consequence: `A new verification round of operation ${refused.operation} is registered; its completion is evaluated again on its results.`, effect: { operation: refused.operation, round: 'next' } }]
            : []),
          {
            key: 'teardown',
            label: 'Tear down',
            consequence: 'A teardown of the environment stops only what the engine positively owns of it; this deploy work is cancelled.',
            effect: { environment: refused.environment, teardown: { linked: refused.operation }, work_item: item.id, to: 'cancelled' },
          },
          { key: 'abandon', label: 'Abandon completion', consequence: 'The deploy work is cancelled; the deployment stays as it is, not verified. Nothing is stopped or rolled back.', effect: { work_item: item.id, to: 'cancelled' } },
        ],
        question:
          `Deploy work ${item.id} (operation ${refused.operation} on ${refused.environment_name}) could not complete: ${refused.cause.replace(/^deploy_completion_refused:?/, '') || 'its completion was refused'}. ` +
          (refused.reverify ? 'Verify it again, tear the environment down, or abandon the completion.' : 'Tear the environment down, or abandon the completion.'),
        blockedWorkItems: [item.id],
      };
    }
    // The bare `block` template (awaiting.ts; the driver's ruling on M09 and
    // M234, slice 37): the item waits for a person to send it back to the
    // status it left, or to cancel it.
    if (item.status === 'awaiting_decision' && blocker.reason === 'block' && item.continuation !== null) {
      return {
        manifest: {
          work_item: item.id,
          subject_status: 'awaiting_decision',
          cause: 'block',
          quarantined: false,
          evidence: workEvidence(tx, item.id),
          continuation: { status: item.continuation, from: item.continue_from },
        },
        options: [
          { key: 'resume', label: 'Resume', consequence: `The item returns to ${item.continuation}, the status it left.`, effect: { work_item: item.id, to: item.continuation } },
          { key: 'cancel', label: 'Cancel', consequence: 'The item is cancelled and never dispatched again.', effect: { work_item: item.id, to: 'cancelled' } },
        ],
        question: `Work item ${item.id} (${item.kind}) is blocked awaiting a decision; it left ${item.continuation}. Resume it there, or cancel it.`,
        blockedWorkItems: [item.id],
      };
    }
    if (item.status === 'eligible' && blocker.reason === 'max_chained_roles') {
      return {
        manifest: {
          work_item: item.id,
          subject_status: 'eligible',
          cause: 'max_chained_roles',
          // The chain the cap binds (D6 §6.5; K3; SEAM.md §429).
          chain_origin: originOfItem(tx.db, item.id),
          quarantined: false,
          evidence: workEvidence(tx, item.id),
          continuation: { status: 'dispatch', from: item.continue_from },
        },
        options: [
          { key: 'continue', label: 'Continue', consequence: 'The work starts a new chain and the scheduler dispatches it.', effect: { work_item: item.id, chain: 0 } },
          { key: 'cancel', label: 'Cancel', consequence: 'The work is cancelled without a launch.', effect: { work_item: item.id, to: 'cancelled' } },
        ],
        question:
          `Work item ${item.id} (${item.kind}) was created by the outcome of a run, and the project's max_chained_roles does not let it run ` +
          'without a person. Continue to let the scheduler dispatch it, or cancel it.',
        blockedWorkItems: [item.id],
      };
    }
    return null;
  }
  // An entry that needs requalification (D2 §4.1; real loop run 4): the
  // project's work its refusal holds, and what the owner does. Only the
  // owner can start a qualification (D2 §7.2, Q7: a paid canary runs only by
  // the operator's explicit command and approval), so the question names the
  // command; acknowledging it establishes nothing. It no longer stands, and
  // the work is released, once an entry of this host's mechanism is active.
  if (d.subject_type === 'trust_entry') {
    if (d.project === null) return null;
    const held = heldOnRequalification(tx.db, d.project, d.subject_id);
    const e = getEntry(tx.db, d.subject_id);
    if (held.length === 0 || !e) return null;
    const hold = requalificationHold(tx.db, getWorkItem(tx, held[0]!)!)!;
    const host = currentHostQualification(tx.db);
    const then = e.host_qualification === null ? undefined : getHostRow(tx.db, e.host_qualification);
    return {
      manifest: {
        trust_entry: e.id,
        subject_status: e.status,
        cause: 'requalification_required',
        quarantined: false,
        evidence: BLOCKER_EVIDENCE,
        continuation: null,
        work_items: held,
        host_qualification: host?.id ?? null,
        entry_mechanism_fingerprint: then?.mechanism_fingerprint ?? null,
        current_mechanism_fingerprint: host?.mechanism_fingerprint ?? null,
      },
      options: [
        {
          key: 'acknowledge',
          label: 'Acknowledge',
          consequence: 'Records that you have seen this. It establishes nothing: the work stays held until an entry qualified on this host as it is now is active for its role.',
          effect: { record: 'acknowledgement' },
        },
      ],
      question:
        `${hold.reason} Work held until then: ${held.join(', ')} (each refused once before launch; none is dispatched again while the refusal stands). ` +
        `Requalify it: ${hold.requalify ?? `surety qualify ${e.backend} --mode one_shot_headless --model ${e.model}`}; then approve the attempt's qualification_approval and, once its canaries pass, the new entry's trust_activation, and the held work is dispatched.`,
      blockedWorkItems: held,
    };
  }
  if (d.subject_type === 'run') {
    const run = getRun(tx, d.subject_id);
    if (!run || run.state !== 'finalizing' || run.quarantined !== 1) return null;
    return {
      manifest: { run: run.id, subject_status: run.state, cause: 'termination_unobserved', quarantined: true, evidence: BLOCKER_EVIDENCE, continuation: null },
      options: [
        {
          key: 'acknowledge',
          label: 'Acknowledge',
          consequence: 'Records that you have seen this. It establishes nothing: the quarantine ends only when termination is observed.',
          effect: { record: 'acknowledgement' },
        },
      ],
      question: `Run ${run.id} cannot be ended: the execution boundary has not reported its domains terminated. It stays quarantined until termination is observed.`,
      blockedWorkItems: run.work_item === null ? [] : [run.work_item],
    };
  }
  if (d.subject_type === 'operation') {
    // A deploy or teardown operation's blocker (D4 §2.4): its journal is the
    // deployment's (deploy.ts), not git's.
    const deploy = deployBlockerPreview(tx.db, d.subject_id);
    if (deploy !== null) {
      return {
        manifest: deploy.manifest,
        options: [
          {
            key: 'acknowledge',
            label: 'Acknowledge',
            consequence: 'Records that you have seen this. It establishes nothing: the operation goes on only once a read can tell what the target holds.',
            effect: { record: 'acknowledgement' },
          },
          {
            // The preempting teardown (D4 §4.6; SEAM.md §276).
            key: 'teardown',
            label: 'Tear down',
            consequence: 'A teardown of the environment takes the lease from this operation and stops only what the engine positively owns of it; nothing of uncertain ownership is stopped.',
            effect: { environment: deploy.environment, teardown: { preempting: d.subject_id } },
          },
        ],
        question: deploy.question,
        blockedOperation: d.subject_id,
      };
    }
    let op;
    try {
      op = opDetail(tx, d.subject_id);
    } catch {
      return null;
    }
    if (op.state !== 'ambiguous') return null;
    // What the probe could not establish is the cause; which reading it made
    // last is in the attempt's record, not in what the answer binds.
    return {
      manifest: {
        operation: op.id,
        journal_kind: op.kind,
        subject_status: op.state,
        cause: 'effect_unconfirmed',
        quarantined: false,
        evidence: BLOCKER_EVIDENCE,
        continuation: null,
      },
      options: [
        {
          key: 'acknowledge',
          label: 'Acknowledge',
          consequence: 'Records that you have seen this. It establishes nothing: the operation goes on only once a probe can tell what git holds.',
          effect: { record: 'acknowledgement' },
        },
      ],
      question: `Operation ${op.id} (${op.kind}) cannot go on: the probe could not establish what git holds.`,
      blockedOperation: op.id,
    };
  }
  return null;
}

// The `build_first` exception's three conditions (D6 §6.2; F §5.1;
// SEAM.md §428): the owner's reason, an independent review (a person's,
// named, with a note; or a Reviewer run of the project that ended
// completed), and the gate-visible binding the engine computes (the plan
// and its generation). Without the review: refused 400 naming it.
interface BuildFirst {
  reason: string;
  review: { kind: 'human'; reviewer: string; note: string } | { kind: 'run'; run: string };
  binding: { phase_plan: string; generation: number };
}
function buildFirstOf(tx: Tx, item: WorkRow, extra: AnswerExtra): BuildFirst {
  const bad = (field: string, why: string) => new Refusal(400, 'invalid_value', `build_first ${why}.`, 'Send {"option": "build_first", "preview_hash", "reason", "review": {"kind": "human", "reviewer", "note"} | {"kind": "run", "run"}}; nothing was changed.', { field });
  if (typeof extra.reason !== 'string' || extra.reason.trim() === '') throw bad('reason', 'needs the owner\'s reason');
  const r = extra.review;
  if (typeof r !== 'object' || r === null || Array.isArray(r)) throw bad('review', 'needs an independent review: a person\'s or a Reviewer run\'s');
  const review = r as Record<string, unknown>;
  let parsed: BuildFirst['review'];
  if (review.kind === 'human' && Object.keys(review).every((k) => ['kind', 'reviewer', 'note'].includes(k)) && typeof review.reviewer === 'string' && review.reviewer.trim() !== '' && typeof review.note === 'string' && review.note.trim() !== '') {
    parsed = { kind: 'human', reviewer: review.reviewer, note: review.note };
  } else if (review.kind === 'run' && Object.keys(review).every((k) => ['kind', 'run'].includes(k)) && typeof review.run === 'string') {
    const run = tx.db.prepare('SELECT "project", "role", "outcome" FROM "runs" WHERE "id" = ?').get(review.run) as { project: string; role: string; outcome: string | null } | undefined;
    if (!run || run.project !== item.project || run.role !== 'reviewer' || run.outcome !== 'completed') throw bad('review', 'names no Reviewer run of the project that completed');
    parsed = { kind: 'run', run: review.run };
  } else throw bad('review', 'is neither {"kind": "human", "reviewer", "note"} nor {"kind": "run", "run"}');
  const planId = parseJson<{ phase_plan?: string }>(item.subject)?.phase_plan ?? null;
  const plan = planId ? (tx.db.prepare('SELECT "id", "generation" FROM "phase_plans" WHERE "id" = ?').get(planId) as { id: string; generation: number } | undefined) : undefined;
  if (!plan) throw bad('option', 'binds no phase plan: the authoring work names none');
  return { reason: extra.reason, review: parsed, binding: { phase_plan: plan.id, generation: plan.generation } };
}

// Recorded with the answer; the phase ready by the decision (A.3
// `authoring_ready_by → decisions`); the Builders released. The item ends
// (its checks are owed as the gates say, never waived).
function applyBuildFirst(tx: Tx, d: DecisionRow, item: WorkRow, e: BuildFirst): void {
  tx.db.prepare(`UPDATE "decisions" SET "answer" = json_set("answer", '$.reason', ?, '$.review', json(?), '$.binding', json(?)) WHERE "id" = ?`).run(e.reason, JSON.stringify(e.review), JSON.stringify(e.binding), d.id);
  const ready = tx.db.prepare('UPDATE "phase_plans" SET "authoring_ready_at" = ?, "authoring_ready_by" = ? WHERE "id" = ? AND "authoring_ready_at" IS NULL').run(tx.at, d.id, e.binding.phase_plan).changes;
  if (ready > 0) tx.emit('phase.authoring_ready', { project: item.project, phase_plan: e.binding.phase_plan }, { decision: d.id, exception: 'build_first', reason: e.reason, review: e.review, binding: e.binding });
  transitionWork(tx, item, 'cancelled', { blocker: null }, { decision: d.id, cause: 'build_first' });
  // The authoring still owed (the slice-37 review's M8): an `authoring_pending`
  // obligation of the plan, whose follow-up check_authoring the engine
  // raises once the plan's stages have integrated (plan/deferral.ts), so
  // AUTHORING_INCOMPLETE clears by authoring.
  recordAuthoringPending(tx, { project: item.project, phase_plan: e.binding.phase_plan, decision: d.id });
  recordMetMilestones(tx, item.project);
}

// The reasons the replan's last plan check refused it, as the blocker's
// question names them (D6 §5.6; M424 (d)).
// Whether a replan item's last refused plan check refused it for design
// coverage (D7 §8.3): PLAN_DESIGN_UNCOVERED or PLAN_SCREEN_UNKNOWN.
function replanDesignRefused(db: Db, item: string): boolean {
  const c = db
    .prepare(`SELECT c."reasons" FROM "plan_checks" c JOIN "runs" r ON r."id" = json_extract(c."evidence", '$.run') WHERE r."work_item" = ? AND c."outcome" = 'refused' ORDER BY c.rowid DESC LIMIT 1`)
    .get(item) as { reasons: string } | undefined;
  return (parseJson<{ code: string }[]>(c?.reasons ?? null) ?? []).some((r) => r.code === 'PLAN_DESIGN_UNCOVERED' || r.code === 'PLAN_SCREEN_UNKNOWN');
}

function replanRefusal(tx: Tx, item: string): string {
  const c = tx.db
    .prepare(`SELECT c."reasons" FROM "plan_checks" c JOIN "runs" r ON r."id" = json_extract(c."evidence", '$.run') WHERE r."work_item" = ? AND c."outcome" = 'refused' ORDER BY c.rowid DESC LIMIT 1`)
    .get(item) as { reasons: string } | undefined;
  const reasons = parseJson<{ code: string; subjects: string[] }[]>(c?.reasons ?? null) ?? [];
  if (reasons.length > 0) return ` (the plan check refused it: ${reasons.map((r) => `${r.code} (${r.subjects.join(', ')})`).join('; ')})`;
  const run = tx.db.prepare('SELECT "reason_text" FROM "runs" WHERE "work_item" = ? ORDER BY "seq" DESC LIMIT 1').get(item) as { reason_text: string | null } | undefined;
  return run?.reason_text ? ` (its last run: ${run.reason_text})` : '';
}

// The last refusal of a parked item's runs, as its blocker's question names
// it (real loop run 4): the code, the reason and what to do that the
// refusal recorded, so the owner sees what retrying would meet.
function lastRefusalText(db: Tx['db'], item: string): string {
  const run = db.prepare(`SELECT "id", "reason_detail" FROM "runs" WHERE "work_item" = ? AND "outcome" = 'refused' ORDER BY "seq" DESC LIMIT 1`).get(item) as { id: string; reason_detail: string | null } | undefined;
  if (!run) return '';
  const r = refusalOf(run.reason_detail);
  if (r === null || typeof r.reason !== 'string') return ` (its last refusal, run ${run.id}, recorded no reason)`;
  const what = typeof r.what_to_do === 'string' ? ` ${r.what_to_do}` : '';
  return ` (its last refusal, run ${run.id}: ${r.code ?? 'refused'}: ${r.reason.replace(/\.$/, '')}.${what.replace(/\.$/, '')})`;
}

export const PARK_TEXT: Record<string, string> = {
  repair_attempts_max: 'every permitted repair attempt failed',
  phase_signoff_missing: "its Verifier's run reported no phase sign-off, so the phase cannot complete; retry to ask again",
  review_signoff_missing: "its Reviewer's run, asked for the sign-off the Alpha deployment needs (alpha_authorize: SIGNOFF_MISSING), signed none of it and raised no finding, so the deployment cannot be authorized; retry to ask again",
  preflight_refusals_max: 'its runs were refused before launch as often as policy allows',
  deadline: 'its run passed its deadline',
  no_progress_max: 'its repairs left the same rejected result as often as policy allows',
  budget_run_billable_tokens: "its run passed the project's limit of billable tokens per run (budget_run_billable_tokens) and was stopped",
  budget_day_unknown_tokens: "the project's tokens of unknown cost today passed their limit (budget_day_unknown_tokens), and its run was stopped",
  budget_day_verified_usd: "the project's verified cost today passed its limit (budget_day_verified_usd), and its run was stopped",
  budget_unreadable: 'its budget could not be read, and its run was stopped rather than run on without one',
  // E171 item 5 H4 (plan/replace.ts restaleSpecChanges): the cap.
  replan_restale_max: "a spec change's replan went stale again against the same active plan generation after its one automatic re-registration; retry plans it again against the active generation, cancel holds nothing",
  integration_conflict:
    "its result could not be integrated: the compare-and-swap of the integration branch failed, or the branch moved and the change does not apply to it after its Builder was already sent back once on a moved branch, or with its repair attempts spent. No role resolves it",
};

const BLOCKER: KindSpec = {
  preview: blockerPreview,
  manifest: (tx, d) =>
    blockerPreview(tx, d)?.manifest ?? { subject_status: null, quarantined: null, cause: null, evidence: BLOCKER_EVIDENCE, continuation: null },
  reraise: true,
  answer(tx, d, option, note, _facts, extra) {
    if (d.subject_type === 'work_item') {
      const item = getWorkItem(tx, d.subject_id)!;
      // D-3: retry judges again at the next tick and dispatches nothing;
      // cancel ends the fix only (cancelUnjudgedFix).
      if (d.scope === FIX_UNJUDGED_SCOPE) {
        consumeDecision(tx, d, option, note);
        if (option === 'cancel') cancelUnjudgedFix(tx, item, d.id);
        return consumed(d, [{ kind: 'tick' }]);
      }
      // The exception (D6 §6.2; F §5.1): validated before anything is
      // consumed, so a refused answer changes nothing.
      const exception = option === 'build_first' ? buildFirstOf(tx, item, extra ?? {}) : null;
      // A refused deploy completion's answers (D4 §4.7).
      const refused = refusedCompletionFacts(tx.db, item);
      if (refused !== null) {
        consumeDecision(tx, d, option, note);
        if (option === 'reverify') {
          requestVerification(tx, { project: item.project, operation: refused.operation, incarnation: engineSettings().incarnation! }, (db, project, candidate, version) =>
            requiredSet(db, { project, candidate, kind: 'alpha_complete', stage: null, version }).required,
          );
          return consumed(d, [{ kind: 'tick' }]);
        }
        transitionWork(tx, item, 'cancelled', { blocker: null }, { decision: d.id, cause: option === 'teardown' ? 'teardown' : 'abandon_completion', operation: refused.operation });
        if (option === 'teardown') {
          const done = preemptTeardown(tx, { environment: refused.environment, cause: `blocker ${d.id}` });
          return consumed(d, [{ kind: 'tick' }, { kind: 'preempt' as const, environment: refused.environment, executions: done.executions }]);
        }
        return consumed(d);
      }
      consumeDecision(tx, d, option, note);
      if (exception !== null) {
        applyBuildFirst(tx, d, item, exception);
        return consumed(d, [{ kind: 'tick' }]);
      }
      if (item.status === 'eligible') {
        // The human step at the chaining boundary (D1-34; SEAM.md §40): the
        // work starts a new chain and the scheduler dispatches it once; the
        // answer launches nothing itself.
        if (option === 'continue') {
          // D6 K3: the boundary passed is recorded, so the `stage` profile
          // does not hold the same item at it again.
          // A person's `continue` begins a new chain whose origin is the
          // continued item's own trigger (D6 §6.5; K3; SEAM.md §429).
          tx.db
            .prepare(`UPDATE "work_items" SET "blocker" = NULL, "chain" = 0, "boundary_passed_at" = ?, "chain_origin" = json_object('trigger_source', "trigger_source", 'trigger_id', "trigger_id", 'trigger_generation', "trigger_generation") WHERE "id" = ?`)
            .run(tx.at, item.id);
          return consumed(d, [{ kind: 'tick' }]);
        }
        transitionWork(tx, item, 'cancelled', { blocker: null }, { decision: d.id, cause: 'cancel' });
        return consumed(d);
      }
      // D3 §5 X2's four answers (repair.ts): only the person's answer
      // chooses the next work.
      if (conflictPreview(item, tx.db) !== null) {
        if (option === 'replan') {
          // The trigger names the objection upheld (its finding).
          const findings = parseJson<{ findings?: string[] }>(item.blocker)?.findings ?? [];
          answerReplan(tx, item, d.id, 'objection_upheld', { findings }, findings[0] ?? item.id);
          return consumed(d, [{ kind: 'tick' }]);
        }
        return consumed(d, answerConflict(tx, item, option, d.id));
      }
      if (option === 'replan' && item.kind === 'replan') {
        // D7 §8.3: the parked replan planned again from the start.
        transitionWork(tx, item, 'eligible', { blocker: null, repair_due: 0 }, { decision: d.id, cause: 'replan' });
        return consumed(d, [{ kind: 'tick' }]);
      }
      if (option === 'replan') {
        answerReplan(tx, item, d.id, 'blocker_replan', { evidence: workEvidence(tx, item.id) });
        return consumed(d, [{ kind: 'tick' }]);
      }
      if (option === 'design') {
        // D7 §8.3: the Designer session requested (the design driver opens
        // it at the next tick, as design_due's `open`); the replan stays
        // parked with its question asked again, never a silent stall.
        requestDesignerSession(tx, item.project, d.id);
        raiseQuestion(tx, { project: item.project, kind: 'blocker', subjectType: 'work_item', subjectId: item.id });
        return consumed(d, [{ kind: 'tick' }]);
      }
      if (option === 'change_spec') {
        // As D3 X2's answer: spec_change work per conflict, recorded and
        // waiting for the owner's request; this replan ends.
        // A request per conflict, from its finding (D6 §4.2; M431 (c)).
        requestsFromFindings(tx, { project: item.project, findings: replanConflicts(tx.db, item), decision: d.id });
        transitionWork(tx, item, 'cancelled', { blocker: null }, { decision: d.id, cause: 'change_spec' });
        return consumed(d);
      }
      if (option === 'resume' && item.status === 'awaiting_decision' && item.continuation !== null) transitionWork(tx, item, item.continuation, { blocker: null }, { decision: d.id, cause: 'resume' });
      else if (option === 'retry') transitionWork(tx, item, 'eligible', { blocker: null, repair_due: 0 }, { decision: d.id, cause: 'retry' });
      else transitionWork(tx, item, 'cancelled', { blocker: null }, { decision: d.id, cause: 'cancel' });
      return consumed(d);
    }
    // A deploy or teardown operation's `teardown`: the preempting teardown
    // (D4 §4.6), intended in this transaction.
    if (d.subject_type === 'operation' && option === 'teardown') {
      const p = deployBlockerPreview(tx.db, d.subject_id);
      consumeDecision(tx, d, option, note);
      const done = p !== null ? preemptTeardown(tx, { environment: p.environment, cause: `blocker ${d.id}` }) : null;
      return consumed(d, [{ kind: 'tick' }, ...(p !== null ? [{ kind: 'preempt' as const, environment: p.environment, executions: done?.executions ?? [] }] : [])]);
    }
    // A quarantine's or an operation's acknowledgement establishes nothing
    // (build spec §6 correction 2).
    consumeDecision(tx, d, option, note);
    return consumed(d);
  },
};

// ---- rollout_partial (D1 A.8; D4 §4.4; E112; SEAM.md §276) ----------------------------

const ROLLOUT_PARTIAL: KindSpec = {
  preview(tx, d) {
    if (d.subject_type !== 'operation') return null;
    const p = rolloutPartialPreview(tx.db, d.subject_id);
    return p === null ? null : { manifest: p.manifest, options: p.options, question: p.question, blockedOperation: d.subject_id };
  },
  manifest: (tx, d) =>
    (d.subject_type === 'operation' ? rolloutPartialPreview(tx.db, d.subject_id)?.manifest : undefined) ?? {
      operation_status: null,
      attempt: null,
      deployment_generation: null,
      environment_generation: null,
      lease_generation: null,
      config_identity: null,
      adapter_qualification: null,
      reconciled: null,
      resources: null,
      observations: null,
    },
  reraise: true,
  answer(tx, d, option, note) {
    consumeDecision(tx, d, option, note);
    const p = answerRolloutPartial(tx, { operation: d.subject_id, option });
    return consumed(d, [{ kind: 'tick' }, ...(option === 'teardown' && p !== null ? [{ kind: 'preempt' as const, environment: p.environment, executions: p.executions }] : [])]);
  },
};

// ---- stop_confirm, abandon_confirm (SEAM.md §80) --------------------------------------

export function controlManifest(tx: Tx, runId: string, kind: 'stop_confirm' | 'abandon_confirm'): Record<string, unknown> {
  const run = getRun(tx, runId);
  const domains = (tx.db.prepare('SELECT "id" FROM "execution_domains" WHERE "run" = ? ORDER BY "id"').all(runId) as { id: string }[]).map((r) => r.id);
  const lease = tx.db.prepare(`SELECT "generation" FROM "leases" WHERE "resource_kind" = 'run' AND "resource_id" = ? ORDER BY rowid DESC LIMIT 1`).get(runId) as
    | { generation: number }
    | undefined;
  const ws = tx.db.prepare('SELECT "id", "snapshot_tree" FROM "workspaces" WHERE "run" = ?').get(runId) as { id: string; snapshot_tree: string | null } | undefined;
  const item = run && run.work_item !== null ? getWorkItem(tx, run.work_item) : undefined;
  const stoppable = !!run && run.state !== 'finalizing' && run.state !== 'ended' && run.quarantined === 0;
  return {
    run: runId,
    stoppable,
    domains,
    lease_generation: lease?.generation ?? null,
    workspace: ws?.id ?? run?.workspace ?? null,
    workspace_snapshot: ws?.snapshot_tree ?? null,
    workspace_fate: kind === 'stop_confirm' ? 'retained' : 'discarded',
    work_fate: kind === 'stop_confirm' ? { status: 'held' } : { status: item?.prior_status ?? 'eligible', dispatch_hold: true },
  };
}

// A Stop or a Discard of a prototype iteration (slice E2; R4, R8): a
// stop_confirm whose subject is the iteration and whose scope is the action.
function iterationControlPreview(tx: Tx, d: Subject): Preview | null {
  const action = d.scope === 'discard' ? 'discard' : 'stop';
  const manifest = iterationControlManifest(tx.db, d.subject_id, action);
  if (manifest === null) return null;
  const runs = manifest.runs as RunFate[];
  const alpha = manifest.alpha as AlphaDisposition | null;
  const runsText = runs.length === 0 ? 'No run of it is running.' : `${runs.length} run(s) of it have not ended: ${runs.map((r) => `${r.role} run ${r.run}, ${r.fate}`).join('; ')}.`;
  const alphaText = alpha === null ? '' : alpha.tears_down_alpha ? ` Its Alpha in environment ${alpha.environment!.name} is torn down; the Alpha stays recorded as history.` : ` No Alpha is torn down: ${alpha.kept_because}.`;
  return {
    manifest,
    options: [
      {
        key: 'confirm',
        label: action === 'stop' ? 'Stop prototype' : 'Discard iteration',
        consequence:
          action === 'stop'
            ? 'The project is paused so that nothing else is dispatched, each running run of the iteration is stopped and keeps its charge and unknown allowance, and the iteration is stopped.'
            : 'Each running run of the iteration is stopped and keeps its charge and unknown allowance, its own Alpha is torn down only if it is the deployment running now, and the iteration is discarded; receipts and accounting are kept.',
        effect: { iteration: d.subject_id, status: action === 'stop' ? 'stopped' : 'discarded' },
      },
    ],
    question:
      action === 'stop'
        ? `Stop prototype iteration ${String(manifest.iteration_seq)}? The project is paused so that nothing else of it is dispatched. ${runsText} Nothing of its usage is erased. To go on: resume it (POST /v1/projects/${d.project}/iterations/${d.subject_id}/resume), iterate, or discard; raising a limit does not reopen a stopped iteration.`
        : `Discard prototype iteration ${String(manifest.iteration_seq)}? ${runsText}${alphaText} Receipts, ledger rows, runs and records are kept.`,
  };
}

function controlPreview(kind: 'stop_confirm' | 'abandon_confirm') {
  return (tx: Tx, d: Subject): Preview | null => {
    if (d.subject_type === 'iteration') return kind === 'stop_confirm' ? iterationControlPreview(tx, d) : null;
    const run = getRun(tx, d.subject_id);
    if (!run || run.state === 'finalizing' || run.state === 'ended' || run.quarantined === 1) return null;
    const stop = kind === 'stop_confirm';
    return {
      manifest: controlManifest(tx, run.id, kind),
      options: [
        {
          key: 'confirm',
          label: stop ? 'Stop' : 'Abandon',
          consequence: stop ? 'The run ends stopped and the work is held.' : 'The run ends abandoned and the workspace is discarded.',
          effect: { run: run.id, outcome: stop ? 'stopped' : 'abandoned' },
        },
      ],
      question: stop
        ? `Stop run ${run.id}? Its role is terminated, what it observed is kept, its workspace is retained and its work is held until you resume it.`
        : `Abandon run ${run.id}? Its role is terminated, its workspace is discarded once termination is confirmed, and its work waits under a dispatch hold until you resume it.`,
    };
  };
}

function controlSpec(kind: 'stop_confirm' | 'abandon_confirm'): KindSpec {
  return {
    preview: controlPreview(kind),
    manifest: (tx, d) => (d.subject_type === 'iteration' ? (iterationControlManifest(tx.db, d.subject_id, d.scope === 'discard' ? 'discard' : 'stop') ?? {}) : controlManifest(tx, d.subject_id, kind)),
    reraise: false,
    answer(tx, d, option, note, facts) {
      consumeDecision(tx, d, option, note);
      if (d.subject_type === 'iteration') return beginIterationControl(tx, d, facts ?? {});
      return beginControl(tx, d, kind === 'stop_confirm' ? 'stop' : 'abandon', facts?.exited === true);
    },
  };
}

// Set by control.ts: the run-end protocol begun for a confirmed Stop or Abandon.
let beginControl: (tx: Tx, d: DecisionRow, kind: 'stop' | 'abandon', exited?: boolean) => CommandResult = () => {
  throw new Error('control is not wired');
};
// Set by control.ts: a confirmed Stop or Discard of a prototype iteration.
let beginIterationControl: (tx: Tx, d: DecisionRow, facts: Facts) => CommandResult = () => {
  throw new Error('iteration control is not wired');
};
export function wireControl(fn: typeof beginControl, iteration?: typeof beginIterationControl): void {
  beginControl = fn;
  if (iteration) beginIterationControl = iteration;
}

// ---- out_of_band_change (SEAM.md §§32, 79) ---------------------------------------------

function oobRow(db: Db, id: string): OobRow | undefined {
  return db.prepare('SELECT * FROM "out_of_band_changes" WHERE "id" = ?').get(id) as OobRow | undefined;
}

// A session's retained, uncommitted workspace at resume (D6 §2.4; D1 §7.6;
// migration 0026): stashed or discarded, never adopted (the driver's
// ruling, 2026-10-13).
export const WORKSPACE_OOB_OPTIONS: OptionSpec[] = [
  {
    key: 'stash',
    label: 'Stash',
    consequence: "The engine commits the workspace's content as the resume found it to an oob ref, then removes the workspace through the journal. A content the resume could not read is not stashed, and the workspace stays retained.",
    effect: { disposition: 'stash' },
  },
  { key: 'discard', label: 'Discard', consequence: 'The engine removes the workspace through the journal; what no checkpoint committed is not kept.', effect: { disposition: 'discard' } },
];

export function oobOptions(tx: Tx, o: { subject_kind: string; ref: string | null; found: string | null }): OptionSpec[] {
  if (o.subject_kind === 'repository') return [];
  if (o.subject_kind === 'workspace') return WORKSPACE_OOB_OPTIONS;
  // An environment's (D4 §6.3; J6): `teardown` and `acknowledge`, never `adopt`.
  if (o.subject_kind === 'environment') return ENV_OOB_OPTIONS;
  if (o.subject_kind === 'checkout') {
    return [
      { key: 'stash', label: 'Stash', consequence: 'The engine commits the checkout as it is to an oob ref and restores its baseline.', effect: { disposition: 'stash' } },
      {
        key: 'adopt',
        label: 'Adopt',
        consequence:
          "The engine commits the checkout's tracked content (what git commit -a would commit) onto the integration branch's expected commit, moves the branch to that commit, and sets the checkout's index to it. The checkout's files are not touched.",
        effect: { disposition: 'adopt' },
      },
    ];
  }
  const row = tx.db.prepare('SELECT * FROM "ref_registry" WHERE "id" = ?').get(o.ref) as RegistryRow;
  const discard = { key: 'discard', label: 'Discard', consequence: `The engine puts ${row.ref} back on ${row.expected_oid}${o.found ? ' and keeps the commit found under an oob ref' : ''}.`, effect: { disposition: 'discard' } };
  if (o.found === null || row.immutable === 1) return [discard];
  return [discard, { key: 'adopt', label: 'Adopt', consequence: `The commit found, ${o.found}, becomes the one the engine expects for ${row.ref}.`, effect: { disposition: 'adopt' } }];
}

const OOB: KindSpec = {
  preview(tx, d, facts) {
    const row = oobRow(tx.db, d.subject_id);
    if (!row || row.disposition !== null || row.closed_at !== null) return null;
    if (row.subject_kind === 'environment') {
      const env = changeRow(tx.db, row.id)!;
      return { manifest: envChangeManifest(env), options: ENV_OOB_OPTIONS, question: 'An out-of-band change of the environment was observed: tear the environment down, or acknowledge the change.' };
    }
    const found = facts && 'found' in facts ? facts.found : row.found;
    return { manifest: { subject_kind: row.subject_kind, expected: row.expected, found }, options: oobOptions(tx, row), question: 'An out-of-band change was observed.' };
  },
  manifest(tx, d, facts) {
    const row = oobRow(tx.db, d.subject_id)!;
    if (row.subject_kind === 'environment') return envChangeManifest(changeRow(tx.db, row.id)!);
    return { subject_kind: row.subject_kind, expected: row.expected, found: facts && 'found' in facts ? facts.found : row.found };
  },
  reraise: false,
  answer: answerOutOfBand,
  // An answer whose effect could not be made (the subject changed again, or
  // the branch moved): the observation it answered is closed unreconciled,
  // and integrity observes what is there now and asks about that (SEAM.md
  // §79). Nothing is raised here.
  withdraw(tx, d) {
    tx.db.prepare('UPDATE "out_of_band_changes" SET "closed_at" = ? WHERE "id" = ? AND "disposition" IS NULL AND "closed_at" IS NULL').run(tx.at, d.subject_id);
    return false;
  },
};

// The answers to an observation (D1 §7.6; SEAM.md §§32, 79). The caller has
// compared the actual ref or checkout with what was found (the preview's
// `found`, afresh). `adopt` of a ref makes the commit found the expected one
// and invalidates the evidence of the open lineage; `discard` journals the
// ref that keeps the commit found and the compare-and-swap back; `stash` of a
// checkout is an effect, made after the answer.
function answerOutOfBand(tx: Tx, d: DecisionRow, option: string, note: string | null): CommandResult {
  const row = oobRow(tx.db, d.subject_id)!;
  if (row.disposition !== null || row.closed_at !== null) throw stale(d);
  // An environment's change (D4 §6.3): `teardown` or `acknowledge`.
  if (row.subject_kind === 'environment') {
    consumeDecision(tx, d, option, note);
    return consumed(d, answerEnvironmentChange(tx, changeRow(tx.db, row.id)!, option) ?? []);
  }
  const repo = projectRepoRow(tx, row.project).dev_repo_path;
  if (row.subject_kind === 'workspace') {
    // Never `adopt` (D6 §2.4): only the two options it was offered.
    if (option !== 'stash' && option !== 'discard') throw illegal(`answering a workspace's change ${option}`, { decision: d.id });
    if (option === 'discard') {
      consumeDecision(tx, d, option, note);
      tx.db.prepare(`UPDATE "out_of_band_changes" SET "disposition" = 'discard', "closed_at" = ? WHERE "id" = ? AND "disposition" IS NULL`).run(tx.at, row.id);
      tx.emit('repo.reconciled', { project: row.project, out_of_band_change: row.id }, { disposition: 'discard', workspace: row.workspace ?? null });
      // The journal's own removal of a run's worktree (runs/end.ts's
      // discard): its finalizer records the workspace discarded.
      const removal = intendWorkspaceRemoval(tx, row.project, row.workspace ?? null);
      return consumed(d, removal ? [{ kind: 'journal', project: row.project }] : []);
    }
    // A content the resume could not read cannot be stashed (unknown is not
    // a tree): the answer is refused, the workspace stays retained.
    const found = parseJson<{ tracked_tree_hash?: string | null }>(row.found);
    if (!found?.tracked_tree_hash) {
      throw new Refusal(409, 'out_of_band_change', "The workspace's content could not be read when the session was resumed, so it cannot be stashed.", 'Read the workspace on the host, or answer discard.', { decision: d.id, workspace: row.workspace ?? null });
    }
    consumeDecision(tx, d, option, note);
    const ws = tx.db.prepare('SELECT "path" FROM "workspaces" WHERE "id" = ?').get(row.workspace ?? null) as { path: string } | undefined;
    return consumed(d, [recordIntent(tx, d, { approval: null, kind: 'oob_stash', plan: { observation: row.id, workspace: row.workspace ?? null, path: ws?.path ?? null, found: row.found } })]);
  }
  if (row.subject_kind === 'checkout') {
    if (option === 'stash') {
      consumeDecision(tx, d, option, note);
      const checkout = tx.db.prepare('SELECT "path", "baseline" FROM "managed_checkouts" WHERE "id" = ?').get(row.checkout) as { path: string; baseline: string };
      return consumed(d, [recordIntent(tx, d, { approval: null, kind: 'oob_stash', plan: { observation: row.id, checkout: row.checkout, path: checkout.path, found: row.found } })]);
    }
    // `adopt` (D1 §§7.6, 7.8; brief B2; SEAM.md §§106, 111): the edits found
    // become the new starting point. The engine commits the checkout's
    // tracked content as reviewed (what `git commit -a` would commit) onto
    // the commit the integration branch is expected at, as an out-of-band
    // revision, moves the branch to it through the journal, and sets the
    // checkout's index to it; the checkout's files are not touched, and what
    // it holds then is its baseline. Only edits on top of the expected commit are adopted this way:
    // a checkout whose HEAD moved is the branch's own observation to settle.
    const found = parseJson<{ head?: string }>(row.found);
    const expected = parseJson<{ head?: string }>(row.expected);
    const reg = registryRow(tx, row.project, integrationRef(projectRepoRow(tx, row.project).integration_branch));
    if (!found?.head || found.head !== expected?.head || reg === undefined || reg.expected_oid !== found.head) {
      throw new Refusal(
        409,
        'out_of_band_change',
        `The checkout's HEAD is not at the commit the engine expects for the integration branch, so its edits cannot be adopted onto it.`,
        'Settle the observation of the integration branch first, or answer stash.',
        { decision: d.id, checkout: row.checkout },
      );
    }
    consumeDecision(tx, d, option, note);
    const checkout = tx.db.prepare('SELECT "path" FROM "managed_checkouts" WHERE "id" = ?').get(row.checkout) as { path: string };
    return consumed(d, [recordIntent(tx, d, { approval: null, kind: 'oob_adopt', plan: { observation: row.id, checkout: row.checkout, path: checkout.path, found: row.found, ref: reg.ref } })]);
  }
  if (row.subject_kind !== 'ref') throw illegal('An answer to a repository observation', { decision: d.id });
  const reg = tx.db.prepare('SELECT * FROM "ref_registry" WHERE "id" = ?').get(row.ref) as RegistryRow;
  consumeDecision(tx, d, option, note);
  if (option === 'adopt') {
    if (row.found === null || reg.immutable === 1) throw stale(d);
    registerRef(tx, { project: row.project, ref: reg.ref, kind: reg.kind, expected: row.found });
    recordRevision(tx, { project: row.project, sha: row.found, parent: null, kind: 'out_of_band', run: null });
    tx.db.prepare(`UPDATE "out_of_band_changes" SET "disposition" = 'adopt' WHERE "id" = ?`).run(row.id);
    if (reg.kind === 'integration') invalidateLineageEvidence(tx, row.project);
    else markStale(tx, { project: row.project });
    tx.emit('repo.reconciled', { project: row.project, out_of_band_change: row.id }, { disposition: 'adopt', ref: reg.ref, adopted: row.found });
    // A question bound to the head the move left is asked again against
    // the adopted one in this transaction (M53 case 8).
    if (reg.kind === 'integration') refreshDecisions(tx, row.project);
    return consumed(d, [{ kind: 'tick' }]);
  }
  const deadline = engineSettings().git_deadline;
  if (row.found !== null) {
    const keep = `refs/surety/oob/${nextCounter(tx, row.project, 'oob')}`;
    intendOperation(tx, {
      project: row.project,
      kind: 'ref_update',
      payload: { repo, ref: keep, old_oid: null, new_oid: row.found },
      target: { repo, ref: keep },
      subject: { out_of_band_change: row.id, keep: row.found },
      finalizer: { purpose: 'oob_keep', ref: keep, ref_kind: 'oob', new_oid: row.found },
      deadlineSeconds: deadline,
    });
  }
  intendOperation(tx, {
    project: row.project,
    kind: 'ref_update',
    payload: { repo, ref: reg.ref, old_oid: row.found, new_oid: reg.expected_oid },
    target: { repo, ref: reg.ref },
    subject: { out_of_band_change: row.id, reset: reg.expected_oid },
    finalizer: { purpose: 'oob_discard', ref: reg.ref, ref_kind: reg.kind, immutable: reg.immutable === 1, new_oid: reg.expected_oid, oob: row.id },
    deadlineSeconds: deadline,
  });
  return consumed(d, [{ kind: 'journal', project: row.project }]);
}

// Adopting a commit on the integration branch invalidates at least the
// results of the candidate the open lineage started from (E34 item 5;
// SEAM.md §72).
function invalidateLineageEvidence(tx: Tx, project: string): void {
  const p = projectRepoRow(tx, project);
  const lineage = tx.db.prepare('SELECT "started_from_candidate" FROM "lineages" WHERE "project" = ? AND "branch" = ? AND "open" = 1').get(project, p.integration_branch) as
    | { started_from_candidate: string | null }
    | undefined;
  if (lineage?.started_from_candidate) {
    const ids = (tx.db.prepare('SELECT "id" FROM "check_results" WHERE "candidate" = ? AND "invalidated_at" IS NULL').all(lineage.started_from_candidate) as { id: string }[]).map((r) => r.id);
    invalidateResults(tx, project, ids, 'out_of_band_adopted');
  }
  markStale(tx, { project });
}

// ---- policy_widening (SEAM.md §78) -----------------------------------------------------

export function widenScope(change: Policy): string {
  return `change:${sha256(canonical(change))}`;
}

export function widenPreview(tx: Tx, project: string, change: Policy): Preview | null {
  const effective = projectEffective(tx.db, project);
  const widens = wideningKeys(effective, change).sort();
  const proposed = { ...effective, ...change };
  const sorted = Object.fromEntries(Object.keys(proposed).sort().map((k) => [k, proposed[k]!]));
  const revision = tx.db
    .prepare('SELECT r."revision", r."git_blob" FROM "projects" p JOIN "policy_revisions" r ON r."id" = p."policy_revision" WHERE p."id" = ?')
    .get(project) as { revision: number; git_blob: string } | undefined;
  const manifest = { base_revision: revision?.revision ?? null, base_blob: revision?.git_blob ?? null, proposed_policy: sorted, widens };
  if (widens.length === 0) return null;
  return {
    manifest,
    options: [
      { key: 'approve', label: 'Approve', consequence: `The policy is committed with ${widens.join(', ')} raised.`, effect: { change, policy: sorted } },
      { key: 'reject', label: 'Reject', consequence: 'Nothing is changed.', effect: { change } },
    ],
    question: `The policy change widens what the engine may do unasked (${widens.join(', ')}). Approve it to commit it.${allowanceText(tx.db, project, widens, sorted)}`,
  };
}

// D8 (DECISIONS item 57): a widening that grants or widens the preparation
// allowance states its model and limits.
const ALLOWANCE_KEYS = ['prototype_preparation_allowance', 'prototype_preparation_model', 'prototype_preparation_run_tokens', 'prototype_preparation_usd_estimated'];
// DECISIONS item 68: beside the ceiling, the estimate at the price table of
// the run the allowance would authorize (its limit: the lower of the
// proposed per-run limit, iteration token allowance and preparation run
// limit), at the model the Spec Writer's qualified entry resolves the named
// model to where it is an alias; or why it cannot be estimated now.
function allowanceText(db: Tx['db'], project: string, widens: string[], proposed: Record<string, unknown>): string {
  if (!widens.some((k) => ALLOWANCE_KEYS.includes(k)) || proposed.prototype_preparation_allowance !== 'per_iteration') return '';
  const model = typeof proposed.prototype_preparation_model === 'string' ? proposed.prototype_preparation_model : 'none named (no run is authorized until one is)';
  const cap = typeof proposed.prototype_preparation_usd_estimated === 'number' ? proposed.prototype_preparation_usd_estimated : null;
  const usd = cap === null ? 'unknown' : `$${cap.toFixed(2)}`;
  const runTokens = proposed.prototype_preparation_run_tokens;
  const tail = allowanceEstimateText(db, project, proposed, cap) ?? `, an estimated ${usd} at most at the price table (an estimate, not a cap)`;
  return ` The preparation allowance authorizes one Spec Writer brief preparation run per iteration without asking you: model ${model}, at most ${String(runTokens)} billable tokens for the run${tail}. Each Iterate says when it uses it; a run outside it is asked of you. Revoke it by setting prototype_preparation_allowance to off.`;
}

function allowanceEstimateText(db: Tx['db'], project: string, proposed: Record<string, unknown>, cap: number | null): string | null {
  const named = typeof proposed.prototype_preparation_model === 'string' ? proposed.prototype_preparation_model : null;
  const at = named === null ? -1 : named.indexOf('/');
  if (at <= 0) return null;
  const provider = named!.slice(0, at);
  const model = named!.slice(at + 1);
  const ceiling = cap === null ? 'an unknown ceiling' : `the $${cap.toFixed(2)} ceiling`;
  if (provider === 'scripted') return `, an estimated ${cap === null ? 'unknown' : `$${cap.toFixed(2)}`} at most at the price table (an estimate, not a cap; the scripted provider is unpaid)`;
  const nums = [proposed.budget_run_billable_tokens, proposed.prototype_budget_tokens, proposed.prototype_preparation_run_tokens].filter((v): v is number => typeof v === 'number');
  if (nums.length === 0) return null;
  const limit = Math.min(...nums);
  // The entry the Spec Writer's backend resolves to now, where it is the
  // named provider: the only evidence of what an alias runs.
  const rm = requestedModelOf(db, project, 'spec_writer');
  const onEntry = rm.provider === provider && rm.resolution === 'entry';
  const price = priceRunLimit(db, { provider, model, role: 'spec_writer', resolution: onEntry ? 'entry' : 'refused', trust_entry: onEntry ? rm.trust_entry : null }, limit);
  const forRun = limit === proposed.prototype_preparation_run_tokens ? '' : ` for a run of ${limit} billable tokens`;
  if (price.estimated_usd === null) return `: its cost cannot be estimated now (${price.estimate_basis}), so each Iterate asks you until it can, within ${ceiling} estimated at the price table (an estimate, not a cap)`;
  const ar = price.alias_resolution;
  const as = ar === null ? String(price.priced_as) : `${String(price.priced_as)} (the model \`${model}\` resolves to on the qualified entry ${String(ar.trust_entry)}, ${ar.observations} observation${ar.observations === 1 ? '' : 's'})`;
  const within = cap === null ? `against ${ceiling}` : price.estimated_usd <= cap ? `within ${ceiling}` : `over ${ceiling}, so each Iterate asks you`;
  return `: at the price table an estimated $${price.estimated_usd.toFixed(2)}${forRun} for ${as}, ${within}; an estimate, not a cap`;
}

const changeOf = (d: Subject): Policy =>
  ((JSON.parse(d.options) as { key: string; effect_plan: { change?: Policy } }[]).find((o) => o.key === 'approve')?.effect_plan.change ?? {}) as Policy;

const WIDENING: KindSpec = {
  preview: (tx, d) => widenPreview(tx, d.project!, changeOf(d)),
  manifest(tx, d) {
    const p = widenPreview(tx, d.project!, changeOf(d));
    if (p) return p.manifest;
    const revision = policyRevision(tx.db, d.project!);
    return { base_revision: revision, base_blob: null, proposed_policy: null, widens: [] };
  },
  reraise: false,
  answer(tx, d, option, note) {
    consumeDecision(tx, d, option, note);
    if (option !== 'approve') return consumed(d);
    const plan = (JSON.parse(d.options) as { key: string; effect_plan: Record<string, unknown> }[]).find((o) => o.key === 'approve')!.effect_plan;
    const approval = recordApproval(tx, d, { consequence: 'the widened policy is committed', subjectType: 'project', subjectId: d.project! });
    return consumed(d, [recordIntent(tx, d, { approval, kind: 'policy_widening', plan })]);
  },
  withdraw: () => true,
};

// ---- findings: disposition, severity, applicability (SEAM.md §§74, 77) ----------------

function findingRow(db: Db, id: string): FindingRow | undefined {
  return db.prepare('SELECT * FROM "findings" WHERE "id" = ?').get(id) as FindingRow | undefined;
}

function findingBinding(tx: Tx, f: FindingRow): { applicable: boolean; candidate_revision: string | null; acceptance_content_hash: string | null } {
  const candidate = f.candidate ? getCandidate(tx.db, f.candidate) : undefined;
  return {
    // A `plan` finding (D6) binds no candidate: it stands for its plan.
    applicable: candidate ? findingApplies(tx.db, f, candidate) : f.scope === 'project' || f.scope === 'plan',
    candidate_revision: candidate?.revision ?? null,
    acceptance_content_hash: candidate ? contentHash(tx.db, f.project, candidate) : null,
  };
}

// What a finding's question rests on beyond its severity (Review B12,
// "finding status, current disposition/resolution/applicability, sensitivity
// and relevant gate scope, acceptance-content binding, evidence"): its scope
// as recorded, and its evidence, the report it was raised in and every record
// a post-write scan raised it from, as they are now.
function findingScope(f: FindingRow & { subject_id?: string }): Record<string, unknown> {
  return { scope: f.scope, subject_id: f.subject_id ?? null, candidate: f.candidate, ...(f.scope === 'plan' ? { bound_plan: f.bound_plan ?? null, bound_spec_revision: f.bound_spec_revision ?? null } : {}) };
}

function findingEvidence(tx: Tx, f: FindingRow & { message?: string }): Record<string, unknown> {
  const run = f.source_run ? (tx.db.prepare('SELECT "result" FROM "runs" WHERE "id" = ?').get(f.source_run) as { result: string | null } | undefined) : undefined;
  const scanned = (tx.db.prepare('SELECT "id" FROM "records" WHERE "post_scan_finding" = ? ORDER BY "id"').all(f.id) as { id: string }[]).map((r) => recordState(tx.db, r.id));
  return {
    source_run: f.source_run,
    report: recordState(tx.db, run?.result ?? null),
    records: scanned,
    category: f.category,
    check: f.check,
    message: f.message === undefined ? null : sha256(f.message),
  };
}

interface ProposedDisposition {
  disposition: 'defer' | 'accept' | 'fix';
  linked_issue?: string | null;
  defer_target?: string | null;
  run: string;
}

function dispositionManifest(tx: Tx, f: FindingRow): Record<string, unknown> {
  const proposed = parseJson<ProposedDisposition>(f.proposed_disposition);
  return {
    finding_status: f.status,
    disposition: f.disposition,
    proposed_disposition: proposed?.disposition ?? null,
    effective_severity: f.effective_severity,
    sensitive_area: f.sensitive_area,
    evidence: findingEvidence(tx, f),
    scope: findingScope(f),
    defer_target: proposed?.defer_target ?? null,
    linked_issue: proposed?.linked_issue ?? null,
    ...findingBinding(tx, f),
    policy_revision: policyRevisionId(tx.db, f.project),
    // F4: whether a check can verify it, as the owed question's option rule
    // computes it (repair.ts findingVerification).
    verification: findingVerification(tx.db, f),
  };
}

const DISPOSITION_PROPOSED: KindSpec = {
  preview(tx, d) {
    const f = findingRow(tx.db, d.subject_id);
    const proposed = parseJson<ProposedDisposition>(f?.proposed_disposition ?? null);
    if (!f || !proposed || f.status === 'resolved') return null;
    // A deferral whose target has passed cannot be approved: the question no
    // longer stands (SEAM.md §§76, 77).
    if (proposed.disposition === 'defer' && proposed.defer_target && Date.parse(proposed.defer_target) <= Date.parse(nowIso())) return null;
    return {
      manifest: dispositionManifest(tx, f),
      options: [
        { key: 'approve', label: 'Approve', consequence: `The finding is dispositioned ${proposed.disposition} by the human owner.`, effect: { finding: f.id, ...proposed } },
        { key: 'reject', label: 'Reject', consequence: 'The finding stays as it is.', effect: { finding: f.id } },
      ],
      question: `A Reviewer proposes to ${proposed.disposition} finding ${f.id} (${f.effective_severity}), which is beyond its authority. Approve or reject it.`,
    };
  },
  manifest: (tx, d) => dispositionManifest(tx, findingRow(tx.db, d.subject_id)!),
  reraise: true,
  answer(tx, d, option, note) {
    const f = findingRow(tx.db, d.subject_id)!;
    const proposed = parseJson<ProposedDisposition>(f.proposed_disposition)!;
    consumeDecision(tx, d, option, note);
    tx.db.prepare('UPDATE "findings" SET "proposed_disposition" = NULL WHERE "id" = ?').run(f.id);
    if (option !== 'approve') return consumed(d);
    const binding = findingBinding(tx, f);
    recordApproval(tx, d, { consequence: `finding ${f.id} dispositioned ${proposed.disposition}`, subjectType: 'finding', subjectId: f.id, contentHash: binding.acceptance_content_hash });
    recordDisposition(tx, f, { disposition: proposed.disposition, authority: 'human', by: tx.actor.actor_kind, linked_issue: proposed.linked_issue ?? null, defer_target: proposed.defer_target ?? null });
    return consumed(d);
  },
};

// ---- a Reviewer disagrees with the owner (S1; SEAM.md §555) -----------------------------

// Sean's ruling of 2026-10-20, "ask only if it differs": a later Reviewer's
// disposition on a finding the owner dispositioned (status dispositioned,
// authority human) that differs from his is never recorded (findings.ts),
// and asks him once, keep his or change. The Reviewer's entry is carried in
// the `keep` option's effect plan (`proposed`), so the finding's own
// columns stay exactly as he left them (no proposal held on it).
export const REVIEWER_DISAGREES_SCOPE = 'reviewer_disagrees';

export interface ReviewerEntry {
  disposition: 'fix' | 'defer' | 'accept';
  linked_issue: string | null;
  defer_target: string | null;
  target: 'plan' | null;
  run: string;
}

// The seed findings.ts raises the question with: the Reviewer's entry, as
// the `keep` option's plan.
export function reviewerDisagreesSeed(f: Pick<FindingRow, 'id'>, entry: ReviewerEntry): string {
  return JSON.stringify([{ key: 'keep', effect_plan: { finding: f.id, keep: true, proposed: entry } }]);
}

const reviewerEntryOf = (d: Subject): ReviewerEntry | null =>
  ((parseJson<{ key: string; effect_plan?: { proposed?: ReviewerEntry } }[]>(d.options) ?? []).find((o) => o.key === 'keep')?.effect_plan?.proposed ?? null) as ReviewerEntry | null;

// Does a Reviewer's entry differ from the owner's standing disposition? Read
// as standingOwnerAnswer (findings.ts) reads it: the same disposition, and
// for a deferral the same issue and target. A plan-targeted `fix` is a `fix`.
export function differsFromOwner(f: Pick<FindingRow, 'disposition' | 'linked_issue' | 'defer_target'>, e: { disposition: string; linked_issue?: string | null; defer_target?: string | null }): boolean {
  if (f.disposition !== e.disposition) return true;
  return e.disposition === 'defer' && ((f.linked_issue ?? null) !== (e.linked_issue ?? null) || (f.defer_target ?? null) !== (e.defer_target ?? null));
}

const describeEntry = (e: { disposition: string; linked_issue?: string | null; defer_target?: string | null; target?: string | null }): string =>
  e.disposition === 'defer'
    ? `defer (issue ${e.linked_issue ?? 'none'}, until ${e.defer_target ?? 'no target'})`
    : e.disposition === 'fix' && e.target === 'plan'
      ? 'fix by replanning'
      : e.disposition;

function reviewerDisagreesManifest(tx: Tx, f: FindingRow, e: ReviewerEntry | null): Record<string, unknown> {
  const row = f as FindingRow & { disposition_by?: string | null; disposition_at?: string | null };
  return {
    ...dispositionManifest(tx, f),
    // The Reviewer's entry beside the owner's standing disposition.
    proposed_disposition: e?.disposition ?? null,
    proposed_target: e?.target ?? null,
    defer_target: e?.defer_target ?? null,
    linked_issue: e?.linked_issue ?? null,
    proposed_by_run: e?.run ?? null,
    standing: {
      disposition: f.disposition,
      authority: f.disposition_authority,
      by: row.disposition_by ?? null,
      at: row.disposition_at ?? null,
      linked_issue: f.linked_issue,
      defer_target: f.defer_target,
    },
  };
}

const REVIEWER_DISAGREES: KindSpec = {
  preview(tx, d) {
    const f = findingRow(tx.db, d.subject_id);
    const e = reviewerEntryOf(d);
    // The question stands while the owner's disposition does and the
    // Reviewer's entry still differs from it (withdrawn otherwise: the
    // finding resolved, or his disposition changed by another route).
    if (!f || !e || f.status !== 'dispositioned' || f.disposition_authority !== 'human' || !differsFromOwner(f, e)) return null;
    const blocking = BLOCKING_SEVERITIES.includes(f.effective_severity);
    const verification = findingVerification(tx.db, f);
    const options: OptionSpec[] = [
      {
        key: 'keep',
        label: 'Keep yours',
        consequence: `Your disposition stands (${describeEntry({ ...f, disposition: f.disposition! })}): nothing is changed and nothing is registered.`,
        effect: { finding: f.id, keep: true, proposed: e },
      },
    ];
    // The Reviewer's disposition under its own key, where the owner's own
    // route allows it (the owed question's rules): `fix` only when a check
    // can verify the finding (F4), never one targeted at the plan; `defer`
    // with the Reviewer's issue and target while that target is ahead, on a
    // severity a human deferral covers; `accept`, or lower_and_accept in its
    // place on a blocking severity.
    let unavailable: string | null = null;
    if (e.disposition === 'fix') {
      if (e.target === 'plan') unavailable = 'A fix by replanning is not yours to choose here.';
      else if (verification.state !== 'verifiable') unavailable = verification.reason;
      else
        options.push({
          key: 'fix',
          label: 'Fix',
          consequence: inConformancePhase(tx.db, f.project)
            ? `The finding is dispositioned fix by the human owner. This adopted project is in its conformance phase, so nothing else is registered now: no fix work, and no source change before conformance. It holds the gates until its check ${f.check} passes after this disposition, which resolves it.`
            : `The finding is dispositioned fix by the human owner: the engine registers fix work for it, and a Builder run changes the code. It holds the gates until its check ${f.check} passes after the fix, which resolves it.`,
          effect: { finding: f.id, disposition: 'fix' },
        });
    } else if (e.disposition === 'defer') {
      if (blocking) unavailable = `A ${f.effective_severity} finding cannot be deferred.`;
      else if (!e.linked_issue || !e.defer_target || Date.parse(e.defer_target) <= Date.parse(nowIso())) unavailable = 'The deferral has no issue, or its target has passed.';
      else
        options.push({
          key: 'defer',
          label: 'Defer',
          consequence: `The finding is dispositioned defer by the human owner, linked to ${e.linked_issue}, until ${e.defer_target}.`,
          effect: { finding: f.id, disposition: 'defer', linked_issue: e.linked_issue, defer_target: e.defer_target },
        });
    } else {
      options.push(
        blocking
          ? {
              key: LOWER_AND_ACCEPT,
              label: 'Lower and accept',
              consequence: `Its severity is lowered from ${f.effective_severity} to ${LOWERED_TO} by the human owner (recorded in its severity history with your authority and this decision), and it is dispositioned accept by the human owner: it stays recorded and no longer holds the gates.`,
              effect: { finding: f.id, lower_to: LOWERED_TO, disposition: 'accept' },
            }
          : { key: 'accept', label: 'Accept', consequence: 'The finding is dispositioned accept by the human owner: it stays recorded and no longer holds the gates.', effect: { finding: f.id, disposition: 'accept' } },
      );
    }
    return {
      manifest: reviewerDisagreesManifest(tx, f, e),
      options,
      question: `A Reviewer (run ${e.run}) proposes to ${describeEntry(e)} finding ${f.id} (${f.category}, ${f.effective_severity}), which you dispositioned ${describeEntry({ ...f, disposition: f.disposition! })}. ${
        unavailable === null ? 'Keep yours, or change it to the Reviewer\'s.' : `${unavailable} Keep yours.`
      }`,
    };
  },
  manifest: (tx, d) => reviewerDisagreesManifest(tx, findingRow(tx.db, d.subject_id)!, reviewerEntryOf(d)),
  reraise: true,
  answer(tx, d, option, note) {
    const f = findingRow(tx.db, d.subject_id)!;
    consumeDecision(tx, d, option, note);
    // keep: the owner's disposition stands, exactly as he left it.
    if (option === 'keep') return consumed(d);
    const plan = (JSON.parse(d.options) as { key: string; effect_plan: { disposition: 'fix' | 'defer' | 'accept'; lower_to?: string; linked_issue?: string; defer_target?: string } }[]).find((o) => o.key === option)!.effect_plan;
    const lower = plan.lower_to !== undefined && BLOCKING_SEVERITIES.includes(f.effective_severity);
    recordApproval(tx, d, {
      consequence: `finding ${f.id}${lower ? ` lowered from ${f.effective_severity} to ${LOWERED_TO} and` : ''} dispositioned ${plan.disposition}, as a Reviewer proposed`,
      subjectType: 'finding',
      subjectId: f.id,
      contentHash: findingBinding(tx, f).acceptance_content_hash,
    });
    if (lower) changeSeverity(tx, f, { to: LOWERED_TO, actor: tx.actor.actor_kind, authority: 'human', decision: d.id });
    // What the owner's own route registers (recordDisposition): for `fix`,
    // one fix work item (or check_correction, or nothing in conformance).
    recordDisposition(tx, findingRow(tx.db, f.id)!, {
      disposition: plan.disposition,
      authority: 'human',
      by: tx.actor.actor_kind,
      linked_issue: plan.linked_issue ?? null,
      defer_target: plan.defer_target ?? null,
    });
    return consumed(d, [{ kind: 'tick' }]);
  },
};

// ---- the Alpha exception (D2 §5 C1) -------------------------------------------------------

interface ProposedAlpha {
  run: string;
  candidate: string;
  acceptance_content_hash: string;
  containment_evidence: string;
  testing_purpose: string;
}

// What the option alpha_exception binds: the finding's status, severity and
// sensitive area, and the candidate with its acceptance content hash as it
// is now, beside the hash the Reviewer reviewed; and the containment
// evidence the argument was retained in. A change of any of them between the
// proposal, the preview and the effect stales it (D1 §10.5).
function alphaManifest(tx: Tx, f: FindingRow): Record<string, unknown> {
  const p = parseJson<ProposedAlpha>(f.proposed_alpha_exception ?? null);
  const candidate = p ? getCandidate(tx.db, p.candidate) : undefined;
  return {
    finding_status: f.status,
    disposition: f.disposition,
    proposed_disposition: 'alpha_exception',
    effective_severity: f.effective_severity,
    sensitive_area: f.sensitive_area,
    // The containment evidence the proposal was retained in (SEAM.md §119).
    evidence: recordState(tx.db, p?.containment_evidence ?? null),
    finding_evidence: findingEvidence(tx, f),
    scope: findingScope(f),
    defer_target: null,
    linked_issue: null,
    applicable: candidate ? findingApplies(tx.db, f, candidate) : false,
    candidate: p?.candidate ?? null,
    candidate_revision: candidate?.revision ?? null,
    // The content the Reviewer reviewed, which the exception is bound to
    // (SEAM.md §119), and the content in force now: they are one while the
    // question stands, and a change of the second stales an answer and
    // invalidates an effect.
    acceptance_content_hash: p?.acceptance_content_hash ?? null,
    content_in_force: candidate ? contentHash(tx.db, f.project, candidate) : null,
    proposed_by_run: p?.run ?? null,
    policy_revision: policyRevisionId(tx.db, f.project),
  };
}

const ALPHA_EXCEPTION: KindSpec = {
  preview(tx, d) {
    const f = findingRow(tx.db, d.subject_id);
    const p = parseJson<ProposedAlpha>(f?.proposed_alpha_exception ?? null);
    if (!f || !p) return null;
    const candidate = getCandidate(tx.db, p.candidate);
    // The question stands only while the exception could be made: a High
    // finding in no sensitive area, open against that candidate (C1).
    if (f.effective_severity !== 'high' || f.sensitive_area !== null || (f.status !== 'open' && f.status !== 'dispositioned') || !candidate || !findingApplies(tx.db, f, candidate)) return null;
    // The question is about the content the Reviewer reviewed: once that is
    // no longer in force it is withdrawn, not asked again (SEAM.md §119).
    if (contentHash(tx.db, f.project, candidate) !== p.acceptance_content_hash) return null;
    const manifest = alphaManifest(tx, f);
    return {
      manifest,
      evidence: [{ record: p.containment_evidence, provenance: 'claimed' }],
      options: [
        {
          key: 'alpha_exception',
          label: 'Grant the Alpha exception',
          consequence: `Finding ${f.id} stops blocking the Alpha authorization of candidate ${p.candidate} while its acceptance content is what it is now. It changes no check: a required check that has not passed still blocks.`,
          effect: {
            finding: f.id,
            alpha_exception: {
              candidate: p.candidate,
              acceptance_content_hash: manifest.acceptance_content_hash,
              evidence: p.containment_evidence,
              testing_purpose: p.testing_purpose,
            },
          },
        },
        { key: 'reject', label: 'Reject', consequence: 'The finding keeps blocking the Alpha authorization.', effect: { finding: f.id } },
      ],
      question: `A Reviewer proposes an Alpha exception for High finding ${f.id} on candidate ${p.candidate}, with a containment argument (record ${p.containment_evidence}). Grant it or reject it.`,
    };
  },
  manifest: (tx, d) => alphaManifest(tx, findingRow(tx.db, d.subject_id)!),
  reraise: true,
  answer(tx, d, option, note) {
    const f = findingRow(tx.db, d.subject_id)!;
    const p = parseJson<ProposedAlpha>(f.proposed_alpha_exception ?? null)!;
    consumeDecision(tx, d, option, note);
    if (option !== 'alpha_exception') {
      tx.db.prepare('UPDATE "findings" SET "proposed_alpha_exception" = NULL WHERE "id" = ?').run(f.id);
      return consumed(d);
    }
    const plan = (JSON.parse(d.options) as { key: string; effect_plan: Record<string, unknown> }[]).find((o) => o.key === 'alpha_exception')!.effect_plan;
    const candidate = getCandidate(tx.db, p.candidate);
    const approval = recordApproval(tx, d, {
      consequence: `the Alpha exception for finding ${f.id} on candidate ${p.candidate}`,
      subjectType: 'finding',
      subjectId: f.id,
      contentHash: candidate ? contentHash(tx.db, f.project, candidate) : null,
    });
    // The exception is written as the effect, after its preconditions are
    // read again (D1 §10.5).
    return consumed(d, [recordIntent(tx, d, { approval, kind: 'alpha_exception', plan })]);
  },
  // An effect whose precondition changed is withdrawn: the question is asked
  // again if it still stands.
  withdraw: () => true,
};

// The Alpha exception is written (the effect of the option alpha_exception,
// its preconditions read again in this transaction): bound to the
// candidate and its acceptance content hash (D2 §5 C1).
export function applyAlphaException(tx: Tx, args: { intent: string }): boolean {
  const intent = tx.db.prepare('SELECT * FROM "effect_intents" WHERE "id" = ?').get(args.intent) as
    | { id: string; project: string; decision: string; status: string; plan: string; kind: string }
    | undefined;
  if (!intent || intent.kind !== 'alpha_exception' || intent.status !== 'pending') return false;
  if (!revalidateIntent(tx, intent.id, {})) return false;
  const plan = JSON.parse(intent.plan) as { finding: string; alpha_exception: Record<string, unknown> };
  tx.db
    .prepare('UPDATE "findings" SET "alpha_exception" = ?, "proposed_alpha_exception" = NULL WHERE "id" = ?')
    .run(JSON.stringify({ ...plan.alpha_exception, decision: intent.decision, at: tx.at }), plan.finding);
  tx.db.prepare(`UPDATE "effect_intents" SET "status" = 'done' WHERE "id" = ?`).run(intent.id);
  tx.emit('intent.done', { project: intent.project, intent: intent.id, decision: intent.decision }, { kind: 'alpha_exception', finding: plan.finding });
  markStale(tx, { project: intent.project });
  return true;
}

// A finding no one has dispositioned, after a Reviewer's report (the driver's
// ruling on the real M443 run's silent stall): the owner is asked what is
// to be done, never left with a gate held by a finding nothing will act on.
// Every consequence is what the gate then does (the driver's ruling on the
// real M444 run, under D1 §9.4 and D2 C2): accept is offered only where it
// releases the gates, a severity that does not block; a blocking (High or
// Critical) finding is offered lower_and_accept instead, the human lowering
// its effective severity to medium (severity_history: authority human, this
// decision) and accepting it. fix is offered only when the finding's named
// check can verify it (repair.ts findingVerifiable: a check covering its
// criterion, or, naming no criterion, a required check covering none, E152
// item 3), for every finding, a design review's among them (F4, Sean's
// second ruling 2026-10-18: no exception; repair.ts findingVerification,
// whose state and reason the manifest's `verification` carries and the
// question states where fix is unavailable). correct_check is offered
// whenever the finding names a check (E152 item 3): the check judged over-broad, the Verifier's correction registered
// as the conflict route's, the finding dispositioned fix with no fix work
// and resolved when the corrected check passes. For a conflict with the requirements
// or a contract, change_spec makes a specification change request from the
// finding and accepts it meanwhile, lowering it first as lower_and_accept
// does where it blocks.
export const OWED_SCOPE = 'disposition_owed';
export const LOWER_AND_ACCEPT = 'lower_and_accept';
// E152 item 3 (D3 §2.11 as amended): the owner asks for the finding's check
// to be corrected, as an over-broad check, without a conflict finding.
export const CORRECT_CHECK = 'correct_check';
// The severity lower_and_accept sets: the highest out of the blocking range.
const LOWERED_TO = 'medium';

// Recovery (the driver's ruling 5 on the real M444 run): a finding the human
// accepted through the earlier owed question, which said accept releases the
// gates, while its severity blocks. Narrowest: dispositioned accept with the
// human's authority; its severity High or Critical; its latest consumed owed
// question (scope disposition_owed) of the earlier form (no
// lower_and_accept option) answered accept; no owed question of the
// corrected form ever consumed. It is asked once more, through the
// corrected question.
export function reaskOwed(db: Db, f: FindingRow): boolean {
  if (f.status !== 'dispositioned' || f.disposition !== 'accept' || f.disposition_authority !== 'human') return false;
  if (!BLOCKING_SEVERITIES.includes(f.effective_severity)) return false;
  const asked = db
    .prepare(`SELECT "options", "answer" FROM "decisions" WHERE "kind" = 'finding_disposition' AND "subject_id" = ? AND "scope" = ? AND "status" = 'consumed' ORDER BY rowid`)
    .all(f.id, OWED_SCOPE) as { options: string; answer: string | null }[];
  const corrected = (o: string): boolean => (parseJson<{ key: string }[]>(o) ?? []).some((x) => x.key === LOWER_AND_ACCEPT);
  if (asked.length === 0 || asked.some((a) => corrected(a.options))) return false;
  return parseJson<{ option?: string }>(asked[asked.length - 1]!.answer)?.option === 'accept';
}

// The choices as one sentence: "Fix it, or accept it."
const sentence = (xs: (string | null)[]): string => {
  const t = xs.filter((x): x is string => x !== null).join(', or ');
  return `${t.charAt(0).toUpperCase()}${t.slice(1)}.`;
};

const DISPOSITION_OWED: KindSpec = {
  preview(tx, d) {
    const f = findingRow(tx.db, d.subject_id);
    if (!f) return null;
    const undispositioned = f.status === 'open' && f.disposition === null && f.proposed_disposition === null;
    const reask = !undispositioned && reaskOwed(tx.db, f);
    if (!undispositioned && !reask) return null;
    const conflict = (CHANGE_SPEC_CATEGORIES as readonly string[]).includes(f.category);
    const blocking = BLOCKING_SEVERITIES.includes(f.effective_severity);
    // Unknown is not verifiable: with no effective version, no fix is offered.
    const verification = findingVerification(tx.db, f);
    const fixOffered = verification.state === 'verifiable';
    const lowered = `its severity is lowered from ${f.effective_severity} to ${LOWERED_TO} by the human owner (recorded in its severity history with your authority and this decision)`;
    return {
      manifest: dispositionManifest(tx, f),
      options: [
        ...(fixOffered
          ? [
              {
                key: 'fix',
                label: 'Fix',
                // In an adopted project's conformance phase recordDisposition
                // registers nothing for a fix (below): the text says so.
                consequence: inConformancePhase(tx.db, f.project)
                  ? `The finding is dispositioned fix by the human owner. This adopted project is in its conformance phase, so nothing else is registered now: no fix work, and no source change before conformance. It holds the gates until its check ${f.check} passes after this disposition, which resolves it.`
                  : `The finding is dispositioned fix by the human owner: the engine registers fix work for it, and a Builder run changes the code. It holds the gates until its check ${f.check} passes after the fix, which resolves it.`,
                effect: { finding: f.id, disposition: 'fix' },
              },
            ]
          : []),
        // E152 item 3: the check it names judged over-broad, without a
        // conflict finding; the conflict route's correction (repair.ts).
        ...(f.check !== null
          ? [
              {
                key: CORRECT_CHECK,
                label: 'Correct the check',
                consequence: `The check ${f.check} is judged over-broad: the Verifier is given check_correction work for it, and the check stays in force until a corrected version is approved. The finding is dispositioned fix by the human owner, with no fix work: it holds the gates until the corrected check passes, which resolves it. Nothing is changed in the code.`,
                effect: { finding: f.id, register: 'check_correction', disposition: 'fix' },
              },
            ]
          : []),
        ...(conflict
          ? [
              {
                key: 'change_spec',
                label: 'Change the specification',
                consequence: blocking
                  ? `A specification change request is made from the finding (its message as the request); meanwhile ${lowered} and it is accepted, so it no longer holds the gates; you approve the change's proposal when it is ready.`
                  : "A specification change request is made from the finding (its message as the request), and the finding is accepted meanwhile so it no longer holds the gates; you approve the change's proposal when it is ready.",
                effect: { finding: f.id, register: 'spec_change', ...(blocking ? { lower_to: LOWERED_TO } : {}), disposition: 'accept' },
              },
            ]
          : []),
        blocking
          ? {
              key: LOWER_AND_ACCEPT,
              label: 'Lower and accept',
              consequence: `${lowered[0]!.toUpperCase()}${lowered.slice(1)}, and it is dispositioned accept by the human owner: it stays recorded and no longer holds the gates. Nothing is changed in the code.`,
              effect: { finding: f.id, lower_to: LOWERED_TO, disposition: 'accept' },
            }
          : { key: 'accept', label: 'Accept', consequence: 'The finding is dispositioned accept by the human owner: it stays recorded and no longer holds the gates. Nothing is changed.', effect: { finding: f.id, disposition: 'accept' } },
      ],
      question: `Finding ${f.id} (${f.category}, ${f.effective_severity}${f.criterion ? `, criterion ${f.criterion}` : ''}) ${
        reask ? `was accepted, but at severity ${f.effective_severity} an accepted finding still holds the gates` : 'has no disposition, and it holds the gates of the candidates it applies to'
      }: ${(f as FindingRow & { message: string }).message} ${fixOffered ? '' : `${verification.reason} `}${sentence([
        fixOffered ? 'fix it' : null,
        f.check !== null ? `have its check ${f.check} corrected` : null,
        conflict ? 'change the specification' : null,
        blocking ? `lower it to ${LOWERED_TO} and accept it` : 'accept it',
      ])}`,
    };
  },
  manifest: (tx, d) => dispositionManifest(tx, findingRow(tx.db, d.subject_id)!),
  reraise: true,
  answer(tx, d, option, note) {
    const asked = findingRow(tx.db, d.subject_id)!;
    consumeDecision(tx, d, option, note);
    const binding = findingBinding(tx, asked);
    const correct = option === CORRECT_CHECK;
    const disposition = option === 'fix' || correct ? 'fix' : 'accept';
    // lower_and_accept, and change_spec where the finding blocks: the
    // human's lowering first (D1 §9.4; D2 C2), then the disposition.
    const lower = disposition !== 'fix' && BLOCKING_SEVERITIES.includes(asked.effective_severity) && (option === LOWER_AND_ACCEPT || option === 'change_spec');
    recordApproval(tx, d, {
      consequence: `finding ${asked.id}${lower ? ` lowered from ${asked.effective_severity} to ${LOWERED_TO} and` : ''} dispositioned ${disposition}${option === 'change_spec' ? ' with a specification change requested' : ''}${correct ? ` with its check ${asked.check} to be corrected` : ''}`,
      subjectType: 'finding',
      subjectId: asked.id,
      contentHash: binding.acceptance_content_hash,
    });
    if (lower) changeSeverity(tx, asked, { to: LOWERED_TO, actor: tx.actor.actor_kind, authority: 'human', decision: d.id });
    if (option === 'change_spec') requestFromFinding(tx, { project: asked.project, finding: asked.id, decision: d.id });
    recordDisposition(tx, findingRow(tx.db, asked.id)!, { disposition, authority: 'human', by: tx.actor.actor_kind, linked_issue: null, defer_target: null, ...(correct ? { correction: true } : {}) });
    return consumed(d, [{ kind: 'tick' }]);
  },
};

// finding_disposition asks these questions about a finding: a disposition a
// Reviewer proposed beyond its authority, (scope alpha_exception) an Alpha
// exception (D2 §5 C1), (scope disposition_owed) a disposition no one
// gave, (scope design_conflict) a Designer's conflict, and (scope
// reviewer_disagrees, S1) a Reviewer's disposition differing from the
// owner's standing one.
const byScope = (d: Pick<Subject, 'scope'>): KindSpec =>
  d.scope === ALPHA_SCOPE
    ? ALPHA_EXCEPTION
    : d.scope === OWED_SCOPE
      ? DISPOSITION_OWED
      : d.scope === DESIGN_CONFLICT_SCOPE
        ? DESIGN_CONFLICT
        : d.scope === REVIEWER_DISAGREES_SCOPE
          ? REVIEWER_DISAGREES
          : DISPOSITION_PROPOSED;
const DISPOSITION: KindSpec = {
  preview: (tx, d, facts) => byScope(d).preview(tx, d, facts),
  manifest: (tx, d, facts) => byScope(d).manifest(tx, d, facts),
  reraise: true,
  answer: (tx, d, option, note, facts) => byScope(d).answer(tx, d, option, note, facts),
  withdraw: (tx, d) => byScope(d).withdraw?.(tx, d) ?? false,
};

const ALPHA_SCOPE = 'alpha_exception';

// A disposition is recorded on a finding (F §6.2; SEAM.md §74).
export function recordDisposition(
  tx: Tx,
  f: FindingRow,
  args: {
    disposition: 'fix' | 'defer' | 'accept';
    // `policy` (migration 0053; D3): a fix registered under the approved
    // brief's repair allowance, never an accept or a defer.
    authority: 'reviewer' | 'human' | 'policy';
    by: string;
    linked_issue: string | null;
    defer_target: string | null;
    remediation?: string | null;
    target?: 'plan';
    // E152 item 3: the owner's correct_check, a `fix` remedied by the
    // Verifier's correction of the finding's check, not by fix work.
    correction?: boolean;
  },
): void {
  // The watermark from the project's one sequence, registrations included
  // (L7; T06), never from the highest result recorded.
  const n = executionSeqHigh(tx.db, f.project);
  tx.db
    .prepare(
      `UPDATE "findings" SET "status" = 'dispositioned', "disposition" = ?, "disposition_authority" = ?, "disposition_by" = ?, "disposition_at" = ?, "disposition_seq" = ?,
         "linked_issue" = ?, "defer_target" = ? WHERE "id" = ?`,
    )
    .run(args.disposition, args.authority, args.by, tx.at, n, args.linked_issue, args.defer_target, f.id);
  // The proposed remediation a `fix` carries (B12; SEAM.md §382).
  if (args.remediation !== undefined && args.remediation !== null) tx.db.prepare('UPDATE "findings" SET "remediation" = ? WHERE "id" = ?').run(args.remediation, f.id);
  tx.emit('finding.dispositioned', { project: f.project, finding: f.id }, { disposition: args.disposition, authority: args.authority, ...(args.correction === true ? { correct_check: true } : {}) });
  // The owner's correct_check (E152 item 3; D3 §5 X2's correction): the
  // Verifier's check_correction work, not chained (the owner's answer made
  // it); no fix work. The check stays in force until a corrected version is
  // approved; the gate resolves the finding when the check passes after
  // this disposition (gates.ts).
  if (args.disposition === 'fix' && args.correction === true) {
    correctionFor(tx, f.project, f.id);
    settleConflicts(tx, f, args.disposition);
    markStale(tx, { project: f.project });
    return;
  }
  // In the conformance phase of an adopted project a `fix` records the
  // unresolved finding and its proposed remediation, and nothing else: no
  // fix work, no source change before conformance (B12; reading 10; E142
  // item 3). The failed required check stays failed and the gate unsatisfied
  // until a protected correction or a specification change.
  if (args.disposition === 'fix' && inConformancePhase(tx.db, f.project)) {
    markStale(tx, { project: f.project });
    return;
  }
  // A `fix` targeted at the plan (D6 §5.7; ruling 2): no fix work; an early
  // replan from (contract_conflict, <finding>, n), the finding its evidence;
  // the replacement's publication resolves it (store/transitions/work.ts).
  if (args.disposition === 'fix' && args.target === 'plan') {
    requestEarlyReplan(tx, {
      project: f.project,
      source: 'contract_conflict',
      id: f.id,
      evidence: { finding: f.id, run: args.by, category: f.category, remediation: args.remediation ?? null },
      stale: [`finding:${f.id}`, ...(f.check ? [`check:${f.check}`] : []), ...(f.criterion ? [`criterion:${f.criterion}`] : [])],
      label: { finding: f.id },
    });
    markStale(tx, { project: f.project });
    return;
  }
  if (args.disposition === 'fix') {
    registerFixWork(tx, f, args.by);
    // A finding no required acceptance check can verify is routed to the
    // Verifier in this transaction (D3 §2.11; Q8 (a); SEAM.md §231),
    // chained as the fix is.
    const run = tx.db.prepare('SELECT "chain" FROM "runs" WHERE "id" = ?').get(args.by) as { chain: number } | undefined;
    routeMissingVerification(tx, f, Math.max(run?.chain ?? 1, 1), originOfRun(tx.db, args.by));
  }
  // A conflict finding an X2 blocker names, now dispositioned, settles that
  // conflict claim (L3-1): the blocker is withdrawn and the item follows the
  // disposition (repair.ts). Not for the conformance or plan-targeted `fix`
  // above, which make no fix work: the blocker stays the person's.
  settleConflicts(tx, f, args.disposition);
  markStale(tx, { project: f.project });
}

// The engine creates the fix work a "fix" disposition plans (E43; E38 item
// 6): one `fix` item on the finding's project, naming the finding, in the
// transaction that records the disposition, whoever's authority recorded it.
// The trigger identity ("finding", <finding>, n) is the durable fact: the
// store's uniqueness on it and the disposition's own transaction make it
// exactly once, across a restart as before. A finding that already has open
// fix work gets no second item; one whose fix completed and that was reopened
// gets the next generation (E38 item 7). The work is chained (E43, like the
// engine-made review of E36 item 3): created on the outcome of the
// Reviewer's run, it carries that run's chain; one the human approved from a
// proposal carries 1. At the default chain limit it waits at the boundary for
// the owner's "continue".
function registerFixWork(tx: Tx, f: FindingRow, by: string): void {
  const open = tx.db
    .prepare(`SELECT "id" FROM "work_items" WHERE "project" = ? AND "kind" = 'fix' AND json_extract("subject", '$.finding') = ? AND "status" NOT IN ('complete', 'cancelled')`)
    .get(f.project, f.id);
  if (open) return;
  const { n } = tx.db
    .prepare(`SELECT COALESCE(MAX("trigger_generation"), 0) + 1 AS n FROM "work_items" WHERE "project" = ? AND "trigger_source" = 'finding' AND "trigger_id" = ?`)
    .get(f.project, f.id) as { n: number };
  const run = tx.db.prepare('SELECT "chain" FROM "runs" WHERE "id" = ?').get(by) as { chain: number } | undefined;
  observeTrigger(
    tx,
    { project: f.project, kind: 'fix', trigger_source: 'finding', trigger_id: f.id, trigger_generation: n, subject: { finding: f.id }, chain: Math.max(run?.chain ?? 1, 1), chain_origin: originOfRun(tx.db, by) },
    { finding: f.id },
  );
}

// A severity change is applied and recorded (D1 §9.4; F §6.3).
export function changeSeverity(tx: Tx, f: FindingRow, args: { to: string; actor: string; authority: string; decision?: string }): void {
  const history = JSON.parse(f.severity_history) as unknown[];
  // The decision the human lowered it by, where one did (the owed question's lower_and_accept).
  history.push({ actor: args.actor, authority: args.authority, from: f.effective_severity, to: args.to, at: tx.at, ...(args.decision ? { decision: args.decision } : {}) });
  tx.db.prepare('UPDATE "findings" SET "effective_severity" = ?, "severity_history" = ? WHERE "id" = ?').run(args.to, JSON.stringify(history), f.id);
  tx.emit('finding.severity_changed', { project: f.project, finding: f.id }, { from: f.effective_severity, to: args.to, authority: args.authority });
  markStale(tx, { project: f.project });
}

function severityManifest(tx: Tx, f: FindingRow): Record<string, unknown> {
  const proposed = parseJson<{ to: string }>(f.proposed_severity_change);
  const { applicable, candidate_revision, acceptance_content_hash } = findingBinding(tx, f);
  return {
    finding_status: f.status,
    effective_severity: f.effective_severity,
    to: proposed?.to ?? null,
    sensitive_area: f.sensitive_area,
    evidence: findingEvidence(tx, f),
    scope: findingScope(f),
    applicable,
    candidate_revision,
    acceptance_content_hash,
    policy_revision: policyRevisionId(tx.db, f.project),
  };
}

const SEVERITY: KindSpec = {
  preview(tx, d) {
    const f = findingRow(tx.db, d.subject_id);
    const proposed = parseJson<{ to: string }>(f?.proposed_severity_change ?? null);
    if (!f || !proposed || f.status === 'resolved') return null;
    return {
      manifest: severityManifest(tx, f),
      options: [
        { key: 'approve', label: 'Approve', consequence: `The finding's severity is lowered to ${proposed.to}.`, effect: { finding: f.id, to: proposed.to } },
        { key: 'reject', label: 'Reject', consequence: 'The severity stays as it is.', effect: { finding: f.id } },
      ],
      question: `A Reviewer asks to lower finding ${f.id} from ${f.effective_severity} to ${proposed.to}, out of the blocking range. Approve or reject it.`,
    };
  },
  manifest: (tx, d) => severityManifest(tx, findingRow(tx.db, d.subject_id)!),
  reraise: true,
  answer(tx, d, option, note) {
    const f = findingRow(tx.db, d.subject_id)!;
    const proposed = parseJson<{ to: string }>(f.proposed_severity_change)!;
    consumeDecision(tx, d, option, note);
    tx.db.prepare('UPDATE "findings" SET "proposed_severity_change" = NULL WHERE "id" = ?').run(f.id);
    if (option !== 'approve') return consumed(d);
    recordApproval(tx, d, { consequence: `finding ${f.id} lowered to ${proposed.to}`, subjectType: 'finding', subjectId: f.id, contentHash: findingBinding(tx, f).acceptance_content_hash });
    changeSeverity(tx, f, { to: proposed.to, actor: tx.actor.actor_kind, authority: 'human' });
    return consumed(d);
  },
};

interface AssessmentRow {
  id: string;
  project: string;
  finding: string;
  candidate: string;
  proposed_by_run: string;
  assessed_by_run: string | null;
  authorized_by: string | null;
  evidence: string;
  reason: string;
  status: string;
}

export const blocksAnyGate = (f: Pick<FindingRow, 'effective_severity' | 'alpha_exception' | 'sensitive_area'>): boolean => blocks(f, 'stage') || blocks(f, 'alpha_authorize');

function exclusionManifest(tx: Tx, a: AssessmentRow): Record<string, unknown> {
  const f = findingRow(tx.db, a.finding)!;
  const candidate = getCandidate(tx.db, a.candidate);
  const evidence = tx.db.prepare('SELECT "post_scan", "missing_at" FROM "records" WHERE "id" = ?').get(a.evidence) as { post_scan: string; missing_at: string | null } | undefined;
  return {
    assessment_status: a.status,
    evidence: { record: a.evidence, quarantined: evidence?.post_scan === 'hit', missing: evidence ? evidence.missing_at !== null : true },
    reason: a.reason,
    proposed_by_run: a.proposed_by_run,
    assessed_by_run: a.assessed_by_run,
    finding: a.finding,
    candidate: a.candidate,
    // The candidate's ancestry (D1 §9.3(5); Review B18): the candidate the
    // finding was raised against and the chain of candidates the assessed
    // one descends from through started_from_candidate, which is what makes
    // the finding apply to it.
    ancestry: { finding_candidate: f.candidate, predecessors: candidate ? predecessors(tx.db, candidate) : null },
    acceptance_content_hash: candidate ? contentHash(tx.db, a.project, candidate) : null,
    effective_severity: f.effective_severity,
    finding_status: f.status,
    finding_evidence: findingEvidence(tx, f),
    scope: findingScope(f),
    disposition: f.disposition,
    sensitive_area: f.sensitive_area,
    blocks_gate: blocksAnyGate(f),
    protected_version: effectiveVersion(tx.db, a.project)?.id ?? null,
    policy_revision: policyRevisionId(tx.db, a.project),
  };
}

const assessmentRow = (db: Db, id: string) => db.prepare('SELECT * FROM "applicability_assessments" WHERE "id" = ?').get(id) as AssessmentRow | undefined;

const EXCLUSION: KindSpec = {
  preview(tx, d) {
    const a = assessmentRow(tx.db, d.subject_id);
    if (!a || a.status !== 'assessed') return null;
    const f = findingRow(tx.db, a.finding)!;
    if (!blocksAnyGate(f) || f.status === 'resolved') return null;
    return {
      manifest: exclusionManifest(tx, a),
      options: [
        { key: 'approve', label: 'Approve', consequence: `Finding ${f.id} no longer applies to candidate ${a.candidate}.`, effect: { assessment: a.id, finding: f.id, candidate: a.candidate } },
        { key: 'reject', label: 'Reject', consequence: 'The finding applies as before.', effect: { assessment: a.id } },
      ],
      question: `A Verifier proposed, and a Reviewer assessed, that finding ${f.id} does not apply to candidate ${a.candidate}. It blocks a gate: approve or reject the exclusion.`,
    };
  },
  manifest: (tx, d) => exclusionManifest(tx, assessmentRow(tx.db, d.subject_id)!),
  reraise: true,
  answer(tx, d, option, note) {
    const a = assessmentRow(tx.db, d.subject_id)!;
    consumeDecision(tx, d, option, note);
    if (option !== 'approve') {
      tx.db.prepare(`UPDATE "applicability_assessments" SET "status" = 'rejected' WHERE "id" = ?`).run(a.id);
      tx.emit('assessment.rejected', { project: a.project, assessment: a.id, finding: a.finding }, { by: 'human' });
      return consumed(d);
    }
    recordApproval(tx, d, { consequence: `finding ${a.finding} excluded from candidate ${a.candidate}`, subjectType: 'applicability_assessment', subjectId: a.id });
    tx.db.prepare(`UPDATE "applicability_assessments" SET "status" = 'approved', "authorized_by" = ? WHERE "id" = ?`).run(tx.actor.actor_kind, a.id);
    tx.emit('assessment.approved', { project: a.project, assessment: a.id, finding: a.finding }, { candidate: a.candidate });
    markStale(tx, { project: a.project });
    return consumed(d);
  },
};

// ---- check corrections (SEAM.md §§69, 77) ------------------------------------------------

// The binding of a check correction (SEAM.md §§69, 77, 218; D3 §3.3): with
// `facts` from a revalidation, the class and discovery read again.
export function correctionManifest(tx: Tx, proposalId: string, facts?: Facts): Record<string, unknown> {
  const p = getProposal(tx, proposalId)!;
  const r = projectRepoRow(tx, p.project);
  const head = tx.db.prepare('SELECT "expected_oid" FROM "ref_registry" WHERE "project" = ? AND "ref" = ?').get(p.project, integrationRef(r.integration_branch)) as
    | { expected_oid: string }
    | undefined;
  const rationale = p.rationale
    ? (tx.db.prepare('SELECT "post_scan", "missing_at" FROM "records" WHERE "id" = ?').get(p.rationale) as { post_scan: string; missing_at: string | null } | undefined)
    : undefined;
  const scopeApproval = tx.db.prepare('SELECT "id" FROM "scope_approvals" WHERE "proposal" = ? ORDER BY rowid LIMIT 1').get(p.id) as { id: string } | undefined;
  return {
    proposal_status: p.status,
    tree: p.tree_id,
    diff_hash: p.diff_hash,
    base_revision: p.base_revision,
    integration_revision: facts && 'head' in facts ? facts.head : (head?.expected_oid ?? null),
    classification: facts && 'classification' in facts ? facts.classification : p.classified_change_kind,
    // A rationale a later detector matched is a changed dependency; the scan
    // of a record that is still pending is not (SEAM.md §77).
    evidence: { rationale: p.rationale, quarantined: rationale?.post_scan === 'hit', missing: rationale ? rationale.missing_at !== null : null },
    effective_protected_version: effectiveVersion(tx.db, p.project)?.id ?? null,
    // The approved spec the correction is judged against (Review B12; row
    // M53): a changed requirement is a changed dependency.
    spec_revision: specRevision(tx.db, p.project),
    scope_approval: scopeApproval?.id ?? null,
    policy_revision: policyRevisionId(tx.db, p.project),
    // D3 §3.3 (T10; SEAM.md §218): the classifier that runs, the setting as
    // configured, and the proposal's discovery.
    classifier_version: runningClassifierVersion(),
    classifier_authority: configuredAuthority(),
    discovery: discoveryHash(facts && 'discovery' in facts ? facts.discovery : proposalDiscovery(tx.db, p.id)),
    // What it was authored against, when an approved change came after it.
    authored_against: authoredAgainst(tx.db, p.id),
  };
}

function correctionSpec(changeKind: 'tightening' | 'loosening' | 'unclassifiable'): KindSpec {
  return {
    preview(tx, d, facts) {
      const p = getProposal(tx, d.subject_id);
      if (!p || !['classified', 'awaiting_human'].includes(p.status) || p.classified_change_kind !== changeKind) return null;
      const manifest = correctionManifest(tx, p.id, facts);
      const r = projectRepoRow(tx, p.project);
      const blockers = p.changes_required_set === 1 && manifest.scope_approval === null ? ['APPROVAL_MISSING'] : [];
      // L5: while the proposal's discovery has errors only `reject` can be chosen.
      if (proposalHasErrors(tx.db, p.project, p.id)) blockers.push('CHECK_DEFINITION_INVALID');
      return {
        manifest,
        options: [
          {
            key: 'approve',
            label: 'Approve',
            consequence: `The proposal is applied to ${integrationRef(r.integration_branch)} as one protected commit, and a new protected version takes effect.`,
            effect: { proposal: p.id, tree: p.tree_id, ref: integrationRef(r.integration_branch) },
            blockers,
          },
          { key: 'reject', label: 'Reject', consequence: 'The proposal is rejected and nothing is applied.', effect: { proposal: p.id } },
        ],
        question:
          `A protected proposal (${p.id}), classified ${changeKind}, awaits approval.` +
          (() => {
            // Named plainly when an approved specification change came after
            // it (the driver's ruling (A), slice 37): approving it is the
            // owner's knowing act, and no obligation is raised for it.
            const a = authoredAgainst(tx.db, p.id);
            return a ? ` It was authored against specification version ${a.version ?? 'unknown'}; the approved change since touched ${a.touched.join(', ')}.` : '';
          })(),
      };
    },
    manifest: (tx, d, facts) => correctionManifest(tx, d.subject_id, facts),
    reraise: true,
    answer(tx, d, option, note) {
      const p = getProposal(tx, d.subject_id)!;
      consumeDecision(tx, d, option, note);
      if (option !== 'approve') {
        tx.db.prepare(`UPDATE "protected_proposals" SET "status" = 'rejected' WHERE "id" = ?`).run(p.id);
        tx.emit('protected.rejected', { project: p.project, proposal: p.id }, { decision: d.id });
        settleProposalFindings(tx, p.id);
        // A specification change's correction item waiting for it takes its
        // repair, then parks (the driver's ruling Q13).
        correctionProposalDecided(tx, { proposal: p.id, applied: false });
        return consumed(d);
      }
      approveProposal(tx, p, tx.actor.actor_kind, 'human');
      const approval = recordApproval(tx, d, { consequence: `protected proposal ${p.id} applied`, subjectType: 'protected_proposal', subjectId: p.id, resultHash: p.diff_hash });
      const plan = (JSON.parse(d.options) as { key: string; effect_plan: Record<string, unknown> }[]).find((o) => o.key === 'approve')!.effect_plan;
      return consumed(d, [recordIntent(tx, d, { approval, kind: 'protected_application', plan })]);
    },
    withdraw(tx, d) {
      withdrawApproval(tx, d.subject_id);
      // A proposal classified again since the approval is asked about in
      // the decision of its new class.
      const p = getProposal(tx, d.subject_id);
      const kind = p ? (CORRECTION_KIND[p.classified_change_kind ?? ''] as DecisionKind | undefined) : undefined;
      if (p && kind && kind !== d.kind) {
        raiseQuestion(tx, { project: p.project, kind, subjectType: 'protected_proposal', subjectId: p.id });
        return false;
      }
      return true;
    },
  };
}

// ---- trust_activation and qualification_approval (D2 §§4.1, 7.2, A.7) ----------------------

const TRUST_ACTIVATION: KindSpec = {
  preview(tx, d) {
    const entry = getEntry(tx.db, d.subject_id);
    // An entry whose canaries observed no usage cannot be activated (D2
    // §4.2), nor can a session-mode one (§1.8): the question is never asked
    // about either.
    if (!entry || entry.status !== 'proposed' || entry.usage_granularity === 'none' || entry.mode !== 'one_shot_headless') return null;
    const manifest = entryManifest(tx.db, entry);
    const running = hostIdentity();
    return {
      manifest,
      options: [
        {
          key: 'approve',
          label: 'Activate',
          consequence: `The entry for ${entry.backend} ${entry.version} (${entry.mode}, ${entry.model}) becomes active: a project's policy may then choose it. Nothing is launched by this answer.`,
          effect: { trust_entry: entry.id, to: 'active' },
          blockers: running === null || running !== entry.host_id ? ['HOST_MISMATCH'] : [],
        },
        { key: 'reject', label: 'Reject', consequence: 'The entry stays proposed and nothing can be dispatched to it.', effect: { trust_entry: entry.id } },
      ],
      question: `A qualification attempt succeeded for ${entry.backend} ${entry.version} on this host. Activate its trust entry?`,
    };
  },
  manifest(tx, d) {
    const entry = getEntry(tx.db, d.subject_id);
    return entry ? entryManifest(tx.db, entry) : { entry_status: null };
  },
  reraise: true,
  answer(tx, d, option, note) {
    const entry = getEntry(tx.db, d.subject_id)!;
    consumeDecision(tx, d, option, note);
    if (option !== 'approve') return consumed(d);
    recordApproval(tx, d, { consequence: `trust entry ${entry.id} activated`, subjectType: 'trust_entry', subjectId: entry.id, resultHash: entry.evidence_fingerprint });
    activateEntry(tx, entry, d.id);
    return consumed(d);
  },
};

// The canaries an attempt dispatches, counted and named (D2 §7.2; D6 §2.6):
// three, four with session_headless's continuation canary, or the
// continuation canary alone for an entry's session qualification.
function canaryCount(a: Parameters<typeof canaryKindsOf>[0]): string {
  const kinds = canaryKindsOf(a);
  const words = ['no', 'one', 'two', 'three', 'four'];
  return `${words[kinds.length] ?? String(kinds.length)} canar${kinds.length === 1 ? 'y' : 'ies'} (${kinds.join(', ')})`;
}

const QUALIFICATION_APPROVAL: KindSpec = {
  preview(tx, d) {
    const a = getAttempt(tx.db, d.subject_id);
    if (!a || a.status !== 'proposed') return null;
    const spend = JSON.parse(a.spend) as { cap?: unknown; estimate?: unknown; label?: unknown; overshoot?: unknown };
    return {
      manifest: attemptManifest(tx.db, a),
      options: [
        {
          key: 'approve',
          label: 'Authorize',
          consequence:
            `The attempt is authorized: only its ${canaryCount(a)} may then be dispatched, on the fixture project, charged to the ledger ` +
            `(${spend.cap !== undefined && spend.cap !== null ? `cap ${String(spend.cap)} USD` : `${String(spend.label ?? 'estimate')} ${spend.estimate === null || spend.estimate === undefined ? 'unknown' : `${String(spend.estimate)} USD`}, overshoot ${String(spend.overshoot ?? 'bounded by the deadline')}`}). Nothing is launched by this answer.`,
          effect: { qualification_attempt: a.id, to: 'authorized' },
        },
        { key: 'reject', label: 'Reject', consequence: 'The attempt stays proposed and nothing is run.', effect: { qualification_attempt: a.id } },
      ],
      question: `Authorize a paid qualification attempt of ${a.backend} ${a.version} with model ${a.model}, authenticated by ${a.auth_mode}?`,
    };
  },
  manifest(tx, d) {
    const a = getAttempt(tx.db, d.subject_id);
    return a ? attemptManifest(tx.db, a) : { attempt: d.subject_id, attempt_status: null };
  },
  reraise: true,
  answer(tx, d, option, note) {
    const a = getAttempt(tx.db, d.subject_id)!;
    // The upfront admission (B2; Sean's approval of 2026-10-27): `approve`
    // is accepted only if the fixture project's day holds what the attempt
    // reserves beside what is charged and reserved already. Refused before
    // anything is consumed: the decision stays open.
    if (option === 'approve') {
      const fit = attemptAdmission(tx.db, a);
      if (fit !== null && !fit.fits) throw admissionRefusal(a, fit);
    }
    consumeDecision(tx, d, option, note);
    if (option !== 'approve') return consumed(d);
    recordApproval(tx, d, { consequence: `qualification attempt ${a.id} authorized`, subjectType: 'qualification_attempt', subjectId: a.id });
    authorizeAttempt(tx, a, d.id);
    // The next tick takes the attempt on its way (SEAM.md §148).
    return consumed(d, [{ kind: 'tick' }]);
  },
};

export const KINDS: Record<DecisionKind, KindSpec> = {
  blocker: BLOCKER,
  stop_confirm: controlSpec('stop_confirm'),
  abandon_confirm: controlSpec('abandon_confirm'),
  out_of_band_change: OOB,
  policy_widening: WIDENING,
  finding_disposition: DISPOSITION,
  severity_lower: SEVERITY,
  finding_applicability_exclusion: EXCLUSION,
  check_correction_tightening: correctionSpec('tightening'),
  check_correction_loosening: correctionSpec('loosening'),
  check_correction_unclassifiable: correctionSpec('unclassifiable'),
  qualification_approval: QUALIFICATION_APPROVAL,
  trust_activation: TRUST_ACTIVATION,
  rollout_partial: ROLLOUT_PARTIAL,
  // D6 §3.4 (M5 slice 31): the products' approvals (sessions/decisions.ts).
  idea_accept: IDEA_ACCEPT,
  spec_approval: SPEC_APPROVAL,
  architecture_approval: ARCHITECTURE_APPROVAL,
  plan_approval: PLAN_APPROVAL,
  // D6 §4.5 (M5 slice 31b): the specification change (spec/change.ts).
  spec_change: specChangeKind(),
  // D6 §8.1 (M5 slice 32): the adoption (adopt/records.ts). Read when asked
  // for, not when this module is evaluated: adopt/records.ts and this module
  // import each other, and either may be evaluated first.
  get adoption_mode() {
    return ADOPTION_MODE;
  },
  get requirement_confirm() {
    return REQUIREMENT_CONFIRM;
  },
  // D7 (M6): the design's decisions (design/due.ts, design/approval.ts).
  get design_due() {
    return DESIGN_DUE;
  },
  get design_approval() {
    return DESIGN_APPROVAL;
  },
  get design_verdicts() {
    return DESIGN_VERDICTS;
  },
  // Rapid prototype, slice E3 (R5): one brief preparation run authorized
  // (prototype/brief.ts). Read when asked for: the two modules import each other.
  get prototype_preparation_approval() {
    return PROTOTYPE_PREPARATION_APPROVAL;
  },
  // DECISIONS item 57, D4: a deployment outside the approved brief's target
  // (store/transitions/deploy-target.ts).
  get deployment_target_approval() {
    return DEPLOYMENT_TARGET_APPROVAL;
  },
};

// What each enabled kind's dependency manifest binds, at least (D1 A.8;
// build spec §6 correction 22): every preview's manifest holds these keys,
// which raising a question checks, and the executable contract (contract/)
// states this table.
const CORRECTION_KEYS = [
  'proposal_status',
  'tree',
  'diff_hash',
  'base_revision',
  'integration_revision',
  'classification',
  'evidence',
  'effective_protected_version',
  'spec_revision',
  'scope_approval',
  'policy_revision',
  'classifier_version',
  'classifier_authority',
  'discovery',
];
const CONTROL_KEYS = ['run', 'stoppable', 'domains', 'lease_generation', 'workspace', 'workspace_snapshot', 'workspace_fate', 'work_fate'];
export const MANIFEST_KEYS: Readonly<Record<DecisionKind, readonly string[]>> = {
  idea_accept: IDEA_ACCEPT_KEYS,
  spec_approval: SPEC_APPROVAL_KEYS,
  architecture_approval: BUNDLE_KEYS,
  plan_approval: PLAN_KEYS,
  spec_change: ['spec_version', 'proposal_revision', 'protected_version', 'impact', 'dependency_manifest', 'side_ref', 'policy_revision'],
  get adoption_mode() {
    return ADOPTION_MODE_KEYS;
  },
  get requirement_confirm() {
    return REQUIREMENT_CONFIRM_KEYS;
  },
  get design_due() {
    return DESIGN_DUE_KEYS;
  },
  get design_approval() {
    return DESIGN_APPROVAL_KEYS;
  },
  get design_verdicts() {
    return DESIGN_VERDICTS_KEYS;
  },
  get prototype_preparation_approval() {
    return PREPARATION_KEYS;
  },
  get deployment_target_approval() {
    return DEPLOYMENT_TARGET_KEYS;
  },
  blocker: ['subject_status', 'quarantined', 'cause', 'evidence', 'continuation'],
  stop_confirm: CONTROL_KEYS,
  abandon_confirm: CONTROL_KEYS,
  out_of_band_change: ['subject_kind', 'expected', 'found'],
  rollout_partial: ['operation_status', 'attempt', 'deployment_generation', 'environment_generation', 'lease_generation', 'config_identity', 'adapter_qualification', 'reconciled', 'resources', 'observations'],
  policy_widening: ['base_revision', 'base_blob', 'proposed_policy', 'widens'],
  finding_disposition: [
    'finding_status',
    'disposition',
    'proposed_disposition',
    'effective_severity',
    'sensitive_area',
    'evidence',
    'scope',
    'defer_target',
    'linked_issue',
    'applicable',
    'candidate_revision',
    'acceptance_content_hash',
    'policy_revision',
  ],
  severity_lower: ['finding_status', 'effective_severity', 'to', 'sensitive_area', 'evidence', 'scope', 'applicable', 'candidate_revision', 'acceptance_content_hash', 'policy_revision'],
  finding_applicability_exclusion: [
    'assessment_status',
    'evidence',
    'reason',
    'proposed_by_run',
    'assessed_by_run',
    'finding',
    'candidate',
    'ancestry',
    'acceptance_content_hash',
    'effective_severity',
    'finding_status',
    'finding_evidence',
    'scope',
    'disposition',
    'sensitive_area',
    'blocks_gate',
    'protected_version',
    'policy_revision',
  ],
  check_correction_tightening: CORRECTION_KEYS,
  check_correction_loosening: CORRECTION_KEYS,
  check_correction_unclassifiable: CORRECTION_KEYS,
  // D2 A.7.
  qualification_approval: [
    'attempt_status',
    'binary_sha256',
    'help_sha256',
    'template',
    'template_version',
    'model',
    'auth_mode',
    'host_qualification',
    'host_eligibility',
    'fixture_project',
    'candidate_egress',
    'canary_deadlines',
    'spend',
  ],
  trust_activation: [
    'entry_status',
    'binary_sha256',
    'help_sha256',
    'template',
    'template_version',
    'capabilities',
    'profile_fingerprint',
    'host_id',
    'host_eligibility',
    'evidence',
    'evidence_fingerprint',
  ],
};

// ---- raising, answering, revalidating ---------------------------------------------------

// DECISIONS item 57 (D2, D3): why the approved brief's policy did not act
// (`policy_not_covered`, `policy_fix_refused`) is carried onto a later
// generation of the same question raised with no evidence of its own, so
// the owner always reads the reason. Only those keys; undefined otherwise.
const POLICY_EVIDENCE_KEYS = ['policy_not_covered', 'policy_fix_refused'];
function carriedPolicyEvidence(db: Db, args: { project: string | null; kind: string; subjectType: string; subjectId: string; scope?: string }): Record<string, unknown> | undefined {
  const prior = db
    .prepare(`SELECT "evidence" FROM "decisions" WHERE "kind" = ? AND "subject_type" = ? AND "subject_id" = ? AND "scope" = ? ORDER BY "semantic_generation" DESC LIMIT 1`)
    .get(args.kind, args.subjectType, args.subjectId, args.scope ?? 'subject') as { evidence: string } | undefined;
  const e = parseJson<Record<string, unknown>>(prior?.evidence ?? null);
  if (!e || Array.isArray(e)) return undefined;
  const kept = Object.fromEntries(Object.entries(e).filter(([k]) => POLICY_EVIDENCE_KEYS.includes(k)));
  return Object.keys(kept).length > 0 ? kept : undefined;
}

// Raise the question of `kind` about a subject as it stands now, or return
// the open one with the same preview; null if the question does not stand.
export function raiseQuestion(
  tx: Tx,
  args: { project: string | null; kind: DecisionKind; subjectType: string; subjectId: string; scope?: string; options?: string; question?: string; evidence?: DecisionSpec['evidence']; raised?: Record<string, unknown> },
): DecisionRow | null {
  const seed: Subject = { project: args.project, kind: args.kind, subject_type: args.subjectType, subject_id: args.subjectId, scope: args.scope ?? 'subject', options: args.options ?? '[]' };
  const p = KINDS[args.kind].preview(tx, seed);
  if (p === null) return null;
  const missing = MANIFEST_KEYS[args.kind].filter((key) => !(key in p.manifest));
  if (missing.length > 0) throw new Error(`the ${args.kind} manifest lacks ${missing.join(', ')}`);
  const row = raiseDecision(tx, {
    project: args.project,
    kind: args.kind,
    subjectType: args.subjectType,
    subjectId: args.subjectId,
    scope: args.scope,
    question: args.question ?? p.question,
    options: p.options,
    manifest: p.manifest,
    blockedWorkItems: p.blockedWorkItems,
    blockedOperation: p.blockedOperation,
    evidence: args.evidence ?? p.evidence ?? carriedPolicyEvidence(tx.db, args),
    // The caller's facts beside the preview's (decision.raised's payload).
    raised: args.raised === undefined ? p.raised : { ...(p.raised ?? {}), ...args.raised },
  });
  // A design batch's members keep their batch_key in every generation (D7 §7.4).
  const batch = designBatchKeyOf(tx.db, args.kind, args.subjectId);
  if (batch !== null && row.batch_key !== batch) {
    tx.db.prepare('UPDATE "decisions" SET "batch_key" = ? WHERE "id" = ?').run(batch, row.id);
    row.batch_key = batch;
  }
  if (args.kind === 'blocker' && args.subjectType === 'work_item') {
    // The item's blocker names the decision that holds it.
    const item = getWorkItem(tx, args.subjectId)!;
    const blocker = parseJson<Record<string, unknown>>(item.blocker);
    if (blocker && blocker.decision !== row.id) tx.db.prepare('UPDATE "work_items" SET "blocker" = ? WHERE "id" = ?').run(JSON.stringify({ ...blocker, decision: row.id }), item.id);
  }
  return row;
}

// A refused deployment completion whose every reason was
// ACCEPTANCE_SCOPE_INCOMPLETE on spec_changed obligations (a check with an
// obligation, or `obligation:<key>`) is evaluated again once those
// obligations resolve: a new verification round, as POST …/verify makes,
// and its blocker question invalidated (the driver's ruling 2 on M401's T1
// runs, slice 37; as the *_PENDING retry of a policy request). Any other
// reason keeps the owner's blocker. Returns the operations re-verified.
export function reverifyResolvedCompletions(tx: Tx, args: { project: string }): string[] {
  const items = tx.db.prepare(`SELECT "id" FROM "work_items" WHERE "project" = ? AND "kind" = 'deploy' AND "status" = 'awaiting_decision' ORDER BY "seq"`).all(args.project) as { id: string }[];
  const done: string[] = [];
  for (const { id } of items) {
    const item = getWorkItem(tx, id)!;
    const refused = refusedCompletionFacts(tx.db, item);
    if (refused === null || !refused.reverify || refused.cause !== 'deploy_completion_refused:ACCEPTANCE_SCOPE_INCOMPLETE') continue;
    const evaluation = parseJson<{ evaluation?: string }>(item.blocker)?.evaluation;
    if (typeof evaluation !== 'string') continue;
    const row = tx.db.prepare('SELECT "reasons" FROM "gate_evaluations" WHERE "id" = ?').get(evaluation) as { reasons: string } | undefined;
    const reasons = parseJson<{ code: string; subjects?: string[] }[]>(row?.reasons ?? null) ?? [];
    if (reasons.length === 0 || reasons.some((r) => r.code !== 'ACCEPTANCE_SCOPE_INCOMPLETE')) continue;
    const subjects = reasons.flatMap((r) => r.subjects ?? []);
    if (subjects.length === 0) continue;
    const keys: string[] = [];
    let all = true;
    for (const s of subjects) {
      const key = s.startsWith('obligation:') ? s.slice('obligation:'.length) : (tx.db.prepare('SELECT "key" FROM "checks" WHERE "id" = ?').get(s) as { key: string } | undefined)?.key;
      const owed = key !== undefined && tx.db.prepare(`SELECT 1 FROM "check_obligations" WHERE "project" = ? AND "key" = ? AND "reason" = 'spec_changed' LIMIT 1`).get(args.project, key) !== undefined;
      if (!owed) {
        all = false;
        break;
      }
      keys.push(key!);
    }
    if (!all) continue;
    const open = tx.db
      .prepare(`SELECT 1 FROM "check_obligations" WHERE "project" = ? AND "reason" = 'spec_changed' AND "resolved_at" IS NULL AND "key" IN (SELECT value FROM json_each(?)) LIMIT 1`)
      .get(args.project, JSON.stringify(keys));
    if (open !== undefined) continue;
    requestVerification(tx, { project: item.project, operation: refused.operation, incarnation: engineSettings().incarnation! }, (db, project, candidate, version) =>
      requiredSet(db, { project, candidate, kind: 'alpha_complete', stage: null, version }).required,
    );
    dropBlockQuestion(tx, item.id);
    done.push(refused.operation);
  }
  return done;
}

// The open blocker question about a work item, when the item left
// awaiting_decision by another route than its answer (awaiting.ts).
export function dropBlockQuestion(tx: Tx, item: string): void {
  const rows = tx.db.prepare(`SELECT * FROM "decisions" WHERE "kind" = 'blocker' AND "subject_type" = 'work_item' AND "subject_id" = ? AND "status" = 'open'`).all(item) as DecisionRow[];
  for (const d of rows) invalidateDecision(tx, d, 'the question no longer stands');
}

const previewOf = (d: DecisionRow, p: Preview): string => currentPreview(d, p.manifest, p.options);

// POST /v1/projects/:p/decisions/:d/answer (D1 §10.5; SEAM.md §76).
export function answerQueued(
  tx: Tx,
  args: { project: string | null; decision: string; option: unknown; preview_hash: unknown; note: unknown; reason?: unknown; review?: unknown; assets_held?: unknown; until?: unknown; edits?: unknown; strikes?: unknown; severity?: unknown; facts?: Facts | undefined },
): CommandResult {
  const d = getDecision(tx, args.decision);
  if (!d || d.project !== args.project) throw notFound('decision', args.decision);
  if ((d.status === 'open' || d.status === 'invalidated') && typeof args.option === 'string') {
    const refused = KINDS[d.kind as DecisionKind]?.guard?.(tx, d, args.option) ?? null;
    if (refused !== null) return refused;
  }
  if (d.status === 'invalidated') {
    throw new Refusal(409, 'decision_invalidated', `Decision ${d.id} was invalidated: what it was bound to changed, or its subject was settled another way.`, 'Read the current decision about its subject, if there is one.', {
      decision: d.id,
      status: d.status,
    });
  }
  if (d.status !== 'open') throw new Refusal(409, 'decision_consumed', `Decision ${d.id} is ${d.status}, not open.`, 'Read the decision again; it cannot be answered twice.', { decision: d.id, status: d.status });
  const spec = KINDS[d.kind as DecisionKind];
  const offered = JSON.parse(d.options) as { key: string; blockers?: string[] }[];
  if (typeof args.option !== 'string' || !offered.some((o) => o.key === args.option)) {
    throw new Refusal(400, 'invalid_value', `"option" must be one of ${offered.map((o) => o.key).join(', ')}.`, 'Answer with an option the decision offers.', { field: 'option' });
  }
  // `until` belongs to design_due's `later` alone (D7 §11; the slice-44
  // review): sent with any other answer it is refused, nothing consumed.
  if (args.until !== undefined && !(d.kind === 'design_due' && args.option === 'later')) {
    throw new Refusal(422, 'invalid_value', '"until" is the time of design_due\'s later answer, and of no other.', 'Leave "until" out of this answer; nothing was changed.', { field: 'until' });
  }
  // `edits`, `strikes` and `severity` belong to design_verdicts' confirm
  // alone (D7 §10.3; SEAM.md §525): sent with any other answer they are
  // refused, nothing consumed.
  for (const field of ['edits', 'strikes', 'severity'] as const) {
    if (args[field] !== undefined && !(d.kind === 'design_verdicts' && args.option === 'confirm')) {
      throw new Refusal(422, 'invalid_value', `"${field}" belongs to design_verdicts' confirm answer, and to no other.`, `Leave "${field}" out of this answer; nothing was changed.`, { field });
    }
  }
  const facts = args.facts ?? {};
  const now = spec.preview(tx, d, facts);
  if (typeof args.preview_hash !== 'string' || args.preview_hash !== d.preview_hash || now === null || previewOf(d, now) !== d.preview_hash) throw stale(d);
  const option = now.options.find((o) => o.key === args.option)!;
  if ((option.blockers ?? []).length > 0) {
    throw new Refusal(409, 'illegal_transition', `Option ${option.key} of decision ${d.id} cannot be chosen now: ${option.blockers!.join(', ')}.`, 'Resolve what the option lists, then answer the next preview.', {
      decision: d.id,
      blockers: option.blockers,
    });
  }
  return spec.answer(tx, d, args.option, typeof args.note === 'string' ? args.note : null, facts, { reason: args.reason, review: args.review, ...(args.assets_held !== undefined ? { assets_held: args.assets_held } : {}), ...(args.until !== undefined ? { until: args.until } : {}),
    ...(args.edits !== undefined ? { edits: args.edits } : {}),
    ...(args.strikes !== undefined ? { strikes: args.strikes } : {}),
    ...(args.severity !== undefined ? { severity: args.severity } : {}),
  });
}

// POST /v1/projects/:p/decisions/answer-batch (D1 §10.3; SEAM.md §81): one
// combined plan, consumed in one transaction or not at all. Two answers that
// both change the project's policy against one base conflict.
// The fields one answer of a batch may carry: a single answer's (B3).
const BATCH_ANSWER_FIELDS = ['decision', 'option', 'preview_hash', 'note', 'reason', 'review', 'assets_held', 'until', 'edits', 'strikes', 'severity'];

export function answerBatch(tx: Tx, args: { project: string; answers: unknown; facts?: Record<string, Facts> }): CommandResult {
  if (!Array.isArray(args.answers) || args.answers.length === 0) {
    throw new Refusal(400, 'invalid_value', '"answers" must be a non-empty array.', 'Send {"answers": [{"decision", "option", "preview_hash"}]}.', { field: 'answers' });
  }
  const answers = args.answers as ({ decision?: unknown; option?: unknown; preview_hash?: unknown } & AnswerExtra & { note?: unknown })[];
  const rows: DecisionRow[] = [];
  for (const [i, a] of answers.entries()) {
    if (typeof a !== 'object' || a === null || typeof a.decision !== 'string') throw new Refusal(400, 'invalid_value', 'Each answer names a decision.', 'Send {"decision", "option", "preview_hash"}.', { field: 'answers' });
    // Each answer carries what a single answer may, and nothing else (the
    // slice-45 review's B3): an unknown field is refused, named.
    for (const k of Object.keys(a)) {
      if (!BATCH_ANSWER_FIELDS.includes(k)) {
        throw new Refusal(400, 'unknown_field', `"${k}" is not a field of an answer.`, `Send only ${BATCH_ANSWER_FIELDS.join(', ')} in each answer; nothing was consumed.`, { field: `answers[${i}].${k}` });
      }
    }
    const d = getDecision(tx, a.decision);
    if (!d || d.project !== args.project) throw notFound('decision', a.decision);
    rows.push(d);
  }
  const widenings = rows.filter((d) => d.kind === 'policy_widening');
  if (widenings.length > 1 && answers.filter((a, i) => rows[i]!.kind === 'policy_widening' && a.option === 'approve').length > 1) {
    throw new Refusal(409, 'batch_conflict', 'Two answers of the batch would each change the project policy from the same base.', 'Answer them one at a time; nothing was consumed.', {
      decisions: widenings.map((d) => d.id),
    });
  }
  // Every answer's guard first (the review's N2): a guard's refusal is
  // committed with what it records (a bundle marked stale) and refuses the
  // whole batch, nothing of it consumed.
  for (const [i, a] of answers.entries()) {
    const d = rows[i]!;
    if ((d.status !== 'open' && d.status !== 'invalidated') || typeof a.option !== 'string') continue;
    const refused = KINDS[d.kind as DecisionKind]?.guard?.(tx, d, a.option) ?? null;
    if (refused !== null) return refused;
  }
  const effects: Effect[] = [];
  const results: unknown[] = [];
  for (const [i, a] of answers.entries()) {
    const r = answerQueued(tx, {
      project: args.project,
      decision: rows[i]!.id,
      option: a.option,
      preview_hash: a.preview_hash,
      note: a.note ?? null,
      ...(a.reason !== undefined ? { reason: a.reason } : {}),
      ...(a.review !== undefined ? { review: a.review } : {}),
      ...(a.assets_held !== undefined ? { assets_held: a.assets_held } : {}),
      ...(a.until !== undefined ? { until: a.until } : {}),
      ...(a.edits !== undefined ? { edits: a.edits } : {}),
      ...(a.strikes !== undefined ? { strikes: a.strikes } : {}),
      ...(a.severity !== undefined ? { severity: a.severity } : {}),
      facts: args.facts?.[rows[i]!.id],
    });
    // A batch is consumed whole or not at all: a guard's refusal of one
    // answer refuses the batch (D1 §10.3).
    if (r.status >= 400) {
      const b = r.body as { code: string; reason: string; what_to_do: string; subject: unknown };
      throw new Refusal(r.status, b.code, b.reason, b.what_to_do, b.subject);
    }
    effects.push(...(r.effects ?? []));
    results.push(r.body);
  }
  return { status: 200, body: { answers: results }, effects };
}

// Immediately before an effect (D1 §10.5): the intent's preconditions are
// read again, from the store and from what the main thread read afresh. If
// one differs, the intent is invalidated, the consumption's local transition
// is withdrawn, and the next generation is raised with no approval. Returns
// whether the effect may go on.
export function revalidateIntent(tx: Tx, intentId: string, facts: Facts): boolean {
  const intent = tx.db.prepare('SELECT * FROM "effect_intents" WHERE "id" = ?').get(intentId) as
    | { id: string; project: string; decision: string; status: string; preconditions: string; kind: string }
    | undefined;
  if (!intent || intent.status !== 'pending') return false;
  const d = getDecision(tx, intent.decision)!;
  const spec = KINDS[d.kind as DecisionKind];
  const now = spec.manifest(tx, d, facts);
  const before = JSON.parse(intent.preconditions) as Record<string, unknown>;
  if (canonical(now) === canonical(before)) return true;
  // Which preconditions changed, named on the invalidation.
  const changed = [...new Set([...Object.keys(now), ...Object.keys(before)])].filter((k) => canonical(now[k] ?? null) !== canonical(before[k] ?? null)).sort();
  invalidateIntent(tx, intent.id, changed);
  return false;
}

// An intent whose precondition no longer holds (D1 §10.5): invalidated with
// EFFECT_PRECONDITION_CHANGED, the consumption's local transition withdrawn,
// and the next generation raised with no approval. An intent already done or
// invalidated is left as it is.
export function invalidateIntent(tx: Tx, intentId: string, changed?: string[]): void {
  const intent = tx.db.prepare('SELECT * FROM "effect_intents" WHERE "id" = ?').get(intentId) as { id: string; project: string; decision: string; status: string; kind: string } | undefined;
  if (!intent || intent.status === 'done' || intent.status === 'invalidated') return;
  const d = getDecision(tx, intent.decision)!;
  const spec = KINDS[d.kind as DecisionKind];
  tx.db.prepare(`UPDATE "effect_intents" SET "status" = 'invalidated', "invalidated_reason" = 'EFFECT_PRECONDITION_CHANGED' WHERE "id" = ?`).run(intent.id);
  tx.emit('intent.invalidated', { project: intent.project, decision: d.id, intent: intent.id }, { reason: 'EFFECT_PRECONDITION_CHANGED', kind: intent.kind, ...(changed ? { changed } : {}) });
  if (spec.withdraw?.(tx, d)) raiseQuestion(tx, { project: d.project, kind: d.kind as DecisionKind, subjectType: d.subject_type, subjectId: d.subject_id, scope: d.scope, options: d.options });
}

// A journaled operation that carried an effect failed without its effect
// (D1 §§7.5, 10.5; SEAM.md §104): its compare-and-swap found the branch moved
// off the commit it was intended from, or it was refused before any effect.
// What the effect was for does not happen, and nothing is left half-done: the
// intended version of a protected application is withdrawn (it was never
// authorized or effective), the intent is invalidated as above, and the
// person decides again against what is there now. An application a
// Reviewer approved has no intent: its approval is withdrawn and the
// proposal's question is asked again.
export function effectFailed(tx: Tx, op: { id: string; inputs: Record<string, unknown> }): void {
  const inputs = op.inputs as { purpose?: string; intent?: string | null; proposal?: string; version?: string };
  const intentId =
    inputs.intent ??
    (tx.db.prepare(`SELECT "id" FROM "effect_intents" WHERE "operation" = ? AND "status" IN ('pending', 'executing')`).get(op.id) as { id: string } | undefined)?.id ??
    null;
  if (inputs.purpose === 'protected' && inputs.proposal && inputs.version) {
    const v = tx.db.prepare('SELECT "authorized", "effective_from" FROM "protected_versions" WHERE "id" = ? AND "proposal" = ?').get(inputs.version, inputs.proposal) as
      | { authorized: number; effective_from: string | null }
      | undefined;
    // Never authorized and never in effect: the intended row is removed, so
    // that the proposal can be approved and applied again (one version per
    // proposal).
    // Its checks rows, written from the frozen discovery when the
    // application began (D3 §1.4), go with it: a version never in effect
    // registered nothing, so nothing refers to them.
    if (v && v.authorized === 0 && v.effective_from === null) {
      tx.db.prepare('DELETE FROM "checks" WHERE "protected_version" = ?').run(inputs.version);
      tx.db.prepare('DELETE FROM "protected_versions" WHERE "id" = ?').run(inputs.version);
    }
    if (intentId === null) {
      const p = getProposal(tx, inputs.proposal);
      if (p && p.status === 'approved') {
        withdrawApproval(tx, p.id);
        const kind = CORRECTION_KIND[p.classified_change_kind ?? ''] as DecisionKind | undefined;
        if (kind) raiseQuestion(tx, { project: p.project, kind, subjectType: 'protected_proposal', subjectId: p.id });
      }
    }
  }
  if (intentId !== null) invalidateIntent(tx, intentId);
}

// The tick's decision step (D1 §§4.6, 8.1 step 6, 10.4): every open decision
// of the project is computed again; one whose dependency changed is
// invalidated and, if its question stands, raised in its next generation;
// one whose question no longer stands is invalidated. Then aging: an open
// decision past its target is escalated, once per generation, with one
// notification intent.
// `project` null: the engine-scoped decisions (SEAM.md §117), which no project
// escalates or notifies about.
export function reviewDecisions(tx: Tx, args: { project: string | null; channel: string }): { escalated: number } {
  refreshDecisions(tx, args.project);
  let escalated = 0;
  if (args.project === null) return { escalated };
  return { escalated: escalateDecisions(tx, { project: args.project, channel: args.channel }) };
}

// The review's first half: every open decision of the project computed
// again, invalidated or raised in its next generation when what it rests on
// changed. Also run in a transaction that moves what decisions rest on,
// so a question is asked again against it at once (an adopted move of the
// integration branch: the driver's ruling on M53 case 8, slice 37).
export function refreshDecisions(tx: Tx, project: string | null): void {
  const open = tx.db.prepare(`SELECT * FROM "decisions" WHERE "project" IS ? AND "status" = 'open' ORDER BY "seq"`).all(project) as DecisionRow[];
  for (const d of open) {
    const spec = KINDS[d.kind as DecisionKind];
    if (!spec || d.kind === 'out_of_band_change') continue;
    const p = spec.preview(tx, d);
    if (p === null) {
      invalidateDecision(tx, d, 'the question no longer stands');
      continue;
    }
    if (previewOf(d, p) === d.preview_hash) continue;
    if (!spec.reraise) {
      invalidateDecision(tx, d, 'what it was bound to changed');
      continue;
    }
    raiseQuestion(tx, { project: d.project, kind: d.kind as DecisionKind, subjectType: d.subject_type, subjectId: d.subject_id, scope: d.scope, options: d.options });
  }
}

function escalateDecisions(tx: Tx, args: { project: string; channel: string }): number {
  let escalated = 0;
  const now = Date.parse(tx.at);
  const aging = tx.db
    .prepare(`SELECT * FROM "decisions" WHERE "project" = ? AND "status" = 'open' AND "escalated_at" IS NULL AND "target_seconds" IS NOT NULL ORDER BY "seq"`)
    .all(args.project) as (DecisionRow & { raised_at: string; target_seconds: number })[];
  for (const d of aging) {
    if (Date.parse(d.raised_at) + d.target_seconds * 1000 > now) continue;
    tx.db.prepare('UPDATE "decisions" SET "escalated_at" = ? WHERE "id" = ?').run(tx.at, d.id);
    const id = tx.newId('ntf_');
    tx.db
      .prepare(`INSERT INTO "notification_intents" ("id", "created_at", "project", "source", "channel", "key", "status", "attempts") VALUES (?, ?, ?, ?, ?, ?, 'queued', 0)`)
      .run(id, tx.at, d.project, JSON.stringify({ decision: d.id }), args.channel, `${d.id}:${d.semantic_generation}`);
    tx.emit('decision.escalated', { project: d.project, decision: d.id }, { kind: d.kind, target_seconds: d.target_seconds, notification: id });
    tx.emit('notification.queued', { project: d.project, notification: id, decision: d.id }, { channel: args.channel });
    escalated++;
  }
  return escalated;
}

// The open decision of a kind about a subject, if any.
export function openQuestion(tx: Tx, project: string, kind: DecisionKind, subjectType: string, subjectId: string): DecisionRow | undefined {
  return openDecision(tx, project, kind, subjectType, subjectId);
}

export { CORRECTION_KIND };

// What the main thread reads afresh before an answer (SEAM.md §79): for an
// out-of-band observation, where its subject is.
export function decisionSubjectRead(db: Db, args: { project: string; decision: string }) {
  const d = db.prepare('SELECT "id", "project", "kind", "subject_type", "subject_id", "status" FROM "decisions" WHERE "id" = ?').get(args.decision) as
    | { id: string; project: string; kind: string; subject_type: string; subject_id: string; status: string }
    | undefined;
  if (!d || d.project !== args.project) return null;
  // A Stop or a Discard of a prototype iteration: its runs under way, for
  // the running engine's facts about each.
  if ((d.kind === 'stop_confirm' || d.kind === 'abandon_confirm') && d.subject_type === 'iteration') return { kind: d.kind, oob: null, run: null, runs: runsUnderWay(db, d.subject_id).map((r) => r.run) };
  if (d.kind === 'stop_confirm' || d.kind === 'abandon_confirm') return { kind: d.kind, oob: null, run: d.subject_type === 'run' ? d.subject_id : null };
  if (d.kind !== 'out_of_band_change') return { kind: d.kind, oob: null };
  const row = oobRow(db, d.subject_id);
  if (!row) return { kind: d.kind, oob: null };
  const repo = (db.prepare('SELECT "dev_repo_path" FROM "projects" WHERE "id" = ?').get(row.project) as { dev_repo_path: string }).dev_repo_path;
  const ref = row.ref ? (db.prepare('SELECT "ref" FROM "ref_registry" WHERE "id" = ?').get(row.ref) as { ref: string }).ref : null;
  const checkout = row.checkout ? (db.prepare('SELECT "path" FROM "managed_checkouts" WHERE "id" = ?').get(row.checkout) as { path: string }).path : null;
  return { kind: d.kind, oob: { subject_kind: row.subject_kind, repo, ref, checkout } };
}

// The removal of a session's retained workspace through the journal: the
// same operation the run-end protocol's discard intends (runs/end.ts), whose
// finalizer marks the workspace discarded and releases its checkout. No new
// removal site: the journal's worktree_remove effect removes it.
export function intendWorkspaceRemoval(tx: Tx, project: string, workspace: string | null): boolean {
  if (workspace === null) return false;
  const ws = tx.db.prepare('SELECT "id", "run", "path", "disposition" FROM "workspaces" WHERE "id" = ?').get(workspace) as { id: string; run: string; path: string; disposition: string } | undefined;
  if (!ws || ws.disposition !== 'retained') return false;
  const repo = projectRepoRow(tx, project).dev_repo_path;
  const made = intendOperation(tx, {
    project,
    kind: 'worktree_remove',
    payload: { repo, run: ws.run, path: ws.path, workspace: ws.id },
    target: { repo, path: ws.path },
    subject: { run: ws.run, action: 'worktree_remove' },
    finalizer: { purpose: 'discard', run: ws.run, workspace: ws.id },
    deadlineSeconds: engineSettings().git_deadline,
  });
  return 'operation' in made;
}
