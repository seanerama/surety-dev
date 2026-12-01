// Developer tests for DECISIONS item 71 (rows M648, M649): the runtimes a
// local_service configuration may pin on this host, discovered from a fake
// candidate directory (real-path dedupe, the version parse, a failed
// version read served as null with its reason), and the start-file /
// runtime language classification behind the PUT …/config refusal, Daily
// Five's v1 (Node + server.py) refused and v2 (python3.12 + server.py +
// DATA_DIR) accepted. Interpreters here are scripts the test writes in its
// own scratch directory; nothing outside it is run but the engine's node.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const dist = join(root, 'dist');
const h = await import(join(dist, 'deploy', 'host-runtimes.js'));
const { runtimeVersionOutput } = await import(join(dist, 'invoke', 'runtime-version.js'));
const { validateConfig, refuseLanguageMismatch } = await import(join(dist, 'deploy', 'config.js'));
const { serviceFilesystem, APP_DIR, SERVICE_STATE_DIR, SERVICE_HOME_DIR, SERVICE_TMP_DIR, serviceEnvironment } = await import(join(dist, 'deploy', 'service-profile.js'));

const scratch = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'surety-unit-rt-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const script = (path, body) => {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
};
const sha = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');

// A fake host: bin/python3.11 (prints on stdout), bin/python3.9 (on stderr),
// python3 and python3.10 links to python3.11, a python3-config and a
// python3.x that the versioned pattern leaves out, a missing fixed path.
function fakeHost(t) {
  const dir = scratch(t);
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  script(join(bin, 'python3.11'), 'echo "Python 3.11.9"');
  script(join(bin, 'python3.9'), 'echo "Python 3.9.18" >&2');
  symlinkSync('python3.11', join(bin, 'python3'));
  symlinkSync('python3.11', join(bin, 'python3.10'));
  script(join(bin, 'python3-config'), 'echo no');
  script(join(bin, 'python3.x'), 'echo no');
  return { dir, bin, candidates: { fixed: [join(bin, 'python3'), join(dir, 'local', 'python3')], dir: bin } };
}

test('M648 discovery: node first; one entry per real path, in candidate order; absent and non-matching candidates absent', (t) => {
  const { bin, candidates } = fakeHost(t);
  assert.deepEqual(h.pythonCandidatePaths(candidates), [join(bin, 'python3'), candidates.fixed[1], join(bin, 'python3.9'), join(bin, 'python3.10'), join(bin, 'python3.11')]);
  const found = h.hostRuntimes(candidates);
  assert.deepEqual(
    found.map((r) => [r.id, r.language, r.source, r.path]),
    [
      ['node', 'javascript', 'engine', process.execPath],
      ['python3.11', 'python', 'host', join(bin, 'python3.11')],
      ['python3.9', 'python', 'host', join(bin, 'python3.9')],
    ],
  );
  assert.deepEqual(found[0].extensions, ['.js', '.mjs', '.cjs']);
  assert.deepEqual(found[1].extensions, ['.py']);
  // A host with no candidate at all: node alone, never an empty identity.
  assert.deepEqual(h.hostRuntimes({ fixed: [], dir: join(bin, 'nowhere') }).map((r) => r.id), ['node']);
});

test('M648 served: digest of the real file, the version as the interpreter prints it (either stream), node as `runtime` serves it', async (t) => {
  const { bin, candidates } = fakeHost(t);
  const served = await h.servedRuntimes(candidates);
  assert.equal(served[0].id, 'node');
  assert.equal(served[0].version, process.version);
  assert.equal(served[0].sha256, sha(process.execPath));
  const byId = Object.fromEntries(served.map((r) => [r.id, r]));
  assert.equal(byId['python3.11'].sha256, sha(join(bin, 'python3.11')));
  assert.equal(byId['python3.11'].version, '3.11.9');
  assert.equal(byId['python3.9'].version, '3.9.18');
  assert.equal(byId['python3.9'].version_unknown_reason, undefined);
});

test('M648 (e): a failed or unparseable version read is null with its reason; the entry stays with its digest', async (t) => {
  const dir = scratch(t);
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  script(join(bin, 'python3.7'), 'exit 3');
  script(join(bin, 'python3.8'), 'echo "not a version"');
  const served = await h.servedRuntimes({ fixed: [], dir: bin });
  const byId = Object.fromEntries(served.map((r) => [r.id, r]));
  assert.equal(byId['python3.7'].version, null);
  assert.match(byId['python3.7'].version_unknown_reason, /python3\.7 --version: it failed \(3\)/);
  assert.equal(byId['python3.7'].sha256, sha(join(bin, 'python3.7')));
  assert.equal(byId['python3.8'].version, null);
  assert.match(byId['python3.8'].version_unknown_reason, /printed no Python version/);
  // A probe that times out (injected: the real one's limit is 5 s).
  script(join(bin, 'python3.6'), 'echo "Python 3.6.15"');
  const timedOut = await h.servedRuntimes({ fixed: [], dir: bin }, async (path) => ({ error: `${path} --version: it did not answer within 5000 ms` }));
  const six = timedOut.find((r) => r.id === 'python3.6');
  assert.equal(six.version, null);
  assert.match(six.version_unknown_reason, /did not answer within 5000 ms/);
  // The real probe on a file that cannot be executed: a reason, never a throw.
  writeFileSync(join(bin, 'plain'), 'x');
  const answer = await runtimeVersionOutput(join(bin, 'plain'));
  assert.ok('error' in answer, JSON.stringify(answer));
});

