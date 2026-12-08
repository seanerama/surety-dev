// The static-site journey on a real cluster (row M624 (a), (b); the M7 plan
// §3c; QUALIFICATION-BOOTSTRAP.md; SEAM.md §§590, 594), taken out of M624's
// test so another row (M663 (b), the regression control) runs the same
// journey on a cluster of its own. Both functions take an already-running
// cluster and assert as they go, exactly as M624 did; neither creates or
// removes a cluster, a container or an engine. Never the owner's cluster:
// the caller passes an admin kubeconfig of a disposable cluster it made.
//
//   applyOwnerBootstrap(...)  (a) the procedure's four owner steps, word for
//                             word, writing the scoped kubeconfig `out`
//                             (mode 600); returns {scoped, secrets}.
//   runStaticSiteJourney(...) (b) with a STARTED sandbox engine (`fx`, its
//                             real adapters, e.g. realAdapterStarts + start
//                             with REAL_ADAPTER): the scoped kubeconfig
//                             registered, a static site built with real
//                             workspace checks, the connection check, the
//                             qualification, the deploy with the real serving
//                             check, logs, the relay on 127.0.0.1, the
//                             teardown; returns the recorded facts.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';

import { GOVERNED_FILE, acceptance, checkProject, defPath, executionsOf, governedText, installCheckProgram, installIndexedPlan, qualifyRunnerByFixture, smoke } from '../checks/fixtures.mjs';
import { consume, decisionsOn } from '../decisions.mjs';
import { permittedEdit, roleThat, runToEnd, waitForCandidates } from '../gitruns.mjs';
import { changePolicy } from '../journal.mjs';
import { withStore } from '../store.mjs';
import { ticksUntil, requestLong } from './host.mjs';
import { candidateRow, deploy, operationsOf } from './kernel.mjs';
import { KUBERNETES } from './kubernetes.mjs';
import { SITE } from './static.mjs';

const sha = (b) => createHash('sha256').update(b).digest('hex');
const run = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: 'utf8', timeout: 600_000, ...opts });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
const get = (port, path) =>
  new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, path, agent: false, timeout: 10_000 }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, bytes: Buffer.concat(chunks) }));
    });
    req.on('error', (e) => resolve({ status: null, error: e.code }));
    req.end();
  });
