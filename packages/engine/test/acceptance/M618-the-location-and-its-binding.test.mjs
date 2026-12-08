// M618, the location and its binding (slice 51; kernel lane). The M7 plan
// §3c M618 (DRAFT 1); D4 §2.2, §7; the owner's rulings of 2026-10-29;
// SHAPES.md (kubernetes) §§2, 6; RECORD-k8s-followup.md (K1; the
// least-privilege and kubectl addenda); contract/kubernetes.json; SEAM.md
// §§583, 584.
//
// (a) PUT …/config with a kubeconfig reference, context, namespace,
//     qualification_namespace, the pinned kubectl, digest images, node
//     selector, resources, port, static root/entry, access port_forward:
//     the environment read's location carries the binding {server, id,
//     ca_sha256} read at the write, qualification_namespace and kubectl
//     {path, sha256, version} with the version the engine read; the
//     kubeconfig a reference only, its bytes nowhere in the read, the
//     events, the journal or the logs;
// (b) a context the kubeconfig does not hold: 422 context_not_found,
//     context names only;
// (c) a kubectl more than one minor version from the server: 422
//     kubectl_version_skew naming both versions and the rule;
// (d) an image by tag: 422 mutable_image_reference; an artifact over the
//     bound: 422 artifact_too_large with the size and the bound, before any
//     intent;
// (e) the cluster's identity changed after the write: every later call
//     refuses location_mismatch naming what differs; nothing written to
//     the cluster;
// (f) every kubectl invocation carries --kubeconfig <resolved file>
//     --context <location.context>; the terminal's current context is never
//     read.
//
// The kubeconfig is registered by its protected file (the product's path,
// POST /v1/setup/deploy-secrets), YAML with a current context naming
// another cluster; the engine's HOME holds a terminal ~/.kube/config whose
// current context names that other cluster too (harness/deploy/kubernetes.mjs).

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';

import { assertRefused } from './harness/fixtures.mjs';
import { sharedFixture } from './harness/gates.mjs';
import { tick } from './harness/runs.mjs';
import { withStore } from './harness/store.mjs';
import { attemptsOf, configure, operationsOf, qualifyByFixture, requestDeployment } from './harness/deploy/kernel.mjs';
import { SITE } from './harness/deploy/static.mjs';
import {
  CA,
  CONTEXT,
  ELSEWHERE,
  IMAGES,
  KS_UID,
  KUBERNETES,
  NS,
  OTHER_UID,
  QNS,
  SERVER,
  TOKEN,
  assertNoKubeconfig,
  envRead,
  filesIn,
  freePort,
  kubeContent,
  kubeFixture,
  kubeProject,
  kubeconfigYaml,
  putConfig,
  registerKubeconfig,
  sha,
  verbOf,
  writeKubeconfig,
} from './harness/deploy/kubernetes.mjs';

const WRITES = ['apply', 'delete', 'patch', 'create', 'replace', 'scale', 'label', 'annotate', 'edit'];

