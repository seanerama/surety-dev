// Deployment compatibility on the main thread (deploy/compatibility.ts):
// the candidate's tree read from the object store, since git never runs on
// the store worker. The evaluations themselves are recorded in the
// transactions that trigger them; this reads what they and the reads need:
// the current candidate's tree for a configuration's preparation
// (deploy/commands.ts) and for a read that computes its answer
// (api/server.ts), and the revision a nomination is about to make
// (journal/nominate.ts). Beside a tree whose kind is unknown, the facts the
// owner's service configurations need to stand as evidence (row M652):
// each start entry's presence in the tree and each pinned runtime's served
// identity on this host (deploy/host-runtimes.ts).

import { hostRuntimes, runtimeLanguageOf, servedRuntimes } from './host-runtimes.js';
import { type EntryFact, type RuntimeFact, type ServiceEvidenceNeeds, type TreeAnswer, readTreeEntry, readTreeKind } from './output-kind.js';

interface Target {
  repo: string | null;
  candidate: { id: string; revision: string } | null;
  tree_known: boolean;
  recorded: boolean;
  current: boolean;
  needs?: ServiceEvidenceNeeds;
}

export interface Reader {
  read<T = unknown>(name: string, args?: unknown): Promise<T>;
  setting?(name: string): unknown;
}

const deadlineOf = (rt: Reader): number => {
  const v = typeof rt.setting === 'function' ? rt.setting('git_deadline') : undefined;
  return typeof v === 'number' && v > 0 ? v : 30;
};

const NONE: ServiceEvidenceNeeds = { entries: [], runtimes: [] };
const merged = (a: ServiceEvidenceNeeds | undefined, b: ServiceEvidenceNeeds | undefined): ServiceEvidenceNeeds => ({
  entries: [...new Set([...(a?.entries ?? []), ...(b?.entries ?? [])])].sort(),
  runtimes: [...new Set([...(a?.runtimes ?? []), ...(b?.runtimes ?? [])])].sort(),
});

// Each pinned runtime path's served runtime (by real path), or null when
// this host serves none at it; {} when the served runtimes cannot be read.
async function runtimeFacts(paths: string[]): Promise<Record<string, RuntimeFact | null>> {
  if (paths.length === 0) return {};
  let served: Awaited<ReturnType<typeof servedRuntimes>>;
  try {
    served = await servedRuntimes();
  } catch {
    return {};
  }
  const out: Record<string, RuntimeFact | null> = {};
  const found = hostRuntimes();
  for (const p of paths) {
    const host = runtimeLanguageOf(p, found);
    const r = host === null ? undefined : served.find((s) => s.path === host.path);
    out[p] = r === undefined ? null : { id: r.id, language: r.language, path: r.path, sha256: r.sha256, version: r.version };
  }
  return out;
}

// A revision's tree, or why it was not read; with `needs`, and its kind
// unknown, the service evidence facts beside it.
export async function treeAt(rt: Reader, repo: string | null, revision: string, needs: ServiceEvidenceNeeds = NONE): Promise<TreeAnswer> {
  if (repo === null) return { revision, unread: 'the project records no repository' };
  const tree = await readTreeKind(repo, revision, deadlineOf(rt));
  if ('unread' in tree || tree.kind !== 'unknown' || (needs.entries.length === 0 && needs.runtimes.length === 0)) return tree;
  const entries: Record<string, EntryFact> = {};
  for (const path of needs.entries) entries[path] = await readTreeEntry(repo, revision, path, deadlineOf(rt));
  return { ...tree, entries, runtimes: await runtimeFacts(needs.runtimes) };
}

// The current candidate's tree, when no evaluation has recorded it yet (or,
// with service evidence to read, always: `extra` the needs of a
// configuration not yet written); null with no candidate or with its tree
// already recorded and nothing to read beside it.
export async function candidateTree(rt: Reader, project: string, extra?: ServiceEvidenceNeeds): Promise<TreeAnswer | null> {
  const t = await rt.read<Target>('deploy.compatibility_target', { project });
  const needs = merged(t.needs, extra);
  if (t.candidate === null || (t.tree_known && needs.entries.length === 0 && needs.runtimes.length === 0)) return null;
  return treeAt(rt, t.repo, t.candidate.revision, needs);
}

// The needs a project's configurations have now (for a nomination's tree).
export async function evidenceNeeds(rt: Reader, project: string): Promise<ServiceEvidenceNeeds> {
  const t = await rt.read<Target>('deploy.compatibility_target', { project });
  return t.needs ?? NONE;
}

// For a read (GET /v1/projects, /v1/projects/:p, an environment's): the
// trees a read must compute with because no current evaluation records
// them. A read writes nothing (D1 §12; M70): the answer is computed for it
// on the store worker from these.
export async function treesForRead(rt: Reader, project: string | null): Promise<TreeAnswer[]> {
  const targets =
    project === null
      ? await rt.read<{ project: string; repo: string | null; candidate: { id: string; revision: string }; needs?: ServiceEvidenceNeeds }[]>('deploy.compatibility_targets', {})
      : await rt.read<Target>('deploy.compatibility_target', { project }).then((t) => (t.candidate !== null && !t.current ? [{ project, repo: t.repo, candidate: t.candidate, needs: t.needs }] : []));
  const out: TreeAnswer[] = [];
  for (const t of targets) out.push(await treeAt(rt, t.repo, t.candidate.revision, t.needs ?? NONE));
  return out;
}
