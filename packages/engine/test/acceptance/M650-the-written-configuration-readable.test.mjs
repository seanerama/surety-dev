// M650, the written configuration, readable (the M7 plan §3k, row M650;
// DECISIONS item 71.3, "Keep path and digest details inspectable"; D4 §4.1).
// Found on Daily Five (2026-11-30): the environment read served a version's
// number and identity and never its content, so nobody could see which
// runtime, start command or variables the current version pinned.
//
// GET …/environments/:e serves `config.declared` {mode, runtime {path,
// sha256, language or null}, start, port, env, targets, identity_method,
// static, serving, artifact, secrets: the names only}, the current version's
// content with every secret reference replaced by its name; null when no
// configuration exists.
//   (a) after a PUT the read echoes the content, `language` resolved from
//       the served runtimes when the runtime matches one (also through a
//       link to a served real path), null when it matches none;
//   (b) a secret reference: the name is served, never the reference, the
//       value or any digest (the version's secret digests are not part of
//       `declared`);
//   (c) after a supersession the current version's content and number,
//       never the superseded one's.
// The expected content is what the test wrote, never a store read.
//
// SAFETY: kernel lane; nothing is deployed, no unit, no process but the
// test's own engine. The secret values are synthetic and random, in 0600
// files of a directory outside the fixture's root (M302's form).

import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';

import { makeTempDir, removeDir } from './harness/engine.mjs';
import { sharedFixture } from './harness/gates.mjs';
import { addGitProject } from './harness/gitruns.mjs';
import { scriptedEngine } from './harness/runs.mjs';
import { configContent, putConfig } from './harness/deploy/kernel.mjs';
import { servicePublished } from './harness/deploy/static-journey.mjs';
import { adapterRead, dailyFiveV2, servedPython } from './harness/deploy/host-runtimes.mjs';

const hex = (v) => createHash('sha256').update(v).digest('hex');

async function envRead(fx, project, name) {
  const res = await fx.engine.get(`/v1/projects/${project}/environments/${name}`);
  assert.equal(res.status, 200, `the environment read of ${name} (→ ${res.status} ${res.text})`);
  return { env: res.body.environment, text: res.text };
}

async function written(fx, project, name, content) {
  const res = await putConfig(fx.engine, project, name, content);
  assert.ok([200, 201].includes(res.status), `${name}: written (→ ${res.status} ${res.text})`);
  return res.body;
}

function declaredOf(env, what) {
  const d = env.config?.declared;
  assert.ok(d && typeof d === 'object', `${what}: config.declared is served (config ${JSON.stringify(env.config)})`);
  return d;
}

// The declared content against what was written (the runtime's language apart).
function assertEchoes(d, content, language, what) {
  assert.deepEqual(d.runtime, { ...content.runtime, language }, `${what}: the runtime as written, language ${language}`);
  // The mode as the version holds it: a content that names none is a
  // service (SHAPES.md §2), served as `service` or left as written (absent).
  if (content.mode === undefined) assert.ok(d.mode === 'service' || !('mode' in d), `${what}: the mode, service (${JSON.stringify(d.mode)})`);
  else assert.equal(d.mode, content.mode, `${what}: the mode`);
  assert.deepEqual(d.start ?? null, content.start ?? null, `${what}: start`);
  assert.equal(d.port, content.port, `${what}: port`);
  assert.deepEqual(d.env, content.env, `${what}: env`);
  assert.deepEqual(d.targets, content.targets, `${what}: targets`);
  assert.equal(d.identity_method, content.identity_method, `${what}: identity_method`);
  assert.deepEqual(d.artifact, content.artifact, `${what}: artifact`);
  assert.deepEqual(d.secrets, Object.keys(content.secrets ?? {}), `${what}: the secrets' names only`);
}

