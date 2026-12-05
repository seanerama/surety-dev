// M624, a static site on a disposable cluster, end to end (slice 52; sandbox
// lane). The M7 plan §3c M624 (DRAFT 1); D4 §2.6, §13.2;
// QUALIFICATION-BOOTSTRAP.md; RECORD-k8s-followup.md (the disposable-cluster
// results of 5b630a5f); SEAM.md §§582, 589. Adapted from the Builder's
// hand-run journey `test/unit/kubernetes-k3s-scoped.sandbox.mjs` (5b630a5f),
// held here as the Verifier's own.
//
// (a) a k3s-in-docker cluster this test creates; the bootstrap of
//     QUALIFICATION-BOOTSTRAP.md applied as written: the scoped
//     ServiceAccount holds exactly the everyday verbs (the bootstrap's own
//     check);
// (b) the connection check (41 permissions allowed, skew 0, the pinned
//     v1.36 kubectl; context_not_found for an absent context), the
//     qualification (nine cases), a deploy with the serving check through the
//     real check runner (serving_verified true), logs, the relay (the entry
//     page on 127.0.0.1 only), the teardown (a foreign ConfigMap and both
//     namespaces left);
// (c) the cluster removed: nothing of the test's left (no container, no
//     kubeconfig file, no unit).
//
// GATED. It runs only with SURETY_K8S_SANDBOX=1, on a host with at least
// 6 GiB available and no other agent's work beside it (the owner's rule of
// 2026-10-29 for this slice). Without the gate it FAILS, naming the gate: a
// row not run is never a pass, and never a skip. Never the owner's cluster:
// the one container is named surety-k3s-<SURETY_K8S_TAG, default k8v>, its
// API published on 127.0.0.1 only, removed by that exact name; no context of
// any ~/.kube/config is read; no Secret's value is read; no kubeconfig,
// token or certificate is printed.
//
// Inputs (defaults are the evidence batch of 2026-10-29 and the pinned
// kubectl): SURETY_K8S_BOOTSTRAP, SURETY_K8S_MANIFEST, SURETY_K8S_KUBECTL,
// SURETY_K8S_K3S_IMAGE.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';

import { GOVERNED_FILE, acceptance, checkProject, defPath, executionsOf, governedText, installCheckProgram, installIndexedPlan, qualifyRunnerByFixture, smoke } from './harness/checks/fixtures.mjs';
import { consume, decisionsOn } from './harness/decisions.mjs';
import { candidateRow, deploy, homeHash, operationsOf } from './harness/deploy/kernel.mjs';
import { REAL_ADAPTER, realAdapterStarts, requestLong, ticksUntil } from './harness/deploy/host.mjs';
import { SITE } from './harness/deploy/static.mjs';
import { KUBERNETES } from './harness/deploy/kubernetes.mjs';
import { permittedEdit, roleThat, runToEnd, waitForCandidates } from './harness/gitruns.mjs';
import { changePolicy } from './harness/journal.mjs';
import { sandboxEngine } from './harness/sandbox/lane.mjs';
import { withStore } from './harness/store.mjs';

const GATE = 'SURETY_K8S_SANDBOX';
const EVIDENCE = '/home/smahoney/surety-evidence/batch-2026-10-29/kubernetes';
const DOC = process.env.SURETY_K8S_BOOTSTRAP ?? join(EVIDENCE, 'QUALIFICATION-BOOTSTRAP.md');
const MANIFEST = process.env.SURETY_K8S_MANIFEST ?? join(EVIDENCE, 'proposed-scoped-credential.yaml');
const KUBECTL = process.env.SURETY_K8S_KUBECTL ?? '/home/smahoney/surety-tools/kubectl/v1.36.6/kubectl';
const K3S = process.env.SURETY_K8S_K3S_IMAGE ?? 'rancher/k3s:v1.36.5-k3s1';
const TAG = process.env.SURETY_K8S_TAG ?? 'k8v';
const CONTAINER = `surety-k3s-${TAG}`;
const IMAGES = {
  init: 'docker.io/library/busybox:1.37@sha256:a7dbc319b1438115a207e11930dc4bb3e643dcb3ec0bdd694bb36cd8fad289ec',
  runtime: 'docker.io/library/node:22-alpine@sha256:fe4f6d74e20370acb04ad889077d14d0f64a9c8ea6a42bc60cddf1e844699914',
};
const CLUSTER_NAME = `${TAG}-sandbox`;
const SURETY_CONTEXT = `${TAG}-sandbox-surety`;
const PREVIEW = 'surety-preview';
const QUAL = 'surety-qualification';
const SERVE_KEY = 'surety-static-serving';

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
const containerExists = () => run('docker', ['ps', '-a', '--filter', `name=^${CONTAINER}$`, '--format', '{{.Names}}']).stdout.trim() === CONTAINER;