let count;
describe('M618 the location and its binding', () => {
  const shared = sharedFixture();
  const J = {};
  before(async () => {
    const { fx, kube } = await kubeFixture(shared.context, { secretFile: false });
    Object.assign(J, { fx, kube });
    J.yaml = kubeconfigYaml();
    J.file = writeKubeconfig(join(fx.root, 'secrets', 'alpha.kubeconfig'), J.yaml);
    J.secret = await registerKubeconfig(fx, 'deploy/kube_alpha', J.file);
    // The candidate's tree carries a file no gzip shrinks, so the artifact
    // is over a 1024-byte bound and within the default one.
    const files = { ...SITE, 'noise.txt': randomBytes(6000).toString('hex') };
    const port = await freePort();
    J.full = kubeContent(kube, {
      local_port: port,
      node_selector: { 'kubernetes.io/arch': 'amd64', 'surety.dev/pool': 'preview' },
      resources: { cpu: '200m', memory: '96Mi' },
      port: 8081,
      static: { root: '.', entry: 'index.html' },
    });
    J.ctx = await kubeProject(fx, kube, { files, over: { local_port: port, node_selector: J.full.node_selector, resources: J.full.resources, port: 8081, static: J.full.static } });
    J.written = J.ctx.config;
    J.read = await envRead(fx.engine, J.ctx.project);
    J.readText = (await fx.engine.get(`/v1/projects/${J.ctx.project}/environments/alpha`)).text;
    J.stored = withStore(fx.home, (db) => JSON.parse(db.prepare('SELECT "content" FROM "environment_configs" WHERE "id" = ?').get(J.written.id).content));

    // (b) a context the kubeconfig does not hold.
    J.noContext = await putConfig(fx.engine, J.ctx.project, 'gamma', kubeContent(kube, { location: { context: 'mini-k3s' } }));
    // (c) a kubectl two minor versions from its server.
    kube.setScenario({ client_version: 'v1.34.2' });
    J.skewed = await putConfig(fx.engine, J.ctx.project, 'gamma', kubeContent(kube));
    kube.setScenario({ client_version: 'v1.36.6' });
    // (d) an image by tag.
    J.tagged = await putConfig(fx.engine, J.ctx.project, 'gamma', kubeContent(kube, { images: { ...IMAGES, runtime: 'docker.io/library/node:22-alpine' } }));
    J.taggedInit = await putConfig(fx.engine, J.ctx.project, 'gamma', kubeContent(kube, { images: { ...IMAGES, init: 'busybox:latest' } }));
    // (d) an artifact over the location's bound.
    await configure(fx.engine, J.ctx.project, 'small', kubeContent(kube, { artifact_max_bytes: 1024, local_port: await freePort() }));
    await qualifyByFixture(fx.engine, { adapter: 'kubernetes' });
    count = (table) => withStore(fx.home, (db) => db.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get().n);
    J.beforeBig = { operations: count('operations'), authorizations: count('deployment_authorizations'), intents: count('attempt_intents'), applies: kube.calls().filter((c) => verbOf(c) === 'apply').length };
    J.big = await requestDeployment(fx.engine, J.ctx.project, J.ctx.candidate.id, 'small');
    J.afterBig = { operations: count('operations'), authorizations: count('deployment_authorizations'), intents: count('attempt_intents'), applies: kube.calls().filter((c) => verbOf(c) === 'apply').length };

    // (e) the cluster's identity changed after the write.
    J.callsBeforeChange = kube.calls().length;
    J.objectsBeforeChange = kube.objects();
    const sc = kube.scenario();
    kube.setScenario({ namespaces: { ...sc.namespaces, 'kube-system': OTHER_UID } });
    J.mmCheck = await fx.engine.post(`/v1/projects/${J.ctx.project}/environments/alpha/connection-check`, {});
    J.mmRewrite = await putConfig(fx.engine, J.ctx.project, 'alpha', J.stored);
    J.beforeMm = { operations: count('operations'), authorizations: count('deployment_authorizations'), intents: count('attempt_intents') };
    J.mmRequest = await requestDeployment(fx.engine, J.ctx.project, J.ctx.candidate.id, 'alpha');
    for (let i = 0; i < 3; i++) await tick(fx.engine, J.ctx.project);
    J.afterMm = { operations: count('operations'), authorizations: count('deployment_authorizations'), intents: count('attempt_intents') };
    J.mmRead = await envRead(fx.engine, J.ctx.project);
    J.callsAfterChange = kube.calls().slice(J.callsBeforeChange);
    J.objectsAfterChange = kube.objects();
    kube.setScenario({ namespaces: sc.namespaces });
    // A read that fails at the request (the cluster unreachable, the binding
    // unread) refuses nothing there: the effect's own binding read decides.
    kube.setCluster({ reachable: false });
    J.unreadMark = kube.calls().length;
    J.unreadRequest = await requestDeployment(fx.engine, J.ctx.project, J.ctx.candidate.id, 'alpha');
    for (let i = 0; i < 3; i++) await tick(fx.engine, J.ctx.project);
    J.unreadCalls = kube.calls().slice(J.unreadMark);
    J.unreadOperation = operationsOf(fx.home, J.ctx.project, 'deploy').at(-1);
    J.unreadAttempts = J.unreadOperation ? attemptsOf(fx.home, J.unreadOperation.id) : [];
    J.unreadObjects = kube.objects();
    kube.setCluster({ reachable: true });

    J.allCalls = kube.calls();
    J.servers = kube.servers();
    J.events = withStore(fx.home, (db) => db.prepare('SELECT "type", "subject", "payload" FROM "events"').all());
    J.home = filesIn(fx.home);
    J.out = { stdout: fx.engine.proc.out.stdout, stderr: fx.engine.proc.out.stderr };
  });
  after(() => shared.cleanup());

  test('(a) the full location written: 200/201, its binding read at the write', () => {
    assert.match(J.written.id ?? '', /^envc_/);
    assert.equal(J.written.status, 'current');
    assert.deepEqual(J.stored.location.cluster, { server: SERVER, ca_sha256: sha(CA), id: KS_UID }, 'the binding is the engine\'s, read at the write');
    assert.deepEqual(J.stored.node_selector, J.full.node_selector);
    assert.deepEqual(J.stored.resources, J.full.resources);
    assert.equal(J.stored.port, 8081);
    assert.deepEqual(J.stored.static, { root: '.', entry: 'index.html' });
    assert.deepEqual(J.stored.access, J.full.access);
    assert.deepEqual(J.stored.images, IMAGES);
  });

  test('(a) the environment read\'s location: the binding, qualification_namespace, kubectl with the version the engine read; the kubeconfig a reference', () => {
    const l = J.read.location;
    assert.deepEqual(Object.keys(l).sort(), KUBERNETES.location_read_keys);
    assert.deepEqual(l.cluster, { server: SERVER, id: KS_UID, ca_sha256: sha(CA) });
    assert.equal(l.qualification_namespace, QNS);
    assert.equal(l.namespace, NS);
    assert.equal(l.context, CONTEXT);
    assert.deepEqual(l.kubectl, { path: J.kube.pinned.path, sha256: J.kube.pinned.sha256, version: 'v1.36.6' }, 'the version the engine read from the pinned binary');
    assert.equal(l.kubeconfig, 'deploy/kube_alpha', 'a reference, never the kubeconfig');
  });

  test('(a) the kubeconfig\'s bytes are nowhere: not in the read, the events, any file of the engine home (store, journal, records, logs), nor the engine\'s output', () => {
    assertNoKubeconfig([['the environment read', J.readText], ['the registration answer', JSON.stringify(J.secret)]], [J.yaml]);
    assertNoKubeconfig(J.events.map((e) => [`event ${e.type}`, `${e.subject}${e.payload}`]), [J.yaml]);
    assertNoKubeconfig(J.home.map(([p, b]) => [p, b]), [J.yaml]);
    assertNoKubeconfig([['engine stdout', J.out.stdout], ['engine stderr', J.out.stderr]], [J.yaml]);
    assert.ok(J.home.length > 3, 'the home was read');
    assert.ok(!J.home.some(([p]) => p.endsWith('.kubeconfig')), 'no resolved kubeconfig file is left in the home');
  });

  test('(b) a context the kubeconfig does not hold: 422 context_not_found, naming its contexts by name only', () => {
    assertRefused(J.noContext, 422, 'context_not_found', 'a context the kubeconfig does not hold');
    assert.deepEqual(J.noContext.body.subject.contexts, [CONTEXT, 'somewhere-else']);
    assert.ok(!J.noContext.text.includes(SERVER) && !J.noContext.text.includes(ELSEWHERE) && !J.noContext.text.includes(TOKEN) && !J.noContext.text.includes('deployer'), 'names only: no server, user or credential');
  });

  test('(c) a kubectl two minor versions from the server: 422 kubectl_version_skew naming both versions and the rule', () => {
    assertRefused(J.skewed, 422, 'kubectl_version_skew', 'a kubectl outside the supported skew');
    assert.deepEqual([J.skewed.body.subject.client_version, J.skewed.body.subject.server_version, J.skewed.body.subject.skew], ['v1.34.2', 'v1.36.5+k3s1', 2]);
    const said = `${J.skewed.body.reason} ${J.skewed.body.what_to_do}`;
    assert.ok(said.includes('v1.34.2') && said.includes('v1.36.5+k3s1'), said);
    assert.match(said, /minor version/, 'the rule');
  });

  test('(d) an image by tag: 422 mutable_image_reference naming the field', () => {
    assertRefused(J.tagged, 422, 'mutable_image_reference', 'a runtime image by tag');
    assert.equal(J.tagged.body.subject.field, 'images.runtime');
    assertRefused(J.taggedInit, 422, 'mutable_image_reference', 'an init image by tag');
    assert.equal(J.taggedInit.body.subject.field, 'images.init');
  });

  test('(d) an artifact over the bound: 422 artifact_too_large with the size and the bound, before any intent, operation or authorization', () => {
    assertRefused(J.big, 422, 'artifact_too_large', 'an artifact over artifact_max_bytes');
    assert.equal(J.big.body.subject.limit, 1024);
    assert.ok(Number.isInteger(J.big.body.subject.size) && J.big.body.subject.size > 1024, JSON.stringify(J.big.body.subject));
    assert.ok(J.big.body.reason.includes(String(J.big.body.subject.size)) && J.big.body.reason.includes('1024'), J.big.body.reason);
    assert.deepEqual(J.afterBig, J.beforeBig, 'no operation, authorization, intent or apply');
  });

  test('(e) the cluster\'s identity changed after the write: the check, the configuration and the deployment each refused location_mismatch naming the id; nothing written to the cluster', () => {
    assert.equal(J.mmCheck.status, 200, J.mmCheck.text);
    assert.equal(J.mmCheck.body.failure?.code, 'location_mismatch', J.mmCheck.text);
    assert.match(J.mmCheck.body.failure.reason, /\bid\b/);
    assertRefused(J.mmRewrite, 409, 'location_mismatch', 'the configuration written again with its recorded binding');
    assert.deepEqual(J.mmRewrite.body.subject.differs, ['id']);
    // The deployment (M618 (e) as the Builder's eab432d3 answers the
    // Verifier's decision 2): refused at the request, 409 location_mismatch
    // naming the read and bound values; nothing created.
    assertRefused(J.mmRequest, 409, 'location_mismatch', 'a deployment to a location that reaches another cluster');
    assert.deepEqual(J.mmRequest.body.subject.differs, ['id']);
    assert.equal(J.mmRequest.body.subject.read?.id, OTHER_UID);
    assert.equal(J.mmRequest.body.subject.bound?.id, KS_UID);
    assert.ok(J.mmRequest.body.reason.includes(OTHER_UID) && J.mmRequest.body.reason.includes(KS_UID), J.mmRequest.body.reason);
    assert.deepEqual(J.afterMm, J.beforeMm, 'no operation, authorization or intent created');
    assert.notEqual(J.mmRead.observed?.condition, 'healthy');
    assert.deepEqual(J.callsAfterChange.filter((c) => WRITES.includes(verbOf(c))).map((c) => c.argv.join(' ')), [], 'no write verb was called');
    assert.deepEqual(J.objectsAfterChange, J.objectsBeforeChange, 'the cluster\'s objects unchanged');
  });

  test('(e) a cluster read that fails at the request refuses nothing there: the effect\'s own binding read decides; nothing written', () => {
    assert.notEqual(J.unreadRequest.body?.code, 'location_mismatch', J.unreadRequest.text);
    assert.equal(J.unreadRequest.status, 201, J.unreadRequest.text);
    assert.ok(J.unreadOperation, 'the request made a deploy operation');
    assert.notEqual(J.unreadOperation.status, 'succeeded');
    assert.deepEqual(J.unreadAttempts.filter((a) => a.receipt?.result === 'issued'), [], 'no effect was issued');
    assert.deepEqual(J.unreadCalls.filter((c) => WRITES.includes(verbOf(c))).map((c) => c.argv.join(' ')), [], 'no write verb was called');
    assert.deepEqual(J.unreadObjects, J.objectsBeforeChange, 'the cluster\'s objects unchanged');
  });

  test('(f) every kubectl invocation carries --kubeconfig <the resolved file> and --context <location.context>; the terminal\'s and the kubeconfig\'s current context are never used', () => {
    assert.ok(J.allCalls.length > 10, `the location was used (${J.allCalls.length} calls)`);
    const runDir = join(J.fx.home, 'run');
    for (const c of J.allCalls) {
      assert.equal(c.env_kubeconfig, null, `no KUBECONFIG in the call's environment (${c.argv.join(' ')})`);
      assert.ok(c.env_home && c.env_home.startsWith(`${J.fx.home}/`), `the call's HOME is the engine's own, not the terminal's (${c.env_home})`);
      if (c.argv[0] === 'version' && c.argv.includes('--client')) continue;
      assert.ok(c.argv.includes('--kubeconfig=<kubeconfig>'), `--kubeconfig on ${c.argv.join(' ')}`);
      assert.equal(c.kubeconfig_dir, runDir, 'the resolved file is the engine\'s own, in its home');
      assert.equal(c.kubeconfig_mode, '600');
      if (c.argv.includes('get-contexts')) continue; // the file's context names only: no context is used
      assert.ok(c.argv.includes(`--context=${CONTEXT}`) || c.argv.includes('--context=mini-k3s'), `--context=<location.context> on ${c.argv.join(' ')}`);
    }
    assert.ok(J.servers.length > 0);
    assert.deepEqual([...new Set(J.servers.map((s) => s.server))], [SERVER], 'only the location\'s cluster was addressed; never the one a current context names');
    assert.ok(!existsSync(runDir) || readdirSync(runDir).every((n) => !n.endsWith('.kubeconfig')), 'each resolved file removed after its call');
  });
});
