// Fixtures for rows M648 to M651 (the M7 plan §3k; DECISIONS item 71, the
// four Daily Five screens). Kernel lane: nothing here starts a service,
// creates a unit or signals a process. The one host process this module
// starts is a Python interpreter the host already has, with `--version` and
// a 5 s timeout, to read the version it prints (row M648 (b): "the test
// resolves, hashes and runs --version itself").
//
// The Daily Five configurations (2026-11-30; DECISIONS item 71's evidence,
// read-only): v1 paired the local adapter's own Node with `server.py`
// (refused when written under M649); v2 pinned the host's Python 3 with
// `server.py` and DATA_DIR in /surety/state. Their runtime paths and
// digests are taken from the adapter read at test time, never from the
// evidence host.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename } from 'node:path';

import { configContent } from './kernel.mjs';

export const sha256File = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');

// The candidate paths of row M648, in its words: `/usr/bin/python3`,
// `/usr/local/bin/python3` and `/usr/bin/python3.N`.
export const PYTHON_CANDIDATES = Object.freeze(['/usr/bin/python3', '/usr/local/bin/python3']);
export const PYTHON_N = /^python3\.\d+$/;

// What this host has at those paths, resolved, hashed and asked for its
// version by the test itself: [{path (the real path), id, sha256,
// version_output, version, candidates[]}], one per real path; `absent`
// lists the candidates the host does not have.
export function hostPythons() {
  let listed = [];
  try {
    listed = readdirSync('/usr/bin').filter((n) => PYTHON_N.test(n)).map((n) => `/usr/bin/${n}`);
  } catch {
    listed = [];
  }
  const candidates = [...PYTHON_CANDIDATES, ...listed];
  const byReal = new Map();
  const absent = [];
  for (const c of candidates) {
    let real;
    try {
      real = realpathSync(c);
      if (!statSync(real).isFile()) throw new Error('not a file');
    } catch {
      absent.push(c);
      continue;
    }
    if (byReal.has(real)) byReal.get(real).candidates.push(c);
    else byReal.set(real, { path: real, candidates: [c] });
  }
  const found = [...byReal.values()].map((p) => {
    let output = null;
    try {
      output = execFileSync(p.path, ['--version'], { timeout: 5000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      output = `${err.stdout ?? ''}${err.stderr ?? ''}` || null;
    }
    const text = output === null ? null : output.trim();
    const m = text === null ? null : /^Python (\d+\.\d+\.\d+\S*)$/.exec(text);
    return { ...p, id: basename(p.path), sha256: sha256File(p.path), version_output: text, version: m ? m[1] : null };
  });
  return { candidates, found, absent };
}

// GET /v1/adapters/local_service, answered.
export async function adapterRead(engine) {
  const res = await engine.get('/v1/adapters/local_service');
  assert.equal(res.status, 200, `GET /v1/adapters/local_service (→ ${res.status} ${res.text})`);
  return res.body;
}

// The served runtimes of a language: `runtimes[]` must be served.
export function servedOf(read, language) {
  assert.ok(Array.isArray(read.runtimes), `the adapter read serves runtimes[] (row M648) (served keys: ${JSON.stringify(Object.keys(read))})`);
  return read.runtimes.filter((r) => r.language === language);
}

// The served Node entry (row M648 (a)): `id 'node'`.
export function servedNode(read) {
  const node = servedOf(read, 'javascript').find((r) => r.id === 'node');
  assert.ok(node, `runtimes[] carries the engine's node (${JSON.stringify(read.runtimes)})`);
  return node;
}

// The served Python identity a configuration pins: the first python entry.
// A host without one fails here with that fact (a skip is not a pass).
export function servedPython(read) {
  const py = servedOf(read, 'python');
  assert.ok(py.length >= 1, `runtimes[] carries a Python 3 interpreter of this host (host: ${JSON.stringify(hostPythons().found.map((p) => p.path))}; served: ${JSON.stringify(read.runtimes)})`);
  return py[0];
}

// The Daily Five v1 shape: the adapter's Node with server.py.
export const dailyFiveV1 = (node, over = {}) => configContent({ runtime: { path: node.path, sha256: node.sha256 }, start: [node.path, 'server.py'], port: 7481, ...over });
// The Daily Five v2 shape: the host's Python 3, server.py, DATA_DIR in the service's writable state directory.
export const dailyFiveV2 = (py, over = {}) => configContent({ runtime: { path: py.path, sha256: py.sha256 }, start: [py.path, 'server.py'], port: 7481, env: { DATA_DIR: '/surety/state' }, ...over });

// A standard-library service (never run on this lane: the scripted adapter starts nothing).
export const SERVER_PY = "import os\nfrom http.server import HTTPServer, SimpleHTTPRequestHandler\nHTTPServer(('127.0.0.1', int(os.environ.get('PORT', '8080'))), SimpleHTTPRequestHandler).serve_forever()\n";

