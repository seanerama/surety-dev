// A sandbox journey for the kubernetes adapter against a DISPOSABLE k3s-in-
// docker cluster this file creates and deletes (never a context of the
// user's ~/.kube/config, never the owner's cluster). Not a developer test
// the unit runner picks up (`*.sandbox.mjs`): run by hand,
//   TMPDIR=<short dir> node --test test/unit/kubernetes-k3s.sandbox.mjs
// only when the host has at least 10 GiB available and docker runs nothing.
// The real kubectl of this host (/usr/local/bin/kubectl) is pinned; the
// images are public ones pinned by the digests docker reads for them now.
// The container is removed at the end, in `after`, whatever happened.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';

import { scriptedEngine, tickUntil } from '../acceptance/harness/runs.mjs';
import { withStore } from '../acceptance/harness/store.mjs';
import { SITE } from './static-fixtures.mjs';
import { completeRound, deploy, deployable, operationsOf, postDeployExecutions, qualifyByFixture } from '../acceptance/harness/deploy/kernel.mjs';

const KUBECTL = '/usr/local/bin/kubectl';
const K3S = 'rancher/k3s:v1.31.6-k3s1';
const sha = (b) => createHash('sha256').update(b).digest('hex');
const run = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: 'utf8', timeout: 600_000, ...opts });
const log = (...a) => console.log('[sandbox]', ...a);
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function digestOf(image) {
  const r = run('docker', ['buildx', 'imagetools', 'inspect', image]);
  const m = /^Digest:\s+(sha256:[0-9a-f]{64})/m.exec(r.stdout ?? '');
  if (!m) throw new Error(`no digest for ${image}: ${r.stderr}`);
  return `docker.io/library/${image}@${m[1]}`;
}

