// M663, the journey end to end on a disposable cluster (slice 53; sandbox
// lane). The M7 plan §3n M663 (DRAFT 1, the driver, 2026-12-05); the whole
// of §3n; gated as M624; never the owner's cluster. Ported from the
// Builder's hand-run journey test/unit/kubernetes-ticket.sandbox.mjs at
// build/k8s-stateful-app 3785bc71 (its ticket fixture copied to
// harness/deploy/ticket/, the registry alias and fixture label renamed for
// this Verifier's tag), held here as the Verifier's own.
//
// (a) from a fresh disposable engine home, the five steps of the director
//     brief in order on a k3s-in-docker cluster and a registry:2 this test
//     creates (both by digest), the bootstrap of QUALIFICATION-BOOTSTRAP.md
//     applied as written: deploy v1 (location, candidate, expected and
//     running digests, generation, the behaviour check through the real
//     check runner); a ticket and one status change (its id and ordered
//     history); upgrade to v2 (M659 (a)-(c)); v3-bad and the owner's route
//     (M660 (a)-(c); the superseded verified candidate's redeploy accepted
//     as DECISIONS item 74 rules, Sean 2026-12-09);
//     restart and clean up (M661, M662);
// (b) M624 rerun on the same cluster as the static regression control
//     (harness/deploy/k8s-static-journey.mjs runStaticSiteJourney, after the
//     fixture data is disposed of);
// (c) the cluster and the registry removed (by exact name, in t.after);
//     the evidence lists what worked, what the operator did (image build
//     and publish, the database fixture, the bootstrap) and that nothing
//     was demonstrated on mini-k3s.
//
// GATED. It runs only with SURETY_K8S_SANDBOX=1, on a host with at least
// 7 GiB available and no other cluster alive. Without the gate it FAILS,
// naming the gate: a row not run is never a pass, and never a skip.
// Every container, network and image is named with SURETY_K8S_TAG (default
// k8sv2) and removed by that exact name; the API and the registry are
// published on 127.0.0.1 only; no context of any ~/.kube/config is read;
// no Secret's value is read back; the evidence refuses to hold a credential.
//
// Inputs (defaults: the harness copies of the owner's documents in
// harness/deploy/k8s-prerequisites/ and the pinned kubectl, resolved by
// harness/deploy/k8s-prerequisites.mjs, SEAM.md §597): SURETY_K8S_BOOTSTRAP, SURETY_K8S_MANIFEST, SURETY_K8S_KUBECTL,
// SURETY_K8S_K3S_IMAGE, SURETY_K8S_EVIDENCE (default $TMPDIR/k8sv2-evidence).

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { GOVERNED_FILE, acceptance, checkProject, defPath, definitionText, executionsOf, governedText, installCheckProgram, installIndexedPlan, qualifyRunnerByFixture, smoke } from './harness/checks/fixtures.mjs';
import { candidateRow, deploy, operationsOf, requestDeployment } from './harness/deploy/kernel.mjs';
import { REAL_ADAPTER, realAdapterStarts, requestLong, ticksUntil } from './harness/deploy/host.mjs';
import { addItem, roleThat, runToEnd, step, waitForCandidates } from './harness/gitruns.mjs';
import { changePolicy } from './harness/journal.mjs';
import { sandboxEngine } from './harness/sandbox/lane.mjs';
import { assertK8sPrerequisites, resolveK8sPrerequisites } from './harness/deploy/k8s-prerequisites.mjs';
import { withStore } from './harness/store.mjs';
import { REGISTRY_ALIAS, buildAndPush, removeAll, startRegistry } from './harness/deploy/ticket/build.mjs';
import { runStaticSiteJourney } from './harness/deploy/k8s-static-journey.mjs';
import { TICKET_PACKAGE, ticketServer } from './harness/deploy/ticket/server-source.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const TICKET = join(HERE, 'harness', 'deploy', 'ticket');
const GATE = 'SURETY_K8S_SANDBOX';
// The three host prerequisites, the variables first, else the harness's copies and the pinned kubectl (SEAM.md §597).
const PREREQ = resolveK8sPrerequisites();
const env = (k) => {
  const v = process.env[k];
  assert.ok(v, `${k} must be set`);
  return v;
};
const KUBECTL = PREREQ.kubectl.path;
const K3S = process.env.SURETY_K8S_K3S_IMAGE ?? 'rancher/k3s@sha256:057cfd5a9d51b89f1f0ee139c28d5d5fdd5aa7ddeac2742a0ba90c6dbc0329bb';
const TAG = process.env.SURETY_K8S_TAG ?? 'k8sv2';
// The images the adapter qualification's static cases run (public, by digest).
const IMAGES = {
  init: 'docker.io/library/busybox:1.37@sha256:a7dbc319b1438115a207e11930dc4bb3e643dcb3ec0bdd694bb36cd8fad289ec',
  runtime: 'docker.io/library/node:22-alpine@sha256:fe4f6d74e20370acb04ad889077d14d0f64a9c8ea6a42bc60cddf1e844699914',
};
const CLUSTER_NAME = `${TAG}-sandbox`;
const SURETY_CONTEXT = `${TAG}-sandbox-surety`;
const NS = 'surety-preview';
const QUAL = 'surety-qualification';

