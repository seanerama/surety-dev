// Deployment secrets the owner registers by FILE (the owner's ruling of
// 2026-10-29: "Keep the existing single-line secret contract for this slice.
// Handle kubeconfig encoding internally; users should select a protected
// file rather than manually base64-encode it. Treat encoded content as a
// secret throughout.").
//
// `POST /v1/setup/deploy-secrets {ref: "deploy/<name>", path, format:
// "kubeconfig"}`: the engine reads the file at `path` (an absolute path on
// the engine's host: a regular file, not a link, owned by the engine's
// user, mode 0600 or stricter, outside the engine home, at most 256 KiB,
// a kubeconfig that refers to no other file), encodes its bytes as base64
// itself and holds that one line as the deploy secret `ref`, exactly as a
// `--secret-file deploy/<name>=<one-line file>` holds its value (D4 §7.1):
// in memory, registered with the redactor, its digest in a configuration's
// identity. The credential values inside the kubeconfig (tokens, keys,
// passwords) are held for redaction as well. What is kept on disk is the
// path, never the content: `deploy-secrets.json` in the engine home (0600),
// re-read at every start; a file that can no longer be used at a start is
// held as nothing and said so (`loaded: false`, `refused`), and the start
// goes on (a configuration naming it reads secrets_changed).
//
// `GET /v1/setup/deploy-secrets`: the registered references and the deploy
// references held from --secret-file, with paths, formats and context names
// (names only); never a value, never a byte of the kubeconfig.
//
// The credential as a state of the location (the owner's ruling of
// 2026-10-29: "Missing or expired deployment credentials should block that
// location with an actionable explanation, not stop the whole engine or
// disappear silently"; deploy/credential-state.ts): credentialState(home,
// ref) is ok, missing, unreadable, expired or rejected, with its reason and
// the owner's action. The engine's start never fails or stops on a deploy
// credential; the location's deploy, qualification, connection check and
// configuration are refused `credential_<state>` (409) naming the action
// (requireCredential), each refusal recorded (deploy.credential_blocked).

import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, sep } from 'node:path';

import { type CredentialState, NEW_TOKEN, REGISTER, expiryFacts, kubeconfigText, missingCredential, tokenExpiry } from '../deploy/credential-state.js';
import { SecretFileRefused } from '../invoke/keys.js';
import { heldReferences, heldSecret, holdSecret, redactText } from '../records/redact.js';
import { Refusal } from '../refusal.js';

// Why a registered file was refused, by kind: the action differs.
type RefusedKind = 'missing' | 'mode' | 'owner' | 'other';
class KubeconfigRefused extends SecretFileRefused {
  constructor(
    ref: string,
    path: string,
    why: string,
    readonly kind: RefusedKind,
  ) {
    super(ref, path, why);
  }
}

export const DEPLOY_SECRET_REF = /^deploy\/[a-z][a-z0-9_]{0,62}$/;
export const DEPLOY_SECRET_FORMATS = ['kubeconfig'] as const;
export type DeploySecretFormat = (typeof DEPLOY_SECRET_FORMATS)[number];
export const MAX_KUBECONFIG_BYTES = 262_144;

interface Entry {
  ref: string;
  path: string;
  format: DeploySecretFormat;
}

const manifest = (home: string) => join(home, 'deploy-secrets.json');

// What the last load of each registered reference found (this process).
const loaded = new Map<string, { contexts: string[] | null; bytes: number } | { refused: string; kind: RefusedKind }>();

// The API server's last rejection of a held value (401 Unauthorized, or the
// call taken as system:anonymous), by reference: the held value's digest
// (in memory, never served) so a new value is not taken as rejected.
const rejected = new Map<string, { value: string; at: string; reason: string }>();
const valueKey = (v: string): string => createHash('sha256').update(v).digest('hex');

function entries(home: string): Entry[] {
  try {
    const st = lstatSync(manifest(home));
    if (!st.isFile() || st.isSymbolicLink() || st.mode & 0o077 || st.uid !== process.getuid?.()) throw new Error('permissions');
    const value: unknown = JSON.parse(readFileSync(manifest(home), 'utf8'));
    if (!Array.isArray(value) || value.length > 64 || new Set(value.map((e: Entry) => e.ref)).size !== value.length) throw new Error('shape');
    for (const e of value as Entry[]) {
      if (typeof e.ref !== 'string' || !DEPLOY_SECRET_REF.test(e.ref) || typeof e.path !== 'string' || !isAbsolute(e.path) || !(DEPLOY_SECRET_FORMATS as readonly string[]).includes(e.format)) throw new Error('entry');
    }
    return value as Entry[];
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new Refusal(409, 'deploy_secret_manifest_invalid', 'The registered deployment secret files could not be read safely.', 'Check deploy-secrets.json in the engine home: owned by the engine user, mode 0600, a list of {ref, path, format}.', {});
  }
}

