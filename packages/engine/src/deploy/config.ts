// Environment configuration and its keyed identity (D4 §3.2; Q5; RV5; N04).
// The owner writes immutable versions through the API; the engine validates
// the content, refuses what M4 does not support (D4 X2, Q4), and computes
// `config_identity` with each secret reference replaced by {ref, digest},
// the digest HMAC-SHA256 of the held value under a key the engine makes once
// per home. No value and no unkeyed hash of one is stored (D1 §5.5). Main
// thread only: it holds the secrets.

import { createHash, createHmac, randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, writeSync } from 'node:fs';
import { join } from 'node:path';

import { Refusal } from '../refusal.js';
import { heldSecret } from '../records/redact.js';
import { ADAPTERS, type ConfigContent } from '../store/transitions/deploy.js';
import { canonical } from '../store/transitions/common.js';
import { CONFIG_MODES, STATIC_ENTRY_DEFAULT, STATIC_ROOT_DEFAULT, isPlainRelative } from './static-site.js';
import { type HostRuntime, languageMismatch } from './host-runtimes.js';
import { validateKubernetes } from './kubernetes-config.js';

export const SECRET_DIGEST_KEY = 'secret-digest.key';

// The first 12 hex characters of SHA-256 of the home (D4 §9.3; D2 §3.1).
export const homeHash = (home: string): string => createHash('sha256').update(home).digest('hex').slice(0, 12);

let cachedKey: { home: string; key: Buffer } | null = null;

// The HMAC key, `$SURETY_HOME/secret-digest.key`, 0600, made once. A key
// file that is not a regular 0600 file of 32 bytes is refused, never
// replaced: the digests recorded under it would no longer compare.
export function secretDigestKey(home: string): Buffer {
  if (cachedKey && cachedKey.home === home) return cachedKey.key;
  const path = join(home, SECRET_DIGEST_KEY);
  let fd: number;
  try {
    fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    const key = randomBytes(32);
    writeSync(fd, key);
    closeSync(fd);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
  }
  const st = lstatSync(path);
  if (!st.isFile() || (st.mode & 0o777) !== 0o600) throw new Error(`${path} is not a 0600 regular file`);
  fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const f = fstatSync(fd);
    if (f.size !== 32) throw new Error(`${path} does not hold a 32-byte key`);
    const key = Buffer.alloc(32);
    readSync(fd, key, 0, 32, 0);
    cachedKey = { home, key };
    return key;
  } finally {
    closeSync(fd);
  }
}

export const digestOf = (key: Buffer, value: string): string => `hmac-sha256:${createHmac('sha256', key).update(value, 'utf8').digest('hex')}`;

const invalid = (field: string, why: string): Refusal =>
  new Refusal(422, 'config_invalid', `The configuration's ${field} ${why}.`, 'Correct the configuration and write it again; no version was written.', { field });

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const VARIABLE = /^[A-Z_][A-Z0-9_]*$/;
const TARGET = /^[a-z][a-z0-9-]{0,31}$/;
// A deployment reference (SEAM.md §245; N04).
export const DEPLOY_REFERENCE = /^deploy\/[a-z][a-z0-9_]{0,62}$/;
const FIELDS = ['adapter', 'adapter_version', 'targets', 'runtime', 'start', 'port', 'env', 'secrets', 'check_secrets', 'egress', 'artifact', 'identity_method', 'persistent_state', 'mode', 'static', 'serving'];

// Only the deployment namespace (D4 §§3.2, 7.1, 7.4; the driver's ruling on
// review S4): an Alpha environment holds none of the backends' credentials,
// so a backend reference is refused like any other outside it.
const isReference = (v: unknown): v is string => typeof v === 'string' && DEPLOY_REFERENCE.test(v);

