// A hand-run sandbox journey (not picked up by the unit runner: `*.sandbox.mjs`)
// for the owner's rulings of 2026-10-29 on the kubernetes adapter, against a
// DISPOSABLE k3s-in-docker cluster this file creates and removes (never a
// context of the user's ~/.kube/config, never the owner's cluster):
//
//   1. the qualification bootstrap procedure is executed word for word: the
//      `bash` blocks headed "# owner step" of QUALIFICATION-BOOTSTRAP.md are
//      extracted and run with the disposable cluster's admin kubeconfig, which
//      makes the namespaces, the scoped ServiceAccount, its everyday rules
//      bound in both namespaces, the namespace reader, and a kubeconfig whose
//      only context is the scoped one;
//   2. that kubeconfig is registered by its file (POST /v1/setup/deploy-
//      secrets) and the engine never holds the admin kubeconfig;
//   3. the connection check verifies exactly the everyday verbs; a wrong
//      context is context_not_found; the host's v1.34 kubectl is
//      kubectl_version_skew; the pinned v1.36 kubectl is used for everything;
//   4. the full adapter qualification (D4 §2.6's nine cases) runs through
//      POST /v1/adapters/kubernetes/qualify with the everyday credential in
//      the owner-made qualification namespace, and records its row;
//   5. a static site is deployed through the engine; the engine-proposed
//      post_deploy_serving check (approved as any tightening) runs in a REAL
//      check domain through the real check runner (the sandbox lane), reaching
//      the pod through the kubernetes link, and the deployment is recorded
//      serving verified;
//   6. logs, the relay on 127.0.0.1 only, and the teardown, which leaves a
//      foreign object and the namespaces.
//
// Run (TMPDIR short and disk-backed; the host needs >= 6 GiB available):
//   SURETY_K8S_BOOTSTRAP=<QUALIFICATION-BOOTSTRAP.md> SURETY_K8S_MANIFEST=<proposed-scoped-credential.yaml> \
//   SURETY_K8S_EVIDENCE=<a directory for the outputs> SURETY_K8S_KUBECTL=<pinned kubectl> \
//   TMPDIR=/tmp/<tag> node --test --test-timeout=3600000 test/unit/kubernetes-k3s-scoped.sandbox.mjs
//
// SAFETY: one container, named surety-k3s-<tag>-<hex>, its API published on
// 127.0.0.1 only, removed by that exact name in `after`; no other container
// is touched. No Secret's value is read; no kubeconfig, token or certificate
// is printed (the outputs are scanned for the token before they are written).

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';

import { defPath, definitionText, GOVERNED_FILE, acceptance, checkProject, executionsOf, governedText, installCheckProgram, installIndexedPlan, qualifyRunnerByFixture, smoke } from '../acceptance/harness/checks/fixtures.mjs';
import { consume, decisionsOn } from '../acceptance/harness/decisions.mjs';
import { candidateRow, deploy, operationsOf, roundsOf, verificationsOf } from '../acceptance/harness/deploy/kernel.mjs';
import { REAL_ADAPTER, realAdapterStarts, requestLong, ticksUntil } from '../acceptance/harness/deploy/host.mjs';
import { permittedEdit, roleThat, runToEnd, waitForCandidates } from '../acceptance/harness/gitruns.mjs';
import { changePolicy } from '../acceptance/harness/journal.mjs';
import { sandboxEngine } from '../acceptance/harness/sandbox/lane.mjs';
import { withStore } from '../acceptance/harness/store.mjs';
import { SITE } from './static-fixtures.mjs';

void defPath;
void definitionText;

