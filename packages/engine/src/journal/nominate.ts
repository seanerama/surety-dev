// Nomination (D1 §§3.3, 7.7; E11; E18; SEAM.md §42). The integration
// finalizer records a nomination as due where the tier's cadence or the
// Builder's request says so; this journals it, once: the immutable ref
// refs/surety/cand/<seq>, written by a ref update whose finalizer writes the
// candidate. It runs after an integration and at every tick, so a nomination
// that a crash interrupted before it was journaled is made after the restart.

import { ensureAncestry, ensureNominationAncestry, ensureNominationPresence, ensurePresence } from '../gates/prepare.js';
import { type Runtime, log } from '../runtime.js';
import { evidenceNeeds, treeAt } from '../deploy/compatibility-eval.js';
import type { IntentResult } from '../store/transitions/journal.js';
import type { Journal } from './driver.js';

export async function nominate(rt: Runtime, journal: Journal, project: string): Promise<void> {
  // The project's journal queue is taken as before, so the step is ordered
  // after the integration in flight; its durable integration lease only
  // when a nomination is due (each tick runs this: a lease row per tick
  // with nothing to write would be a write of nothing, M303 (a)).
  await journal.withProject(
    project,
    async () => {
      await ensureNominationAncestry(rt, project).catch((err) => log('ancestry', err, { project }));
      await ensureNominationPresence(rt, project).catch((err) => log('module presence', err, { project }));
      if (!(await rt.read<boolean>('nomination.due_project', { project }))) return;
      await journal.withProject(project, async () => {
        // The revision's tree, read before the intent and frozen with it:
        // the finalizer evaluates the deployment compatibility from it in
        // the nomination's own transaction (the static-preview shapes, §5).
        const due = await rt.read<{ revision: string; repo: string } | null>('nomination.due_revision', { project });
        // With the facts the owner's service configurations need beside a
        // tree whose kind is unknown (row M652).
        const needs = due === null ? undefined : await evidenceNeeds(rt, project).catch(() => undefined);
        const tree = due === null ? null : await treeAt(rt, due.repo, due.revision, needs).catch(() => null);
        const intent = await journal.intend('nomination.intend', { project, deadlineSeconds: rt.setting('git_deadline'), tree }, 'ref_update');
        if (!('operation' in (intent as IntentResult))) return;
        const settled = await journal.drive((intent as { operation: string }).operation);
        if (settled.end !== 'finalized') log('nomination', new Error(`the nomination of project ${project} is ${settled.end}`), { operation: settled.op.id });
      });
    },
    'journal',
    { lease: false },
  );
  // What the new candidate's scopes need from git, recorded now.
  await ensureAncestry(rt, project).catch((err) => log('ancestry', err, { project }));
  await ensurePresence(rt, project).catch((err) => log('module presence', err, { project }));
}