test('M648 the version parse', () => {
  assert.equal(h.parsePythonVersion('Python 3.12.3\n'), '3.12.3');
  assert.equal(h.parsePythonVersion('\nPython 3.13.0rc1\n'), '3.13.0rc1');
  assert.equal(h.parsePythonVersion('Python 3.11'), '3.11');
  assert.equal(h.parsePythonVersion('v22.1.0'), null);
  assert.equal(h.parsePythonVersion(''), null);
  assert.equal(h.parsePythonVersion('Jython 2.7'), null);
});

test("M648 (d): service_filesystem is the service profile's constants", () => {
  assert.deepEqual(serviceFilesystem(), {
    app_dir: APP_DIR,
    app_writable: false,
    writable: [SERVICE_STATE_DIR, SERVICE_HOME_DIR, SERVICE_TMP_DIR].map((path) => ({ path, persistent: false })),
    lost_on: ['replacement', 'teardown'],
  });
  assert.deepEqual([APP_DIR, SERVICE_STATE_DIR, SERVICE_HOME_DIR, SERVICE_TMP_DIR], ['/surety/app', '/surety/state', '/surety/home', '/tmp']);
  const { env } = serviceEnvironment({ env: {}, secrets: {}, port: null }, () => null);
  assert.equal(env.HOME, SERVICE_HOME_DIR);
  assert.equal(env.TMPDIR, SERVICE_TMP_DIR);
});

test('M649 the language classification table', (t) => {
  const { bin, candidates } = fakeHost(t);
  const rts = h.hostRuntimes(candidates);
  const node = process.execPath;
  const py = join(bin, 'python3.11');
  const cases = [
    // [runtime path, start file, mismatch?]
    [node, 'server.py', ['python', 'javascript']],
    [node, '/surety/app/server.py', ['python', 'javascript']],
    [py, 'app.mjs', ['javascript', 'python']],
    [join(bin, 'python3'), 'server.js', ['javascript', 'python']], // through the link, by real path
    [py, 'server.cjs', ['javascript', 'python']],
    [py, 'server.py', null],
    [node, 'server.mjs', null],
    [node, 'start.sh', null], // an extension no served runtime claims
    [node, 'server', null], // no extension
    [join(bin, 'python3-config'), 'app.mjs', null], // a runtime no served runtime is
    ['/nonexistent/runtime', 'server.py', null],
  ];
  for (const [path, file, expected] of cases) {
    const m = h.languageMismatch({ runtime: { path }, start: [path, file] }, rts);
    assert.deepEqual(m === null ? null : [m.file_language, m.runtime.language], expected, `${path} + ${file}`);
  }
  // Static mode is untouched; a start of one argument names no file.
  assert.equal(h.languageMismatch({ mode: 'static', runtime: { path: node }, start: [node, 'server.py'] }, rts), null);
  assert.equal(h.languageMismatch({ runtime: { path: node }, start: [node] }, rts), null);
  // The language a declared runtime resolves to (M650's `language`).
  assert.equal(h.runtimeLanguageOf(join(bin, 'python3'), rts).language, 'python');
  assert.equal(h.runtimeLanguageOf('/nonexistent/runtime', rts), null);
  const read = { environment: { config: { declared: { runtime: { path: join(bin, 'python3'), sha256: 'a'.repeat(64), language: null } } } } };
  assert.equal(h.withDeclaredLanguage(read, rts).environment.config.declared.runtime.language, 'python');
  assert.deepEqual(h.withDeclaredLanguage({ environment: { config: null } }, rts), { environment: { config: null } });
});

test('M649 (a)(c): Daily Five v1 (Node + server.py) refused at the write, naming the file and both languages; v2 (python3.12 + server.py + DATA_DIR) accepted', (t) => {
  const { bin, candidates } = fakeHost(t);
  // The fake host's python3.12, as Daily Five's v2 pinned /usr/bin/python3.12.
  script(join(bin, 'python3.12'), 'echo "Python 3.12.3"');
  const rts = h.hostRuntimes(candidates);
  const node = process.execPath;
  const v1 = validateConfig({ adapter: 'local_service', adapter_version: '1', targets: ['local'], runtime: { path: node, sha256: 'b'.repeat(64) }, start: [node, 'server.py'], port: 7481 });
  assert.throws(
    () => refuseLanguageMismatch(v1, rts),
    (e) => {
      assert.equal(e.status, 422);
      assert.equal(e.code, 'config_invalid');
      assert.deepEqual(e.subject, { field: 'start', reason: 'runtime_language_mismatch', detail: { file: 'server.py', file_language: 'python', runtime: { id: 'node', path: node, language: 'javascript' } } });
      assert.match(e.reason, /server\.py is python/);
      assert.match(e.reason, /runs javascript/);
      return true;
    },
  );
  const py = join(bin, 'python3.12');
  const v2 = validateConfig({ adapter: 'local_service', adapter_version: '1', targets: ['local'], runtime: { path: py, sha256: 'c'.repeat(64) }, start: [py, 'server.py'], port: 7481, env: { DATA_DIR: '/surety/state' } });
  assert.doesNotThrow(() => refuseLanguageMismatch(v2, rts));
  // (b) Python + app.mjs refused; (d) a static configuration untouched.
  assert.throws(() => refuseLanguageMismatch({ ...v2, start: [py, 'app.mjs'] }, rts), (e) => e.subject.reason === 'runtime_language_mismatch' && e.subject.detail.file_language === 'javascript');
  const st = validateConfig({ adapter: 'local_service', adapter_version: '1', targets: ['local'], runtime: { path: py, sha256: 'c'.repeat(64) }, port: 7481, mode: 'static' });
  assert.doesNotThrow(() => refuseLanguageMismatch(st, rts));
});
