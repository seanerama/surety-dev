// M649, a start file in one language and a runtime in another, refused when
// written (the M7 plan §3k, row M649; DECISIONS item 71.3; D4 §4.1). Found on
// Daily Five (2026-11-30): configuration v1 paired the local adapter's Node
// with `server.py`; nothing refused it until the deployment, two attempts
// reconciled partial and the owner retried twice.
//
// PUT …/environments/:e/config: `start[1]`'s extension belonging to exactly
// one served runtime language, and the pinned `runtime.path` resolving (real
// path) to a served runtime of another language, is answered 422
// `config_invalid` `{field: 'start', reason: 'runtime_language_mismatch',
// detail}` naming the file, its language and the runtime's; nothing is
// written (no environment, no version, no event of the configuration: the
// one event is D1 §11.1's `api.act` audit of the refused request).
//   (a) Node + server.py refused (Daily Five v1);
//   (b) Python + app.mjs refused (also through the /usr/bin/python3 link,
//       which resolves to a served real path);
//   (c) Python + server.py with env.DATA_DIR accepted (Daily Five v2's
//       shape), its `config.declared` read back (M650);
//   (d) an extension no served runtime claims (start.sh), and a runtime path
//       matching no served runtime, are not refused on language; static mode
//       is untouched;
//   (e) the refusal is a validation outcome in the response body: no
//       decision, no blocker, no work.
//
// The served identities are the adapter read's (GET /v1/adapters/
// local_service, row M648), read at test time. A host without a Python 3
// fails (b) and (c) naming that fact (a skip is not a pass).
//
// SAFETY: kernel lane; nothing is deployed, no unit, no process but the
// test's own engine.

import assert from 'node:assert/strict';
import { existsSync, realpathSync } from 'node:fs';
import { after, before, describe, test } from 'node:test';

import { eventsSince, maxEventSeq } from './harness/fixtures.mjs';
import { sharedFixture } from './harness/gates.mjs';
import { addGitProject } from './harness/gitruns.mjs';
import { scriptedEngine } from './harness/runs.mjs';
import { withStore } from './harness/store.mjs';
import { configContent, putConfig } from './harness/deploy/kernel.mjs';
import { adapterRead, dailyFiveV1, dailyFiveV2, servedPython } from './harness/deploy/host-runtimes.mjs';

// The engine's Node by the identity `runtime` serves (row M648 (a): the
// `node` entry of runtimes[] equals it; M648 asserts that equality).
const servedNode = (read) => read.runtime;

const all = (home, sql, ...p) => withStore(home, (db) => db.prepare(sql).all(...p));
const environmentNamed = (home, project, name) => all(home, 'SELECT * FROM "environments" WHERE "project" = ? AND "name" = ?', project, name)[0];
const versionsOf = (home, project, name) => all(home, 'SELECT c."version" FROM "environment_configs" c JOIN "environments" e ON e."id" = c."environment" WHERE e."project" = ? AND e."name" = ? ORDER BY c."version"', project, name).map((r) => r.version);
const decisionsOf = (home, project) => all(home, 'SELECT "id", "kind", "status" FROM "decisions" WHERE "project" = ? ORDER BY rowid', project);
const workOf = (home, project) => all(home, 'SELECT "id", "kind", "status", "blocker" FROM "work_items" WHERE "project" = ? ORDER BY rowid', project);