// The `bash` blocks of the procedure headed "# owner step", in order.
const ownerSteps = (markdown) => [...markdown.matchAll(/```bash\n([\s\S]*?)```/g)].map((m) => m[1]).filter((b) => /^# owner step \d+/.test(b));

// The engine's static serving check's key (D4 §13.2).
export const SERVE_KEY = 'surety-static-serving';

// An admin kubectl runner on the disposable cluster: `kc(...args)`.
export const adminKubectl = ({ kubectl, admin, adminContext = 'default', kenv }) => (...args) => run(kubectl, [`--kubeconfig=${admin}`, `--context=${adminContext}`, ...args], { env: kenv });

// (a) The owner's bootstrap of QUALIFICATION-BOOTSTRAP.md, word for word,
// on a running cluster. `secrets` gains the token and the file's prefix
// (never to be printed); `say(what, text)` prints only what holds none.
export function applyOwnerBootstrap({ doc, manifest, kubectl, admin, adminContext = 'default', kenv, clusterName, suretyContext, out, tokenDuration = '2h', secrets, say }) {
  const steps = ownerSteps(readFileSync(doc, 'utf8'));
  assert.equal(steps.length, 4, 'the procedure\'s four owner steps');
  const boot = run('bash', ['-euo', 'pipefail', '-c', steps.join('\n')], { env: { ...kenv, KUBECTL: kubectl, ADMIN_KUBECONFIG: admin, ADMIN_CONTEXT: adminContext, MANIFEST: manifest, CLUSTER_NAME: clusterName, SURETY_CONTEXT: suretyContext, OUT: out, TOKEN_DURATION: tokenDuration } });
  const token = existsSync(out) ? /token: (\S+)/.exec(readFileSync(out, 'utf8'))?.[1] : null;
  if (token) secrets.push(token, readFileSync(out).toString('base64').slice(0, 40));
  say('bootstrap stdout', boot.stdout.trim());
  assert.equal(boot.status, 0, `the bootstrap ran as written (exit ${boot.status})`);
  assert.match(boot.stdout, /the scoped credential holds exactly the everyday verbs/, "(a) the bootstrap's own check");
  assert.equal(statSync(out).mode & 0o777, 0o600);
  return { scoped: out, stdout: boot.stdout };
}

// (b) The journey on a running, bootstrapped cluster, with a started
// sandbox engine `fx`. `scoped`: the scoped kubeconfig file; `ref`: the
// deploy-secret name it is registered under; `kc`: an admin kubectl runner
// (adminKubectl) used only for the owner's foreign object and for reading
// what the teardown left. Returns the recorded facts.
export async function runStaticSiteJourney({ fx, kubectl, scoped, ref, suretyContext, location, images, kc, preview, qualification, log = () => {} }) {
  const engine = fx.engine;
  const pinnedVersion = JSON.parse(run(kubectl, ['version', '--client', '-o', 'json'], { env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent' } }).stdout).clientVersion.gitVersion;
  assert.match(pinnedVersion, /^v1\.36\./, 'the pinned kubectl is a v1.36');
  assert.equal(kc('-n', preview, 'create', 'configmap', 'someone-elses', '--from-literal=a=b').status, 0, 'the owner\'s foreign object in the deployment namespace');

  // ---- the scoped kubeconfig registered by its file ----
  const reg = await engine.post('/v1/setup/deploy-secrets', { ref, path: scoped, format: 'kubeconfig' });
  assert.equal(reg.status, 200, reg.text);
  assert.deepEqual(reg.body.secret.contexts, [suretyContext]);
  const pinned = { path: kubectl, sha256: sha(readFileSync(kubectl)) };

  // ---- the project: a static site, workspace checks run for real ----
  const prog = installCheckProgram(fx.root);
  const p = await checkProject(fx, {
    files: {
      [GOVERNED_FILE]: governedText({ protected_paths: ['.surety/checks/'], check_commands: { probe: { path: prog.program } }, runner_config: { direct: { read_paths: prog.readPaths } } }),
      [defPath('acc')]: acceptance('acc', ['R1.1'], { command: ['probe', 'exit', '0'], timeout: 120, inputs: [defPath('acc')] }),
      [defPath('smoke')]: smoke('smoke', { command: ['probe', 'exit', '0'], timeout: 120, inputs: [defPath('smoke')] }),
      ...SITE,
    },
    tier: 'T1',
  });
  await changePolicy(engine, p.id, { autonomy: 'step', observation_cadence: 10, identity_observation_every: 1 });
  await qualifyRunnerByFixture(engine);
  const plan = await installIndexedPlan(engine, p.id, { index: [{ key: 'R1', criteria: ['R1.1'] }], stages: [{ number: 1, goal: 'the first stage', implements: ['R1'] }] });
  const [stage] = plan.stages;
  fx.scripted.script(stage.work_item, [roleThat([permittedEdit()], { nominate: true })]);
  const build = await runToEnd(fx, p.id, stage.work_item, { timeoutMs: 300_000 });
  assert.deepEqual([build.outcome, build.reason_class], ['completed', 'none'], build.reason_text);
  const [candidate] = await waitForCandidates(fx, p.id);
  await ticksUntil(fx, p.id, () => {
    const latest = {};
    for (const x of executionsOf(fx.home, candidate.id)) if (['acc', 'smoke'].includes(x.key)) latest[x.key] = x;
    return ['acc', 'smoke'].every((k) => latest[k]?.status === 'recorded') ? latest : undefined;
  }, { timeoutMs: 600_000, what: "the candidate's workspace checks recorded" });

  // ---- (b) the connection check ----
  const cc = await engine.post(`/v1/projects/${p.id}/environments/alpha/connection-check`, { location, kubectl: pinned });
  assert.equal(cc.status, 200, cc.text);
  assert.equal(cc.body.failure, null, cc.text);
  assert.equal(cc.body.permissions.length, 41);
  assert.ok(cc.body.permissions.every((x) => x.allowed === true), 'every everyday verb allowed');
  assert.equal(cc.body.version_skew.minor_versions, 0, 'skew 0');
  assert.equal(cc.body.client_version, pinnedVersion, 'the pinned v1.36 kubectl');
  assert.equal(cc.body.namespaces, null);
  const absent = await engine.post(`/v1/projects/${p.id}/environments/alpha/connection-check`, { location: { ...location, context: 'mini-k3s' }, kubectl: pinned });
  assert.equal(absent.body.failure?.code, 'context_not_found', absent.text);
  assert.deepEqual(absent.body.failure.contexts, [suretyContext]);

  // ---- the location written; the engine's serving check approved as any tightening ----
  const localPort = await freePort();
  const put = await engine.request('PUT', `/v1/projects/${p.id}/environments/alpha/config`, { body: { adapter: 'kubernetes', adapter_version: '1', targets: ['app'], mode: 'static', location, kubectl: pinned, images, port: 8080, access: { method: 'port_forward', local_port: localPort }, identity_method: 'tree_digest' } });
  assert.ok([200, 201].includes(put.status), put.text);
  const proposal = withStore(fx.home, (db) => db.prepare(`SELECT * FROM "protected_proposals" WHERE "project" = ? AND "proposed_by" = 'engine'`).get(p.id));
  assert.ok(proposal, 'the engine proposed its serving check');
  const decision = await ticksUntil(fx, p.id, () => decisionsOn(fx.home, 'check_correction_tightening', proposal.id).find((d) => d.status === 'open'), { what: 'the serving check offered for approval', timeoutMs: 120_000 });
  await consume(fx, p.id, decision, 'approve');
  await ticksUntil(fx, p.id, () => withStore(fx.home, (db) => db.prepare('SELECT "status" FROM "protected_proposals" WHERE "id" = ?').get(proposal.id).status) === 'applied', { what: 'the serving check applied', timeoutMs: 120_000 });

  // ---- (b) the qualification: nine cases, with the everyday credential, in the owner's namespace ----
  const q = await requestLong(engine, 'POST', '/v1/adapters/kubernetes/qualify', { location: { ...location, allow_qualification: true }, kubectl: pinned, images }, 1_800_000);
  assert.equal(q.status, 200, q.text);
  assert.deepEqual(Object.keys(q.body).sort(), KUBERNETES.qualification_answer_keys);
  assert.equal(q.body.cases.length, 9);
  for (const c of q.body.cases) assert.deepEqual([c.case, c.result, c.control], [c.case, 'passed', 'passed']);
  assert.equal(q.body.qualified, true);

  // ---- (b) the deployment; the serving check by the real check runner ----
  await deploy(engine, p.id, candidate.id, 'alpha');
  await ticksUntil(fx, p.id, () => (candidateRow(fx.home, candidate.id).progress === 'alpha_deployed' ? true : undefined), { what: 'alpha_deployed', timeoutMs: 900_000 });
  const complete = withStore(fx.home, (db) => db.prepare(`SELECT "outcome", "serving" FROM "gate_evaluations" WHERE "candidate" = ? AND "gate_kind" = 'alpha_complete' ORDER BY rowid DESC LIMIT 1`).get(candidate.id));
  assert.equal(complete.outcome, 'satisfied');
  assert.equal(JSON.parse(complete.serving).serving_verified, true, 'serving_verified true');
  const serve = withStore(fx.home, (db) => db.prepare(`SELECT x."domain", c."kind" FROM "check_executions" x JOIN "checks" c ON c."id" = x."check" WHERE x."candidate" = ? AND c."key" = ?`).all(candidate.id, SERVE_KEY));
  assert.ok(serve.some((x) => x.kind === 'post_deploy_serving' && x.domain), 'the serving check ran in a real check domain');

  // ---- (b) logs, the relay on 127.0.0.1 only, the teardown ----
  assert.equal((await engine.post(`/v1/projects/${p.id}/environments/alpha/logs`, {})).status, 202);
  const logs = await ticksUntil(fx, p.id, async () => {
    const r = (await engine.get(`/v1/projects/${p.id}/environments/alpha/logs`)).body;
    return r.state === 'collected' || r.state === 'refused' ? r : undefined;
  }, { what: 'the logs collected', timeoutMs: 120_000 });
  assert.equal(logs.state, 'collected', JSON.stringify(logs));
  const relay = await engine.post(`/v1/projects/${p.id}/environments/alpha/relay`, {});
  assert.ok([200, 201].includes(relay.status), relay.text);
  const listen = run('ss', ['-ltnH', `sport = :${localPort}`]).stdout.trim();
  assert.ok(listen !== '' && listen.split('\n').every((l) => /\s127\.0\.0\.1:\d+\s/.test(l)), `the relay listens on 127.0.0.1 only (${listen})`);
  const page = await get(localPort, '/');
  assert.equal(page.status, 200);
  assert.equal(page.bytes.toString(), SITE['index.html'], 'the entry page through the relay');
  assert.equal((await engine.request('DELETE', `/v1/projects/${p.id}/environments/alpha/relay`)).status, 200);
  assert.equal((await engine.post(`/v1/projects/${p.id}/environments/alpha/teardown`, {})).status, 202);
  await ticksUntil(fx, p.id, () => operationsOf(fx.home, p.id, 'teardown').find((o) => withStore(fx.home, (db) => db.prepare('SELECT "state" FROM "deploy_journal_state" WHERE "operation" = ?').get(o.id)?.state) === 'finalized'), { what: 'the teardown finalized', timeoutMs: 300_000 });
  for (let i = 0; i < 90 && kc('-n', preview, 'get', 'pods,replicasets.apps', '-o', 'name').stdout.trim() !== ''; i++) await sleep(1000);
  const left = kc('-n', preview, 'get', 'configmaps,deployments.apps,replicasets.apps,services,pods', '-o', 'name').stdout.trim().split('\n').filter((n) => n !== '' && !n.endsWith('kube-root-ca.crt'));
  assert.deepEqual(left, ['configmap/someone-elses'], 'the teardown left the foreign ConfigMap only');
  const namespaces = kc('get', 'namespace', preview, qualification, '-o', 'name').stdout.trim().split('\n');
  assert.deepEqual(namespaces.sort(), [`namespace/${preview}`, `namespace/${qualification}`].sort(), 'both namespaces remain');
  log('journey done', { project: p.id, candidate: candidate.id });

  return {
    project: p.id,
    candidate: candidate.id,
    pinned: { ...pinned, version: pinnedVersion },
    connection: { permissions: cc.body.permissions.length, allowed: cc.body.permissions.every((x) => x.allowed === true), skew: cc.body.version_skew.minor_versions, client_version: cc.body.client_version, data_verbs: cc.body.data_verbs ?? null, absent_context: absent.body.failure?.code ?? null },
    qualification: { qualified: q.body.qualified, cases: q.body.cases.length },
    serving_verified: JSON.parse(complete.serving).serving_verified,
    logs: logs.state,
    relay: { port: localPort, listen, page_status: page.status },
    teardown: { left, namespaces: namespaces.sort() },
  };
}
