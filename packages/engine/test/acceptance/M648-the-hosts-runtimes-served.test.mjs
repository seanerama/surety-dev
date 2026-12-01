// M648, the host's runtimes and the service filesystem, served (the M7 plan
// §3k, row M648; DECISIONS item 71.3; D4 §4.1; SHAPES.md §1). Found on Daily
// Five (2026-11-30): GET /v1/adapters/local_service served the engine's own
// Node as the only runtime and nothing about the service's filesystem, so
// the owner paired that Node with server.py until a configuration pinned
// /usr/bin/python3.12 and DATA_DIR=/surety/state by hand.
//
//   (a) `runtimes[]` leads with the engine's node (`id 'node'`, `language
//       'javascript'`, `extensions ['.js','.mjs','.cjs']`, `source
//       'engine'`), its path, SHA-256 and version those `runtime` serves;
//   (b) every Python 3 at `/usr/bin/python3`, `/usr/local/bin/python3` and
//       `/usr/bin/python3.N`, one entry per real path, its id the real
//       path's basename, its digest and version what this test reads from
//       the file itself (resolved, hashed, `--version` run by the test); a
//       candidate the host lacks is absent; on a host with none, no python
//       entry, and the test records that (no skip);
//   (c) a configuration pinning a served Python identity (path, sha256,
//       start[0]) passes `checkRuntime` at the deployment request (and the
//       same with another digest is refused naming runtime.sha256, so the
//       check ran on that path);
//   (d) `service_filesystem` as the row states it (the service profile's
//       /surety/app read-only, /surety/state, /surety/home and /tmp
//       volatile, lost on replacement and teardown);
//   (e) the read is a read: nothing is written to the store across reads,
//       the answers are equal, and every entry carries a version or null
//       with `version_unknown_reason`.
//
// Not observable here (the Builder's unit test host-runtimes.test.mjs holds
// them): which files the read opens, the `--version` timeout itself, and a
// failing `--version` (no such interpreter can be placed at a candidate path
// without writing the host's /usr/bin).
//
// SAFETY: kernel lane, the scripted deployment adapter; no unit, no
// systemctl; the only processes are the test's own engine and the host's
// python3 run with `--version` and a 5 s timeout.