// The content of a version, validated (SEAM.md §245): a closed object.
// A reference names the deployment namespace, and the engine must hold it (its digest is part of the identity). The refusals of
// D4 X2 that depend on the host are the request's (M312).
export function validateConfig(body: unknown): ConfigContent {
  if (!isObject(body)) throw invalid('body', 'must be a JSON object');
  // What M4 does not run (D4 §10 X2, Q4; SEAM.md §261): a build step and
  // persistent state are refused by name, before anything else.
  if (body.build !== undefined) throw invalid('build', 'declares a build step, which M4 does not run (Q4): deploy a project that needs none');
  // The kubernetes adapter's content (SHAPES.md §2; deploy/kubernetes-config.ts).
  if (body.adapter === 'kubernetes') return validateKubernetes(body);
  if (body.persistent_state !== undefined && body.persistent_state !== false) throw invalid('persistent_state', 'declares persistent state, which local_service does not keep in M4 (X2)');
  for (const k of Object.keys(body)) if (!FIELDS.includes(k)) throw invalid(k, 'is not a configuration field');
  if (!(ADAPTERS as readonly string[]).includes(body.adapter as string)) throw invalid('adapter', `must be ${ADAPTERS.join(' or ')}`);
  if (typeof body.adapter_version !== 'string' || body.adapter_version === '' || body.adapter_version.length > 64) throw invalid('adapter_version', 'must be a non-empty string of at most 64 characters');
  if (!Array.isArray(body.targets) || body.targets.length !== 1) throw invalid('targets', 'must name exactly one target (local_service, X2)');
  body.targets.forEach((t, i) => {
    if (typeof t !== 'string' || !TARGET.test(t)) throw invalid(`targets.${i}`, 'must be a target name');
  });
  const r = body.runtime;
  if (!isObject(r) || typeof r.path !== 'string' || !r.path.startsWith('/') || typeof r.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(r.sha256) || Object.keys(r).some((k) => k !== 'path' && k !== 'sha256')) {
    throw invalid('runtime', 'must be {"path": <absolute path>, "sha256": <64 lower-case hex>}');
  }
  // The mode (SHAPES.md §2): absent or `service`, today's rules; `static`,
  // no start command (the engine runs its own static server) and a static
  // root and entry, each defaulted, filled in the version's content.
  if (body.mode !== undefined && !(CONFIG_MODES as readonly unknown[]).includes(body.mode)) throw invalid('mode', `must be ${CONFIG_MODES.map((m) => `"${m}"`).join(' or ')}`);
  let staticPart: { root: string; entry: string } | null = null;
  let servingPart: { root: string; entry: string } | null = null;
  if (body.mode === 'static') {
    if (body.start !== undefined) throw invalid('start', 'must be absent in static mode: the engine runs its own static file server');
    // What a static configuration serves is its `static` (M625 (a)).
    if (body.serving !== undefined) throw invalid('serving', 'is a field of a service configuration only (mode absent or "service"): a static configuration serves its "static" root');
    staticPart = rootAndEntry(body.static, 'static');
  } else {
    if (body.static !== undefined) throw invalid('static', 'is a field of a static configuration only (mode "static")');
    if (!Array.isArray(body.start) || body.start.length === 0 || body.start.some((a) => typeof a !== 'string')) throw invalid('start', 'must be a non-empty argument array');
    // The directory the service serves (M625 (a); DECISIONS item 40): what
    // the serving check compares the served bytes against, validated as a
    // static root and entry are, its defaults filled.
    if (body.serving !== undefined) servingPart = rootAndEntry(body.serving, 'serving');
  }
  if (!Number.isInteger(body.port) || (body.port as number) < 1024 || (body.port as number) > 65535) throw invalid('port', 'must be an integer from 1024 to 65535');
  if (body.env !== undefined) {
    if (!isObject(body.env)) throw invalid('env', 'must map variable names to strings');
    for (const [k, v] of Object.entries(body.env)) if (!VARIABLE.test(k) || typeof v !== 'string') throw invalid(`env.${k}`, 'must be a variable name with a string value');
  }
  if (body.secrets !== undefined) {
    if (!isObject(body.secrets)) throw invalid('secrets', 'must map variable names to secret references');
    for (const [k, v] of Object.entries(body.secrets)) {
      if (!VARIABLE.test(k)) throw invalid(`secrets.${k}`, 'is not a variable name');
      if (!isReference(v)) throw invalid(`secrets.${k}`, `names ${JSON.stringify(v)}, which is not a reference of the deployment namespace (deploy/<name>)`);
    }
  }
  if (body.check_secrets !== undefined) {
    if (!Array.isArray(body.check_secrets)) throw invalid('check_secrets', 'must be an array of secret references');
    body.check_secrets.forEach((v, i) => {
      if (!isReference(v)) throw invalid(`check_secrets.${i}`, `names ${JSON.stringify(v)}, which is not a reference of the deployment namespace (deploy/<name>)`);
    });
  }
  if (body.egress !== undefined && (!Array.isArray(body.egress) || body.egress.length > 0)) throw invalid('egress', 'must be empty: local_service reaches no host in M4 (X2)');
  if (body.artifact !== undefined) {
    const a = body.artifact;
    if (!isObject(a) || Object.keys(a).some((k) => k !== 'exclude') || (a.exclude !== undefined && (!Array.isArray(a.exclude) || a.exclude.some((p) => typeof p !== 'string' || p === '' || p.startsWith('/') || p.split('/').includes('..'))))) {
      throw invalid('artifact', 'must be {"exclude": [<repository paths>]}');
    }
  }
  if (body.identity_method !== undefined && body.identity_method !== 'tree_digest') throw invalid('identity_method', 'must be tree_digest');
  return { ...body, ...(staticPart !== null ? { static: staticPart } : {}), ...(servingPart !== null ? { serving: servingPart } : {}) } as unknown as ConfigContent;
}