describe('M650 the written configuration, readable', () => {
  const shared = sharedFixture();
  const J = {};
  before(async () => {
    J.dir = makeTempDir('m650-secrets');
    J.value = `surety-m650-${randomBytes(24).toString('base64url')}`;
    const file = join(J.dir, 'app');
    writeFileSync(file, `${J.value}\n`);
    chmodSync(file, 0o600);
    J.fx = await scriptedEngine(shared.context, { start: false });
    await J.fx.start({ args: ['--secret-file', `deploy/app_token=${file}`] });
    J.project = (await addGitProject(J.fx, { tier: 'T1' })).id;
    J.read = await adapterRead(J.fx.engine);
  });
  after(async () => {
    await shared.cleanup();
    removeDir(J.dir);
  });

  test('(a) after a PUT the read echoes the content; the runtime\'s language resolved from the served runtimes, null when it matches none', async () => {
    const node = J.read.runtime;
    const nodeContent = configContent({ runtime: { path: node.path, sha256: node.sha256 }, start: [node.path, 'server.js'], port: 8091, env: { GREETING: 'hello' }, artifact: { exclude: ['docs/'] } });
    await written(J.fx, J.project, 'node-env', nodeContent);
    assertEchoes(declaredOf((await envRead(J.fx, J.project, 'node-env')).env, '(a) node'), nodeContent, 'javascript', '(a) node');

    const py = servedPython(J.read);
    const pyContent = dailyFiveV2(py, { serving: { root: 'public', entry: 'index.html' } });
    await written(J.fx, J.project, 'local', pyContent);
    const pyDeclared = declaredOf((await envRead(J.fx, J.project, 'local')).env, '(a) python');
    assertEchoes(pyDeclared, pyContent, 'python', '(a) Daily Five v2');
    assert.deepEqual(pyDeclared.serving, { root: 'public', entry: 'index.html' }, '(a) the serving root and entry');
    assert.equal(pyDeclared.static ?? null, null, '(a) no static part in service mode');

    const link = '/usr/bin/python3';
    if (existsSync(link) && link !== py.path && realpathSync(link) === py.path) {
      const linked = dailyFiveV2(py, { runtime: { path: link, sha256: py.sha256 }, start: [link, 'server.py'] });
      await written(J.fx, J.project, 'linked', linked);
      const d = declaredOf((await envRead(J.fx, J.project, 'linked')).env, '(a) link');
      assertEchoes(d, linked, 'python', `(a) ${link}, a link to the served ${py.path}: the path as written, the language resolved`);
    }

    const unserved = configContent({ runtime: { path: '/nonexistent/surety-m650/runtime', sha256: '3'.repeat(64) }, start: ['/nonexistent/surety-m650/runtime', 'start.sh'] });
    await written(J.fx, J.project, 'unserved', unserved);
    assertEchoes(declaredOf((await envRead(J.fx, J.project, 'unserved')).env, '(a) unserved'), unserved, null, '(a) a runtime no served entry matches: language null');

    const stat = configContent({ mode: 'static', start: undefined, runtime: { path: node.path, sha256: node.sha256 }, port: 8092 });
    await written(J.fx, J.project, 'site', stat);
    const sd = declaredOf((await envRead(J.fx, J.project, 'site')).env, '(a) static');
    assert.equal(sd.mode, 'static');
    assert.deepEqual(sd.static, { root: '.', entry: 'index.html' }, '(a) static: the root and entry with their defaults, as the version holds them');
    assert.equal(sd.start ?? null, null, '(a) static: no start command');
    assert.equal(sd.runtime.language, 'javascript');
  });

  test('(b) a secret reference: its name is served, never the reference, its value or a digest', async () => {
    const node = J.read.runtime;
    const content = configContent({ runtime: { path: node.path, sha256: node.sha256 }, start: [node.path, 'server.js'], secrets: { APP_TOKEN: 'deploy/app_token' }, check_secrets: ['deploy/app_token'] });
    await written(J.fx, J.project, 'secretive', content);
    const { env, text } = await envRead(J.fx, J.project, 'secretive');
    const d = declaredOf(env, '(b)');
    assert.deepEqual(d.secrets, ['APP_TOKEN'], `(b) the variable's name only (${JSON.stringify(d.secrets)})`);
    const said = JSON.stringify(d);
    assert.ok(!said.includes('deploy/app_token'), `(b) declared never serves the reference (${said})`);
    assert.doesNotMatch(said, /hmac-sha256:|sha256:[0-9a-f]{64}/, '(b) declared serves no secret digest');
    for (const needle of [J.value, hex(J.value)]) assert.ok(!text.includes(needle), '(b) the environment read holds neither the value nor its unkeyed SHA-256');
  });

  test('(c) after a supersession: the current version\'s content and number, never the superseded one\'s', async () => {
    const node = J.read.runtime;
    const v1 = configContent({ runtime: { path: node.path, sha256: node.sha256 }, start: [node.path, 'server.js'], port: 8101, env: { STAGE: 'one' } });
    const v2 = configContent({ runtime: { path: node.path, sha256: node.sha256 }, start: [node.path, 'lib/greeting.js'], port: 8102, env: { STAGE: 'two' } });
    assert.equal((await written(J.fx, J.project, 'moving', v1)).config.version, 1);
    const before = declaredOf((await envRead(J.fx, J.project, 'moving')).env, '(c) v1');
    assertEchoes(before, v1, 'javascript', '(c) v1 current');
    assert.equal((await written(J.fx, J.project, 'moving', v2)).config.version, 2);
    const { env } = await envRead(J.fx, J.project, 'moving');
    assert.equal(env.config.version, 2, '(c) the current version is 2');
    const d = declaredOf(env, '(c) v2');
    assertEchoes(d, v2, 'javascript', '(c) v2 current');
    assert.notDeepEqual([d.port, d.env, d.start], [v1.port, v1.env, v1.start], '(c) never the superseded version\'s content');
  });

  test('(a) no configuration: declared absent (null)', async () => {
    const fx = await scriptedEngine(shared.context);
    const { p } = await servicePublished(fx);
    const { env } = await envRead(fx, p.id, 'alpha');
    assert.equal(env.config?.version ?? null, null, `the specification's environment, never configured (${JSON.stringify(env.config)})`);
    assert.equal(env.config?.declared ?? null, null, 'nothing declared is served');
  });
});
