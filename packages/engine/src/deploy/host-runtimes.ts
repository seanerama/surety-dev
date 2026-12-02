// The runtimes a local_service configuration may pin on this host (row
// M648; DECISIONS item 71): the engine's own node first, the identity the
// adapter read has always served as `runtime`, and every Python 3
// interpreter found at the candidate paths, one per real path. A candidate
// absent from the host is absent from the list: never an empty identity,
// never a guessed version. Discovery reads only the candidate paths (and
// lists the one directory the versioned names are looked for in); the
// served read hashes each file and asks it its version
// (invoke/runtime-version.ts), with a timeout.
//
// The same discovery classifies a configuration's start file and pinned
// runtime by language (row M649): a start file whose extension one served
// language claims, under a runtime whose real path is a served runtime of
// another language, is refused when written. Anything not established
// (an extension no served runtime claims, a runtime path no served runtime
// has) is unknown, and unknown refuses nothing.

import { createHash } from 'node:crypto';
import { createReadStream, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, extname, join } from 'node:path';

import { runtimeVersionOutput } from '../invoke/runtime-version.js';

export type RuntimeLanguage = 'javascript' | 'python';

export const RUNTIME_EXTENSIONS: Record<RuntimeLanguage, readonly string[]> = {
  javascript: ['.js', '.mjs', '.cjs'],
  python: ['.py'],
};

// Where a Python 3 interpreter is looked for: two fixed paths, and in one
// directory the names python3.N.
export interface PythonCandidates {
  fixed: readonly string[];
  dir: string;
}
export const PYTHON_CANDIDATES: PythonCandidates = { fixed: ['/usr/bin/python3', '/usr/local/bin/python3'], dir: '/usr/bin' };
const VERSIONED = /^python3\.(\d+)$/;

// A runtime's identity as discovery finds it (no digest, no version).
export interface HostRuntime {
  id: string;
  language: RuntimeLanguage;
  extensions: string[];
  source: 'engine' | 'host';
  path: string;
}

// As the adapter read serves it.
export interface ServedRuntime extends HostRuntime {
  sha256: string;
  version: string | null;
  version_unknown_reason?: string;
}

// The candidate paths, in order: the fixed ones, then python3.N by N.
export function pythonCandidatePaths(c: PythonCandidates = PYTHON_CANDIDATES): string[] {
  let names: string[] = [];
  try {
    names = readdirSync(c.dir).filter((n) => VERSIONED.test(n));
  } catch {
    names = [];
  }
  names.sort((a, b) => Number(VERSIONED.exec(a)![1]) - Number(VERSIONED.exec(b)![1]));
  return [...c.fixed, ...names.map((n) => join(c.dir, n))];
}

const realOrNull = (path: string): string | null => {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
};

// The runtimes found now: node (the engine's, at the path the engine runs
// from), then each Python candidate's real file, once.
export function hostRuntimes(c: PythonCandidates = PYTHON_CANDIDATES, node: string = process.execPath): HostRuntime[] {
  const out: HostRuntime[] = [{ id: 'node', language: 'javascript', extensions: [...RUNTIME_EXTENSIONS.javascript], source: 'engine', path: node }];
  const seen = new Set<string>([realOrNull(node) ?? node]);
  for (const candidate of pythonCandidatePaths(c)) {
    const real = realOrNull(candidate);
    if (real === null || seen.has(real)) continue;
    let file = false;
    try {
      file = statSync(real).isFile();
    } catch {
      file = false;
    }
    if (!file) continue;
    seen.add(real);
    out.push({ id: basename(real), language: 'python', extensions: [...RUNTIME_EXTENSIONS.python], source: 'host', path: real });
  }
  return out;
}

// A file's SHA-256, cached by its identity on disk.
const digests = new Map<string, string>();
export async function fileSha256(path: string): Promise<string> {
  const st = statSync(path);
  const key = `${path}:${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}`;
  const known = digests.get(key);
  if (known !== undefined) return known;
  const sha256 = await new Promise<string>((resolve, reject) => {
    const h = createHash('sha256');
    createReadStream(path)
      .on('data', (d) => h.update(d))
      .on('error', reject)
      .on('end', () => resolve(h.digest('hex')));
  });
  digests.set(key, sha256);
  return sha256;
}

// `Python 3.12.3` (on stdout or stderr) → `3.12.3`; anything else, null.
export function parsePythonVersion(output: string): string | null {
  const m = /(?:^|\n)Python (\d+\.\d+(?:\.\d+)?[A-Za-z0-9+.-]*)\s*(?:\n|$)/.exec(output);
  return m ? m[1]! : null;
}