// A start file in one language under a runtime of another (row M649;
// DECISIONS item 71): refused when the configuration is written, both
// languages known from the runtimes the adapter read serves
// (deploy/host-runtimes.ts). An unknown language on either side refuses
// nothing; a static configuration names no start file. A validation
// outcome in the answer, never a decision or a blocker; nothing is written.
export function refuseLanguageMismatch(content: ConfigContent, runtimes: readonly HostRuntime[]): void {
  const m = languageMismatch(content, runtimes);
  if (m === null) return;
  throw new Refusal(
    422,
    'config_invalid',
    `The configuration's start file ${m.file} is ${m.file_language}, but its runtime ${m.runtime.path} (${m.runtime.id}) runs ${m.runtime.language}.`,
    `Pin a ${m.file_language} runtime (GET /v1/adapters/local_service serves runtimes[], each with its path and sha256) as runtime and start[0], or start a ${m.runtime.language} file; no version was written.`,
    { field: 'start', reason: 'runtime_language_mismatch', detail: { file: m.file, file_language: m.file_language, runtime: m.runtime } },
  );
}

// A root and an entry under it (`static` in static mode, `serving` in
// service mode), each defaulted: the root "." or a plain relative path of
// the repository, the entry a plain relative path under it.
function rootAndEntry(value: unknown, field: 'static' | 'serving'): { root: string; entry: string } {
  const st = value ?? {};
  if (!isObject(st) || Object.keys(st).some((k) => k !== 'root' && k !== 'entry')) throw invalid(field, 'must be {"root": <repository path or ".">, "entry": <path under the root>}');
  const root = st.root === undefined ? STATIC_ROOT_DEFAULT : st.root;
  const entry = st.entry === undefined ? STATIC_ENTRY_DEFAULT : st.entry;
  if (typeof root !== 'string' || (root !== STATIC_ROOT_DEFAULT && !isPlainRelative(root)) || root.length > 256) throw invalid(`${field}.root`, 'must be "." or a plain relative path of the repository');
  if (typeof entry !== 'string' || !isPlainRelative(entry) || entry.length > 256) throw invalid(`${field}.entry`, 'must be a plain relative path under the root');
  return { root, entry };
}

// The field a reference stands in (for a refusal naming it).
function fieldOf(content: ConfigContent, ref: string): string {
  if ((content.location as { kubeconfig?: unknown } | undefined)?.kubeconfig === ref) return 'location.kubeconfig';
  for (const [k, v] of Object.entries(content.secrets ?? {})) if (v === ref) return `secrets.${k}`;
  const i = (content.check_secrets ?? []).indexOf(ref);
  return i >= 0 ? `check_secrets.${i}` : 'secrets';
}

// Every secret reference a version names, each once.
// A kubernetes location's kubeconfig reference is one of them (D4 §7): its
// digest is part of the identity, so a changed kubeconfig is a changed
// configuration (`secrets_changed`), never a silent redirection.
export function referencesOf(content: ConfigContent): string[] {
  const kubeconfig = (content.location as { kubeconfig?: unknown } | undefined)?.kubeconfig;
  return [...new Set([...Object.values(content.secrets ?? {}), ...(content.check_secrets ?? []), ...(typeof kubeconfig === 'string' ? [kubeconfig] : [])])].sort();
}

// The digests of the held values; an unheld reference is refused (E121
// decision 7): unknown is not a value an identity can be computed from.
export function secretDigests(home: string, content: ConfigContent): { ref: string; digest: string }[] {
  const key = secretDigestKey(home);
  return referencesOf(content).map((ref) => {
    const value = heldSecret(ref);
    if (value === null) throw invalid(fieldOf(content, ref), `names ${ref}, which this engine does not hold (name it with --secret-file at start)`);
    return { ref, digest: digestOf(key, value) };
  });
}

// The digest each reference has now, or null when the engine holds none.
export function heldDigests(home: string, refs: string[]): Record<string, string | null> {
  const key = secretDigestKey(home);
  const out: Record<string, string | null> = {};
  for (const ref of refs) {
    const value = heldSecret(ref);
    out[ref] = value === null ? null : digestOf(key, value);
  }
  return out;
}

// `config_identity`: sha256 of the canonical content, each secret reference
// replaced by {ref, digest}.
export function configIdentity(content: ConfigContent, digests: { ref: string; digest: string }[]): string {
  const keyed = (ref: string) => ({ ref, digest: digests.find((d) => d.ref === ref)?.digest ?? null });
  const view = {
    ...content,
    ...(content.secrets ? { secrets: Object.fromEntries(Object.entries(content.secrets).map(([k, ref]) => [k, keyed(ref)])) } : {}),
    ...(content.check_secrets ? { check_secrets: content.check_secrets.map(keyed) } : {}),
  };
  return `sha256:${createHash('sha256').update(canonical(view)).digest('hex')}`;
}