test('a static site on a disposable k3s cluster through the engine: connection check, bind, deploy, rollout, verify, relay, logs, teardown', { timeout: 1_500_000 }, async (t) => {
  const mem = Number(/MemAvailable:\s+(\d+)/.exec(readFileSync('/proc/meminfo', 'utf8'))?.[1] ?? 0);
  const busy = run('docker', ['ps', '-q']).stdout.trim();
  if (mem < 10_485_760 || busy !== '') {
    log(`not run: MemAvailable ${mem} kB (needs 10485760), docker running ${busy === '' ? 'nothing' : busy.split('\n').length}`);
    return;
  }
  const pulled = run('docker', ['pull', '-q', K3S]);
  if (pulled.status !== 0) {
    log(`not run: the k3s image could not be pulled: ${pulled.stderr.trim()}`);
    return;
  }
  const name = `surety-k3s-${randomBytes(3).toString('hex')}`;
  const apiPort = await freePort();
  t.after(() => {
    const rm = run('docker', ['rm', '-f', name]);
    log(`docker rm -f ${name}: exit ${rm.status}`);
  });
  const started = run('docker', ['run', '-d', '--privileged', '--name', name, '-p', `127.0.0.1:${apiPort}:6443`, K3S, 'server', '--disable', 'traefik', '--disable', 'servicelb', '--disable', 'metrics-server']);
  assert.equal(started.status, 0, started.stderr);
  log(`started ${name} on 127.0.0.1:${apiPort}`);
  const images = { init: digestOf('busybox:1.37'), runtime: digestOf('node:22-alpine') };
  log('images', JSON.stringify(images));

  const fx = await scriptedEngine(t, { start: false });
  const kubeconfig = join(fx.root, 'k3s.yaml');
  for (let i = 0; i < 120; i++) {
    const c = run('docker', ['exec', name, 'cat', '/etc/rancher/k3s/k3s.yaml']);
    if (c.status === 0 && c.stdout.includes('server:')) {
      writeFileSync(kubeconfig, c.stdout.replace(/server: https:\/\/127\.0\.0\.1:6443/, `server: https://127.0.0.1:${apiPort}`), { mode: 0o600 });
      break;
    }
    await sleep(1000);
  }
  assert.ok(existsSync(kubeconfig), 'the cluster wrote its kubeconfig');
  const kc = (...args) => run(KUBECTL, [`--kubeconfig=${kubeconfig}`, '--context=default', ...args], { env: { PATH: '/usr/bin:/bin', HOME: fx.root } });
  for (let i = 0; i < 180; i++) {
    const r = kc('get', 'nodes', '-o', 'jsonpath={.items[0].status.conditions[?(@.type=="Ready")].status}');
    if (r.stdout.trim() === 'True') break;
    await sleep(1000);
  }
  for (let i = 0; i < 120; i++) {
    if (kc('get', 'serviceaccount', 'default', '-n', 'default').status === 0) break;
    await sleep(1000);
  }
  assert.equal(kc('create', 'namespace', 'surety-sandbox').status, 0);
  assert.equal(kc('-n', 'surety-sandbox', 'create', 'configmap', 'someone-elses', '--from-literal=a=b').status, 0);
  log('cluster ready; namespace surety-sandbox and a foreign ConfigMap made');

  // The deploy secret holds its credential on one line: the kubeconfig's base64.
  const secret = join(fx.root, 'k3s.b64');
  writeFileSync(secret, `${readFileSync(kubeconfig).toString('base64')}\n`, { mode: 0o600 });
  await fx.start({ args: ['--secret-file', `deploy/k3s=${secret}`] });
  const engine = fx.engine;
  const location = { name: 'sandbox', kubeconfig: 'deploy/k3s', context: 'default', namespace: 'surety-sandbox' };
  const pinned = { path: KUBECTL, sha256: sha(readFileSync(KUBECTL)) };
  const localPort = await freePort();
  const ctx = await deployable(fx, {
    policy: { observation_cadence: 10, identity_observation_every: 1 },
    files: SITE,
    name: 'alpha',
    qualify: false,
    config: { adapter: 'kubernetes', runtime: undefined, start: undefined, mode: 'static', location, kubectl: pinned, images, access: { method: 'port_forward', local_port: localPort } },
  });
  const project = ctx.project;
  const check = await engine.post(`/v1/projects/${project}/environments/alpha/connection-check`, {});
  log('connection check', check.status, JSON.stringify({ ...check.body, permissions: `${check.body.permissions?.filter((p) => p.allowed).length}/${check.body.permissions?.length} allowed` }));
  assert.equal(check.status, 200);
  assert.equal(check.body.reachable, true);
  assert.equal(check.body.failure, null);
  const content = withStore(fx.home, (db) => JSON.parse(db.prepare('SELECT "content" FROM "environment_configs" WHERE "id" = ?').get(ctx.config.id).content));
  log('bound', JSON.stringify(content.location.cluster));

  await qualifyByFixture(engine, { adapter: 'kubernetes' });
  const request = await deploy(engine, project, ctx.candidate.id, 'alpha');
  log('authorization', request.authorization.status);
  const execution = await tickUntil(engine, project, () => postDeployExecutions(fx.home, ctx.candidate.id)[0], { max: 30, what: 'the round to register its post-deploy check' });
  const [op] = operationsOf(fx.home, project, 'deploy');
  const attempt = withStore(fx.home, (db) => db.prepare('SELECT "status", "receipt", "reconciliation_reads", "app_instance" FROM "operation_attempts" WHERE "operation" = ?').get(op.id));
  log('attempt', attempt.status, 'receipt', JSON.stringify(JSON.parse(attempt.receipt).steps.map((s) => `${s.step}: ${s.detail}`)));
  log('app instance', attempt.app_instance);
  await completeRound(ctx, execution);
  log('candidate alpha_deployed');
  const er = (await engine.get(`/v1/projects/${project}/environments/alpha`)).body.environment;
  log('environment read', JSON.stringify({ status: er.status, conditions: er.conditions, supervision: er.supervision, observed: er.observed?.condition ?? er.observed }));
  assert.equal(er.status.phase, 'available');
  let observed = null;
  for (let i = 0; i < 40 && observed?.condition !== 'healthy'; i++) {
    await sleep(1000);
    await engine.post(`/v1/projects/${project}/tick`, {}).catch(() => null);
    observed = (await engine.get(`/v1/projects/${project}/environments/alpha`)).body.environment.observed;
  }
  log('observed', JSON.stringify(observed));
  log('objects', kc('-n', 'surety-sandbox', 'get', 'configmaps,deployments.apps,services', '--show-labels', '--no-headers').stdout.trim());

  const relay = await engine.post(`/v1/projects/${project}/environments/alpha/relay`, {});
  log('relay', relay.status, JSON.stringify(relay.body.relay ?? relay.body));
  assert.ok([200, 201].includes(relay.status));
  const page = await get(localPort, '/');
  log('GET / through the relay', page.status, JSON.stringify(page.bytes.toString().slice(0, 120)));
  assert.equal(page.bytes.toString(), SITE['index.html']);
  const id = await get(localPort, '/__surety/identity');
  log('GET /__surety/identity', id.status, id.bytes.toString().trim());
  assert.equal(JSON.parse(id.bytes.toString()).manifest_digest, op.finalizer_inputs.artifact_digest);
  assert.equal((await engine.request('DELETE', `/v1/projects/${project}/environments/alpha/relay`)).status, 200);

  assert.equal((await engine.post(`/v1/projects/${project}/environments/alpha/logs`, {})).status, 202);
  const logs = await tickUntil(engine, project, async () => {
    const r = (await engine.get(`/v1/projects/${project}/environments/alpha/logs`)).body;
    return r.state === 'collected' || r.state === 'refused' ? r : undefined;
  }, { max: 6, what: 'the logs collected' }).catch((e) => ({ error: e.message }));
  log('logs', JSON.stringify(logs).slice(0, 400));

  const td = await engine.post(`/v1/projects/${project}/environments/alpha/teardown`, {});
  assert.equal(td.status, 202);
  await tickUntil(engine, project, () => operationsOf(fx.home, project, 'teardown').find((o) => withStore(fx.home, (db) => db.prepare('SELECT "state" FROM "deploy_journal_state" WHERE "operation" = ?').get(o.id).state) === 'finalized'), { max: 20, what: 'the teardown finalized' });
  const left = kc('-n', 'surety-sandbox', 'get', 'configmaps,deployments.apps,services', '-o', 'name').stdout.trim().split('\n');
  log('after teardown, in surety-sandbox:', JSON.stringify(left));
  assert.deepEqual(left.filter((n) => !n.endsWith('kube-root-ca.crt')), ['configmap/someone-elses']);
  assert.equal(kc('get', 'namespace', 'surety-sandbox', '-o', 'name').stdout.trim(), 'namespace/surety-sandbox', 'the namespace remains');
  log('teardown left the namespace and the foreign ConfigMap');
});