export type VersionProbe = (path: string) => Promise<{ output: string } | { error: string }>;

// A version read, cached by the file's identity on disk; a failure is not
// cached (the next read asks again).
const versions = new Map<string, string>();
async function pythonVersion(path: string, probe: VersionProbe): Promise<{ version: string } | { reason: string }> {
  const st = statSync(path);
  const key = `${path}:${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}`;
  const known = versions.get(key);
  if (known !== undefined) return { version: known };
  const answer = await probe(path);
  if ('error' in answer) return { reason: answer.error };
  const version = parsePythonVersion(answer.output);
  if (version === null) return { reason: `${path} --version printed no Python version (${JSON.stringify(answer.output.trim().slice(0, 120))})` };
  versions.set(key, version);
  return { version };
}

// The runtimes as the adapter read serves them: each with its file's digest
// and its version. A candidate whose file cannot be read now is left out
// (no identity can be served for it).
export async function servedRuntimes(c: PythonCandidates = PYTHON_CANDIDATES, probe: VersionProbe = runtimeVersionOutput, node: string = process.execPath): Promise<ServedRuntime[]> {
  const out: ServedRuntime[] = [];
  for (const r of hostRuntimes(c, node)) {
    let sha256: string;
    try {
      sha256 = await fileSha256(r.path);
    } catch (err) {
      // The engine's own node unreadable is the read's failure, as before.
      if (r.source === 'engine') throw err;
      continue;
    }
    if (r.language === 'javascript') {
      out.push({ ...r, sha256, version: process.version });
      continue;
    }
    let v: { version: string } | { reason: string };
    try {
      v = await pythonVersion(r.path, probe);
    } catch (err) {
      v = { reason: `${r.path} --version: ${err instanceof Error ? err.message : String(err)}` };
    }
    out.push('version' in v ? { ...r, sha256, version: v.version } : { ...r, sha256, version: null, version_unknown_reason: v.reason });
  }
  return out;
}

// The language of a pinned runtime path: that of the served runtime whose
// real path it resolves to; null when none (unknown).
export function runtimeLanguageOf(path: unknown, runtimes: readonly HostRuntime[]): HostRuntime | null {
  if (typeof path !== 'string' || path === '') return null;
  const real = realOrNull(path);
  if (real === null) return null;
  return runtimes.find((r) => (realOrNull(r.path) ?? r.path) === real) ?? null;
}

// The language of a start file: the one served language whose extensions
// include its extension; null when none or more than one does.
export function startLanguageOf(file: unknown, runtimes: readonly HostRuntime[]): RuntimeLanguage | null {
  if (typeof file !== 'string' || file === '') return null;
  const ext = extname(file);
  if (ext === '') return null;
  const languages = new Set(runtimes.filter((r) => r.extensions.includes(ext)).map((r) => r.language));
  return languages.size === 1 ? [...languages][0]! : null;
}

export interface LanguageMismatch {
  file: string;
  file_language: RuntimeLanguage;
  runtime: { id: string; path: string; language: RuntimeLanguage };
}

// A service configuration whose start file and pinned runtime are both of
// a known language, and not the same one; null otherwise (a static
// configuration names no start file).
export function languageMismatch(content: { mode?: unknown; runtime?: { path?: unknown } | null; start?: unknown }, runtimes: readonly HostRuntime[]): LanguageMismatch | null {
  if (content.mode === 'static') return null;
  const start = Array.isArray(content.start) ? content.start : [];
  const file = start[1];
  const fileLanguage = startLanguageOf(file, runtimes);
  if (fileLanguage === null) return null;
  const runtime = runtimeLanguageOf(content.runtime?.path, runtimes);
  if (runtime === null || runtime.language === fileLanguage) return null;
  return { file: file as string, file_language: fileLanguage, runtime: { id: runtime.id, path: runtime.path, language: runtime.language } };
}

// The environment read's `config.declared.runtime.language` (row M650),
// resolved on the main thread: the language of the served runtime whose real
// path the declared runtime resolves to, null when none does.
export function withDeclaredLanguage<T>(read: T, runtimes: readonly HostRuntime[] = hostRuntimes()): T {
  const declared = (read as { environment?: { config?: { declared?: { runtime?: { path?: unknown; language?: unknown } | null } } | null } })?.environment?.config?.declared;
  const runtime = declared?.runtime;
  if (runtime && typeof runtime === 'object') runtime.language = runtimeLanguageOf(runtime.path, runtimes)?.language ?? null;
  return read;
}