describe('M649 a start file and a runtime of different languages, refused when written', () => {
  const shared = sharedFixture();
  const J = {};
  before(async () => {
    J.fx = await scriptedEngine(shared.context);
    J.project = (await addGitProject(J.fx, { tier: 'T1' })).id;
    J.read = await adapterRead(J.fx.engine);
  });
  after(() => shared.cleanup());

  let n = 0;
  // A PUT refused for the language mismatch, with nothing written; returns the refusal.
  async function refused(content, { file, fileLanguage, runtimeLanguage, name, what }) {
    const { fx, project } = J;
    const env = name ?? `mismatch-${++n}`;
    const versionsBefore = versionsOf(fx.home, project, env);
    const decisionsBefore = decisionsOf(fx.home, project);
    const workBefore = workOf(fx.home, project);
    const seq = maxEventSeq(fx.home);
    const res = await putConfig(fx.engine, project, env, content);
    assert.deepEqual(
      [res.status, res.body?.code, res.body?.subject?.field, res.body?.subject?.reason],
      [422, 'config_invalid', 'start', 'runtime_language_mismatch'],
      `${what}: refused config_invalid {field: start, reason: runtime_language_mismatch} (→ ${res.status} ${res.text})`,
    );
    const detail = res.body.subject.detail;
    assert.ok(detail !== undefined && detail !== null, `${what}: the refusal carries its detail (${res.text})`);
    const said = typeof detail === 'string' ? detail : JSON.stringify(detail);
    for (const word of [file, fileLanguage, runtimeLanguage]) assert.ok(said.includes(word), `${what}: the detail names ${word} (${said})`);
    // Nothing written: no environment (when new), no version, no event; no decision and no blocker (e).
    if (versionsBefore.length === 0) assert.equal(environmentNamed(fx.home, project, env), undefined, `${what}: no environment written`);
    assert.deepEqual(versionsOf(fx.home, project, env), versionsBefore, `${what}: no configuration version written`);
    // No event but the audit of the refused request itself (D1 §11.1: every
    // mutating request, refusals included, writes `api.act`).
    const events = eventsSince(fx.home, seq);
    assert.deepEqual(events.map((e) => e.type).filter((type) => type !== 'api.act'), [], `${what}: no event of the configuration (${JSON.stringify(events.map((e) => e.type))})`);
    for (const e of events.filter((x) => x.type === 'api.act')) assert.equal(JSON.parse(e.payload).status, 422, `${what}: the one audit is of the refusal (${e.payload})`);
    assert.deepEqual(decisionsOf(fx.home, project), decisionsBefore, `${what}: no decision raised`);
    assert.deepEqual(workOf(fx.home, project), workBefore, `${what}: no work item and no blocker`);
    return res;
  }

  async function accepted(name, content, what) {
    const res = await putConfig(J.fx.engine, J.project, name, content);
    assert.ok([200, 201].includes(res.status), `${what}: written (→ ${res.status} ${res.text})`);
    assert.match(res.body?.config?.config_identity ?? '', /^sha256:[0-9a-f]{64}$/, `${what}: a version with its identity`);
    return res.body;
  }

  test('(a) Daily Five v1, the engine\'s Node with server.py: refused when written, nothing written', async () => {
    const node = servedNode(J.read);
    await refused(dailyFiveV1(node), { file: 'server.py', fileLanguage: 'python', runtimeLanguage: 'javascript', what: '(a) node + server.py' });
  });

  test('(b) Python with app.mjs: refused, by the real path and through the /usr/bin/python3 link', async () => {
    const py = servedPython(J.read);
    await refused(dailyFiveV2(py, { start: [py.path, 'app.mjs'] }), { file: 'app.mjs', fileLanguage: 'javascript', runtimeLanguage: 'python', what: '(b) python + app.mjs' });
    const link = '/usr/bin/python3';
    if (existsSync(link) && realpathSync(link) === py.path && link !== py.path) {
      await refused(dailyFiveV2(py, { runtime: { path: link, sha256: py.sha256 }, start: [link, 'app.mjs'] }), { file: 'app.mjs', fileLanguage: 'javascript', runtimeLanguage: 'python', what: `(b) ${link} (→ ${py.path}) + app.mjs` });
    }
  });

  test('(a), (b) a refusal of a new version of an existing environment writes nothing either', async () => {
    const node = servedNode(J.read);
    const py = servedPython(J.read);
    await accepted('kept', dailyFiveV2(py), 'the existing environment, v2');
    await refused(dailyFiveV1(node), { name: 'kept', file: 'server.py', fileLanguage: 'python', runtimeLanguage: 'javascript', what: 'Daily Five v1 over v2' });
    assert.deepEqual(versionsOf(J.fx.home, J.project, 'kept'), [1], 'kept has its one version');
  });

  test('(c) Daily Five v2, Python with server.py and DATA_DIR: accepted, and its declared content read back', async () => {
    const py = servedPython(J.read);
    const content = dailyFiveV2(py);
    const body = await accepted('local', content, '(c) python + server.py + DATA_DIR');
    assert.equal(body.config.version, 1);
    const res = await J.fx.engine.get(`/v1/projects/${J.project}/environments/local`);
    assert.equal(res.status, 200, res.text);
    const declared = res.body.environment?.config?.declared;
    assert.ok(declared && typeof declared === 'object', `config.declared is served (${JSON.stringify(res.body.environment?.config)})`);
    assert.deepEqual(declared.runtime, { path: py.path, sha256: py.sha256, language: 'python' }, 'the pinned runtime, its language resolved');
    assert.deepEqual([declared.start, declared.port, declared.env], [content.start, content.port, { DATA_DIR: '/surety/state' }], 'start, port and env as written');
  });

  test('(d) an extension no runtime claims and a runtime no served entry matches are not refused on language; static mode untouched', async () => {
    const node = servedNode(J.read);
    await accepted('shell-start', configContent({ runtime: { path: node.path, sha256: node.sha256 }, start: [node.path, 'start.sh'] }), '(d) node + start.sh');
    // A runtime path matching no served runtime: not refused on language (today's checks only, at the request).
    await accepted('unserved', configContent({ runtime: { path: '/nonexistent/surety-m649/python3', sha256: '1'.repeat(64) }, start: ['/nonexistent/surety-m649/python3', 'server.py'] }), '(d) an unserved runtime + server.py');
    await accepted('unserved-js', configContent({ runtime: { path: '/bin/sh', sha256: '2'.repeat(64) }, start: ['/bin/sh', 'app.mjs'] }), '(d) /bin/sh (no served runtime) + app.mjs');
    // Static mode: no start command, untouched by the rule.
    const st = await accepted('static', configContent({ mode: 'static', start: undefined, runtime: { path: node.path, sha256: node.sha256 } }), '(d) static mode');
    assert.equal(st.config.version, 1);
    const withStart = await putConfig(J.fx.engine, J.project, 'static-start', configContent({ mode: 'static', start: [node.path, 'server.py'] }));
    assert.deepEqual([withStart.status, withStart.body?.subject?.field], [422, 'start'], `static mode with a start command: today's refusal (${withStart.text})`);
    assert.notEqual(withStart.body?.subject?.reason, 'runtime_language_mismatch', 'not the language rule');
  });

  test('(e) the refusal is a validation outcome in the response body, never a decision or a blocker', async () => {
    const node = servedNode(J.read);
    const res = await refused(dailyFiveV1(node), { file: 'server.py', fileLanguage: 'python', runtimeLanguage: 'javascript', what: '(e)' });
    assert.equal(res.body.decision ?? null, null, 'the body names no decision');
    assert.ok(typeof res.body.reason === 'string' || typeof res.body.what_to_do === 'string', `a refusal body (${res.text})`);
    assert.deepEqual(decisionsOf(J.fx.home, J.project).filter((d) => d.status === 'open'), [], 'no open decision in the project');
  });
});