const env = (k) => {
  const v = process.env[k];
  assert.ok(v, `${k} must be set`);
  return v;
};
const KUBECTL = process.env.SURETY_K8S_KUBECTL ?? '/home/smahoney/surety-tools/kubectl/v1.36.6/kubectl';
const HOST_KUBECTL = '/usr/local/bin/kubectl';
const K3S = process.env.SURETY_K8S_K3S_IMAGE ?? 'rancher/k3s:v1.36.5-k3s1';
const TAG = process.env.SURETY_K8S_TAG ?? 'k8b';
// The images PROPOSED-FIRST-DEPLOYMENT.md pins (public, by digest).
const IMAGES = {
  init: 'docker.io/library/busybox:1.37@sha256:a7dbc319b1438115a207e11930dc4bb3e643dcb3ec0bdd694bb36cd8fad289ec',
  runtime: 'docker.io/library/node:22-alpine@sha256:fe4f6d74e20370acb04ad889077d14d0f64a9c8ea6a42bc60cddf1e844699914',
};
const CLUSTER_NAME = `${TAG}-sandbox`;
const SURETY_CONTEXT = `${TAG}-sandbox-surety`;
const PREVIEW = 'surety-preview';
const QUAL = 'surety-qualification';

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
export function ownerSteps(markdown) {
  const blocks = [...markdown.matchAll(/```bash\n([\s\S]*?)```/g)].map((m) => m[1]);
  return blocks.filter((b) => /^# owner step \d+/.test(b));
}

test('the scoped credential bootstrapped by the procedure, the full adapter qualification, a static site with its serving check run by the real check runner, logs, relay and teardown, on a disposable k3s', { timeout: 3_600_000 }, async (t) => {
  const DOC = env('SURETY_K8S_BOOTSTRAP');
  const MANIFEST = env('SURETY_K8S_MANIFEST');
  const OUTDIR = env('SURETY_K8S_EVIDENCE');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const L = [];
  const files = {};
  const log = (...a) => {
    const line = a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ');
    L.push(line);
    console.log('[k8b]', line);
  };
  let secretValues = [];
  const flush = () => {
    mkdirSync(OUTDIR, { recursive: true });
    const write = (name, text) => {
      for (const s of secretValues) if (s && text.includes(s)) throw new Error(`refusing to write ${name}: it holds a credential`);
      writeFileSync(join(OUTDIR, name), text, { flag: 'wx', mode: 0o644 });
    };
    write(`k8b-sandbox-${stamp}.out`, `${L.join('\n')}\n`);
    for (const [name, value] of Object.entries(files)) write(`k8b-${name}-${stamp}.json`, `${JSON.stringify(value, null, 2)}\n`);
  };
  t.after(() => {
    try {
      flush();
    } catch (err) {
      console.log('[k8b] evidence not written:', err.message);
    }
  });

  const mem = Number(/MemAvailable:\s+(\d+)/.exec(readFileSync('/proc/meminfo', 'utf8'))?.[1] ?? 0);
  log(`MemAvailable ${Math.round(mem / 1048576)} GiB`);
  assert.ok(mem >= 6 * 1048576, 'the host needs at least 6 GiB available (4 GiB kept for others)');
  const kv = run(KUBECTL, ['version', '--client', '-o', 'json'], { env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent' } });
  log('pinned kubectl', KUBECTL, 'sha256', sha(readFileSync(KUBECTL)), JSON.parse(kv.stdout).clientVersion.gitVersion);

  // ---- the disposable cluster ----
  // As the sandbox lane's host fixture starts it (deploy/host.mjs hostDeployable): host checks run, the
  // real deployment adapters (local_service's host side unused here), real check domains.
  const fx = realAdapterStarts(await sandboxEngine(t, { start: false, config: { domain_memory_max: 2_147_483_648 } }));
  // H12 asks host_reserve_memory plus domain_memory_max available: 2 GiB domains keep the need at 4 GiB, so the
  // host keeps room for others beside the cluster.
  const name = `surety-k3s-${TAG}-${randomBytes(3).toString('hex')}`;
  const names = run('docker', ['ps', '-a', '--format', '{{.Names}}']).stdout.split('\n');
  assert.ok(!names.includes(name), 'the container name is free');
  const apiPort = await freePort();
  t.after(() => {
    const rm = run('docker', ['rm', '-f', name]);
    log(`docker rm -f ${name}: exit ${rm.status}`);
    try {
      flush();
    } catch {
      // written once already
    }
  });
  const started = run('docker', ['run', '-d', '--privileged', '--name', name, '-p', `127.0.0.1:${apiPort}:6443`, K3S, 'server', '--disable', 'traefik', '--disable', 'servicelb', '--disable', 'metrics-server']);
  assert.equal(started.status, 0, started.stderr);
  log(`started ${name} (${K3S}) with its API on 127.0.0.1:${apiPort} only`);
  const admin = join(fx.root, 'admin.kubeconfig');
  for (let i = 0; i < 120; i++) {
    const c = run('docker', ['exec', name, 'cat', '/etc/rancher/k3s/k3s.yaml']);
    if (c.status === 0 && c.stdout.includes('server:')) {
      writeFileSync(admin, c.stdout.replace(/server: https:\/\/127\.0\.0\.1:6443/, `server: https://127.0.0.1:${apiPort}`), { mode: 0o600 });
      break;
    }
    await sleep(1000);
  }
  assert.ok(existsSync(admin), 'the cluster wrote its admin kubeconfig (kept in the test\'s own directory, never printed, never given to the engine)');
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
  log('server', kc('version', '-o', 'json').stdout && JSON.parse(kc('version', '-o', 'json').stdout).serverVersion.gitVersion);

  // ---- 1. the owner's bootstrap, word for word ----
  const out = join(fx.root, 'k8b-surety.kubeconfig');
  const steps = ownerSteps(readFileSync(DOC, 'utf8'));
  log(`bootstrap: ${steps.length} owner steps extracted from ${DOC}: ${steps.map((s) => s.split('\n')[0]).join(' | ')}`);
  assert.equal(steps.length, 4);
  const boot = run('bash', ['-euo', 'pipefail', '-c', steps.join('\n')], {
    env: { ...kenv, KUBECTL, ADMIN_KUBECONFIG: admin, ADMIN_CONTEXT: 'default', MANIFEST, CLUSTER_NAME, SURETY_CONTEXT, OUT: out, TOKEN_DURATION: '2h' },
  });
  log('bootstrap exit', boot.status);
  log('bootstrap stdout:\n' + boot.stdout.trim());
  log('bootstrap stderr:\n' + boot.stderr.trim());
  assert.equal(boot.status, 0);
  const token = /token: (\S+)/.exec(readFileSync(out, 'utf8'))?.[1];
  secretValues = [token, Buffer.from(readFileSync(out)).toString('base64'), readFileSync(admin, 'utf8').match(/client-key-data: (\S+)/)?.[1]].filter(Boolean);
  log('the scoped kubeconfig: mode', (readFileSync(out) && (await import('node:fs')).statSync(out).mode & 0o777).toString(8), 'contexts', run(KUBECTL, [`--kubeconfig=${out}`, 'config', 'get-contexts', '-o', 'name'], { env: kenv }).stdout.trim());
  // A foreign object in the deployment namespace, by the owner.
  assert.equal(kc('-n', PREVIEW, 'create', 'configmap', 'someone-elses', '--from-literal=a=b').status, 0);
  log(`owner: configmap/someone-elses made in ${PREVIEW}`);

  // ---- 2. the engine; the kubeconfig registered by its file ----
  await fx.start({ args: [...REAL_ADAPTER] });
  const engine = fx.engine;
  log('GET /v1/engine', (await engine.get('/v1/engine')).body);
  const reg = await engine.post('/v1/setup/deploy-secrets', { ref: 'deploy/k8b_surety', path: out, format: 'kubeconfig' });
  log('POST /v1/setup/deploy-secrets', reg.status, reg.body);
  assert.equal(reg.status, 200, reg.text);
  log('GET /v1/setup/deploy-secrets', (await engine.get('/v1/setup/deploy-secrets')).body);
  const pinned = { path: KUBECTL, sha256: sha(readFileSync(KUBECTL)) };
  const location = { name: 'k8b-preview', kubeconfig: 'deploy/k8b_surety', context: SURETY_CONTEXT, namespace: PREVIEW, qualification_namespace: QUAL };
  log('GET /v1/adapters/kubernetes', (await engine.get('/v1/adapters/kubernetes')).body);

  // ---- the project: a static site, workspace checks run for real ----
  const prog = installCheckProgram(fx.root);
  const p = await checkProject(fx, {
    files: {
      [GOVERNED_FILE]: governedText({ protected_paths: ['.surety/checks/'], check_commands: { probe: { path: prog.program } }, runner_config: { direct: { read_paths: prog.readPaths } } }),
      // Each check lists its inputs file by file (as the Verifier's guide asks), so the engine's added
      // definition changes none of them and is classified a tightening.
      [defPath('acc')]: acceptance('acc', ['R1.1'], { command: ['probe', 'exit', '0'], timeout: 120, inputs: [defPath('acc')] }),
      [defPath('smoke')]: smoke('smoke', { command: ['probe', 'exit', '0'], timeout: 120, inputs: [defPath('smoke')] }),
      ...SITE,
    },
    tier: 'T1',
  });
  await changePolicy(engine, p.id, { autonomy: 'step', observation_cadence: 10, identity_observation_every: 1 });
  await qualifyRunnerByFixture(engine);

  // ---- the build, nominated; its workspace checks run in real check domains ----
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
  log('candidate', candidate.id, 'workspace checks recorded');

  // ---- 3. the connection check ----
  const cc = await engine.post(`/v1/projects/${p.id}/environments/alpha/connection-check`, { location, kubectl: pinned });
  files['connection-check'] = cc.body;
  log('connection check (pinned v1.36 kubectl, scoped credential)', cc.status, { ...cc.body, permissions: `${cc.body.permissions?.filter((x) => x.allowed === true).length}/${cc.body.permissions?.length} allowed` });
  assert.equal(cc.body.failure, null, cc.text);
  assert.equal(cc.body.permissions.length, 41);
  assert.ok(cc.body.permissions.every((x) => x.allowed === true));
  const wrongCtx = await engine.post(`/v1/projects/${p.id}/environments/alpha/connection-check`, { location: { ...location, context: 'mini-k3s' }, kubectl: pinned });
  log('connection check, context mini-k3s', wrongCtx.status, wrongCtx.body.failure);
  assert.equal(wrongCtx.body.failure.code, 'context_not_found');
  const host = { path: HOST_KUBECTL, sha256: sha(readFileSync(HOST_KUBECTL)) };
  const skew = await engine.post(`/v1/projects/${p.id}/environments/alpha/connection-check`, { location, kubectl: host });
  log('connection check, the host kubectl', skew.status, skew.body.failure, skew.body.version_skew);
  assert.equal(skew.body.failure.code, 'kubectl_version_skew');

  // ---- the location written; the engine proposes its serving check; approved as any tightening ----
  const localPort = await freePort();
  const content = {
    adapter: 'kubernetes',
    adapter_version: '1',
    targets: ['app'],
    mode: 'static',
    location,
    kubectl: pinned,
    images: IMAGES,
    port: 8080,
    access: { method: 'port_forward', local_port: localPort },
    identity_method: 'tree_digest',
  };
  const badPut = await engine.request('PUT', `/v1/projects/${p.id}/environments/beta/config`, { body: { ...content, location: { ...location, context: 'mini-k3s' } } });
  log('PUT beta config with context mini-k3s', badPut.status, badPut.body);
  assert.equal(badPut.body.code, 'context_not_found');
  const put = await engine.request('PUT', `/v1/projects/${p.id}/environments/alpha/config`, { body: content });
  log('PUT alpha config', put.status, { config: put.body.config, serving_check: put.body.serving_check });
  assert.ok([200, 201].includes(put.status), put.text);
  const stored = withStore(fx.home, (db) => JSON.parse(db.prepare('SELECT "content" FROM "environment_configs" WHERE "id" = ?').get(put.body.config.id).content));
  log('bound location', stored.location, 'kubectl', stored.kubectl);
  const proposal = withStore(fx.home, (db) => db.prepare(`SELECT * FROM "protected_proposals" WHERE "project" = ? AND "proposed_by" = 'engine'`).get(p.id));
  assert.ok(proposal, 'the engine proposed its serving check');
  const decision = await ticksUntil(fx, p.id, () => ['check_correction_tightening', 'check_correction_unclassifiable', 'check_correction_loosening'].flatMap((k) => decisionsOn(fx.home, k, proposal.id)).find((d) => d.status === 'open'), { what: 'the serving check offered for approval', timeoutMs: 120_000 }).catch((err) => {
    log('proposals', withStore(fx.home, (db) => db.prepare('SELECT "id", "status", "classified_change_kind", "classification" FROM "protected_proposals" WHERE "project" = ?').all(p.id)));
    log('decisions', withStore(fx.home, (db) => db.prepare('SELECT "id", "kind", "status", "subject_id" FROM "decisions" WHERE "project" = ?').all(p.id)));
    throw err;
  });
  log('decision', decision.kind, decision.id, 'options', decision.options.map((o) => o.key));
  // The product's order (the owner's Set up preview after a build): the candidate exists, the location is
  // written, the engine proposes its serving check, the owner approves it through its class's decision.
  log('classification', withStore(fx.home, (db) => db.prepare('SELECT "classified_change_kind", "classification" FROM "protected_proposals" WHERE "id" = ?').get(proposal.id)));
  await consume(fx, p.id, decision, 'approve');
  await ticksUntil(fx, p.id, () => withStore(fx.home, (db) => db.prepare('SELECT "status" FROM "protected_proposals" WHERE "id" = ?').get(proposal.id).status) === 'applied', { what: 'the serving check applied', timeoutMs: 120_000 });
  log(`the engine's serving check proposal ${proposal.id} approved by the owner's decision and applied`);

  // ---- 4. the full adapter qualification, with the everyday credential, in the owner's namespace ----
  const q0 = Date.now();
  const q = await requestLong(engine, 'POST', '/v1/adapters/kubernetes/qualify', { location: { ...location, allow_qualification: true }, kubectl: pinned, images: IMAGES }, 1_800_000);
  log(`POST /v1/adapters/kubernetes/qualify ${q.status} in ${Math.round((Date.now() - q0) / 1000)} s`, q.body);
  const row = withStore(fx.home, (db) => db.prepare(`SELECT * FROM "adapter_qualifications" WHERE "adapter" = 'kubernetes' ORDER BY rowid DESC LIMIT 1`).get());
  const evidence = row?.evidence ? JSON.parse(readFileSync(join(fx.home, 'records', withStore(fx.home, (db) => db.prepare('SELECT "path" FROM "records" WHERE "id" = ?').get(row.evidence)).path), 'utf8')) : null;
  files['qualification-row'] = row;
  files['qualification-evidence'] = evidence;
  log('adapter_qualifications row', row ? { id: row.id, adapter: row.adapter, adapter_version: row.adapter_version, status: row.status, qualified_at: row.qualified_at } : null);
  for (const c of evidence?.cases ?? []) log(`  case ${c.case}: result ${c.result}, control ${c.control}`);
  log('qualification namespace right after the run (admin read):', kc('-n', QUAL, 'get', 'configmaps,deployments.apps,replicasets.apps,services,pods', '-o', 'name').stdout.trim().split('\n'));
  for (let i = 0; i < 90 && kc('-n', QUAL, 'get', 'pods,replicasets.apps', '-o', 'name').stdout.trim() !== ''; i++) await sleep(1000);
  log('qualification namespace once the garbage collector ran (admin read):', kc('-n', QUAL, 'get', 'configmaps,deployments.apps,replicasets.apps,services,pods', '-o', 'name').stdout.trim().split('\n'));
  log('namespaces after the run:', kc('get', 'namespaces', '-o', 'name').stdout.trim().split('\n'));
  assert.equal(q.status, 200, q.text);
  assert.ok(evidence?.qualified === true, 'the adapter qualified: every case and control passed');

  // ---- 5. the deployment; the serving check by the real check runner ----
  const request = await deploy(engine, p.id, candidate.id, 'alpha');
  log('deployment requested', request.authorization?.status ?? request);
  const [op] = await ticksUntil(fx, p.id, () => {
    const ops = operationsOf(fx.home, p.id, 'deploy');
    return ops.length > 0 ? ops : undefined;
  }, { what: 'the deploy operation' });
  const verification = await ticksUntil(fx, p.id, () => {
    const round = roundsOf(fx.home, op.id).at(-1);
    const v = round ? verificationsOf(fx.home, round.id).at(-1) : undefined;
    return v ? { round, v } : undefined;
  }, { timeoutMs: 900_000, what: 'the verification row' });
  const execs = withStore(fx.home, (db) => db.prepare(`SELECT x."id", x."status", x."domain", x."environment", x."artifact_digest", x."toolchain", c."key", c."kind" FROM "check_executions" x JOIN "checks" c ON c."id" = x."check" WHERE x."environment" IS NOT NULL ORDER BY x."execution_seq"`).all());
  const results = withStore(fx.home, (db) => db.prepare(`SELECT r."id", r."execution", r."exit_status", r."not_run_reason", r."output", r."environment", r."artifact_digest", c."key" FROM "check_results" r JOIN "checks" c ON c."id" = r."check" WHERE r."candidate" = ? ORDER BY r.rowid`).all(candidate.id));
  const serveResult = results.filter((r) => r.key === 'surety-static-serving').at(-1);
  const serveOut = serveResult?.output ? readFileSync(join(fx.home, 'records', withStore(fx.home, (db) => db.prepare('SELECT "path" FROM "records" WHERE "id" = ?').get(serveResult.output).path)), 'utf8') : null;
  const domains = withStore(fx.home, (db) => db.prepare(`SELECT "id", "profile", "status", "cgroup_path" FROM "execution_domains" WHERE "id" IN (${execs.map(() => '?').join(',') || "''"})`).all(...execs.map((x) => x.domain)));
  files['check-executions'] = { executions: execs, results, domains };
  log('verification', verification.v);
  log('post-deploy check_executions', execs.map((x) => ({ id: x.id, key: x.key, kind: x.kind, status: x.status, domain: x.domain, toolchain: JSON.parse(x.toolchain ?? 'null')?.path ?? null })));
  log('check_results', results.map((r) => ({ id: r.id, key: r.key, execution: r.execution, exit_status: r.exit_status, not_run_reason: r.not_run_reason, environment: r.environment, artifact_digest: r.artifact_digest })));
  log('serving check output:\n' + (serveOut ?? '(none)'));
  await ticksUntil(fx, p.id, () => (candidateRow(fx.home, candidate.id).progress === 'alpha_deployed' ? true : undefined), { what: 'alpha_deployed', timeoutMs: 300_000 });
  const complete = withStore(fx.home, (db) => db.prepare(`SELECT "outcome", "serving" FROM "gate_evaluations" WHERE "candidate" = ? AND "gate_kind" = 'alpha_complete' ORDER BY rowid DESC LIMIT 1`).get(candidate.id));
  log('alpha_complete', complete.outcome, JSON.parse(complete.serving ?? 'null'));
  const cand = (await engine.get(`/v1/projects/${p.id}/candidates/${candidate.id}`)).body.candidate;
  log('candidate read: progress', cand.progress, 'gates.alpha_complete.serving', cand.gates?.alpha_complete?.serving);
  assert.equal(JSON.parse(complete.serving).serving_verified, true);
  assert.ok(execs.some((x) => x.kind === 'post_deploy_serving' && x.domain), 'the serving check ran in a check domain');

  // The environment: rollout, observation.
  let er = null;
  for (let i = 0; i < 40; i++) {
    er = (await engine.get(`/v1/projects/${p.id}/environments/alpha`)).body.environment;
    if (er.observed?.condition === 'healthy') break;
    await sleep(1500);
    await engine.post(`/v1/projects/${p.id}/tick`, {}).catch(() => null);
  }
  log('environment read', { status: er.status, conditions: er.conditions, observed: er.observed, last_verified: er.last_verified });
  log('objects in surety-preview (admin read)', kc('-n', PREVIEW, 'get', 'configmaps,deployments.apps,services', '--show-labels', '--no-headers').stdout.trim());

  // ---- 6. logs, relay (127.0.0.1 only), teardown ----
  assert.equal((await engine.post(`/v1/projects/${p.id}/environments/alpha/logs`, {})).status, 202);
  const logs = await ticksUntil(fx, p.id, async () => {
    const r = (await engine.get(`/v1/projects/${p.id}/environments/alpha/logs`)).body;
    return r.state === 'collected' || r.state === 'refused' ? r : undefined;
  }, { what: 'the logs collected', timeoutMs: 120_000 });
  log('logs', logs);
  const relay = await engine.post(`/v1/projects/${p.id}/environments/alpha/relay`, {});
  log('relay', relay.status, relay.body.relay ?? relay.body);
  const listen = run('ss', ['-ltnH', `sport = :${localPort}`]).stdout.trim();
  log(`listeners on :${localPort}:`, listen);
  assert.ok(listen !== '' && listen.split('\n').every((l) => /\s127\.0\.0\.1:\d+\s/.test(l)), 'the relay listens on 127.0.0.1 only');
  const page = await get(localPort, '/');
  log('GET / through the relay', page.status, page.bytes.toString().slice(0, 120));
  assert.equal(page.bytes.toString(), SITE['index.html']);
  const ident = await get(localPort, '/__surety/identity');
  log('GET /__surety/identity', ident.status, ident.bytes.toString().trim());
  assert.equal((await engine.request('DELETE', `/v1/projects/${p.id}/environments/alpha/relay`)).status, 200);
  const td = await engine.post(`/v1/projects/${p.id}/environments/alpha/teardown`, {});
  log('teardown requested', td.status);
  assert.equal(td.status, 202);
  await ticksUntil(fx, p.id, () => operationsOf(fx.home, p.id, 'teardown').find((o) => withStore(fx.home, (db) => db.prepare('SELECT "state" FROM "deploy_journal_state" WHERE "operation" = ?').get(o.id)?.state) === 'finalized'), { what: 'the teardown finalized', timeoutMs: 300_000 });
  log(`right after teardown, in ${PREVIEW} (admin read):`, kc('-n', PREVIEW, 'get', 'configmaps,deployments.apps,replicasets.apps,services,pods', '-o', 'name').stdout.trim().split('\n'));
  for (let i = 0; i < 90 && kc('-n', PREVIEW, 'get', 'pods,replicasets.apps', '-o', 'name').stdout.trim() !== ''; i++) await sleep(1000);
  const left = kc('-n', PREVIEW, 'get', 'configmaps,deployments.apps,replicasets.apps,services,pods', '-o', 'name').stdout.trim().split('\n');
  log(`after teardown, in ${PREVIEW} (admin read):`, left);
  log('namespaces after teardown:', kc('get', 'namespaces', '-o', 'name').stdout.trim().split('\n'));
  assert.deepEqual(left.filter((n) => !n.endsWith('kube-root-ca.crt')), ['configmap/someone-elses']);
  log('done');
});