const sha = (b) => createHash('sha256').update(b).digest('hex');
const run = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: 'utf8', timeout: 900_000, ...opts });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
const call = (port, method, path, body) =>
  new Promise((resolve) => {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = http.request({ host: '127.0.0.1', port, path, method, agent: false, timeout: 15_000, headers: data ? { 'content-type': 'application/json', 'content-length': data.length } : {} }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString();
        let j = null;
        try {
          j = JSON.parse(text);
        } catch {
          j = null;
        }
        resolve({ status: res.statusCode, body: j, text });
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (e) => resolve({ status: null, error: e.code ?? e.message }));
    if (data) req.write(data);
    req.end();
  });
function ownerSteps(markdown) {
  const blocks = [...markdown.matchAll(/```bash\n([\s\S]*?)```/g)].map((m) => m[1]);
  return blocks.filter((b) => /^# owner step \d+/.test(b));
}

test('a ticket survives an application upgrade on a disposable k3s: v1, a ticket, v2 with its migration, a failed v3 and the owner\'s recovery, a restart, the scoped teardown', { timeout: 7_200_000 }, async (t) => {
  assert.equal(process.env[GATE], '1', `M663 runs only with ${GATE}=1 on a host with at least 7 GiB available and no other cluster alive (the sandbox row of §3n, slice 53). It was not run: this is a failure, not a pass.`);
  const DOC = PREREQ.bootstrap.path;
  const MANIFEST = PREREQ.manifest.path;
  const OUTDIR = process.env.SURETY_K8S_EVIDENCE ?? join(process.env.TMPDIR ?? '/tmp', 'k8sv2-evidence');
  assertK8sPrerequisites('M663', PREREQ);
  assert.equal(run('docker', ['ps', '--format', '{{.Names}}']).stdout.split('\n').filter((n) => n.startsWith('surety-k3s-')).length, 0, 'no other disposable cluster is alive');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const t0 = Date.now();
  const L = [];
  const files = {};
  const steps = {};
  const at = () => `${Math.round((Date.now() - t0) / 1000)}s`;
  const log = (...a) => {
    const line = `[${at()}] ${a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')}`;
    L.push(line);
    console.log(`[${TAG}]`, line);
  };
  let secretValues = [];
  const flush = () => {
    mkdirSync(OUTDIR, { recursive: true });
    const write = (name, text) => {
      for (const s of secretValues) if (s && text.includes(s)) throw new Error(`refusing to write ${name}: it holds a credential`);
      writeFileSync(join(OUTDIR, name), text, { flag: 'w', mode: 0o644 });
    };
    write(`${TAG}-ticket-${stamp}.out`, `${L.join('\n')}\n`);
    write(`${TAG}-ticket-${stamp}.json`, `${JSON.stringify({ steps, files }, null, 2)}\n`);
  };

  const mem = Number(/MemAvailable:\s+(\d+)/.exec(readFileSync('/proc/meminfo', 'utf8'))?.[1] ?? 0);
  log(`MemAvailable ${Math.round(mem / 1048576)} GiB`);
  assert.ok(mem >= 7 * 1048576, 'the host needs at least 7 GiB available');

  // ---- the disposable registry, network and cluster (all named with the tag) ----
  const suffix = randomBytes(3).toString('hex');
  const fx = realAdapterStarts(await sandboxEngine(t, { start: false, config: { domain_memory_max: 2_147_483_648 } }));
  const made = { containers: [], networks: [], images: [] };
  t.after(() => {
    log('removed:', removeAll({ containers: made.containers, networks: made.networks, images: made.images }));
    // (c) what is left of the test's, by exact name.
    const names = run('docker', ['ps', '-a', '--format', '{{.Names}}']).stdout.split('\n');
    steps.removed = { containers: made.containers.map((c) => [c, names.includes(c) ? 'LEFT' : 'removed']), networks: made.networks.map((n) => [n, run('docker', ['network', 'inspect', n]).status === 0 ? 'LEFT' : 'removed']) };
    steps.operator = ['the disposable k3s and registry:2 started by the test (as the operator)', 'the bootstrap of QUALIFICATION-BOOTSTRAP.md (the four owner steps) with the admin kubeconfig', 'the ticket database (postgres.yaml: Secret, StatefulSet, PVC, Service) and a foreign ConfigMap with the admin kubeconfig', 'each image built (docker buildx) and pushed to the disposable registry, recorded by POST …/images', 'the fixture data disposed of after the evidence'];
    steps.mini_k3s = 'nothing was demonstrated on mini-k3s: no context of any ~/.kube/config was read';
    try {
      flush();
    } catch (err) {
      console.log(`[${TAG}] evidence not written:`, err.message);
    }
  });
  const registry = startRegistry(TAG, suffix);
  made.containers.push(registry.container);
  made.networks.push(registry.network);
  log('registry', { container: registry.container, network: registry.network, image: registry.image, published: registry.local, alias: registry.host });
  const registriesYaml = join(fx.root, 'registries.yaml');
  writeFileSync(registriesYaml, `mirrors:\n  "${REGISTRY_ALIAS}:5000":\n    endpoint:\n      - "http://${REGISTRY_ALIAS}:5000"\n`);
  const name = `surety-k3s-${TAG}-${suffix}`;
  made.containers.unshift(name);
  const apiPort = await freePort();
  const started = run('docker', ['run', '-d', '--privileged', '--name', name, '--network', registry.network, '-v', `${registriesYaml}:/etc/rancher/k3s/registries.yaml:ro`, '-p', `127.0.0.1:${apiPort}:6443`, K3S, 'server', '--disable', 'traefik', '--disable', 'servicelb', '--disable', 'metrics-server']);
  assert.equal(started.status, 0, started.stderr);
  log(`started ${name} (${K3S}) with its API on 127.0.0.1:${apiPort} only, the registry mirror ${REGISTRY_ALIAS}:5000 over http`);
  const admin = join(fx.root, 'admin.kubeconfig');
  for (let i = 0; i < 120; i++) {
    const c = run('docker', ['exec', name, 'cat', '/etc/rancher/k3s/k3s.yaml']);
    if (c.status === 0 && c.stdout.includes('server:')) {
      writeFileSync(admin, c.stdout.replace(/server: https:\/\/127\.0\.0\.1:6443/, `server: https://127.0.0.1:${apiPort}`), { mode: 0o600 });
      break;
    }
    await sleep(1000);
  }
  assert.ok(existsSync(admin));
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
  log('server', JSON.parse(kc('version', '-o', 'json').stdout || '{}').serverVersion?.gitVersion);

  // The owner's bootstrap, word for word.
  const out = join(fx.root, `${TAG}-surety.kubeconfig`);
  const steps0 = ownerSteps(readFileSync(DOC, 'utf8'));
  assert.equal(steps0.length, 4);
  const boot = run('bash', ['-euo', 'pipefail', '-c', steps0.join('\n')], { env: { ...kenv, KUBECTL, ADMIN_KUBECONFIG: admin, ADMIN_CONTEXT: 'default', MANIFEST, CLUSTER_NAME, SURETY_CONTEXT, OUT: out, TOKEN_DURATION: '3h' } });
  log('bootstrap exit', boot.status, boot.stderr.trim().slice(-400));
  assert.equal(boot.status, 0);
  const token = /token: (\S+)/.exec(readFileSync(out, 'utf8'))?.[1];
  // The operator's database (never Surety's): a generated password, the Secret, the StatefulSet, its PVC.
  const password = randomBytes(18).toString('base64url');
  secretValues = [token, readFileSync(admin, 'utf8').match(/client-key-data: (\S+)/)?.[1], password].filter(Boolean);
  const pgYaml = join(fx.root, 'postgres.yaml');
  writeFileSync(pgYaml, readFileSync(join(TICKET, 'postgres.yaml.tmpl'), 'utf8').replaceAll('__NAMESPACE__', NS).replaceAll('__PASSWORD__', password), { mode: 0o600 });
  const pgApply = kc('apply', '-f', pgYaml);
  log('operator: postgres.yaml applied (admin kubeconfig)', pgApply.status, pgApply.stdout.trim());
  assert.equal(pgApply.status, 0, pgApply.stderr);
  assert.equal(kc('-n', NS, 'create', 'configmap', 'someone-elses', '--from-literal=a=b').status, 0);
  log(`operator: configmap/someone-elses made in ${NS}`);
  const pgReady = Date.now();
  for (let i = 0; i < 240; i++) {
    if (kc('-n', NS, 'get', 'pod', 'ticket-db-0', '-o', 'jsonpath={.status.containerStatuses[0].ready}').stdout.trim() === 'true') break;
    await sleep(1500);
  }
  log(`the database ready in ${Math.round((Date.now() - pgReady) / 1000)} s:`, kc('-n', NS, 'get', 'statefulset,pvc,secret,service', '-l', 'fixture=k8sb-ticket', '-o', 'name').stdout.trim().split('\n'));
  const psql = (sql) => kc('-n', NS, 'exec', 'ticket-db-0', '--', 'psql', '-U', 'ticket', '-d', 'ticket', '-tAc', sql).stdout.trim();

  // ---- the engine; the kubeconfig registered by its file ----
  await fx.start({ args: [...REAL_ADAPTER] });
  let engine = fx.engine;
  const reg = await engine.post('/v1/setup/deploy-secrets', { ref: `deploy/${TAG}_surety`, path: out, format: 'kubeconfig' });
  assert.equal(reg.status, 200, reg.text);
  const pinned = { path: KUBECTL, sha256: sha(readFileSync(KUBECTL)) };
  const location = { name: `${TAG}-preview`, kubeconfig: `deploy/${TAG}_surety`, context: SURETY_CONTEXT, namespace: NS, qualification_namespace: QUAL };

  // The project: the ticket service, its checks (acceptance and smoke in the workspace, the behaviour
  // check against the deployment through the real check runner).
  const prog = installCheckProgram(fx.root);
  const behaveDir = join(fx.root, 'ticket-check');
  mkdirSync(behaveDir, { recursive: true });
  const behave = join(behaveDir, 'behave.mjs');
  writeFileSync(behave, `#!${process.execPath}\n${readFileSync(join(TICKET, 'behavior-check.mjs'), 'utf8')}`);
  chmodSync(behave, 0o755);
  const p = await checkProject(fx, {
    files: {
      [GOVERNED_FILE]: governedText({ protected_paths: ['.surety/checks/'], check_commands: { probe: { path: prog.program }, behave: { path: behave } }, runner_config: { direct: { read_paths: [...prog.readPaths, behaveDir] } } }),
      [defPath('acc')]: acceptance('acc', ['R1.1'], { command: ['probe', 'exit', '0'], timeout: 120, inputs: [defPath('acc')] }),
      [defPath('smoke')]: smoke('smoke', { command: ['probe', 'exit', '0'], timeout: 120, inputs: [defPath('smoke')] }),
      [defPath('behaves')]: definitionText('behaves', { kind: 'post_deploy_behavior', command: ['behave'], timeout_s: 120, gate_kinds: ['alpha_complete'], requires: ['environment', 'artifact_digest'], inputs: [defPath('behaves')] }),
      'package.json': TICKET_PACKAGE,
      'src/server.mjs': ticketServer('v1'),
    },
    tier: 'T1',
  });
  await changePolicy(engine, p.id, { autonomy: 'step', observation_cadence: 10, identity_observation_every: 1 });
  await qualifyRunnerByFixture(engine);
  const plan = await installIndexedPlan(engine, p.id, {
    index: [{ key: 'R1', criteria: ['R1.1'] }],
    stages: [{ number: 1, goal: 'ticket v1', implements: ['R1'] }],
  });
  const repo = withStore(fx.home, (db) => db.prepare('SELECT "dev_repo_path" FROM "projects" WHERE "id" = ?').get(p.id).dev_repo_path);

  // A stage built by the scripted role (its file), nominated; the candidate with its workspace checks recorded.
  const candidates = [];
  // v1 is the plan's one stage; v2 and v3 are later work of the project (a `fix` item each, as M201's
  // second candidate is), each nominating the next candidate.
  const buildStage = async (n, edit) => {
    const s0 = Date.now();
    const item = n === 1 ? plan.stages[0].work_item : await addItem(fx, p.id, 'fix');
    fx.scripted.script(item, [roleThat([edit], { nominate: true })]);
    const b = await runToEnd(fx, p.id, item, { timeoutMs: 300_000 });
    assert.deepEqual([b.outcome, b.reason_class], ['completed', 'none'], b.reason_text);
    const all = await waitForCandidates(fx, p.id, n);
    const c = all.at(-1);
    await ticksUntil(fx, p.id, () => {
      const latest = {};
      for (const x of executionsOf(fx.home, c.id)) if (['acc', 'smoke'].includes(x.key)) latest[x.key] = x;
      return ['acc', 'smoke'].every((k) => latest[k]?.status === 'recorded') ? latest : undefined;
    }, { timeoutMs: 600_000, what: `candidate ${n}'s workspace checks recorded` });
    candidates.push(c);
    log(`stage ${n} built and nominated: candidate ${c.id} (${candidateRow(fx.home, c.id).revision}) in ${Math.round((Date.now() - s0) / 1000)} s`);
    return c;
  };
  const v1 = await buildStage(1, step.write('src/app.js', 'export const release = "v1";\n'));

  // ---- the location: connection check, service mode written, the adapter qualified ----
  const cc = await engine.post(`/v1/projects/${p.id}/environments/alpha/connection-check`, { location, kubectl: pinned });
  files['connection-check'] = cc.body;
  log('connection check', cc.status, { failure: cc.body.failure, permissions: `${cc.body.permissions?.filter((x) => x.allowed === true).length}/${cc.body.permissions?.length} allowed`, data_verbs: cc.body.data_verbs?.map((x) => `${x.verb} ${x.resource}: ${x.allowed}`) });
  assert.equal(cc.body.failure, null, cc.text);
  assert.ok(cc.body.data_verbs.every((x) => x.allowed === false), 'the scoped ServiceAccount holds no verb on Secrets, PVCs or StatefulSets');
  const localPort = await freePort();
  const content = {
    adapter: 'kubernetes',
    adapter_version: '1',
    targets: ['app'],
    mode: 'service',
    location,
    kubectl: pinned,
    registry: { host: registry.host, url: registry.url },
    env: { DATABASE_HOST: 'ticket-db', DATABASE_USER: 'ticket', DATABASE_NAME: 'ticket' },
    secret_refs: [{ env: 'DATABASE_PASSWORD', secret: 'ticket-db', key: 'password' }],
    readiness_path: '/healthz',
    migration_probe: '/__surety/schema',
    port: 8080,
    resources: { cpu: '200m', memory: '192Mi' },
    access: { method: 'port_forward', local_port: localPort },
    identity_method: 'tree_digest',
  };
  const put = await engine.request('PUT', `/v1/projects/${p.id}/environments/alpha/config`, { body: content });
  log('PUT alpha config (service mode)', put.status, put.body.config ?? put.body);
  assert.ok([200, 201].includes(put.status), put.text);
  const q0 = Date.now();
  const q = await requestLong(engine, 'POST', '/v1/adapters/kubernetes/qualify', { location: { ...location, allow_qualification: true }, kubectl: pinned, images: IMAGES }, 1_800_000);
  log(`qualify ${q.status} in ${Math.round((Date.now() - q0) / 1000)} s`, { qualified: q.body?.qualified ?? q.body?.run?.qualified, id: q.body?.adapter_qualification ?? q.body?.run?.adapter_qualification });
  assert.equal(q.status, 200, q.text);
  for (let i = 0; i < 90 && kc('-n', QUAL, 'get', 'pods,replicasets.apps', '-o', 'name').stdout.trim() !== ''; i++) await sleep(1000);

  // ---- the operator's image of a candidate, recorded; the deployment; its verification ----
  const images = {};
  const imageOf = async (c, version) => {
    const listed = await engine.get(`/v1/projects/${p.id}/environments/alpha/images`);
    assert.equal(listed.status, 200, listed.text);
    assert.equal(listed.body.candidate.id, c.id, 'the current candidate');
    const artifact = listed.body.candidate.artifact_digest;
    const tree = join(fx.root, `tree-${version}`);
    mkdirSync(tree, { recursive: true });
    const ex = spawnSync('bash', ['-c', `git -C '${repo}' archive '${candidateRow(fx.home, c.id).revision}' | tar -x -C '${tree}'`], { encoding: 'utf8' });
    assert.equal(ex.status, 0, ex.stderr);
    const b0 = Date.now();
    const built = buildAndPush({ tag: TAG, tree, artifact, version, registry });
    made.images.push(built.local);
    log(`operator: ${version} built and published in ${Math.round((Date.now() - b0) / 1000)} s`, built);
    const rec = await engine.post(`/v1/projects/${p.id}/environments/alpha/images`, { candidate: c.id, image_ref: built.image_ref, built_by: `operator (${TAG} sandbox): docker buildx build --load`, published_by: `operator (${TAG} sandbox): docker push to ${registry.container}` });
    log(`POST images ${version}`, rec.status, rec.body.image ?? rec.body);
    assert.equal(rec.status, 201, rec.text);
    images[version] = { ...built, record: rec.body.image };
    return rec.body.image;
  };
  const envRead = async () => (await engine.get(`/v1/projects/${p.id}/environments/alpha`)).body.environment;
  const deployAndVerify = async (c, what) => {
    const d0 = Date.now();
    const before = operationsOf(fx.home, p.id, 'deploy').map((o) => o.id);
    const request = await deploy(engine, p.id, c.id, 'alpha');
    const op = await ticksUntil(fx, p.id, () => operationsOf(fx.home, p.id, 'deploy').find((o) => !before.includes(o.id)), { what: `${what}: the deploy operation` });
    const v = await ticksUntil(fx, p.id, () => withStore(fx.home, (db) => db.prepare('SELECT "id", "outcome", "deployment_generation", "missing", "identity_reads", "behavioral_results" FROM "deployment_verifications" WHERE "operation" = ? ORDER BY rowid DESC LIMIT 1').get(op.id)), { timeoutMs: 600_000, what: `${what}: the verification` }).catch((err) => {
      // What the engine and the cluster show when no verification came.
      log(`${what}: no verification`, withStore(fx.home, (db) => ({
        operation: db.prepare('SELECT "status", "orchestration_stage", "outcome_detail" FROM "operations" WHERE "id" = ?').get(op.id),
        attempts: db.prepare('SELECT "id", "status", "deployment_generation", "receipt", substr("reconciliation_reads", -800) AS "reads" FROM "operation_attempts" WHERE "operation" = ?').all(op.id),
        rounds: db.prepare('SELECT "id", "status", "step" FROM "verification_rounds" WHERE "operation" = ?').all(op.id),
        executions: db.prepare('SELECT x."id", x."status", c."key" FROM "check_executions" x JOIN "checks" c ON c."id" = x."check" WHERE x."environment" IS NOT NULL ORDER BY x.rowid DESC LIMIT 4').all(),
        decisions: db.prepare(`SELECT "id", "kind", "status" FROM "decisions" WHERE "status" = 'open'`).all(),
        work: db.prepare(`SELECT "id", "kind", "status", "blocker" FROM "work_items" WHERE "status" NOT IN ('complete', 'cancelled') ORDER BY "seq"`).all(),
      })));
      log('pods', kc('-n', NS, 'get', 'pods', '-o', 'wide').stdout);
      throw err;
    });
    log(`${what}: verification ${v.outcome} of generation ${v.deployment_generation} in ${Math.round((Date.now() - d0) / 1000)} s`, { missing: JSON.parse(v.missing ?? 'null'), behaviour: JSON.parse(v.behavioral_results ?? '[]').map((x) => [x.key, x.state]) });
    return { request, op, v };
  };
  const relayOpen = async () => {
    await engine.request('DELETE', `/v1/projects/${p.id}/environments/alpha/relay`).catch(() => null);
    const r = await engine.post(`/v1/projects/${p.id}/environments/alpha/relay`, {});
    log('relay', r.status, r.body.relay ?? r.body);
    return r;
  };

  // Step 1: deploy v1.
  steps.deploy_v1 = { started: at() };
  const imgV1 = await imageOf(v1, 'v1');
  const d1 = await deployAndVerify(v1, 'v1');
  assert.equal(d1.v.outcome, 'verified');
  let er = await envRead();
  steps.deploy_v1 = { ...steps.deploy_v1, location: { name: location.name, namespace: NS, cluster: er.location?.cluster }, candidate: v1.id, expected_digest: imgV1.image_digest, running_digest: er.serving?.image_digest, generation: er.serving?.generation, version: er.serving?.version, verification: d1.v.outcome, behaviour: JSON.parse(d1.v.behavioral_results ?? '[]').map((x) => [x.key, x.state]), image: er.image, serving: er.serving, preview: er.preview };
  log('after v1', steps.deploy_v1);
  assert.equal(er.serving.image_digest, imgV1.image_digest, 'the running digest is the expected one');
  assert.equal(er.serving.generation, 1, '(a) deploy v1: generation 1');
  assert.deepEqual(steps.deploy_v1.behaviour, [['behaves', 'passed']], '(a) the application-level check passed through the real check runner');

  // Step 2: durable data, through the relay.
  const r1 = await relayOpen();
  assert.ok([200, 201].includes(r1.status), r1.text);
  const made1 = await call(localPort, 'POST', '/tickets', { title: 'the printer on floor 3 is on fire' });
  const changed = await call(localPort, 'POST', `/tickets/${made1.body?.id}/status`, { status: 'in_progress' });
  steps.create_data = { ticket: changed.body, created: made1.status, changed: changed.status };
  log('ticket', steps.create_data);
  assert.equal(made1.status, 201);
  const ticketId = made1.body.id;
  assert.deepEqual((changed.body?.history ?? []).map((h) => h.status), ['open', 'in_progress'], '(a) the ticket\'s ordered history');

  // Step 3: upgrade to v2, make before break sampled.
  const v2 = await buildStage(2, step.write('src/server.mjs', ticketServer('v2')));
  const imgV2 = await imageOf(v2, 'v2');
  const samples = [];
  let sampling = true;
  const sampler = (async () => {
    while (sampling) {
      const r = await new Promise((resolve) => {
        const ch = spawn(KUBECTL, [`--kubeconfig=${admin}`, '--context=default', '-n', NS, 'get', 'pods', '-l', 'app.kubernetes.io/managed-by=surety', '-o', 'json'], { env: kenv });
        let s = '';
        ch.stdout.on('data', (c) => (s += c));
        ch.on('close', () => resolve(s));
      });
      try {
        const items = JSON.parse(r).items ?? [];
        const ready = items.filter((x) => !x.metadata.deletionTimestamp && (x.status.containerStatuses ?? []).every((c) => c.ready)).map((x) => x.metadata.labels['surety.dev/generation']);
        samples.push({ at: Date.now(), ready });
      } catch {
        samples.push({ at: Date.now(), ready: null });
      }
      await sleep(1000);
    }
  })();
  const d2 = await deployAndVerify(v2, 'v2');
  sampling = false;
  await sampler;
  const zero = samples.filter((s) => Array.isArray(s.ready) && s.ready.length === 0);
  er = await envRead();
  const r2 = await relayOpen();
  const read2 = await call(localPort, 'GET', `/tickets/${ticketId}`);
  const prio = await call(localPort, 'POST', `/tickets/${ticketId}/priority`, { priority: 'high' });
  const mig = psql("SELECT name || ':' || applied_by FROM schema_migrations ORDER BY name");
  // A repeat reconciliation: ticks; one Deployment of g2, no new ReplicaSet, one 0002 row.
  for (let i = 0; i < 4; i++) await engine.post(`/v1/projects/${p.id}/tick`, {}).catch(() => null);
  await sleep(5000);
  const deps = kc('-n', NS, 'get', 'deployments.apps,replicasets.apps', '-l', 'app.kubernetes.io/managed-by=surety', '-o', 'name').stdout.trim().split('\n');
  steps.upgrade_v2 = { candidate: v2.id, verification: d2.v.outcome, generation: er.serving?.generation, expected_digest: imgV2.image_digest, running_digest: er.serving?.image_digest, version_read: er.serving?.version, schema: er.serving?.schema, samples: samples.length, zero_ready_samples: zero.length, relay: r2.status, ticket_read: read2.body, priority_write: prio.body, schema_migrations: mig.split('\n'), objects_after_repeat: deps, migration_0002_rows: psql("SELECT count(*) FROM schema_migrations WHERE name = '0002_priority'") };
  log('after v2', steps.upgrade_v2);
  assert.equal(d2.v.outcome, 'verified');
  assert.equal(er.serving.version, 'v2');
  assert.equal(zero.length, 0, 'no sample with zero ready pods');
  assert.equal(steps.upgrade_v2.migration_0002_rows, '1', 'M659 (b): one schema_migrations row for 0002');
  assert.equal(steps.upgrade_v2.objects_after_repeat.filter((n) => n.startsWith('deployment.apps/')).length, 1, 'M659 (c): one Deployment after the repeat reconcile');
  assert.equal(steps.upgrade_v2.objects_after_repeat.filter((n) => n.startsWith('replicaset.apps/')).length, 1, 'M659 (c): no second ReplicaSet of v2');
  assert.equal(prio.status, 200, 'M659 (b): the new field written');

  // Step 4: v3-bad, then the owner's recovery.
  const v3 = await buildStage(3, step.write('src/server.mjs', ticketServer('v3-bad')));
  const imgV3 = await imageOf(v3, 'v3-bad');
  const f0 = Date.now();
  const before3 = operationsOf(fx.home, p.id, 'deploy').map((o) => o.id);
  await deploy(engine, p.id, v3.id, 'alpha');
  const op3 = await ticksUntil(fx, p.id, () => operationsOf(fx.home, p.id, 'deploy').find((o) => !before3.includes(o.id)), { what: 'v3: the deploy operation' });
  await ticksUntil(fx, p.id, () => withStore(fx.home, (db) => db.prepare('SELECT "orchestration_stage" FROM "operations" WHERE "id" = ?').get(op3.id).orchestration_stage) === 'ended' || undefined, { timeoutMs: 1_200_000, what: 'v3: the release ended' });
  const opDetail = withStore(fx.home, (db) => JSON.parse(db.prepare('SELECT "outcome_detail" FROM "operations" WHERE "id" = ?').get(op3.id).outcome_detail ?? 'null'));
  er = await envRead();
  const r3 = await relayOpen();
  const read3 = await call(localPort, 'GET', `/tickets/${ticketId}`);
  const pods3 = kc('-n', NS, 'get', 'pods', '-l', 'app.kubernetes.io/managed-by=surety', '-o', 'custom-columns=NAME:.metadata.name,GEN:.metadata.labels.surety\\.dev/generation,READY:.status.containerStatuses[0].ready', '--no-headers').stdout.trim().split('\n');
  steps.fail_v3 = { candidate: v3.id, image: imgV3.image_digest, ended_in: `${Math.round((Date.now() - f0) / 1000)} s`, operation: op3.id, outcome_detail: opDetail, serving: er.serving, last_failure: er.last_failure, next_action: er.next_action, preview: er.preview, relay: r3.status, ticket_read_through_serving: read3.body, pods: pods3 };
  log('after v3-bad', steps.fail_v3);
  assert.equal(er.serving.version, 'v2', 'v2 still serves');
  assert.equal(er.preview.state === 'open' || er.preview.state === 'openable', true);
  // The owner's route as the read states it (M660 (b), item 74): the redeploy of the environment's
  // verified candidate v2, superseded by v3, naming the verified image record.
  assert.equal(er.next_action?.action, 'redeploy_verified_candidate', JSON.stringify(er.next_action));
  assert.equal(er.next_action.candidate, v2.id, JSON.stringify(er.next_action));
  assert.equal(er.next_action.image_record?.image_digest, imgV2.image_digest, JSON.stringify(er.next_action));
  // The owner's documented route (M653 (b)): POST …/deployments of the verified candidate.
  const beforeR = operationsOf(fx.home, p.id, 'deploy').map((o) => o.id);
  const asked = await requestDeployment(engine, p.id, v2.id, 'alpha');
  log('owner: POST deployments of the verified candidate', asked.status, asked.body?.authorization?.status ?? asked.body?.code ?? asked.body);
  let recoveryVerification = null;
  if ([200, 201].includes(asked.status) && asked.body?.authorization?.status === 'issued') {
    const opR = await ticksUntil(fx, p.id, () => operationsOf(fx.home, p.id, 'deploy').find((o) => !beforeR.includes(o.id)), { what: 'recovery: the deploy operation', timeoutMs: 300_000 }).catch((err) => ({ error: err.message }));
    if (opR.id) {
      recoveryVerification = await ticksUntil(fx, p.id, () => withStore(fx.home, (db) => db.prepare('SELECT "outcome", "deployment_generation" FROM "deployment_verifications" WHERE "operation" = ? ORDER BY rowid DESC LIMIT 1').get(opR.id)), { timeoutMs: 900_000, what: 'recovery: the verification' }).catch((err) => ({ error: err.message }));
      if (!recoveryVerification.outcome) recoveryVerification.operation = withStore(fx.home, (db) => db.prepare('SELECT "status", "orchestration_stage", "outcome_detail" FROM "operations" WHERE "id" = ?').get(opR.id));
    } else recoveryVerification = opR;
  }
  // Observed healthy after the recovery (the observer's cadence, 10 s).
  let healthyR = null;
  for (let i = 0; i < 60 && recoveryVerification?.outcome === 'verified'; i++) {
    await engine.post(`/v1/projects/${p.id}/tick`, {}).catch(() => null);
    healthyR = (await envRead()).observed;
    if (healthyR?.condition === 'healthy' && healthyR.deployment_generation === recoveryVerification.deployment_generation) break;
    await sleep(2000);
  }
  er = await envRead();
  const rr = await relayOpen();
  const readR = await call(localPort, 'GET', `/tickets/${ticketId}`);
  const writeR = await call(localPort, 'POST', `/tickets/${ticketId}/status`, { status: 'resolved' });
  steps.recover = { initiated: 'owner', request: { status: asked.status, body: asked.body?.authorization ?? asked.body }, verification: recoveryVerification, recovery: er.recovery, serving: er.serving, last_failure: er.last_failure, relay: rr.status, ticket_read: readR.body, ticket_write: writeR.body, observed: healthyR && { condition: healthyR.condition, deployment_generation: healthyR.deployment_generation }, automatic_rollback: false };
  log('after recovery', steps.recover);
  // M660 (b), (c) as Sean ruled item 74 (2026-12-09): the superseded verified candidate's redeploy
  // accepted, verified, observed healthy, its verified image deployed, recovery recorded.
  assert.ok([200, 201].includes(asked.status), asked.text);
  assert.equal(asked.body?.authorization?.status, 'issued', asked.text);
  assert.equal(recoveryVerification?.outcome, 'verified', JSON.stringify(recoveryVerification));
  assert.equal(healthyR?.condition, 'healthy', JSON.stringify(healthyR));
  assert.equal(er.serving?.image_digest, imgV2.image_digest, 'the verified image record of v2 deployed');
  assert.equal(er.serving?.version, 'v2');
  assert.equal(er.recovery?.initiated_by, 'owner', JSON.stringify(er.recovery));
  assert.equal(er.recovery?.to_generation, er.serving.generation, JSON.stringify(er.recovery));
  assert.equal(readR.status, 200, 'the ticket is read after the recovery');
  assert.equal(writeR.status, 200, 'and written');
  assert.equal(readR.body?.id, Number(ticketId));

  // Step 5: restart; the reads deploy nothing; the scoped teardown; the data survives.
  const counts = () => withStore(fx.home, (db) => ({ requests: db.prepare('SELECT COUNT(*) AS n FROM "deployment_requests"').get().n, operations: db.prepare('SELECT COUNT(*) AS n FROM "operations"').get().n }));
  await engine.request('DELETE', `/v1/projects/${p.id}/environments/alpha/relay`).catch(() => null);
  const servingBefore = er.serving;
  await fx.engine.stop();
  await fx.start({ args: [...REAL_ADAPTER] });
  engine = fx.engine;
  const c0 = counts();
  for (let i = 0; i < 20; i++) {
    er = await envRead();
    if (er.serving?.source === 'cluster_read' && er.observed?.condition === 'healthy') break;
    await sleep(2000);
  }
  for (const path of [`/v1/projects/${p.id}`, `/v1/projects/${p.id}/environments/alpha`, `/v1/projects/${p.id}/environments`, '/v1/projects', `/v1/projects/${p.id}/iterations`, `/v1/projects/${p.id}/environments/alpha/images`]) await engine.get(path);
  const c1 = counts();
  const clusterImage = kc('-n', NS, 'get', 'pods', '-l', 'app.kubernetes.io/managed-by=surety', '-o', 'jsonpath={.items[*].status.containerStatuses[0].imageID}').stdout.trim();
  steps.restart = { serving_before: servingBefore, serving_after: er.serving, cluster_image_ids: clusterImage, preview: er.preview, observed: er.observed?.condition, readiness: (await engine.get(`/v1/projects/${p.id}`)).body.project?.build?.deploy_readiness?.state, counts_before_reads: c0, counts_after_reads: c1 };
  log('after restart', steps.restart);
  assert.deepEqual(c1, c0, 'the reads made no request and no operation');
  assert.deepEqual([steps.restart.serving_after?.generation, steps.restart.serving_after?.image_digest], [servingBefore.generation, servingBefore.image_digest], 'M661 (a): the cluster\'s generation and digest after the restart');
  assert.equal(steps.restart.preview?.state, 'openable', 'M661 (a): openable after the first reconcile');
  // M662 (d) (R-K2): the teardown preview the environment read serves before the teardown.
  steps.teardown_preview = er.teardown === undefined ? 'absent' : er.teardown;
  const td = await engine.post(`/v1/projects/${p.id}/environments/alpha/teardown`, {});
  assert.equal(td.status, 202, td.text);
  await ticksUntil(fx, p.id, () => operationsOf(fx.home, p.id, 'teardown').find((o) => withStore(fx.home, (db) => db.prepare('SELECT "state" FROM "deploy_journal_state" WHERE "operation" = ?').get(o.id)?.state) === 'finalized'), { what: 'the teardown finalized', timeoutMs: 300_000 });
  for (let i = 0; i < 90 && kc('-n', NS, 'get', 'pods,replicasets.apps', '-l', 'app.kubernetes.io/managed-by=surety', '-o', 'name').stdout.trim() !== ''; i++) await sleep(1000);
  const left = kc('-n', NS, 'get', 'configmaps,deployments.apps,services,statefulsets.apps,persistentvolumeclaims,secrets', '-o', 'name').stdout.trim().split('\n');
  const ticketAfter = psql(`SELECT row_to_json(t) FROM tickets t WHERE id = ${Number(ticketId)}`);
  steps.teardown = { left, ticket_in_database: ticketAfter ? JSON.parse(ticketAfter) : null, namespaces: kc('get', 'namespaces', '-o', 'name').stdout.trim().split('\n') };
  log('after teardown', steps.teardown);
  assert.ok(left.includes('statefulset.apps/ticket-db') && left.includes('persistentvolumeclaim/data-ticket-db-0') && left.includes('secret/ticket-db') && left.includes('configmap/someone-elses'), JSON.stringify(left));
  assert.ok(!left.some((n) => n.includes('surety-env-')), 'nothing of the app left');
  assert.ok(steps.teardown.ticket_in_database && steps.teardown.ticket_in_database.id === Number(ticketId), 'M662 (b): the ticket read through the database after the teardown');
  // The fixture's own data disposed of separately, after the evidence (the operator's step).
  const disposed = kc('-n', NS, 'delete', 'statefulset/ticket-db', 'service/ticket-db', 'secret/ticket-db', 'persistentvolumeclaim/data-ticket-db-0', '--wait=false');
  steps.disposal = { by: 'operator (the admin kubeconfig)', exit: disposed.status, out: disposed.stdout.trim().split('\n') };
  log('fixture data disposed of', steps.disposal);

  // (b) M624 on the same cluster, the static regression control: the first Verifier's journey
  // (harness/deploy/k8s-static-journey.mjs, SEAM.md §594) with the engine of this journey, the
  // scoped kubeconfig its bootstrap wrote (registered again under a ref of its own), the same
  // namespaces. Its teardown asserts the namespace holds only its foreign ConfigMap after, so the
  // operator's own foreign ConfigMap is removed first and the database's pod awaited gone.
  const s0 = Date.now();
  kc('-n', NS, 'delete', 'configmap', 'someone-elses');
  for (let i = 0; i < 120 && kc('-n', NS, 'get', 'configmaps,deployments.apps,replicasets.apps,services,pods', '-o', 'name').stdout.trim().split('\n').filter((n) => n !== '' && !n.endsWith('kube-root-ca.crt')).length > 0; i++) await sleep(1000);
  steps.static_control = { started: at(), namespace_before: kc('-n', NS, 'get', 'configmaps,deployments.apps,replicasets.apps,services,pods,persistentvolumeclaims', '-o', 'name').stdout.trim().split('\n') };
  const staticLocation = { name: `${TAG}-static`, kubeconfig: `deploy/${TAG}_static`, context: SURETY_CONTEXT, namespace: NS, qualification_namespace: QUAL };
  const facts = await runStaticSiteJourney({ fx, kubectl: KUBECTL, scoped: out, ref: `deploy/${TAG}_static`, suretyContext: SURETY_CONTEXT, location: staticLocation, images: IMAGES, kc, preview: NS, qualification: QUAL, log: (...a) => log('M624 control:', ...a) });
  steps.static_control = { ...steps.static_control, duration: `${Math.round((Date.now() - s0) / 1000)} s`, facts };
  log('M624 control on the same cluster', steps.static_control);
  assert.equal(facts.serving_verified, true, '(b) the static control: serving_verified');
  steps.duration = at();
  log('done');
});

