// The disposable-cluster rows' three host prerequisites (M624, M663; Sean's
// ruling of 2026-12-08: reproducible on a clean gate host; SEAM.md §597):
// the owner's bootstrap procedure, the scoped-credential manifest and the
// pinned kubectl. The two documents travel with the harness
// (k8s-prerequisites/, copies of the owner's; README.md there); kubectl is
// never in the repository and never downloaded.
//
// Each resolves in this order, the environment variable first:
//   bootstrap  SURETY_K8S_BOOTSTRAP, else k8s-prerequisites/QUALIFICATION-BOOTSTRAP.md
//   manifest   SURETY_K8S_MANIFEST,  else k8s-prerequisites/proposed-scoped-credential.yaml
//   kubectl    SURETY_K8S_KUBECTL,   else the pinned path, else a `kubectl` on
//              PATH whose `version --client` reports exactly the pinned version
// A variable that is set and names nothing is a failure, never a fallback.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const PREREQUISITES_DIR = join(HERE, 'k8s-prerequisites');
export const KUBECTL_VERSION = 'v1.36.6';
export const PINNED_KUBECTL = `/home/smahoney/surety-tools/kubectl/${KUBECTL_VERSION}/kubectl`;

const clientVersion = (path) => {
  const r = spawnSync(path, ['version', '--client', '-o', 'json'], { encoding: 'utf8', timeout: 30_000, env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent' } });
  if (r.status !== 0) return null;
  try {
    return JSON.parse(r.stdout).clientVersion?.gitVersion ?? null;
  } catch {
    return null;
  }
};

function resolveDocument(variable, file, what) {
  const set = process.env[variable];
  if (set !== undefined && set !== '') return { what, path: set, source: variable, found: existsSync(set), looked: [`${variable}=${set}`] };
  const path = join(PREREQUISITES_DIR, file);
  return { what, path, source: 'harness copy', found: existsSync(path), looked: [path] };
}

function resolveKubectl() {
  const what = `the pinned kubectl ${KUBECTL_VERSION}`;
  const set = process.env.SURETY_K8S_KUBECTL;
  if (set !== undefined && set !== '') return { what, path: set, source: 'SURETY_K8S_KUBECTL', found: existsSync(set), looked: [`SURETY_K8S_KUBECTL=${set}`] };
  const looked = [PINNED_KUBECTL];
  if (existsSync(PINNED_KUBECTL)) return { what, path: PINNED_KUBECTL, source: 'pinned path', found: true, looked };
  for (const dir of (process.env.PATH ?? '').split(delimiter).filter(Boolean)) {
    const candidate = join(dir, 'kubectl');
    if (!existsSync(candidate)) continue;
    const version = clientVersion(candidate);
    looked.push(`${candidate} (version --client: ${version ?? 'unreadable'})`);
    if (version === KUBECTL_VERSION) return { what, path: candidate, source: `PATH (${dir})`, found: true, looked };
  }
  return { what, path: null, source: null, found: false, looked };
}

// The three, resolved once (no assertion: a file's module-level constants may read them).
export function resolveK8sPrerequisites() {
  return {
    bootstrap: resolveDocument('SURETY_K8S_BOOTSTRAP', 'QUALIFICATION-BOOTSTRAP.md', "the owner's bootstrap procedure (QUALIFICATION-BOOTSTRAP.md)"),
    manifest: resolveDocument('SURETY_K8S_MANIFEST', 'proposed-scoped-credential.yaml', 'the scoped-credential manifest (proposed-scoped-credential.yaml)'),
    kubectl: resolveKubectl(),
  };
}

// The failure sentence of a missing prerequisite: what was looked for, where, and which variable overrides it.
export function prerequisiteSentence(row, p) {
  const all = 'SURETY_K8S_BOOTSTRAP, SURETY_K8S_MANIFEST and SURETY_K8S_KUBECTL';
  if (p.what.startsWith('the pinned kubectl')) {
    return `${row} needs ${p.what} and found none: it looked at ${p.looked.join('; ')}. Set SURETY_K8S_KUBECTL to a kubectl whose version --client is ${KUBECTL_VERSION} (the workstation keeps it at ${PINNED_KUBECTL}), or put one on PATH; no test downloads it. The three prerequisites are overridden by ${all}.`;
  }
  const variable = p.what.startsWith("the owner's bootstrap") ? 'SURETY_K8S_BOOTSTRAP' : 'SURETY_K8S_MANIFEST';
  return `${row} needs ${p.what} and found none at ${p.looked.join('; ')}. Set ${variable} to the owner's file, or restore the harness copy in ${PREREQUISITES_DIR} (README.md there); the three prerequisites are overridden by ${all}.`;
}

// Asserts all three are found, each failure naming the variables; prints the
// resolved paths once (the run's record of which copies were read).
export function assertK8sPrerequisites(row, prereq, log = (line) => console.log(line)) {
  log(`[${row}] prerequisites: ${['bootstrap', 'manifest', 'kubectl'].map((k) => `${k}=${prereq[k].path ?? '(none)'} (${prereq[k].source ?? 'not found'})`).join('; ')}`);
  for (const k of ['bootstrap', 'manifest', 'kubectl']) assert.ok(prereq[k].found, prerequisiteSentence(row, prereq[k]));
}