// The kubeconfig file's bytes, read only when it is a protected file of the
// engine's user. Throws SecretFileRefused (the path shown only when it names
// something; the content never).
export function readKubeconfigFile(ref: string, path: string, home: string): Buffer {
  const refuse = (why: string, kind: RefusedKind = 'other'): never => {
    throw new KubeconfigRefused(ref, path, why, kind);
  };
  if (!isAbsolute(path)) refuse('the path is not absolute');
  let st;
  try {
    st = lstatSync(path);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return refuse(code === 'ENOENT' ? 'it does not exist (ENOENT)' : `it cannot be examined (${code ?? 'error'})`, code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'other');
  }
  if (st.isSymbolicLink()) refuse('it is a symbolic link, not the file itself');
  if (!st.isFile()) refuse('it is not a regular file');
  if ((st.mode & 0o077) !== 0) refuse(`its mode ${(st.mode & 0o777).toString(8)} lets group or others read, write or run it (use 600 or 400)`, 'mode');
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) refuse("it is not owned by the engine's user", 'owner');
  let realHome = home;
  try {
    realHome = realpathSync(home);
  } catch {
    realHome = home;
  }
  let realFile = path;
  try {
    realFile = realpathSync(path);
  } catch {
    realFile = path;
  }
  if (realFile === realHome || realFile.startsWith(realHome + sep)) refuse('it is under the engine home');
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (err) {
    return refuse(`it cannot be opened (${(err as NodeJS.ErrnoException).code ?? 'error'})`);
  }
  let bytes: Buffer;
  try {
    const f = fstatSync(fd);
    if (!f.isFile() || f.ino !== st.ino || f.dev !== st.dev) refuse('it changed while it was read');
    if (f.size === 0) refuse('it is empty');
    if (f.size > MAX_KUBECONFIG_BYTES) refuse(`it is larger than ${MAX_KUBECONFIG_BYTES} bytes, more than a kubeconfig`);
    const buf = Buffer.alloc(f.size);
    const n = readSync(fd, buf, 0, buf.length, 0);
    bytes = buf.subarray(0, n);
  } finally {
    closeSync(fd);
  }
  const text = bytes.toString('utf8');
  const shape = kubeconfigShape(text);
  if (shape !== null) refuse(shape);
  return bytes;
}