import assert from 'node:assert/strict';
import { readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { after, before, describe, test } from 'node:test';

import { eventsSince, maxEventSeq } from './harness/fixtures.mjs';
import { sharedFixture } from './harness/gates.mjs';
import { scriptedEngine } from './harness/runs.mjs';
import { configContent, configure, deploy, deployable, requestDeployment } from './harness/deploy/kernel.mjs';
import { PYTHON_N, SERVER_PY, adapterRead, hostPythons, servedNode, servedOf, servedPython, sha256File } from './harness/deploy/host-runtimes.mjs';

const SERVICE_FILESYSTEM = Object.freeze({
  app_dir: '/surety/app',
  app_writable: false,
  writable: [
    { path: '/surety/state', persistent: false },
    { path: '/surety/home', persistent: false },
    { path: '/tmp', persistent: false },
  ],
  lost_on: ['replacement', 'teardown'],
});

describe('M648 the host\'s runtimes and the service filesystem, served', () => {
  const shared = sharedFixture();
  const J = {};
  before(async () => {
    J.fx = await scriptedEngine(shared.context);
    J.host = hostPythons();
    J.seq0 = maxEventSeq(J.fx.home);
    J.reads = [];
    for (let i = 0; i < 3; i++) J.reads.push(await adapterRead(J.fx.engine));
    J.seq1 = maxEventSeq(J.fx.home);
    J.read = J.reads[0];
  });
  after(() => shared.cleanup());

  test('(a) node is always present, first, and equals runtime', () => {
    const r = J.read;
    assert.ok(Array.isArray(r.runtimes) && r.runtimes.length >= 1, `runtimes[] is served (${JSON.stringify(r)})`);
    const [first] = r.runtimes;
    assert.deepEqual(
      [first.id, first.language, first.extensions, first.source],
      ['node', 'javascript', ['.js', '.mjs', '.cjs'], 'engine'],
      `the first entry is the engine's own node (${JSON.stringify(first)})`,
    );
    assert.equal(servedNode(r), first, 'one node entry, the first');
    assert.deepEqual([first.path, first.sha256, first.version], [r.runtime.path, r.runtime.sha256, r.runtime.version], `node's identity is the one runtime serves (runtime ${JSON.stringify(r.runtime)})`);
    const exe = `/proc/${J.fx.engine.pid}/exe`;
    assert.equal(realpathSync(first.path), readlinkSync(exe), "the path is the binary the engine's own process runs");
    assert.equal(first.sha256, sha256File(exe), "its SHA-256 is the engine's own binary's");
    assert.equal(servedOf(r, 'javascript').length, 1, 'no other javascript runtime is served');
  });

  test('(b) every Python 3 at the candidate paths, one entry per real path, with the digest and version the test reads itself', (t) => {
    const r = J.read;
    const served = servedOf(r, 'python');
    t.diagnostic(`host candidates ${JSON.stringify(J.host.candidates)}; absent ${JSON.stringify(J.host.absent)}`);
    t.diagnostic(`host pythons ${JSON.stringify(J.host.found.map((p) => ({ path: p.path, candidates: p.candidates, version_output: p.version_output, sha256: p.sha256 })))}`);
    t.diagnostic(`served python ${JSON.stringify(served)}`);
    assert.deepEqual(r.runtimes.map((x) => x.language).filter((l) => l !== 'javascript' && l !== 'python'), [], 'no runtime of another language');
    if (J.host.found.length === 0) {
      t.diagnostic('HOST FACT: this host has no python3 at the candidate paths; the list must carry no python entry');
      assert.deepEqual(served, [], 'no python entry on a host without one');
      return;
    }
    assert.deepEqual(served.map((p) => p.path).sort(), J.host.found.map((p) => p.path).sort(), 'one entry per real path the candidates resolve to, and no other');
    assert.equal(new Set(served.map((p) => p.path)).size, served.length, 'no real path twice');
    for (const p of J.host.found) {
      const s = served.find((x) => x.path === p.path);
      assert.deepEqual(
        [s.id, s.language, s.extensions, s.source, s.path, s.sha256],
        [p.id, 'python', ['.py'], 'host', p.path, p.sha256],
        `${p.path} (from ${p.candidates.join(', ')}): id the real path's basename, the file's own SHA-256 (${JSON.stringify(s)})`,
      );
      assert.match(s.id, PYTHON_N, 'the id names python3.N');
      if (p.version === null) {
        assert.equal(s.version, null, `${p.path} printed no version the test can read (${JSON.stringify(p.version_output)}): served null`);
        assert.ok(typeof s.version_unknown_reason === 'string' && s.version_unknown_reason.length > 0, 'with its reason');
      } else {
        // "version as --version prints it": the number it prints (the
        // Builder's `3.12.3`), or the line itself (`Python 3.12.3`).
        assert.ok([p.version, p.version_output].includes(s.version), `the version ${p.path} prints (${p.version_output}): served ${JSON.stringify(s.version)}`);
        assert.equal(s.version_unknown_reason ?? null, null, 'no unknown reason beside a version');
      }
    }
    for (const c of J.host.absent) assert.ok(!served.some((s) => s.path === c), `${c}, absent on this host, is absent from the list`);
  });

  test('(c) a configuration pinning a served Python identity passes checkRuntime at the deployment request', async () => {
    const py = servedPython(J.read);
    const fx = await scriptedEngine(shared.context);
    const ctx = await deployable(fx, { files: { 'server.py': SERVER_PY }, config: { runtime: { path: py.path, sha256: py.sha256 }, start: [py.path, 'server.py'], env: { DATA_DIR: '/surety/state' } } });
    // Another digest of the same path, in another environment: refused naming runtime.sha256, so checkRuntime examined the Python file.
    await configure(fx.engine, ctx.project, 'other', configContent({ runtime: { path: py.path, sha256: '0'.repeat(64) }, start: [py.path, 'server.py'] }));
    const wrong = await requestDeployment(fx.engine, ctx.project, ctx.candidate.id, 'other');
    assert.deepEqual([wrong.status, wrong.body?.code, wrong.body?.subject?.field], [422, 'config_invalid', 'runtime.sha256'], `the Python path with another digest is refused at the request (${wrong.text})`);
    const issued = await deploy(fx.engine, ctx.project, ctx.candidate.id, ctx.env.name);
    assert.equal(issued.authorization.status, 'issued', 'the served Python identity passes: the request is authorized');
  });

  test('(d) service_filesystem: the profile\'s app directory read-only, its three volatile directories, lost on replacement and teardown', () => {
    assert.deepEqual(J.read.service_filesystem, SERVICE_FILESYSTEM, `served ${JSON.stringify(J.read.service_filesystem)}`);
  });

  test('(e) the read is a read: nothing written, the same answer each time, every version known or null with its reason', () => {
    assert.deepEqual(eventsSince(J.fx.home, J.seq0).map((e) => e.type), [], 'no event across three reads');
    assert.equal(J.seq1, J.seq0);
    assert.deepEqual(J.reads[1], J.reads[0], 'the second read equals the first');
    assert.deepEqual(J.reads[2], J.reads[0], 'the third read equals the first');
    assert.ok(Array.isArray(J.read.runtimes), 'runtimes[] is served');
    for (const r of J.read.runtimes) {
      assert.ok(typeof r.path === 'string' && r.path.startsWith('/') && /^[0-9a-f]{64}$/.test(r.sha256 ?? ''), `never an empty identity (${JSON.stringify(r)})`);
      assert.equal(sha256File(r.path), r.sha256, `${r.path}: the served digest is the file's`);
      if (r.version === null) assert.ok(typeof r.version_unknown_reason === 'string' && r.version_unknown_reason.length > 0, `a null version carries its reason (${JSON.stringify(r)})`);
      else assert.ok(typeof r.version === 'string' && r.version.length > 0, `a version is a string (${JSON.stringify(r)})`);
    }
  });
});