test('M624 (a), (b), (c) a static site on a disposable k3s cluster: bootstrap, check, qualification, deploy with the real serving check, logs, relay, teardown, the cluster removed', { timeout: 3_600_000 }, async (t) => {
  // ---- the gate: a failure naming it, never a skip ----
  assert.equal(process.env[GATE], '1', `M624 runs only with ${GATE}=1 on a host with at least 6 GiB available and no other agent's work beside it (the sandbox row of the static-site Kubernetes preview, slice 52). It was not run: this is a failure, not a pass.`);
  const memKiB = Number(/MemAvailable:\s+(\d+)/.exec(readFileSync('/proc/meminfo', 'utf8'))?.[1] ?? 0);
  assert.ok(memKiB >= 6 * 1048576, `M624 needs at least 6 GiB available beside the cluster; MemAvailable is ${(memKiB / 1048576).toFixed(1)} GiB. Not run.`);
  for (const [what, p] of [['the bootstrap procedure', DOC], ['the scoped credential manifest', MANIFEST], ['the pinned kubectl', KUBECTL]]) assert.ok(existsSync(p), `${what} is at ${p}`);
  assert.equal(run('docker', ['version', '--format', '{{.Server.Version}}']).status, 0, 'docker answers');
  assert.equal(containerExists(), false, `no container named ${CONTAINER} exists before the test (another run's would not be ours)`);

  const log = (...a) => console.log('[M624]', ...a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))));
  let secrets = [];
  const say = (what, text) => {
    for (const s of secrets) assert.ok(!String(text).includes(s), `${what} would print a credential`);
    log(what, text);
  };
  const pinnedVersion = JSON.parse(run(KUBECTL, ['version', '--client', '-o', 'json'], { env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent' } }).stdout).clientVersion.gitVersion;
  assert.match(pinnedVersion, /^v1\.36\./, 'the pinned kubectl is a v1.36');

  // ---- the engine on the sandbox lane: host checks, real adapters, real check domains ----
  const fx = realAdapterStarts(await sandboxEngine(t, { start: false, config: { domain_memory_max: 2_147_483_648 } }));
  const apiPort = await freePort();
  let removed = false;
  const removeCluster = () => {
    if (removed) return;
    removed = true;
    const rm = run('docker', ['rm', '-f', CONTAINER]);
    log(`docker rm -f ${CONTAINER}: exit ${rm.status}`);
  };
  t.after(removeCluster);
  const started = run('docker', ['run', '-d', '--privileged', '--name', CONTAINER, '-p', `127.0.0.1:${apiPort}:6443`, K3S, 'server', '--disable', 'traefik', '--disable', 'servicelb', '--disable', 'metrics-server']);
  assert.equal(started.status, 0, started.stderr);
  log(`started ${CONTAINER} (${K3S}), its API on 127.0.0.1:${apiPort} only`);
  const admin = join(fx.root, 'admin.kubeconfig');
  for (let i = 0; i < 120 && !existsSync(admin); i++) {
    const c = run('docker', ['exec', CONTAINER, 'cat', '/etc/rancher/k3s/k3s.yaml']);
    if (c.status === 0 && c.stdout.includes('server:')) writeFileSync(admin, c.stdout.replace(/server: https:\/\/127\.0\.0\.1:6443/, `server: https://127.0.0.1:${apiPort}`), { mode: 0o600 });
    else await sleep(1000);
  }
  assert.ok(existsSync(admin), "the disposable cluster's admin kubeconfig (the test's own; never printed, never given to the engine)");
  secrets.push(...[/client-key-data: (\S+)/.exec(readFileSync(admin, 'utf8'))?.[1], /client-certificate-data: (\S+)/.exec(readFileSync(admin, 'utf8'))?.[1]].filter(Boolean));
  const kenv = { PATH: '/usr/bin:/bin', HOME: join(fx.root, 'kubehome') };
  mkdirSync(kenv.HOME, { recursive: true });
  const kc = (...args) => run(KUBECTL, [`--kubeconfig=${admin}`, '--context=default', ...args], { env: kenv });
  for (let i = 0; i < 180; i++) {
    if (kc('get', 'nodes', '-o', 'jsonpath={.items[0].status.conditions[?(@.type=="Ready")].status}').stdout.trim() === 'True') break;
    await sleep(1000);
  }
  for (let i = 0; i < 120; i++) {
    if (kc('get', 'serviceaccount', 'default', '-n', 'default').status === 0) break;
    await sleep(1000);
  }

  // ---- (a) the owner's bootstrap, word for word ----
  const scoped = join(fx.root, 'scoped.kubeconfig');
  const steps = ownerSteps(readFileSync(DOC, 'utf8'));
  assert.equal(steps.length, 4, 'the procedure\'s four owner steps');
  const boot = run('bash', ['-euo', 'pipefail', '-c', steps.join('\n')], { env: { ...kenv, KUBECTL, ADMIN_KUBECONFIG: admin, ADMIN_CONTEXT: 'default', MANIFEST, CLUSTER_NAME, SURETY_CONTEXT, OUT: scoped, TOKEN_DURATION: '2h' } });
  const token = existsSync(scoped) ? /token: (\S+)/.exec(readFileSync(scoped, 'utf8'))?.[1] : null;
  if (token) secrets.push(token, readFileSync(scoped).toString('base64').slice(0, 40));
  say('bootstrap stdout', boot.stdout.trim());
  assert.equal(boot.status, 0, `the bootstrap ran as written (exit ${boot.status})`);
  assert.match(boot.stdout, /the scoped credential holds exactly the everyday verbs/, "(a) the bootstrap's own check");
  assert.equal(statSync(scoped).mode & 0o777, 0o600);
  assert.equal(kc('-n', PREVIEW, 'create', 'configmap', 'someone-elses', '--from-literal=a=b').status, 0, 'the owner\'s foreign object in the deployment namespace');

  // ---- the engine; the scoped kubeconfig registered by its file ----
  await fx.start({ args: [...REAL_ADAPTER] });
  const engine = fx.engine;
  const reg = await engine.post('/v1/setup/deploy-secrets', { ref: `deploy/${TAG}_surety`, path: scoped, format: 'kubeconfig' });
  assert.equal(reg.status, 200, reg.text);
  assert.deepEqual(reg.body.secret.contexts, [SURETY_CONTEXT]);
  const pinned = { path: KUBECTL, sha256: sha(readFileSync(KUBECTL)) };
  const location = { name: `${TAG}-preview`, kubeconfig: `deploy/${TAG}_surety`, context: SURETY_CONTEXT, namespace: PREVIEW, qualification_namespace: QUAL };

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
  assert.deepEqual(absent.body.failure.contexts, [SURETY_CONTEXT]);

  // ---- the location written; the engine's serving check approved as any tightening ----
  const localPort = await freePort();
  const put = await engine.request('PUT', `/v1/projects/${p.id}/environments/alpha/config`, { body: { adapter: 'kubernetes', adapter_version: '1', targets: ['app'], mode: 'static', location, kubectl: pinned, images: IMAGES, port: 8080, access: { method: 'port_forward', local_port: localPort }, identity_method: 'tree_digest' } });
  assert.ok([200, 201].includes(put.status), put.text);
  const proposal = withStore(fx.home, (db) => db.prepare(`SELECT * FROM "protected_proposals" WHERE "project" = ? AND "proposed_by" = 'engine'`).get(p.id));
  assert.ok(proposal, 'the engine proposed its serving check');
  const decision = await ticksUntil(fx, p.id, () => decisionsOn(fx.home, 'check_correction_tightening', proposal.id).find((d) => d.status === 'open'), { what: 'the serving check offered for approval', timeoutMs: 120_000 });
  await consume(fx, p.id, decision, 'approve');
  await ticksUntil(fx, p.id, () => withStore(fx.home, (db) => db.prepare('SELECT "status" FROM "protected_proposals" WHERE "id" = ?').get(proposal.id).status) === 'applied', { what: 'the serving check applied', timeoutMs: 120_000 });

  // ---- (b) the qualification: nine cases, with the everyday credential, in the owner's namespace ----
  const q = await requestLong(engine, 'POST', '/v1/adapters/kubernetes/qualify', { location: { ...location, allow_qualification: true }, kubectl: pinned, images: IMAGES }, 1_800_000);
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
  for (let i = 0; i < 90 && kc('-n', PREVIEW, 'get', 'pods,replicasets.apps', '-o', 'name').stdout.trim() !== ''; i++) await sleep(1000);
  const left = kc('-n', PREVIEW, 'get', 'configmaps,deployments.apps,replicasets.apps,services,pods', '-o', 'name').stdout.trim().split('\n').filter((n) => n !== '' && !n.endsWith('kube-root-ca.crt'));
  assert.deepEqual(left, ['configmap/someone-elses'], 'the teardown left the foreign ConfigMap only');
  const namespaces = kc('get', 'namespace', PREVIEW, QUAL, '-o', 'name').stdout.trim().split('\n');
  assert.deepEqual(namespaces.sort(), [`namespace/${PREVIEW}`, `namespace/${QUAL}`].sort(), 'both namespaces remain');

  // ---- (c) the cluster removed; nothing of the test's left ----
  await engine.stop();
  removeCluster();
  rmSync(admin, { force: true });
  rmSync(scoped, { force: true });
  assert.equal(containerExists(), false, `no container ${CONTAINER} left`);
  assert.equal(existsSync(admin) || existsSync(scoped), false, 'no kubeconfig file left');
  const runDir = join(fx.home, 'run');
  assert.ok(!existsSync(runDir) || !run('ls', [runDir]).stdout.includes('.kubeconfig'), 'no resolved kubeconfig file left in the home');
  const units = run('systemctl', ['--user', 'list-units', '--all', `surety-${homeHash(fx.home)}-*`, '--no-legend', '--plain']).stdout.trim();
  assert.equal(units, '', `no unit of this home left (${units})`);
});