// Why the text is not a kubeconfig the engine can use from a file of its
// own (null when it is): it names clusters and contexts, and refers to no
// other file (the engine writes it to a private file for each call, where a
// relative or absolute reference to another file is not what was meant).
export function kubeconfigShape(text: string): string | null {
  if (text.includes('\0')) return 'it is not text';
  const t = text.trimStart();
  if (t.startsWith('{')) {
    let v: unknown;
    try {
      v = JSON.parse(t);
    } catch {
      return 'it is neither a YAML nor a JSON kubeconfig';
    }
    const o = v as Record<string, unknown>;
    if (!Array.isArray(o?.clusters) || !Array.isArray(o?.contexts)) return 'it holds no clusters and contexts: it is not a kubeconfig';
  } else if (!/^clusters:/m.test(text) || !/^contexts:/m.test(text)) return 'it holds no clusters and contexts: it is not a kubeconfig';
  const refs = [...text.matchAll(/["']?\b(certificate-authority|client-certificate|client-key|tokenFile)["']?\s*:\s*["']?([^\s"',}]+)/g)].map((m) => m[1]);
  if (refs.length > 0) return `it refers to other files (${[...new Set(refs)].join(', ')}); write it self-contained first, e.g. kubectl config view --minify --flatten --raw --context <context> > <file>`;
  return null;
}

// The context names a kubeconfig holds (names only), read without kubectl:
// from JSON exactly, from YAML within the top-level `contexts:` sequence.
// null when none could be read (the location's write asks kubectl).
export function contextNames(text: string): string[] | null {
  const t = text.trimStart();
  if (t.startsWith('{')) {
    try {
      const v = JSON.parse(t) as { contexts?: { name?: unknown }[] };
      const names = (v.contexts ?? []).map((c) => c?.name).filter((n): n is string => typeof n === 'string');
      return names.length > 0 ? names : null;
    } catch {
      return null;
    }
  }
  const lines = text.split(/\r?\n/);
  const at = lines.findIndex((l) => /^contexts:\s*$/.test(l));
  if (at < 0) return null;
  const names: string[] = [];
  let item = -1;
  for (let i = at + 1; i < lines.length; i++) {
    const l = lines[i]!;
    if (l.trim() === '' || l.trimStart().startsWith('#')) continue;
    if (/^\S/.test(l) && !l.startsWith('- ')) break;
    const dash = /^(\s*)- (.*)$/.exec(l);
    if (dash) {
      item = dash[1]!.length + 2;
      const m = /^name:\s*(.+?)\s*$/.exec(dash[2]!);
      if (m) names.push(unquote(m[1]!));
      continue;
    }
    const indent = l.length - l.trimStart().length;
    const m = /^name:\s*(.+?)\s*$/.exec(l.trimStart());
    if (m && indent === item) names.push(unquote(m[1]!));
  }
  return names.length > 0 ? names : null;
}
const unquote = (s: string): string => (/^"(.*)"$/.test(s) ? (JSON.parse(s) as string) : /^'(.*)'$/.test(s) ? s.slice(1, -1).replace(/''/g, "'") : s);

// The credential values inside a kubeconfig, held for redaction beside the
// encoded whole (a token, a key or a password must never reach a record
// even if a tool echoed it in its own form).
export function credentialValues(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/["']?\b(token|client-key-data|client-certificate-data|password|refresh-token|id-token|access-token)["']?\s*:\s*["']?([^\s"',}]{16,})/g)) out.add(m[2]!);
  return [...out];
}

// The kubeconfig's bytes held as the one-line deploy secret `ref` (its
// base64, as --secret-file holds a one-line value), its credential values
// held for redaction, a former value kept redacted.
export function holdKubeconfig(ref: string, bytes: Buffer): { contexts: string[] | null; bytes: number } {
  const value = bytes.toString('base64');
  const text = bytes.toString('utf8');
  const old = heldSecret(ref);
  if (old !== null && old !== value) holdSecret(`retired/${randomUUID()}`, old);
  for (const v of credentialValues(text)) holdSecret(`fragment/${randomUUID()}`, v);
  holdSecret(ref, value);
  // A value registered again is not the value the server rejected.
  rejected.delete(ref);
  const r = { contexts: contextNames(text), bytes: bytes.length };
  loaded.set(ref, r);
  return r;
}

// ---- the credential's state (deploy/credential-state.ts) ----------------------------------

// The API server rejected the held value of `ref` (the adapter saw 401
// Unauthorized, or its call taken as system:anonymous). `detail`: kubectl's
// first line, redacted.
export function markCredentialRejected(ref: string, detail: string): void {
  const held = heldSecret(ref);
  if (held === null) return;
  rejected.set(ref, { value: valueKey(held), at: new Date().toISOString(), reason: redactText(detail).slice(0, 300) });
}

// A call with the held value of `ref` reached the server and was answered.
export function markCredentialAccepted(ref: string): void {
  if (rejected.has(ref)) rejected.delete(ref);
}

const REFUSED_ACTION: Record<RefusedKind, (ref: string, path: string) => string> = {
  missing: (ref, path) => `Put the kubeconfig file back at ${path} (mode 600) or write a new one, then register it again: ${REGISTER(ref, path)}.`,
  mode: (ref, path) => `Run chmod 600 '${path.replace(/'/g, "'\\''")}', then register it again: ${REGISTER(ref, path)}.`,
  owner: (ref, path) => `Write the kubeconfig as the engine's user (mode 600, outside the engine home), then register it again: ${REGISTER(ref, path)}.`,
  other: (ref, path) => `Write a regular, self-contained kubeconfig file (mode 600, outside the engine home), then register it again: ${REGISTER(ref, path)}.`,
};

// The state of the deploy credential `ref` now (deploy/credential-state.ts).
export function credentialState(home: string, ref: string, now: number = Date.now()): CredentialState {
  let entry: Entry | undefined;
  let manifestUnreadable = false;
  try {
    entry = entries(home).find((e) => e.ref === ref);
  } catch {
    manifestUnreadable = true;
  }
  const path = entry?.path ?? null;
  const held = heldSecret(ref);
  const l = loaded.get(ref);
  const source: CredentialState['source'] = entry ? 'registered_file' : held !== null ? 'secret_file_flag' : null;
  const base = { ref, path, source, expires_at: null, expires_in_days: null, warning: null };
  // A registered file the last load refused: what this engine found of it,
  // whatever an earlier value still held (a new registration replaces it).
  if (entry && l && 'refused' in l) {
    return { ...base, state: l.kind === 'missing' ? 'missing' : 'unreadable', reason: `the registered kubeconfig file ${entry.path} cannot be used: ${l.refused}`, action: REFUSED_ACTION[l.kind](ref, entry.path) };
  }
  if (held === null) {
    if (manifestUnreadable) {
      return { ...base, state: 'unreadable', reason: 'the registered deployment secret files (deploy-secrets.json in the engine home) could not be read safely', action: `Check deploy-secrets.json in the engine home (owned by the engine user, mode 0600), or register the kubeconfig again: ${REGISTER(ref, null)}.` };
    }
    if (entry) return { ...base, state: 'missing', reason: `the registered kubeconfig file ${entry.path} is not loaded in this engine`, action: `Register it again: ${REGISTER(ref, entry.path)}.` };
    return missingCredential(ref);
  }
  const exp = expiryFacts(ref, path, tokenExpiry(kubeconfigText(held)), now);
  const facts = { expires_at: exp.expires_at, expires_in_days: exp.expires_in_days };
  if (exp.past) {
    return { ...base, ...facts, state: 'expired', reason: `the token in the kubeconfig ${ref} expired at ${exp.expires_at}`, action: NEW_TOKEN(ref, path) };
  }
  const r = rejected.get(ref);
  if (r && r.value === valueKey(held)) {
    return { ...base, ...facts, state: 'rejected', reason: `the API server rejected the credential at ${r.at} (${r.reason})`, action: NEW_TOKEN(ref, path) };
  }
  return { ...base, ...facts, warning: exp.warning, state: 'ok', reason: null, action: exp.warning === null ? null : NEW_TOKEN(ref, path) };
}

// Every deploy credential this engine knows of (registered or held), by
// reference: what a read hands the store worker (a reference not here is
// missing there).
export function credentialStates(home: string): Record<string, CredentialState> {
  const refs = new Set<string>(heldReferences('deploy/'));
  try {
    for (const e of entries(home)) refs.add(e.ref);
  } catch {
    // each held reference is still described; a registered one not held reads missing
  }
  const out: Record<string, CredentialState> = {};
  for (const ref of [...refs].sort()) out[ref] = credentialState(home, ref);
  return out;
}

export type CredentialCall = 'deploy' | 'qualify' | 'connection_check' | 'configure' | 'start';

// The refusal of a call whose location's credential is not ok.
export function credentialRefusal(c: CredentialState, subject: Record<string, unknown> = {}): Refusal {
  return new Refusal(409, `credential_${c.state}`, `The deployment credential ${c.ref} is ${c.state}: ${c.reason ?? 'not usable'}. Nothing was done in the cluster.`, c.action ?? `Register the kubeconfig again: ${REGISTER(c.ref, c.path)}.`, { ref: c.ref, state: c.state, path: c.path, ...subject });
}

// The credential of a call checked: returned when ok; otherwise the
// refusal recorded (deploy.credential_blocked, through `record`, its failure
// logged and never in place of the refusal) and thrown.
export async function requireCredential(
  home: string,
  ref: string,
  call: CredentialCall,
  record: (args: Record<string, unknown>) => Promise<unknown>,
  where: { project?: string | null; environment?: string | null } = {},
): Promise<CredentialState> {
  const c = credentialState(home, ref);
  if (c.state === 'ok') return c;
  await record({ ...credentialEvent(c), call, project: where.project ?? null, environment: where.environment ?? null }).catch(() => undefined);
  throw credentialRefusal(c, where.environment ? { environment: where.environment } : {});
}

// What an event records of a credential: never a value.
export function credentialEvent(c: CredentialState): Record<string, unknown> {
  return { ref: c.ref, state: c.state, path: c.path, source: c.source, reason: c.reason, action: c.action, expires_at: c.expires_at };
}

// At start: every registered file read and held; one that cannot be used is
// held as nothing and said so. `overridden`: references a --secret-file
// names at this start (the flag wins).
// A deploy-secrets.json that cannot be read safely refuses no start either
// (the owner's ruling of 2026-10-29): it is answered as one refused entry
// (`ref` null) and every reference reads unreadable until it is corrected.
export function loadSavedDeploySecrets(home: string, overridden: string[] = []): { ref: string | null; refused: string }[] {
  const refused: { ref: string | null; refused: string }[] = [];
  let saved: Entry[];
  try {
    saved = entries(home);
  } catch (err) {
    return [{ ref: null, refused: err instanceof Refusal ? `${err.reason} ${err.whatToDo}` : 'deploy-secrets.json could not be read' }];
  }
  for (const e of saved) {
    if (overridden.includes(e.ref)) continue;
    try {
      holdKubeconfig(e.ref, readKubeconfigFile(e.ref, e.path, home));
    } catch (err) {
      const why = err instanceof SecretFileRefused ? err.why : 'it could not be read';
      loaded.set(e.ref, { refused: why, kind: err instanceof KubeconfigRefused ? err.kind : 'other' });
      refused.push({ ref: e.ref, refused: why });
    }
  }
  return refused;
}

export function deploySecretStatus(home: string): { secrets: Record<string, unknown>[] } {
  const saved = entries(home);
  const out: Record<string, unknown>[] = saved.map((e) => {
    const l = loaded.get(e.ref);
    const held = heldSecret(e.ref) !== null;
    return { ref: e.ref, path: e.path, format: e.format, source: 'registered_file', loaded: held && !(l && 'refused' in l), refused: l && 'refused' in l ? l.refused : null, contexts: l && 'contexts' in l ? l.contexts : null, ...servedState(home, e.ref) };
  });
  for (const ref of heldReferences('deploy/')) {
    if (saved.some((e) => e.ref === ref)) continue;
    out.push({ ref, path: null, format: null, source: 'secret_file_flag', loaded: true, refused: null, contexts: null, ...servedState(home, ref) });
  }
  out.sort((a, b) => String(a.ref).localeCompare(String(b.ref)));
  return { secrets: out };
}

export function registerDeploySecret(home: string, body: unknown): Record<string, unknown> {
  const invalid = (field: string, why: string) => new Refusal(400, 'invalid_value', `The deployment secret's ${field} ${why}.`, 'Send {"ref": "deploy/<name>", "path": <the absolute path of a kubeconfig file, mode 600>, "format": "kubeconfig"}; never the file\'s content.', { field });
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw invalid('request', 'must be a JSON object');
  const b = body as Record<string, unknown>;
  for (const k of Object.keys(b)) if (!['ref', 'path', 'format'].includes(k)) throw invalid(k, 'is not a field of this command');
  if (typeof b.ref !== 'string' || !DEPLOY_SECRET_REF.test(b.ref)) throw invalid('ref', 'must be a deployment secret reference, deploy/<name> (lower-case letters, digits and "_")');
  if (b.format !== 'kubeconfig') throw invalid('format', 'must be "kubeconfig" (the one format the engine encodes itself)');
  if (typeof b.path !== 'string' || b.path.length > 4096) throw invalid('path', 'must be the absolute path of the file');
  let bytes: Buffer;
  try {
    bytes = readKubeconfigFile(b.ref, b.path, home);
  } catch (err) {
    if (!(err instanceof SecretFileRefused)) throw err;
    // A file group or others may read (or another user's): the exact command
    // to run, then register again (objection 228; M619 (a)). Only for a file
    // that exists, whose path is a path, never a value given in its place.
    const kind = err instanceof KubeconfigRefused ? err.kind : 'other';
    const exact = (kind === 'mode' || kind === 'owner') && err.shownPath === err.path ? REFUSED_ACTION[kind](b.ref, err.shownPath) : null;
    throw new Refusal(400, 'secret_file_refused', `The kubeconfig file cannot be used: ${err.why}.`, exact ?? 'Choose a regular, self-contained kubeconfig file owned by your user, mode 600 or 400, outside the engine home; the engine encodes it itself (do not base64 it).', { ref: b.ref, path: err.shownPath });
  }
  const saved = entries(home).filter((e) => e.ref !== b.ref);
  saved.push({ ref: b.ref, path: b.path, format: 'kubeconfig' });
  const temp = `${manifest(home)}.${randomUUID()}`;
  try {
    writeFileSync(temp, `${JSON.stringify(saved, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    renameSync(temp, manifest(home));
  } finally {
    try {
      unlinkSync(temp);
    } catch {
      // renamed, or never created
    }
  }
  const held = holdKubeconfig(b.ref, bytes);
  return { secret: { ref: b.ref, path: b.path, format: 'kubeconfig', source: 'registered_file', loaded: true, refused: null, bytes: held.bytes, contexts: held.contexts, encoding: 'base64 (by the engine)', ...servedState(home, b.ref) } };
}

// The credential's state as a secret listing serves it beside the entry.
function servedState(home: string, ref: string): Record<string, unknown> {
  const c = credentialState(home, ref);
  return { state: c.state, reason: c.reason, action: c.action, expires_at: c.expires_at, expires_in_days: c.expires_in_days, warning: c.warning };
}
