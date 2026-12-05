// Developer test for the kubernetes adapter through the engine's API on the
// kernel lane (the owner's objective of 2026-10-29; SHAPES.md (kubernetes)):
// a disposable harness engine holding a kubeconfig as a deploy secret, the
// FAKE kubectl (fixtures/kubernetes/fake-kubectl.mjs) as the location's
// pinned kubectl, and the ordinary journey: the adapter read, the
// connection check before and after the location is written, PUT …/config
// binding the location to its cluster, the deployment request issued by
// alpha_authorize, the Release Operator's deploy of the three objects, the
// verification round's identity read through a port-forward, alpha_deployed,
// the environment read's rollout and conditions, the relay, and the
// teardown leaving the namespace and a foreign object. No cluster, no real
// kubectl.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { assertRefused } from '../acceptance/harness/fixtures.mjs';
import { scriptedEngine, tickUntil } from '../acceptance/harness/runs.mjs';
import { withStore } from '../acceptance/harness/store.mjs';
import { SITE } from './static-fixtures.mjs';
import { completeRound, deploy, deployable, operationsOf, postDeployExecutions, putConfig, qualifyByFixture } from '../acceptance/harness/deploy/kernel.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const sha = (b) => createHash('sha256').update(b).digest('hex');
const SERVER = 'https://10.20.30.40:6443';
const KS_UID = '1b4e28ba-2fa1-11d2-883f-0016d3cca427';
const CA = Buffer.from('-----BEGIN CERTIFICATE-----\nZmFrZSBjYQ==\n-----END CERTIFICATE-----\n');
const D = (c) => `sha256:${c.repeat(64)}`;
const IMAGES = { init: `docker.io/library/busybox:1.37@${D('a')}`, runtime: `docker.io/library/node:22-alpine@${D('b')}` };

const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
const get = (port, path) =>
  new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, path, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, bytes: Buffer.concat(chunks) }));
    });
    req.on('error', (e) => resolve({ status: null, error: e.code }));
    req.end();
  });

test('a static site to a kubernetes location through the engine: bound at the write, deployed by the Release Operator, verified through a port-forward, relayed, torn down leaving what is not its own', async (t) => {
  const fx = await scriptedEngine(t, { start: false });
  const bin = join(fx.root, 'kb');
  mkdirSync(bin);
  const kubectl = join(bin, 'kubectl');
  writeFileSync(kubectl, `#!${process.execPath}\n${readFileSync(join(root, 'test', 'unit', 'fixtures', 'kubernetes', 'fake-kubectl.mjs'), 'utf8')}`);
  chmodSync(kubectl, 0o755);
  writeFileSync(
    join(bin, 'scenario.json'),
    JSON.stringify({
      clusters: { [SERVER]: { uid: KS_UID, version: 'v1.36.5+k3s1', reachable: true, username: 'surety-deployer' } },
      namespaces: { 'kube-system': KS_UID, 'surety-alpha': 'a1a1a1a1-0000-0000-0000-000000000000', 'surety-qual': 'b2b2b2b2-0000-0000-0000-000000000000' },
      rollout: 'available',
      started_at: '2026-10-29T06:00:00Z',
    }),
  );
  // A foreign object in the namespace, before anything of the engine's.
  writeFileSync(join(bin, 'state.json'), JSON.stringify({ objects: [{ namespace: 'surety-alpha', kind: 'ConfigMap', name: 'someone-elses', uid: '77777777-7777-7777-7777-777777777777', labels: { app: 'theirs' }, annotations: {} }], pods: [], seq: 0 }));
  const kubeconfig = join(fx.root, 'kubeconfig.json');
  writeFileSync(
    kubeconfig,
    JSON.stringify({
      'current-context': 'not-this-one',
      clusters: [{ name: 'alpha', cluster: { server: SERVER, 'certificate-authority-data': CA.toString('base64') } }],
      contexts: [
        { name: 'alpha-ctx', context: { cluster: 'alpha', user: 'deployer' } },
        { name: 'not-this-one', context: { cluster: 'nowhere', user: 'deployer' } },
      ],
      users: [{ name: 'deployer', user: { token: 'fake-token' } }],
    }),
    { mode: 0o600 },
  );
  await fx.start({ args: ['--secret-file', `deploy/kube_alpha=${kubeconfig}`] });
  const engine = fx.engine;

  // The adapter read (SHAPES.md §1, with the console's settled interface).
  const read = await engine.get('/v1/adapters/kubernetes');
  assert.equal(read.status, 200, read.text);
  for (const k of ['adapter', 'adapter_version', 'qualification', 'kubectl', 'modes', 'static', 'outputs', 'image_path', 'access_methods', 'artifact_max_bytes', 'images', 'node_selector_default', 'resources_default']) assert.ok(k in read.body, k);
  assert.deepEqual(read.body.modes, ['static', 'service']);
  assert.deepEqual(read.body.outputs, [{ kind: 'node_service', hosted: true }, { kind: 'static_site', hosted: true, downloadable: true }]);
  assert.equal(read.body.image_path, 'configmap_artifact');
  assert.deepEqual(read.body.access_methods, ['port_forward']);
  assert.equal(read.body.artifact_max_bytes, 921600);
  assert.equal(read.body.images, null, 'no images suggested: the engine never resolves a tag itself');
  assert.deepEqual(read.body.node_selector_default, { 'kubernetes.io/arch': 'amd64' });
  assert.deepEqual(read.body.resources_default, { cpu: '100m', memory: '128Mi' });
  // The owner's ruling of 2026-10-29: this slice says what it is.
  assert.equal(read.body.label, 'static-site Kubernetes preview');
  assert.ok(read.body.deferred.includes('image build') && read.body.deferred.includes('image publish (registry)'), JSON.stringify(read.body.deferred));
  assert.match(read.body.description, /^static-site Kubernetes preview: .*image build and publish are deferred$/);
  assert.equal(read.body.kubectl.supported_skew_minor_versions, 1);
  // The owner's ruling of 2026-10-29: credential states and namespace listing disabled, said.
  assert.deepEqual(read.body.credential.states, ['ok', 'missing', 'unreadable', 'expired', 'rejected']);
  assert.equal(read.body.credential.rotate_warning_days, 14);
  assert.match(read.body.namespaces, /^Namespaces are configured explicitly/);
  // Objection 227 (M617 (a)): the hint names the scoped ServiceAccount the bootstrap creates, and the register route.
  assert.deepEqual([read.body.credential.service_account.name, read.body.credential.service_account.namespace, read.body.credential.service_account.bound_in], ['surety-deployer', 'surety-preview', ['surety-preview', 'surety-qualification']]);
  assert.match(read.body.credential.service_account.statement, /scoped ServiceAccount surety-deployer \(namespace surety-preview\)/);
  assert.match(read.body.credential.register, /^POST \/v1\/setup\/deploy-secrets /);
  // The console's finding K2: every candidate with the version the engine read, and the skew rule.
  assert.ok(Array.isArray(read.body.kubectl_candidates));
  for (const c of read.body.kubectl_candidates) assert.deepEqual(Object.keys(c).sort(), ['path', 'sha256', 'source', 'version']);
  assert.match(read.body.kubectl_skew_rule, /within 1 minor version/);
  if (read.body.kubectl_candidates.length > 0) assert.equal(read.body.kubectl.path, read.body.kubectl_candidates[0].path, 'kubectl is the first candidate');

  // A kubeconfig registered by its protected file (YAML, many lines): the
  // engine encodes it itself; nothing of it is answered.
  const yamlConfig = join(fx.root, 'alpha.kubeconfig');
  const TOKEN = 'synthetic-journey-token-0123456789abcdef';
  writeFileSync(
    yamlConfig,
    `apiVersion: v1\nkind: Config\nclusters:\n- cluster:\n    certificate-authority-data: ${CA.toString('base64')}\n    server: ${SERVER}\n  name: alpha\ncontexts:\n- context:\n    cluster: alpha\n    user: deployer\n  name: alpha-ctx\ncurrent-context: alpha-ctx\nusers:\n- name: deployer\n  user:\n    token: ${TOKEN}\n`,
    { mode: 0o600 },
  );
  const reg = await engine.post('/v1/setup/deploy-secrets', { ref: 'deploy/kube_yaml', path: yamlConfig, format: 'kubeconfig' });
  assert.equal(reg.status, 200, reg.text);
  assert.deepEqual(reg.body.secret.contexts, ['alpha-ctx']);
  const listed = await engine.get('/v1/setup/deploy-secrets');
  assert.deepEqual(listed.body.secrets.map((x) => [x.ref, x.source, x.loaded]), [['deploy/kube_alpha', 'secret_file_flag', true], ['deploy/kube_yaml', 'registered_file', true]]);
  assert.ok(!reg.text.includes(TOKEN) && !listed.text.includes(TOKEN) && !listed.text.includes(Buffer.from(TOKEN).toString('base64').slice(0, 20)));

  const location = { name: 'mini', kubeconfig: 'deploy/kube_alpha', context: 'alpha-ctx', namespace: 'surety-alpha', qualification_namespace: 'surety-qual' };
  const pinned = { path: kubectl, sha256: sha(readFileSync(kubectl)) };
  const config = {
    adapter: 'kubernetes',
    runtime: undefined,
    start: undefined,
    mode: 'static',
    location,
    kubectl: pinned,
    images: IMAGES,
    access: { method: 'port_forward', local_port: await freePort() },
  };
  const ctx = await deployable(fx, { files: SITE, config, name: 'alpha', qualify: false, policy: { observation_cadence: 10, identity_observation_every: 1 } });
  const project = ctx.project;

  // The connection check: of a location before it is written, then of the written one.
  const pre = await engine.post(`/v1/projects/${project}/environments/beta/connection-check`, { location: { kubeconfig: 'deploy/kube_yaml', context: 'alpha-ctx', namespace: 'surety-alpha' }, kubectl: pinned });
  assert.equal(pre.status, 200, pre.text);
  assert.equal(pre.body.reachable, true, 'the registered file reaches the cluster');
  assert.equal(pre.body.failure, null, pre.text);
  assert.ok(!pre.text.includes(TOKEN));
  assert.deepEqual(pre.body.cluster, { server: SERVER, ca_sha256: sha(CA), id: KS_UID });
  assertRefused(await engine.post(`/v1/projects/${project}/environments/beta/connection-check`, {}), 404, 'not_found', 'no location written for beta');
  const written = await engine.post(`/v1/projects/${project}/environments/alpha/connection-check`, {});
  assert.equal(written.status, 200, written.text);
  assert.equal(written.body.failure, null, written.text);
  assert.equal(written.body.namespaces, null, 'namespace listing is disabled (the owner\'s ruling of 2026-10-29)');
  assert.match(written.body.namespaces_refused, /^Namespaces are configured explicitly/);
  assert.equal(written.body.credential.state, 'ok');

  // The location is bound to the cluster it reached at the write.
  const content = withStore(fx.home, (db) => JSON.parse(db.prepare('SELECT "content" FROM "environment_configs" WHERE "id" = ?').get(ctx.config.id).content));
  assert.deepEqual(content.location.cluster, { server: SERVER, ca_sha256: sha(CA), id: KS_UID });
  assert.equal(content.kubectl.version, 'v1.36.6', 'the pinned kubectl\'s version is recorded with the pin');
  // A context the kubeconfig does not hold: refused at the write, naming its contexts (names only).
  const { version: _v, ...pin } = content.kubectl;
  const noCtx = await putConfig(engine, project, 'gamma', { ...content, kubectl: pin, location: { ...location, context: 'mini-k3s' } });
  assertRefused(noCtx, 422, 'context_not_found', 'a context the kubeconfig does not hold');
  assert.deepEqual(noCtx.body.subject.contexts, ['alpha-ctx', 'not-this-one']);
  // A kubectl two minor versions from its server: refused at the write.
  const sc = JSON.parse(readFileSync(join(bin, 'scenario.json'), 'utf8'));
  writeFileSync(join(bin, 'scenario.json'), JSON.stringify({ ...sc, client_version: 'v1.34.2' }));
  const skewed = await putConfig(engine, project, 'gamma', { ...content, kubectl: pin, location });
  writeFileSync(join(bin, 'scenario.json'), JSON.stringify(sc));
  assertRefused(skewed, 422, 'kubectl_version_skew', 'a kubectl outside the supported skew');
  assert.deepEqual([skewed.body.subject.client_version, skewed.body.subject.server_version, skewed.body.subject.skew], ['v1.34.2', 'v1.36.5+k3s1', 2]);
  // A binding that names another cluster is refused location_mismatch.
  const mismatch = await putConfig(engine, project, 'gamma', { ...content, location: { ...content.location, cluster: { ...content.location.cluster, id: '99999999-2fa1-11d2-883f-0016d3cca427' } } });
  assertRefused(mismatch, 409, 'location_mismatch', 'a binding to another cluster');
  // A tag alone is refused.
  assertRefused(await putConfig(engine, project, 'gamma', { ...content, images: { ...IMAGES, runtime: 'node:22-alpine' } }), 422, 'mutable_image_reference', 'a mutable tag');

  // Deploy: issued by alpha_authorize once the adapter is qualified.
  await qualifyByFixture(engine, { adapter: 'kubernetes' });
  const request = await deploy(engine, project, ctx.candidate.id, 'alpha');
  assert.equal(request.authorization.status, 'issued');
  const execution = await tickUntil(engine, project, () => postDeployExecutions(fx.home, ctx.candidate.id)[0], { max: 16, what: 'the round to register its post-deploy check' });
  const [operation] = operationsOf(fx.home, project, 'deploy');
  const intent = withStore(fx.home, (db) => db.prepare('SELECT "create_units", "generation" FROM "attempt_intents" WHERE "operation" = ?').get(operation.id));
  const env = ctx.env.id;
  const base = `surety-${env.toLowerCase().replace('_', '-')}-g${intent.generation}`;
  assert.deepEqual(JSON.parse(intent.create_units), [`deployment/${base}`, `service/${base}`, `configmap/${base}-artifact`], 'the frozen intent names exactly the three objects');
  assert.equal(withStore(fx.home, (db) => db.prepare(`SELECT COUNT(*) AS n FROM "execution_domains" d JOIN "operation_attempts" a ON a."id" = d."attempt" WHERE a."operation" = ?`).get(operation.id).n), 0, 'no service domain of this host');
  await completeRound(ctx, execution);
  const st = JSON.parse(readFileSync(join(bin, 'state.json'), 'utf8'));
  assert.deepEqual(st.objects.map((o) => `${o.kind}/${o.name}`).sort(), ['ConfigMap/someone-elses', `ConfigMap/${base}-artifact`, `Deployment/${base}`, `Service/${base}`].sort());

  // The environment read: rollout available, no failure condition, the location.
  const er = (await engine.get(`/v1/projects/${project}/environments/alpha`)).body.environment;
  assert.equal(er.adapter, 'kubernetes');
  assert.equal(er.status.phase, 'available');
  assert.deepEqual(er.status.pod.images.map((i) => i.digest), [D('a'), D('a'), D('b')]);
  assert.equal(er.supervision, 'attached');
  assert.deepEqual(er.conditions, []);
  assert.equal(er.location.namespace, 'surety-alpha');
  assert.equal(er.location.kubeconfig, 'deploy/kube_alpha', 'the reference only, never the kubeconfig');
  // The console's finding K1: the qualification namespace and the pinned kubectl as written, its version the engine's.
  assert.equal(er.location.qualification_namespace, 'surety-qual');
  assert.deepEqual(er.location.kubectl, { path: pinned.path, sha256: pinned.sha256, version: 'v1.36.6' });
  assert.ok(!JSON.stringify(er).includes('fake-token'), 'nothing of the kubeconfig\'s content');
  // The owner's ruling of 2026-10-29: the location's credential, its state served.
  assert.deepEqual(er.credential, { state: 'ok', ref: 'deploy/kube_alpha', path: null, source: 'secret_file_flag', reason: null, action: null, expires_at: null, expires_in_days: null, warning: null });

  // The observation job (D4 §6.2): the workload read healthy through the
  // adapter's status and identity reads.
  let observed = null;
  for (let i = 0; i < 30 && observed?.condition !== 'healthy'; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    await engine.post(`/v1/projects/${project}/tick`, {}).catch(() => null);
    observed = (await engine.get(`/v1/projects/${project}/environments/alpha`)).body.environment.observed;
  }
  assert.equal(observed?.condition, 'healthy', JSON.stringify(observed));

  // The logs, collected through the adapter and the redactor.
  assert.equal((await engine.post(`/v1/projects/${project}/environments/alpha/logs`, {})).status, 202);
  const logs = await tickUntil(engine, project, async () => {
    const r = (await engine.get(`/v1/projects/${project}/environments/alpha/logs`)).body;
    return r.state === 'collected' || r.state === 'refused' ? r : undefined;
  }, { max: 6, what: 'the logs collected' });
  assert.equal(logs.state, 'collected', JSON.stringify(logs));

  // The relay: the engine's port-forward to the Service.
  const relay = await engine.post(`/v1/projects/${project}/environments/alpha/relay`, {});
  assert.ok([200, 201].includes(relay.status), relay.text);
  assert.equal(relay.body.relay.port, config.access.local_port);
  const page = await get(config.access.local_port, '/');
  assert.equal(page.status, 200);
  assert.equal(page.bytes.toString(), SITE['index.html']);
  const closed = await engine.request('DELETE', `/v1/projects/${project}/environments/alpha/relay`);
  assert.equal(closed.status, 200, closed.text);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal((await get(config.access.local_port, '/')).status, null, 'the relay closed');

  // The connection lost: the environment read names cluster_unreachable.
  const scenario = JSON.parse(readFileSync(join(bin, 'scenario.json'), 'utf8'));
  scenario.clusters[SERVER].reachable = false;
  writeFileSync(join(bin, 'scenario.json'), JSON.stringify(scenario));
  assert.ok([200, 201].includes((await engine.post(`/v1/projects/${project}/environments/alpha/relay`, {})).status) === false, 'no relay opens while the cluster is unreachable');
  const lost = (await engine.get(`/v1/projects/${project}/environments/alpha`)).body.environment;
  assert.equal(lost.conditions.at(-1).code, 'cluster_unreachable');
  assert.match(lost.conditions.at(-1).reason, /not reached|Unable to connect/);
  scenario.clusters[SERVER].reachable = true;
  writeFileSync(join(bin, 'scenario.json'), JSON.stringify(scenario));

  // The adapter qualification mutates the cluster: refused unless the location allows it,
  // names the qualification namespace the owner made, and that namespace exists.
  const q = await engine.post('/v1/adapters/kubernetes/qualify', { location, kubectl: pinned, images: IMAGES });
  assertRefused(q, 409, 'qualification_not_allowed', 'a location without allow_qualification');
  const q2 = await engine.post('/v1/adapters/kubernetes/qualify', { location: { ...location, qualification_namespace: undefined, allow_qualification: true }, kubectl: pinned, images: IMAGES });
  assertRefused(q2, 409, 'qualification_not_allowed', 'a location naming no qualification_namespace');
  assert.match(q2.body.reason, /qualification_namespace/);
  const q3 = await engine.post('/v1/adapters/kubernetes/qualify', { location: { ...location, allow_qualification: true, qualification_namespace: 'surety-qualification' }, kubectl: pinned, images: IMAGES });
  assertRefused(q3, 409, 'qualification_namespace_missing', 'a qualification namespace the owner has not made');
  const qcalls = readFileSync(join(bin, 'calls.jsonl'), 'utf8');
  assert.ok(!qcalls.includes('surety-qual-') && !/kind: Namespace/.test(qcalls) && !/"create","namespace/.test(qcalls), 'no namespace was made');

  // M618 (e): the cluster's identity changed after the write: the deployment
  // request itself is refused location_mismatch, nothing authorized or written.
  const scMoved = JSON.parse(readFileSync(join(bin, 'scenario.json'), 'utf8'));
  const OTHER_UID = '99999999-2fa1-11d2-883f-0016d3cca427';
  writeFileSync(join(bin, 'scenario.json'), JSON.stringify({ ...scMoved, namespaces: { ...scMoved.namespaces, 'kube-system': OTHER_UID } }));
  const opsBefore = operationsOf(fx.home, project, 'deploy').length;
  const authsBefore = withStore(fx.home, (db) => db.prepare('SELECT COUNT(*) AS n FROM "deployment_authorizations"').get().n);
  const moved = await engine.post(`/v1/projects/${project}/deployments`, { candidate: ctx.candidate.id, environment: 'alpha' });
  writeFileSync(join(bin, 'scenario.json'), JSON.stringify(scMoved));
  assertRefused(moved, 409, 'location_mismatch', 'a deployment to a location whose cluster changed');
  assert.deepEqual(moved.body.subject.differs, ['id']);
  assert.match(moved.body.reason, new RegExp(`id ${OTHER_UID} \\(bound ${KS_UID}\\)`));
  assert.equal(operationsOf(fx.home, project, 'deploy').length, opsBefore, 'no operation');
  assert.equal(withStore(fx.home, (db) => db.prepare('SELECT COUNT(*) AS n FROM "deployment_authorizations"').get().n), authsBefore, 'no authorization');

  // The owner's ruling of 2026-10-29: a credential that is not usable blocks
  // its location, with the action, never the engine and never silently.
  const blockedEvents = () => withStore(fx.home, (db) => db.prepare(`SELECT "subject", "payload" FROM "events" WHERE "type" = 'deploy.credential_blocked' ORDER BY "seq"`).all().map((r) => ({ subject: JSON.parse(r.subject), ...JSON.parse(r.payload) })));
  const none = await engine.post(`/v1/projects/${project}/environments/beta/connection-check`, { location: { kubeconfig: 'deploy/kube_none', context: 'alpha-ctx', namespace: 'surety-alpha' }, kubectl: pinned });
  assertRefused(none, 409, 'credential_missing', 'a kubeconfig the engine does not hold');
  assert.match(none.body.what_to_do, /^Register the kubeconfig: POST \/v1\/setup\/deploy-secrets \{"ref": "deploy\/kube_none"/);
  assertRefused(await engine.post('/v1/adapters/kubernetes/qualify', { location: { ...location, kubeconfig: 'deploy/kube_none', allow_qualification: true }, kubectl: pinned, images: IMAGES }), 409, 'credential_missing', 'a qualification without the credential');
  assert.deepEqual(blockedEvents().map((e) => [e.ref, e.state, e.call]), [['deploy/kube_none', 'missing', 'connection_check'], ['deploy/kube_none', 'missing', 'qualify']]);
  // The API server rejects the token (401): the check says so, then the location is blocked.
  const sc401 = JSON.parse(readFileSync(join(bin, 'scenario.json'), 'utf8'));
  sc401.clusters[SERVER].unauthorized = true;
  writeFileSync(join(bin, 'scenario.json'), JSON.stringify(sc401));
  const rej = await engine.post(`/v1/projects/${project}/environments/alpha/connection-check`, {});
  assert.equal(rej.status, 200, rej.text);
  assert.equal(rej.body.failure.code, 'credential_rejected', rej.text);
  assert.equal(rej.body.credential.state, 'rejected');
  const blockedRead = (await engine.get(`/v1/projects/${project}/environments/alpha`)).body.environment;
  assert.equal(blockedRead.credential.state, 'rejected');
  assert.match(blockedRead.credential.action, /^Create a new token and register the file again/);
  const readiness = (await engine.get(`/v1/projects/${project}`)).body.project.build.deploy_readiness;
  if (readiness.state !== 'not_complete') {
    assert.equal(readiness.state, 'blocked', JSON.stringify(readiness));
    assert.match(readiness.reason, /deployment credential deploy\/kube_alpha is rejected/);
    assert.equal(readiness.credential.state, 'rejected');
  }
  const refusedDeploy = await engine.post(`/v1/projects/${project}/deployments`, { candidate: ctx.candidate.id, environment: 'alpha' });
  assertRefused(refusedDeploy, 409, 'credential_rejected', 'a deployment while the server rejects the credential');
  assert.match(refusedDeploy.body.what_to_do, /^Create a new token and register the file again/);
  assertRefused(await engine.post(`/v1/projects/${project}/environments/alpha/connection-check`, {}), 409, 'credential_rejected', 'the check itself, until a new value is registered');
  assert.deepEqual(blockedEvents().slice(2).map((e) => [e.ref, e.state, e.call, e.subject.environment ?? null]), [['deploy/kube_alpha', 'rejected', 'deploy', env], ['deploy/kube_alpha', 'rejected', 'connection_check', env]]);
  assert.ok(!JSON.stringify(blockedEvents()).includes('fake-token'));
  // Rotation: a new kubeconfig file registered for the same reference.
  delete sc401.clusters[SERVER].unauthorized;
  writeFileSync(join(bin, 'scenario.json'), JSON.stringify(sc401));
  const rotated = join(fx.root, 'rotated.kubeconfig');
  writeFileSync(rotated, readFileSync(kubeconfig, 'utf8').replace('fake-token', 'fake-token-rotated'), { mode: 0o600 });
  const rereg = await engine.post('/v1/setup/deploy-secrets', { ref: 'deploy/kube_alpha', path: rotated, format: 'kubeconfig' });
  assert.equal(rereg.status, 200, rereg.text);
  assert.equal(rereg.body.secret.state, 'ok');
  const registered = withStore(fx.home, (db) => db.prepare(`SELECT "payload" FROM "events" WHERE "type" = 'deploy.credential_registered' ORDER BY "seq"`).all().map((r) => JSON.parse(r.payload)));
  assert.deepEqual(registered.map((r) => [r.ref, r.state, r.path, r.environments]), [['deploy/kube_yaml', 'ok', yamlConfig, []], ['deploy/kube_alpha', 'ok', rotated, [env]]]);
  assert.ok(!JSON.stringify(registered).includes('fake-token'));
  const rechecked = await engine.post(`/v1/projects/${project}/environments/alpha/connection-check`, {});
  assert.equal(rechecked.status, 200, rechecked.text);
  assert.equal(rechecked.body.failure, null, rechecked.text);
  // A changed kubeconfig is a changed configuration, said at once: written again by resolve-secrets.
  const changedRead = (await engine.get(`/v1/projects/${project}/environments/alpha`)).body.environment;
  assert.equal(changedRead.credential.state, 'ok');
  assert.equal(changedRead.config.status, 'secrets_changed');
  const resolved = await engine.post(`/v1/projects/${project}/environments/alpha/config/resolve-secrets`, {});
  assert.ok([200, 201].includes(resolved.status), resolved.text);
  assert.equal((await engine.get(`/v1/projects/${project}/environments/alpha`)).body.environment.config.status, 'current');

  // Teardown: our three objects gone; the foreign object and the namespace remain.
  const td = await engine.post(`/v1/projects/${project}/environments/alpha/teardown`, {});
  assert.equal(td.status, 202, td.text);
  await tickUntil(engine, project, () => operationsOf(fx.home, project, 'teardown').find((o) => o.status !== 'intended' && withStore(fx.home, (db) => db.prepare('SELECT "state" FROM "deploy_journal_state" WHERE "operation" = ?').get(o.id).state) === 'finalized'), { max: 12, what: 'the teardown finalized' });
  const after = JSON.parse(readFileSync(join(bin, 'state.json'), 'utf8'));
  assert.deepEqual(after.objects.map((o) => `${o.namespace}/${o.kind}/${o.name}`), ['surety-alpha/ConfigMap/someone-elses']);
  const calls = readFileSync(join(bin, 'calls.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  for (const c of calls) {
    if (c.argv.includes('--client')) continue;
    if (c.argv.includes('get-contexts')) {
      assert.ok(c.argv.includes('--kubeconfig=<kubeconfig>'), 'get-contexts reads the call\'s file');
      continue;
    }
    assert.ok(c.argv.includes('--kubeconfig=<kubeconfig>') && c.argv.includes('--context=alpha-ctx'), `every call names the kubeconfig and the context: ${c.argv.join(' ')}`);
  }
  assert.ok(!calls.some((c) => c.argv.includes('delete') && c.argv.some((a) => /\/namespaces\/[^/]+$/.test(a))), 'the namespace is never deleted');
  // A call in flight (the observer's read) holds its 0600 file until it returns: none is left after.
  const kubeconfigFiles = () => (existsSync(join(fx.home, 'run')) ? readdirSync(join(fx.home, 'run')).filter((n) => n.endsWith('.kubeconfig')).length : 0);
  for (let i = 0; i < 50 && kubeconfigFiles() > 0; i++) await new Promise((r) => setTimeout(r, 100));
  assert.equal(kubeconfigFiles(), 0, 'no kubeconfig file left');

  // A registered file gone before a start: the engine starts all the same
  // (the owner's ruling of 2026-10-29), records the credential blocked at
  // the start, and says what to do; nothing stops.
  const goneFile = join(fx.root, 'gone.kubeconfig');
  writeFileSync(goneFile, readFileSync(yamlConfig, 'utf8'), { mode: 0o600 });
  assert.equal((await engine.post('/v1/setup/deploy-secrets', { ref: 'deploy/kube_gone', path: goneFile, format: 'kubeconfig' })).status, 200);
  await engine.stop();
  (await import('node:fs')).rmSync(goneFile);
  const again = await fx.start({ args: ['--secret-file', `deploy/kube_alpha=${kubeconfig}`] });
  const health = await again.get('/v1/setup/deploy-secrets');
  assert.equal(health.status, 200, health.text);
  const gone = health.body.secrets.find((x) => x.ref === 'deploy/kube_gone');
  assert.deepEqual([gone.loaded, gone.state], [false, 'missing']);
  assert.match(gone.action, /^Put the kubeconfig file back at .*gone\.kubeconfig \(mode 600\) or write a new one, then register it again: POST \/v1\/setup\/deploy-secrets/);
  const atStart = withStore(fx.home, (db) => db.prepare(`SELECT "subject", "payload" FROM "events" WHERE "type" = 'deploy.credential_blocked' ORDER BY "seq"`).all().map((r) => ({ subject: JSON.parse(r.subject), ...JSON.parse(r.payload) }))).filter((e) => e.call === 'start');
  assert.deepEqual(atStart.map((e) => [e.ref, e.state, JSON.stringify(e.subject)]), [['deploy/kube_gone', 'missing', '{}']]);
  assertRefused(await again.post(`/v1/projects/${project}/environments/beta/connection-check`, { location: { kubeconfig: 'deploy/kube_gone', context: 'alpha-ctx', namespace: 'surety-alpha' }, kubectl: pinned }), 409, 'credential_missing', 'the location of a gone file');
});
