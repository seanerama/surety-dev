// Developer tests for the kubernetes adapter (the owner's objective of
// 2026-10-29; SHAPES.md (kubernetes) §§1–4): the location's content and its
// binding, the generation's objects and their manifests, the connection
// check, the deploy effect and its rollout, reconcile, status, verify and
// logs, connection loss, an interrupted apply, teardown's ownership, and
// the relay. Against a FAKE kubectl (fixtures/kubernetes/fake-kubectl.mjs),
// installed as this test's own executable; no cluster, no real kubectl, no
// kubeconfig of the user's is read. The fake refuses any call without
// `--kubeconfig=` and `--context=`, so every call here proves the current
// context is never relied on.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const dist = join(root, 'dist');
const { KubernetesAdapter, located, rolloutOf, failureCodeOf, kubeconfigText, versionSkew, neededOf, kubectlCandidates, hostKubectl, KUBECTL_SKEW_RULE, META_TEMPLATE } = await import(join(dist, 'deploy', 'adapters', 'kubernetes.js'));
const { validateConfig } = await import(join(dist, 'deploy', 'config.js'));
const { objectsOf, objectBase, parseObject, ownObject, manifestsOf, toYaml, kubernetesStart } = await import(join(dist, 'deploy', 'kubernetes-objects.js'));
const { tarGzOfManifest, tarOfManifest } = await import(join(dist, 'deploy', 'tarball.js'));
const { judgeKubernetesReconcile } = await import(join(dist, 'deploy', 'reconcile.js'));
const { holdSecret } = await import(join(dist, 'records', 'redact.js'));
const { staticServer } = await import(join(dist, 'deploy', 'static-site.js'));
const { digestOfManifest } = await import(join(dist, 'deploy', 'artifact.js'));
const { readCall } = await import(join(dist, 'deploy', 'adapter.js'));
const { kubectlKey } = await import(join(dist, 'store', 'transitions', 'settings.js'));
const server = join(dist, 'design', 'preview', 'server.mjs');
const { staticArgs, treeIdentity } = await import(server);

const ENV = 'env_01M4J9JJJ4KMQNWQCR5XPPTVNJ';
const OTHER_ENV = 'env_01M4J9JJJ4KMQNWQCR5XPPTVNK';
const SERVER = 'https://10.20.30.40:6443';
const ELSEWHERE = 'https://192.0.2.9:6443';
const KS_UID = '1b4e28ba-2fa1-11d2-883f-0016d3cca427';
const CA = Buffer.from('-----BEGIN CERTIFICATE-----\nZmFrZSBjbHVzdGVyIGNh\n-----END CERTIFICATE-----\n');
const D = (c) => `sha256:${c.repeat(64)}`;
const IMAGES = { init: `docker.io/library/busybox:1.37@${D('a')}`, runtime: `docker.io/library/node:22-alpine@${D('b')}` };
const sha = (b) => createHash('sha256').update(b).digest('hex');

const SITE = { 'index.html': '<!doctype html><title>Lap</title><h1>Lap</h1>\n', 'style.css': 'h1{color:teal}\n', 'js/app.js': "console.log('lap');\n" };

// ---- the fixture: a fake kubectl, a held kubeconfig, a sealed site --------------------------------

function fixture(t, over = {}) {
  const base = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'k8s-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const bin = join(base, 'bin');
  mkdirSync(bin);
  const kubectl = join(bin, 'kubectl');
  writeFileSync(kubectl, `#!${process.execPath}\n${readFileSync(join(root, 'test', 'unit', 'fixtures', 'kubernetes', 'fake-kubectl.mjs'), 'utf8')}`);
  chmodSync(kubectl, 0o755);
  const scenario = {
    clusters: { [SERVER]: { uid: KS_UID, version: 'v1.36.5+k3s1', reachable: true, username: 'surety-deployer' }, [ELSEWHERE]: { uid: 'ffffffff-2fa1-11d2-883f-0016d3cca427', reachable: true } },
    namespaces: { 'kube-system': KS_UID, default: 'd0d0d0d0-0000-0000-0000-000000000000', 'surety-alpha': 'a1a1a1a1-0000-0000-0000-000000000000' },
    rollout: 'available',
    started_at: '2026-10-29T06:00:00Z',
    ...over,
  };
  writeFileSync(join(bin, 'scenario.json'), JSON.stringify(scenario));
  const setScenario = (patch) => writeFileSync(join(bin, 'scenario.json'), JSON.stringify(Object.assign(scenario, patch)));
  // A kubeconfig whose current context points elsewhere: never used.
  const kubeconfigText = JSON.stringify({
    apiVersion: 'v1',
    kind: 'Config',
    'current-context': 'somewhere-else',
    clusters: [
      { name: 'alpha', cluster: { server: SERVER, 'certificate-authority-data': CA.toString('base64') } },
      { name: 'elsewhere', cluster: { server: ELSEWHERE, 'certificate-authority-data': CA.toString('base64') } },
    ],
    contexts: [
      { name: 'alpha-ctx', context: { cluster: 'alpha', user: 'deployer' } },
      { name: 'somewhere-else', context: { cluster: 'elsewhere', user: 'deployer' } },
    ],
    users: [{ name: 'deployer', user: { token: 'fake-token-not-a-credential' } }],
  });
  holdSecret('deploy/kube_alpha', kubeconfigText);
  const home = join(base, 'h');
  mkdirSync(home);
  const engineCalls = [];
  const reads = {};
  const rt = {
    home,
    config: { values: { adapter_effect_deadline: 20, adapter_read_deadline: 5, adapter_output_max_bytes: 4_194_304 } },
    read: async (name, args) => {
      if (name in reads) return typeof reads[name] === 'function' ? reads[name](args) : reads[name];
      throw new Error(`unexpected read ${name}`);
    },
    engine: async (name, args) => {
      engineCalls.push({ name, args });
      return {};
    },
  };
  const content = validateConfig({
    adapter: 'kubernetes',
    adapter_version: '1',
    targets: ['app'],
    location: { name: 'mini', kubeconfig: 'deploy/kube_alpha', context: 'alpha-ctx', namespace: 'surety-alpha', cluster: { server: SERVER, ca_sha256: sha(CA), id: KS_UID } },
    kubectl: { path: kubectl, sha256: sha(readFileSync(kubectl)) },
    images: IMAGES,
    port: 8080,
    access: { method: 'port_forward', local_port: 18080 },
  });
  // The sealed site.
  const sealed = join(base, 'sealed');
  for (const [p, text] of Object.entries(SITE)) {
    mkdirSync(dirname(join(sealed, p)), { recursive: true });
    writeFileSync(join(sealed, p), text);
  }
  const manifest = Object.entries(SITE)
    .map(([p, text]) => [p, 'file', '100644', Buffer.byteLength(text), sha(text)])
    .sort((a, b) => (a[0] < b[0] ? -1 : 1));
  const digest = digestOfManifest(manifest);
  const s = staticServer();
  const frozen = { static: { root: '.', entry: 'index.html', server: s.path, server_digest: s.digest }, manifest, artifact_digest: digest };
  const info = (units = {}) => ({ environment: ENV, project: 'proj_x', adapter: 'kubernetes', current: 'envc_1', running: { config: 'envc_1', generation: 1 }, current_generation: 1, units, configs: { envc_1: content } });
  reads['deploy.kubernetes_target'] = () => info(Object.fromEntries([...objectsOf(ENV, 1), ...objectsOf(ENV, 2)].map((u) => [u, 'envc_1'])));
  reads['deploy.detail'] = { frozen };
  const k = new KubernetesAdapter(rt);
  k.pollMs = 20;
  const calls = () => (existsSync(join(bin, 'calls.jsonl')) ? readFileSync(join(bin, 'calls.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  const state = () => (existsSync(join(bin, 'state.json')) ? JSON.parse(readFileSync(join(bin, 'state.json'), 'utf8')) : { objects: [], pods: [] });
  const setState = (st) => writeFileSync(join(bin, 'state.json'), JSON.stringify(st));
  const cap = (g, over2 = {}) => ({
    kind: 'deploy',
    environment: ENV,
    operation: 'op_01M4J9JJJ4KMQNWQCR5XPPTVNA',
    attempt: `att_01M4J9JJJ4KMQNWQCR5XPPTVN${g}`,
    generation: g,
    incarnation: 'inc_x',
    lease_generation: 1,
    artifact_digest: digest,
    sealed_path: sealed,
    config_identity: 'sha256:x',
    config_version: 'envc_1',
    targets: ['app'],
    create_units: objectsOf(ENV, g),
    prior: [],
    cleanup: [],
    ...over2,
  });
  return { base, bin, home, rt, k, content, sealed, manifest, digest, frozen, calls, state, setState, setScenario, engineCalls, reads, cap, loc: located(content, 'envc_1') };
}

const ac = () => new AbortController().signal;
const kcFiles = (home) => (existsSync(join(home, 'run')) ? readdirSync(join(home, 'run')).filter((n) => n.endsWith('.kubeconfig')) : []);
const everyCallNamed = (calls) => {
  for (const c of calls) {
    if (c.argv.includes('--client')) continue;
    // The context names of the kubeconfig, read from the file only: no context is used.
    if (c.argv.includes('get-contexts')) {
      assert.ok(c.argv.includes('--kubeconfig=<kubeconfig>') && c.kubeconfig_mode === '600', `get-contexts reads the call's 0600 file: ${c.argv.join(' ')}`);
      continue;
    }
    assert.ok(c.argv.includes('--kubeconfig=<kubeconfig>'), `--kubeconfig on ${c.argv.join(' ')}`);
    assert.ok(c.argv.includes('--context=alpha-ctx'), `--context on ${c.argv.join(' ')}`);
    assert.equal(c.kubeconfig_mode, '600', 'the kubeconfig file is 0600 for the call');
  }
};

// ---- the configuration (SHAPES.md §2) -------------------------------------------------------------

const refusal = (body) => {
  try {
    validateConfig(body);
  } catch (err) {
    return { code: err.code, field: err.subject?.field };
  }
  return null;
};
const kube = (over = {}) => ({
  adapter: 'kubernetes',
  adapter_version: '1',
  targets: ['app'],
  location: { name: 'mini', kubeconfig: 'deploy/kube_alpha', context: 'alpha-ctx', namespace: 'surety-alpha' },
  kubectl: { path: '/usr/local/bin/kubectl', sha256: 'c'.repeat(64) },
  images: IMAGES,
  port: 8080,
  access: { method: 'port_forward', local_port: 18080 },
  ...over,
});

test('a kubernetes location validates: static mode, digests only, defaults filled; a tag alone is mutable_image_reference; runtime, start, secrets, egress and a node service refused', () => {
  const v = validateConfig(kube());
  assert.equal(v.mode, 'static');
  assert.deepEqual(v.static, { root: '.', entry: 'index.html' });
  assert.deepEqual(v.node_selector, { 'kubernetes.io/arch': 'amd64' });
  assert.deepEqual(v.resources, { cpu: '100m', memory: '128Mi' });
  assert.equal(v.artifact_max_bytes, 921600);
  assert.equal(v.runtime, undefined);
  assert.deepEqual(refusal(kube({ images: { ...IMAGES, runtime: 'node:22-alpine' } })), { code: 'mutable_image_reference', field: 'images.runtime' });
  assert.deepEqual(refusal(kube({ images: { ...IMAGES, init: 'busybox:latest' } })), { code: 'mutable_image_reference', field: 'images.init' });
  assert.deepEqual(refusal(kube({ runtime: { path: '/usr/bin/node', sha256: 'f'.repeat(64) } })), { code: 'config_invalid', field: 'runtime' });
  assert.deepEqual(refusal(kube({ start: ['node', 'server.js'] })), { code: 'config_invalid', field: 'start' });
  // Service mode (the M7 plan §3n M656) needs its registry; static-mode fields refused in it.
  assert.deepEqual(refusal(kube({ mode: 'service' })), { code: 'config_invalid', field: 'registry' });
  assert.deepEqual(refusal(kube({ mode: 'container' })), { code: 'config_invalid', field: 'mode' });
  assert.deepEqual(refusal(kube({ secrets: { TOKEN: 'deploy/tok' } })), { code: 'config_invalid', field: 'secrets' });
  assert.deepEqual(refusal(kube({ egress: ['example.com'] })), { code: 'config_invalid', field: 'egress' });
  assert.deepEqual(refusal(kube({ persistent_state: true })), { code: 'config_invalid', field: 'persistent_state' });
  assert.deepEqual(refusal(kube({ location: { name: 'mini', kubeconfig: '/home/x/.kube/config', context: 'a', namespace: 'b' } })), { code: 'config_invalid', field: 'location.kubeconfig' });
  assert.deepEqual(refusal(kube({ location: { name: 'mini', kubeconfig: 'deploy/k', context: 'a', namespace: 'Bad_NS' } })), { code: 'config_invalid', field: 'location.namespace' });
  assert.deepEqual(refusal(kube({ artifact_max_bytes: 5_000_000 })), { code: 'config_invalid', field: 'artifact_max_bytes' });
  assert.deepEqual(refusal(kube({ access: { method: 'node_port', local_port: 30080 } })), { code: 'config_invalid', field: 'access' });
});

// ---- names and manifests (SHAPES.md §3) -----------------------------------------------------------

test('a generation\'s objects: three names derived from the environment and generation, the Deployment first; the guard refuses any other', () => {
  assert.deepEqual(objectsOf(ENV, 3), [`deployment/surety-env-01m4j9jjj4kmqnwqcr5xpptvnj-g3`, `service/surety-env-01m4j9jjj4kmqnwqcr5xpptvnj-g3`, `configmap/surety-env-01m4j9jjj4kmqnwqcr5xpptvnj-g3-artifact`]);
  for (const u of objectsOf(ENV, 3)) {
    assert.ok(u.split('/')[1].length <= 63);
    assert.deepEqual(parseObject(u).environment, ENV);
    assert.equal(ownObject(ENV, u), null);
  }
  assert.match(ownObject(OTHER_ENV, objectsOf(ENV, 1)[0]), /another environment/);
  assert.match(ownObject(ENV, 'deployment/web'), /not an object name/);
  assert.match(ownObject(ENV, `configmap/${objectBase(ENV, 1)}`), /not an object name/, 'a ConfigMap is always -artifact');
  assert.match(ownObject(ENV, objectsOf(ENV, 1)[0], []), /frozen intent/);
});

test('the manifests: labelled, digests only, no shell, non-root; the same inputs give byte-identical YAML', (t) => {
  const f = fixture(t);
  const tarGz = tarGzOfManifest(f.sealed, f.manifest);
  assert.ok(tarGz.equals(tarGzOfManifest(f.sealed, f.manifest)), 'the tar.gz is deterministic');
  const inputs = {
    environment: ENV,
    operation: 'op_01M4J9JJJ4KMQNWQCR5XPPTVNA',
    attempt: 'att_01M4J9JJJ4KMQNWQCR5XPPTVN1',
    generation: 1,
    namespace: 'surety-alpha',
    artifactDigest: f.digest,
    manifestJson: JSON.stringify(f.manifest),
    tarGz,
    server: readFileSync(staticServer().path, 'utf8'),
    serverDigest: staticServer().digest,
    images: IMAGES,
    nodeSelector: { 'kubernetes.io/arch': 'amd64' },
    resources: { cpu: '100m', memory: '128Mi' },
    port: 8080,
    root: '.',
    entry: 'index.html',
    env: {},
    progressDeadlineSeconds: 90,
  };
  const a = toYaml(manifestsOf(inputs));
  const b = toYaml(manifestsOf({ ...inputs, tarGz: Buffer.from(tarGz) }));
  assert.equal(a, b, 'byte-identical YAML');
  const [cm, dep, svc] = manifestsOf(inputs);
  for (const o of [cm, dep, svc]) {
    assert.equal(o.metadata.labels['app.kubernetes.io/managed-by'], 'surety');
    assert.equal(o.metadata.labels['surety.dev/environment'], ENV);
    assert.equal(o.metadata.labels['surety.dev/generation'], '1');
    assert.equal(o.metadata.labels['surety.dev/artifact'], f.digest.slice(7, 39));
    assert.equal(o.metadata.annotations['surety.dev/artifact-digest'], f.digest);
    assert.equal(o.metadata.namespace, 'surety-alpha');
  }
  const pod = dep.spec.template.spec;
  for (const c of [...pod.initContainers, ...pod.containers]) {
    assert.match(c.image, /@sha256:[0-9a-f]{64}$/, 'digests only');
    assert.equal(c.imagePullPolicy, 'IfNotPresent');
    assert.deepEqual(c.securityContext, { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, runAsNonRoot: true, capabilities: { drop: ['ALL'] } });
    assert.ok(!c.command.some((x) => ['sh', 'bash', '/bin/sh'].includes(x)), 'no shell');
  }
  assert.deepEqual(pod.initContainers.map((c) => c.command[0]), ['sha256sum', 'tar']);
  assert.equal(dep.spec.template.metadata.annotations['surety.dev/artifact-check'], `${sha(tarGz)}  /surety/artifact/artifact.tar.gz\n`, 'the tar.gz is checked against the pod\'s own annotation');
  assert.deepEqual(pod.containers[0].command, kubernetesStart('.', 'index.html'));
  assert.equal(pod.automountServiceAccountToken, false);
  assert.equal(pod.securityContext.runAsNonRoot, true);
  assert.deepEqual(pod.containers[0].readinessProbe.httpGet, { path: '/__surety/identity', port: 'http' });
  assert.equal(svc.spec.type, 'ClusterIP');
  assert.deepEqual(svc.spec.ports, [{ name: 'http', port: 80, targetPort: 'http', protocol: 'TCP' }]);
  assert.equal(cm.immutable, true);
  assert.ok(Buffer.from(cm.binaryData['artifact.tar.gz'], 'base64').equals(tarGz));
  // The tar unpacks to the sealed files.
  const tar = gunzipSync(tarGz);
  assert.ok(tar.equals(tarOfManifest(f.sealed, f.manifest)));
  assert.match(a, /^apiVersion: v1\nkind: ConfigMap\n/);
  assert.equal(a.split('\n---\n').length, 3);
});

// ---- the location's binding (SHAPES.md §2) --------------------------------------------------------

test('the binding reads the configured context only: a kubeconfig whose current context points elsewhere still reaches the configured cluster; the kubeconfig file is 0600 and removed after each call', async (t) => {
  const f = fixture(t);
  const c = await f.k.readCluster(f.loc);
  assert.deepEqual(c, { ok: { server: SERVER, ca_sha256: sha(CA), id: KS_UID } });
  assert.equal(await f.k.bound(f.loc), null, 'the binding holds');
  everyCallNamed(f.calls());
  assert.deepEqual(kcFiles(f.home), [], 'no kubeconfig file is left behind');
  // The fake refuses a call without --context: the adapter never makes one.
  const r = spawn(join(f.bin, 'kubectl'), ['get', 'pods'], { stdio: 'pipe' });
  const code = await new Promise((res) => r.on('close', res));
  assert.equal(code, 2, 'a call without --kubeconfig and --context is refused by the fake');
});

test('a changed cluster behind the same location is location_mismatch: the kube-system UID or the server differs', async (t) => {
  const f = fixture(t);
  f.setScenario({ namespaces: { ...JSON.parse(readFileSync(join(f.bin, 'scenario.json'))).namespaces, 'kube-system': '99999999-2fa1-11d2-883f-0016d3cca427' } });
  const m = await f.k.bound(f.loc);
  assert.equal(m.code, 'location_mismatch');
  assert.match(m.reason, /id/);
  // A deploy against it issues nothing.
  const receipt = await f.k.deploy(f.cap(1), ac());
  assert.equal(receipt.result, 'not_issued');
  assert.equal(f.state().objects.length, 0, 'nothing was created');
  assert.equal(f.engineCalls.find((x) => x.name === 'deploy.cluster_read')?.args.failure.code, 'location_mismatch');
});

test('a kubeconfig is held on one line (a secret file holds one line): compact JSON as it is, or the base64 of the file, decoded for the call', () => {
  const yaml = 'apiVersion: v1\nclusters:\n- cluster:\n    server: https://x\n  name: c\ncontexts:\n- context: {cluster: c, user: u}\n  name: ctx\n';
  assert.equal(kubeconfigText(Buffer.from(yaml).toString('base64')), yaml);
  assert.equal(kubeconfigText('{"clusters":[],"contexts":[]}'), '{"clusters":[],"contexts":[]}');
  assert.equal(kubeconfigText('not-a-kubeconfig'), 'not-a-kubeconfig', 'anything else is passed as held, and kubectl refuses it');
});

// ---- the connection and permission check (SHAPES.md §4) -------------------------------------------

test('the connection check: reachable with every permission; unreachable; forbidden naming what is refused; nothing created', async (t) => {
  const f = fixture(t);
  const ok = await f.k.connectionCheck({ location: f.content.location, kubectl: f.content.kubectl });
  assert.equal(ok.reachable, true);
  assert.equal(ok.server_version, 'v1.36.5+k3s1');
  assert.deepEqual(ok.identity, { username: 'surety-deployer' });
  assert.equal(ok.namespace_exists, true);
  assert.deepEqual(ok.cluster, { server: SERVER, ca_sha256: sha(CA), id: KS_UID });
  // Exactly the everyday verbs: two cluster-scoped reads by name, nineteen in the namespace.
  assert.equal(ok.permissions.length, 21);
  assert.ok(ok.permissions.every((p) => p.allowed === true));
  assert.deepEqual(ok.permissions.filter((p) => p.namespace === null).map((p) => `${p.verb} ${p.resource}`), ['get namespaces/kube-system', 'get namespaces/surety-alpha']);
  assert.ok(!ok.permissions.some((p) => /watch|events|secrets/.test(`${p.verb} ${p.resource}`) || (p.resource === 'pods' && p.verb === 'delete') || p.resource === 'namespaces'), 'no watch, events, secrets, pod deletion or namespace verbs');
  // The owner's ruling of 2026-10-29: namespace listing stays disabled; namespaces are configured explicitly.
  assert.equal(ok.namespaces, null);
  assert.match(ok.namespaces_refused, /^Namespaces are configured explicitly: the engine never lists namespaces/);
  assert.ok(!f.calls().some((c) => (c.argv.includes('can-i') && c.argv.includes('list') && c.argv.includes('namespaces')) || (c.argv.includes('get') && c.argv[c.argv.indexOf('get') + 1] === 'namespaces')), 'no namespace is ever listed, nor whether it may be');
  assert.ok(f.calls().some((c) => c.argv.includes('get') && c.argv[c.argv.indexOf('get') + 1] === 'namespace' && c.argv[c.argv.indexOf('get') + 2] === 'surety-alpha'), 'the configured namespace is read by name');
  assert.equal(ok.credential.state, 'ok');
  assert.deepEqual([ok.credential.ref, ok.credential.source, ok.credential.path, ok.credential.expires_at, ok.credential.expires_in_days], ['deploy/kube_alpha', 'secret_file_flag', null, null, null], 'a token that is not a JWT has no expiry read');
  assert.equal(ok.failure, null);
  assert.equal(ok.client_version, 'v1.36.6');
  assert.deepEqual(ok.version_skew, { client: 'v1.36.6', server: 'v1.36.5+k3s1', minor_versions: 0, supported: true });
  assert.deepEqual(ok.contexts, ['alpha-ctx', 'somewhere-else'], 'context names only');
  assert.deepEqual(Object.keys(ok).sort(), ['at', 'client_version', 'cluster', 'contexts', 'credential', 'data_verbs', 'failure', 'identity', 'namespace_exists', 'namespaces', 'namespaces_refused', 'permissions', 'qualification_namespace', 'qualification_namespace_exists', 'reachable', 'server_version', 'version_skew']);
  assert.ok(!JSON.stringify(ok).includes('fake-token-not-a-credential'), 'no credential in the answer');
  f.setScenario({ clusters: { [SERVER]: { uid: KS_UID, reachable: true, username: 'limited', denied: ['create deployments.apps', 'create pods/portforward', 'list namespaces'] } } });
  const no = await f.k.connectionCheck({ location: f.content.location, kubectl: f.content.kubectl });
  assert.equal(no.failure.code, 'forbidden');
  assert.match(no.failure.reason, /create deployments\.apps in surety-alpha/);
  assert.match(no.failure.reason, /create pods\/portforward in surety-alpha/);
  assert.equal(no.namespaces, null);
  assert.match(no.namespaces_refused, /configured explicitly/);
  f.setScenario({ clusters: { [SERVER]: { uid: KS_UID, reachable: false } } });
  const down = await f.k.connectionCheck({ location: f.content.location, kubectl: f.content.kubectl });
  assert.equal(down.reachable, false);
  assert.equal(down.failure.code, 'cluster_unreachable');
  assert.equal(f.state().objects.length, 0, 'the check creates nothing');
  assert.ok(!f.calls().some((c) => ['apply', 'delete', 'create'].includes(c.argv.find((a) => !a.startsWith('--')))), 'no write verb was called');
  everyCallNamed(f.calls());
});

// ---- the deploy effect and the reads --------------------------------------------------------------

test('deploy applies exactly the three labelled objects server-side, waits for the rollout, records the workload; reconcile reads applied; verify matches through a port-forward to the pod', async (t) => {
  const f = fixture(t);
  const receipt = await f.k.deploy(f.cap(1), ac());
  assert.equal(receipt.result, 'issued', JSON.stringify(receipt.steps));
  const st = f.state();
  assert.deepEqual(st.objects.map((o) => `${o.kind}/${o.name}`).sort(), [`ConfigMap/${objectBase(ENV, 1)}-artifact`, `Deployment/${objectBase(ENV, 1)}`, `Service/${objectBase(ENV, 1)}`]);
  assert.ok(st.objects.every((o) => o.namespace === 'surety-alpha' && o.labels['surety.dev/environment'] === ENV && o.labels['surety.dev/generation'] === '1'));
  const apply = f.calls().find((c) => c.argv.includes('apply'));
  assert.ok(apply.argv.includes('--server-side') && apply.argv.includes('--field-manager=surety') && apply.argv.includes('--namespace=surety-alpha'));
  const started = f.engineCalls.find((x) => x.name === 'deploy.workload_started');
  assert.deepEqual({ pid: started.args.app.pid, start_time: started.args.app.start_time }, { pid: 1, start_time: Date.parse('2026-10-29T06:00:00Z') / 1000 });
  everyCallNamed(f.calls());
  assert.deepEqual(kcFiles(f.home), []);
  // reconcile → applied
  const instance = { pid: 1, start_time: Date.parse('2026-10-29T06:00:00Z') / 1000 };
  const rec = await f.k.reconcile({ operation: 'op_x', kind: 'deploy', environment: ENV, prefix: '', digest: f.digest, targets: ['app'] }, { attempt: 'att_1', generation: 1, create_units: objectsOf(ENV, 1), prior: [], cleanup: [], stop_units: [], recorded_units: objectsOf(ENV, 1), expect: [{ target: 'app', digest: f.digest, unit: objectsOf(ENV, 1)[0], generation: 1, instance }] }, ac());
  assert.equal(rec.complete, true);
  assert.equal(rec.rollout.phase, 'available');
  const judged = judgeKubernetesReconcile({ ok: rec }, { kind: 'deploy', digest: f.digest, create_units: objectsOf(ENV, 1), prior: [], stop_units: [], recorded: objectsOf(ENV, 1) });
  assert.equal(judged.outcome, 'applied', JSON.stringify(judged.read));
  // status: the target active, its instance read
  const s = await f.k.status({ environment: ENV, prefix: '' }, [{ target: 'app', digest: f.digest, unit: objectsOf(ENV, 1)[0], generation: 1, instance }], ac());
  assert.equal(s.targets[0].active, true);
  assert.deepEqual(s.targets[0].instance, instance);
  // verify: match; differs (another digest served); unread (port-forward fails)
  const expect = [{ target: 'app', digest: f.digest, unit: objectsOf(ENV, 1)[0], generation: 1, instance }];
  const [m] = await f.k.verify({ environment: ENV, prefix: '' }, expect, ac());
  assert.equal(m.match, 'match');
  assert.equal(m.read, f.digest);
  f.setScenario({ identity: D('e') });
  const [x] = await f.k.verify({ environment: ENV, prefix: '' }, expect, ac());
  assert.equal(x.match, 'differs');
  assert.equal(x.detail.field, 'tree');
  f.setScenario({ identity: null, port_forward_fails: true });
  const [u] = await f.k.verify({ environment: ENV, prefix: '' }, expect, ac());
  assert.equal(u.match, 'unread');
  assert.equal(u.detail.failure, 'port_forward_failed');
  f.setScenario({ port_forward_fails: false });
  // logs, bounded
  f.setScenario({ logs: 'line one\nline two\n' });
  const logs = await f.k.logs({ environment: ENV, prefix: '', attempt: 'att_1' }, 'app', 9, ac());
  assert.deepEqual(logs, { bytes: 9, text: 'line one\n' });
  assert.ok(f.calls().find((c) => c.argv.includes('logs')).argv.includes('--limit-bytes=9'));
  everyCallNamed(f.calls());
  assert.deepEqual(kcFiles(f.home), []);
});

test('a failed rollout: ImagePullBackOff is image_pull_failed; ProgressDeadlineExceeded is rollout_timeout; each recorded on the environment and the reconcile read partial', async (t) => {
  for (const [rollout, code] of [
    ['image_pull', 'image_pull_failed'],
    ['deadline', 'rollout_timeout'],
  ]) {
    const f = fixture(t, { rollout });
    const receipt = await f.k.deploy(f.cap(1), ac());
    assert.equal(receipt.result, 'issued');
    assert.match(receipt.steps.at(-1).detail, new RegExp(`^${code}`), JSON.stringify(receipt.steps));
    const read = f.engineCalls.filter((x) => x.name === 'deploy.cluster_read').at(-1);
    assert.equal(read.args.failure.code, code);
    assert.equal(read.args.status.phase, 'failed');
    assert.equal(f.engineCalls.find((x) => x.name === 'deploy.workload_started'), undefined, 'no workload is recorded running');
    const rec = await f.k.reconcile({ operation: 'op_x', kind: 'deploy', environment: ENV, prefix: '', digest: f.digest, targets: ['app'] }, { attempt: 'a', generation: 1, create_units: objectsOf(ENV, 1), prior: [], cleanup: [], stop_units: [], recorded_units: objectsOf(ENV, 1), expect: [] }, ac());
    const j = judgeKubernetesReconcile({ ok: rec }, { kind: 'deploy', digest: f.digest, create_units: objectsOf(ENV, 1), prior: [], stop_units: [], recorded: objectsOf(ENV, 1) });
    assert.equal(j.outcome, 'partial');
    assert.equal(j.read.failure.code, code);
  }
});

test('rolloutOf: progressing → available; the classes from the pod and the Deployment', () => {
  const dep = (conds, extra = {}) => ({ metadata: { generation: 1 }, status: { observedGeneration: 1, updatedReplicas: 1, conditions: conds, ...extra } });
  const pod = (app, init = []) => ({ metadata: { name: 'p', creationTimestamp: '2026-10-29T06:00:00Z' }, status: { phase: 'Running', containerStatuses: [app], initContainerStatuses: init } });
  const running = { name: 'app', ready: true, imageID: `x@${D('b')}`, state: { running: { startedAt: '2026-10-29T06:00:00Z' } } };
  assert.equal(rolloutOf(dep([{ type: 'Progressing', status: 'True' }]), [pod({ name: 'app', ready: false, state: { waiting: { reason: 'ContainerCreating' } } })]).status.phase, 'progressing');
  const av = rolloutOf(dep([{ type: 'Available', status: 'True' }], { availableReplicas: 1 }), [pod(running)]);
  assert.equal(av.status.phase, 'available');
  assert.deepEqual(av.status.pod.images, [{ name: 'app', digest: D('b') }]);
  assert.equal(rolloutOf(dep([{ type: 'Available', status: 'True' }], { availableReplicas: 1 }), []).status.phase, 'progressing', 'no ready pod read: not available');
  assert.equal(rolloutOf(dep([]), [pod({ name: 'app', state: { waiting: { reason: 'ErrImagePull' } } })]).failure.code, 'image_pull_failed');
  assert.equal(rolloutOf(dep([{ type: 'Progressing', status: 'False', reason: 'ProgressDeadlineExceeded' }]), []).failure.code, 'rollout_timeout');
  assert.equal(rolloutOf(null, []).status.phase, 'unknown');
  assert.equal(failureCodeOf('Unable to connect to the server: dial tcp 10.0.0.1:6443: i/o timeout'), 'cluster_unreachable');
  assert.equal(failureCodeOf('Error from server (Forbidden): deployments.apps is forbidden: User "x" cannot create'), 'forbidden');
  assert.equal(failureCodeOf('Error from server (NotFound): deployments.apps "x" not found'), 'not_found');
});

test('connection loss mid-operation: the reads are unavailable (unknown, never empty), the reconcile unknown; once the cluster answers again, applied', async (t) => {
  const f = fixture(t);
  assert.equal((await f.k.deploy(f.cap(1), ac())).result, 'issued');
  f.setScenario({ clusters: { [SERVER]: { uid: KS_UID, reachable: false } } });
  const bounds = { effectMs: 20000, readMs: 5000, outputBytes: 4_194_304 };
  const s = await readCall((sig) => f.k.status({ environment: ENV, prefix: '' }, [], sig), bounds);
  assert.deepEqual(s, { failure: 'unavailable' });
  assert.equal(f.engineCalls.filter((x) => x.name === 'deploy.cluster_read').at(-1).args.failure.code, 'cluster_unreachable');
  const intent = { attempt: 'a', generation: 1, create_units: objectsOf(ENV, 1), prior: [], cleanup: [], stop_units: [], recorded_units: objectsOf(ENV, 1), expect: [] };
  const op = { operation: 'op_x', kind: 'deploy', environment: ENV, prefix: '', digest: f.digest, targets: ['app'] };
  const lost = await f.k.reconcile(op, intent, ac());
  assert.equal(lost.complete, false);
  assert.equal(judgeKubernetesReconcile({ ok: lost }, { kind: 'deploy', digest: f.digest, create_units: objectsOf(ENV, 1), prior: [], stop_units: [], recorded: objectsOf(ENV, 1) }).outcome, 'unknown');
  f.setScenario({ clusters: { [SERVER]: { uid: KS_UID, reachable: true } } });
  const back = await f.k.reconcile(op, intent, ac());
  assert.equal(judgeKubernetesReconcile({ ok: back }, { kind: 'deploy', digest: f.digest, create_units: objectsOf(ENV, 1), prior: [], stop_units: [], recorded: objectsOf(ENV, 1) }).outcome, 'applied');
  // A deploy issued while the cluster is unreachable issues nothing.
  f.setScenario({ clusters: { [SERVER]: { uid: KS_UID, reachable: false } } });
  assert.equal((await f.k.deploy(f.cap(2), ac())).result, 'not_issued');
});

test('an interrupted deploy (the ConfigMap applied, the connection lost before the Deployment) is uncertain, and reconcile reads partial', async (t) => {
  const f = fixture(t, { apply_fails: 'after_configmap' });
  const receipt = await f.k.deploy(f.cap(1), ac());
  assert.equal(receipt.result, 'uncertain');
  assert.deepEqual(f.state().objects.map((o) => o.kind), ['ConfigMap']);
  const rec = await f.k.reconcile({ operation: 'op_x', kind: 'deploy', environment: ENV, prefix: '', digest: f.digest, targets: ['app'] }, { attempt: 'a', generation: 1, create_units: objectsOf(ENV, 1), prior: [], cleanup: [], stop_units: [], recorded_units: objectsOf(ENV, 1), expect: [] }, ac());
  assert.equal(rec.complete, true);
  const j = judgeKubernetesReconcile({ ok: rec }, { kind: 'deploy', digest: f.digest, create_units: objectsOf(ENV, 1), prior: [], stop_units: [], recorded: objectsOf(ENV, 1) });
  assert.equal(j.outcome, 'partial', JSON.stringify(j.read));
  assert.deepEqual(j.read.inventory.map((e) => e.resource), [objectsOf(ENV, 1)[2]]);
});

test('a name in use is refused: an object of the generation\'s name already in the namespace, ours or not, and nothing is applied', async (t) => {
  const f = fixture(t);
  f.setState({ objects: [{ namespace: 'surety-alpha', kind: 'Service', name: objectBase(ENV, 1), uid: '11111111-1111-1111-1111-111111111111', labels: {} }], pods: [] });
  const r = await f.k.deploy(f.cap(1), ac());
  assert.equal(r.result, 'refused');
  assert.equal(f.calls().find((c) => c.argv.includes('apply')), undefined);
});

test('replace: deploy g2 deletes g1\'s objects (owned, by UID) and leaves g2 applied', async (t) => {
  const f = fixture(t);
  assert.equal((await f.k.deploy(f.cap(1), ac())).result, 'issued');
  const prior = objectsOf(ENV, 1).map((unit) => ({ unit, instance: null }));
  const r = await f.k.deploy(f.cap(2, { prior }), ac());
  assert.equal(r.result, 'issued', JSON.stringify(r.steps));
  assert.deepEqual(f.state().objects.map((o) => o.name).sort(), [objectBase(ENV, 2), `${objectBase(ENV, 2)}-artifact`, objectBase(ENV, 2)].sort());
  const deletes = f.calls().filter((c) => c.argv.includes('delete'));
  assert.equal(deletes.length, 3);
  for (const d of deletes) assert.match(JSON.parse(d.stdin).preconditions.uid, /^[0-9a-f-]{36}$/, 'each delete carries its object\'s UID');
});

// Make before break (D4 §5.2; COMPARISON §1, the defect build/kubernetes-adapter carried: the prior
// generation was deleted right after the apply, before the new rollout was available).
test('make before break: g1 is deleted only after g2\'s Deployment is read available; the Deployment never takes a pod down before its replacement is ready (maxUnavailable 0)', async (t) => {
  const f = fixture(t);
  assert.equal((await f.k.deploy(f.cap(1), ac())).result, 'issued');
  const prior = objectsOf(ENV, 1).map((unit) => ({ unit, instance: null }));
  const r = await f.k.deploy(f.cap(2, { prior }), ac());
  assert.equal(r.result, 'issued', JSON.stringify(r.steps));
  const calls = f.calls();
  const g2Read = calls.findIndex((c) => c.argv.includes('get') && c.argv.includes('deployments.apps') && c.argv.includes(objectBase(ENV, 2)));
  const firstDelete = calls.findIndex((c) => c.argv.includes('delete'));
  assert.ok(g2Read >= 0 && firstDelete > g2Read, `the rollout of g2 read (call ${g2Read}) before g1's first delete (call ${firstDelete})`);
  const order = r.steps.map((s) => s.step);
  assert.ok(order.lastIndexOf('rollout') < order.indexOf('replace'), `the rollout available before the replace: ${order.join(', ')}`);
  const dep = f.state().objects.find((o) => o.kind === 'Deployment' && o.name === objectBase(ENV, 2));
  assert.deepEqual(dep.spec.strategy, { type: 'RollingUpdate', rollingUpdate: { maxUnavailable: 0, maxSurge: 1 } });
});

for (const [rollout, code] of [
  ['deadline', 'rollout_timeout'],
  ['image_pull', 'image_pull_failed'],
]) {
  test(`make before break: g2's rollout failing (${code}) leaves g1's three objects serving, nothing deleted; reconcile reads partial with the class`, async (t) => {
    const f = fixture(t);
    assert.equal((await f.k.deploy(f.cap(1), ac())).result, 'issued');
    f.setScenario({ rollout_by_generation: { 2: rollout } });
    const prior = objectsOf(ENV, 1).map((unit) => ({ unit, instance: null }));
    const r = await f.k.deploy(f.cap(2, { prior }), ac());
    assert.equal(r.result, 'issued', JSON.stringify(r.steps));
    assert.equal(f.calls().filter((c) => c.argv.includes('delete')).length, 0, 'no delete is issued');
    const names = f.state().objects.filter((o) => !o.deletionTimestamp).map((o) => o.name);
    for (const n of [objectBase(ENV, 1), `${objectBase(ENV, 1)}-artifact`]) assert.ok(names.includes(n), `${n} is still there`);
    assert.equal(f.state().objects.filter((o) => o.name === objectBase(ENV, 1)).length, 2, 'g1\'s Deployment and Service');
    assert.ok(r.steps.some((s) => s.step === 'replace' && /kept serving/.test(s.detail)), JSON.stringify(r.steps));
    const rec = await f.k.reconcile({ operation: 'op_x', kind: 'deploy', environment: ENV, prefix: '', digest: f.digest, targets: ['app'] }, { attempt: 'a', generation: 2, create_units: objectsOf(ENV, 2), prior, cleanup: [], stop_units: [], recorded_units: objectsOf(ENV, 2), expect: [] }, ac());
    const j = judgeKubernetesReconcile({ ok: rec }, { kind: 'deploy', digest: f.digest, create_units: objectsOf(ENV, 2), prior, stop_units: [], recorded: objectsOf(ENV, 2) });
    assert.equal(j.outcome, 'partial');
    assert.equal(j.read.failure.code, code);
  });
}

test('make before break: g2 still progressing at the effect deadline leaves g1 serving (nothing deleted), and reconcile reads unknown while it progresses', async (t) => {
  const f = fixture(t);
  assert.equal((await f.k.deploy(f.cap(1), ac())).result, 'issued');
  f.setScenario({ rollout_by_generation: { 2: 'progressing' } });
  f.rt.config.values.adapter_effect_deadline = 2;
  const prior = objectsOf(ENV, 1).map((unit) => ({ unit, instance: null }));
  const r = await f.k.deploy(f.cap(2, { prior }), ac());
  assert.equal(r.result, 'issued', JSON.stringify(r.steps));
  assert.equal(f.calls().filter((c) => c.argv.includes('delete')).length, 0, 'no delete is issued');
  assert.ok(r.steps.some((s) => s.step === 'replace' && /kept serving/.test(s.detail)), JSON.stringify(r.steps));
  const rec = await f.k.reconcile({ operation: 'op_x', kind: 'deploy', environment: ENV, prefix: '', digest: f.digest, targets: ['app'] }, { attempt: 'a', generation: 2, create_units: objectsOf(ENV, 2), prior, cleanup: [], stop_units: [], recorded_units: objectsOf(ENV, 2), expect: [] }, ac());
  const j = judgeKubernetesReconcile({ ok: rec }, { kind: 'deploy', digest: f.digest, create_units: objectsOf(ENV, 2), prior, stop_units: [], recorded: objectsOf(ENV, 2) });
  assert.equal(j.outcome, 'unknown');
});

// ---- teardown's ownership (D4 §4.6) ---------------------------------------------------------------

test('teardown deletes exactly its frozen objects: a same-named object without the labels, another environment\'s and another generation\'s objects remain; the namespace is never touched', async (t) => {
  const f = fixture(t);
  assert.equal((await f.k.deploy(f.cap(1), ac())).result, 'issued');
  const st = f.state();
  const ours = (kind) => st.objects.find((o) => o.kind === kind);
  // Our Deployment replaced by hand with a same-named one carrying no labels.
  const foreign = { namespace: 'surety-alpha', kind: 'Deployment', name: objectBase(ENV, 1), uid: '22222222-2222-2222-2222-222222222222', labels: { app: 'someone-elses' }, annotations: {}, spec: ours('Deployment').spec };
  st.objects = st.objects.filter((o) => o.kind !== 'Deployment');
  st.objects.push(foreign);
  // Another environment's objects, and another generation's of ours.
  const lab = (env, g) => ({ 'app.kubernetes.io/managed-by': 'surety', 'surety.dev/environment': env, 'surety.dev/generation': String(g) });
  st.objects.push({ namespace: 'surety-alpha', kind: 'ConfigMap', name: `${objectBase(OTHER_ENV, 1)}-artifact`, uid: '33333333-3333-3333-3333-333333333333', labels: lab(OTHER_ENV, 1), annotations: {} });
  st.objects.push({ namespace: 'surety-alpha', kind: 'Service', name: objectBase(ENV, 2), uid: '44444444-4444-4444-4444-444444444444', labels: lab(ENV, 2), annotations: {} });
  // And an object in another namespace bearing our name.
  st.objects.push({ namespace: 'default', kind: 'Service', name: objectBase(ENV, 1), uid: '55555555-5555-5555-5555-555555555555', labels: lab(ENV, 1), annotations: {} });
  f.setState(st);
  const r = await f.k.teardown({ kind: 'teardown', environment: ENV, operation: 'op_t', attempt: 'att_t', generation: 2, incarnation: 'i', lease_generation: 1, stop_units: objectsOf(ENV, 1) }, ac());
  assert.equal(r.result, 'uncertain', 'the foreign Deployment was left: whether the teardown took effect is for reconcile to say');
  assert.match(r.steps.find((s) => s.detail.startsWith(objectsOf(ENV, 1)[0])).detail, /without the labels/);
  const left = f.state().objects.map((o) => `${o.namespace}/${o.kind}/${o.name}`).sort();
  assert.deepEqual(left, [`default/Service/${objectBase(ENV, 1)}`, `surety-alpha/ConfigMap/${objectBase(OTHER_ENV, 1)}-artifact`, `surety-alpha/Deployment/${objectBase(ENV, 1)}`, `surety-alpha/Service/${objectBase(ENV, 2)}`].sort());
  assert.equal(f.state().objects.find((o) => o.kind === 'Deployment').uid, foreign.uid, 'the foreign Deployment is untouched');
  for (const c of f.calls()) assert.ok(!c.argv.some((a) => /namespaces\/surety-alpha$|^namespace$/.test(a) && c.argv.includes('delete')), 'no namespace delete');
  assert.ok(f.calls().filter((c) => c.argv.includes('delete')).every((c) => /\/namespaces\/surety-alpha\/(configmaps|services)\//.test(c.argv[c.argv.indexOf('--raw') + 1])), 'only our ConfigMap and Service were deleted');
  // reconcile: the foreign object is read foreign → conflicting.
  const rec = await f.k.reconcile({ operation: 'op_t', kind: 'teardown', environment: ENV, prefix: '', digest: null, targets: [] }, { attempt: 'att_t', generation: 2, create_units: [], prior: [], cleanup: [], stop_units: objectsOf(ENV, 1), recorded_units: [...objectsOf(ENV, 1), ...objectsOf(ENV, 2)], expect: [] }, ac());
  assert.ok(rec.inventory.some((e) => e.resource === `foreign:${objectsOf(ENV, 1)[0]}`));
  assert.ok(!rec.inventory.some((e) => e.resource.includes(OTHER_ENV.toLowerCase().replace('_', '-'))), "another environment's objects are not ours to read");
  const j = judgeKubernetesReconcile({ ok: rec }, { kind: 'teardown', digest: null, create_units: [], prior: [], stop_units: objectsOf(ENV, 1), recorded: [...objectsOf(ENV, 1), ...objectsOf(ENV, 2)] });
  assert.equal(j.outcome, 'conflicting');
});

test('teardown of a clean environment: every object gone, reconcile applied; a forged name is refused before any call', async (t) => {
  const f = fixture(t);
  assert.equal((await f.k.deploy(f.cap(1), ac())).result, 'issued');
  const before = f.calls().length;
  const forged = await f.k.teardown({ kind: 'teardown', environment: ENV, operation: 'o', attempt: 'a', generation: 2, incarnation: 'i', lease_generation: 1, stop_units: ['deployment/kube-dns'] }, ac());
  assert.equal(forged.result, 'refused');
  assert.equal(f.calls().length, before, 'no kubectl call');
  const r = await f.k.teardown({ kind: 'teardown', environment: ENV, operation: 'o', attempt: 'a', generation: 2, incarnation: 'i', lease_generation: 1, stop_units: objectsOf(ENV, 1) }, ac());
  assert.equal(r.result, 'issued', JSON.stringify(r.steps));
  assert.deepEqual(f.state().objects, []);
  const rec = await f.k.reconcile({ operation: 'o', kind: 'teardown', environment: ENV, prefix: '', digest: null, targets: [] }, { attempt: 'a', generation: 2, create_units: [], prior: [], cleanup: [], stop_units: objectsOf(ENV, 1), recorded_units: objectsOf(ENV, 1), expect: [] }, ac());
  assert.equal(judgeKubernetesReconcile({ ok: rec }, { kind: 'teardown', digest: null, create_units: [], prior: [], stop_units: objectsOf(ENV, 1), recorded: objectsOf(ENV, 1) }).outcome, 'applied');
});

// ---- the relay (D4 §5.2; SHAPES.md §3) ------------------------------------------------------------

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
const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

test('the relay: kubectl port-forward to the Service on 127.0.0.1:<local_port>, owned by the engine; GET / answers the entry\'s bytes; dropped, the port is free; a taken port is relay_port_in_use', async (t) => {
  const f = fixture(t);
  assert.equal((await f.k.deploy(f.cap(1), ac())).result, 'issued');
  const port = await freePort();
  const opened = await f.k.openRelay({ environment: ENV, attempt: 'att_1', generation: 1, port, config: 'envc_1' });
  assert.equal(opened, 'opened');
  t.after(() => f.k.stop());
  const pf = f.calls().find((c) => c.argv.includes('port-forward'));
  assert.ok(pf.argv.includes(`service/${objectBase(ENV, 1)}`) && pf.argv.includes('--address=127.0.0.1') && pf.argv.includes(`${port}:80`));
  const r = await get(port, '/');
  assert.equal(r.status, 200);
  assert.equal(r.bytes.toString(), SITE['index.html']);
  assert.equal((await get(port, '/js/app.js')).bytes.toString(), SITE['js/app.js']);
  assert.equal(await f.k.dropRelay(ENV), true);
  assert.equal((await get(port, '/')).status, null, 'the relay is gone');
  assert.deepEqual(kcFiles(f.home), [], 'its kubeconfig file removed at its end');
  // A port another listener holds.
  const holder = net.createServer().listen(0, '127.0.0.1');
  await new Promise((res) => holder.once('listening', res));
  t.after(() => holder.close());
  assert.equal(await f.k.openRelay({ environment: ENV, attempt: 'att_1', generation: 1, port: holder.address().port, config: 'envc_1' }), 'in_use');
  assert.equal(f.calls().filter((c) => c.argv.includes('port-forward')).length, 1, 'no port-forward was started on a taken port');
});

// ---- the static server's identity (SHAPES.md §3) -------------------------------------------------

test('the static server: --identity answers the served tree\'s manifest digest, the artifact digest; --host takes 127.0.0.1 or 0.0.0.0 only; the plain mode unchanged', async (t) => {
  const f = fixture(t);
  assert.deepEqual(staticArgs(['--static', '--root=.', '--entry=index.html']), { root: '.', entry: 'index.html' });
  assert.deepEqual(staticArgs(['--static', '--root=.', '--entry=index.html', '--identity', '--host=0.0.0.0']), { root: '.', entry: 'index.html', identity: true, host: '0.0.0.0' });
  assert.equal(staticArgs(['--static', '--root=.', '--entry=index.html', '--host=10.0.0.1']), 'invalid');
  assert.equal(staticArgs(['--static', '--root=.', '--entry=index.html', '--identity', '--identity']), 'invalid');
  assert.deepEqual(treeIdentity(f.sealed), { manifest_digest: f.digest, files: 3 }, 'the identity is the artifact digest');
  const port = await freePort();
  const child = spawn(process.execPath, [server, '--static', '--root=.', '--entry=index.html', '--identity'], { cwd: f.sealed, env: { PATH: '/usr/bin:/bin', PORT: String(port) }, stdio: 'ignore' });
  t.after(() => child.kill('SIGTERM'));
  let r;
  for (let i = 0; i < 100; i++) {
    r = await get(port, '/__surety/identity');
    if (r.status !== null) break;
    await new Promise((res) => setTimeout(res, 50));
  }
  assert.equal(r.status, 200);
  assert.deepEqual(JSON.parse(r.bytes.toString()), { manifest_digest: f.digest, files: 3 });
  assert.equal((await get(port, '/')).bytes.toString(), SITE['index.html']);
});

test('without --identity the plain mode has no identity path', async (t) => {
  const f = fixture(t);
  const port = await freePort();
  const child = spawn(process.execPath, [server, '--static', '--root=.', '--entry=index.html'], { cwd: f.sealed, env: { PATH: '/usr/bin:/bin', PORT: String(port) }, stdio: 'ignore' });
  t.after(() => child.kill('SIGTERM'));
  let r;
  for (let i = 0; i < 100; i++) {
    r = await get(port, '/__surety/identity');
    if (r.status !== null) break;
    await new Promise((res) => setTimeout(res, 50));
  }
  assert.equal(r.status, 404);
});

// ---- the reconcile mapping (pure) ------------------------------------------------------------------

test('judgeKubernetesReconcile: absent, partial, unknown while progressing, conflicting for a foreign or unnamed object, applied only with the identity read', () => {
  const g = objectsOf(ENV, 2);
  const p = objectsOf(ENV, 1);
  const e = (resource, state = 'present', extra = {}) => ({ resource, kind: 'unit', recorded: true, state, pendingJob: false, generation: 1, ...extra });
  const x = { kind: 'deploy', digest: D('d'), create_units: g, prior: p.map((unit) => ({ unit, instance: null })), stop_units: [], recorded: [...g, ...p] };
  const j = (inventory, complete = true) => judgeKubernetesReconcile({ ok: { outcome: 'unknown', complete, inventory, reads: [], identity: [] } }, x).outcome;
  const priors = [e(p[0], 'active'), e(p[1]), e(p[2])];
  assert.equal(j(priors), 'absent', 'nothing of g, the prior as frozen');
  assert.equal(j([...priors, e(g[2])]), 'partial', 'g\'s ConfigMap alone: an interrupted apply');
  assert.equal(j([e(g[0], 'activating'), e(g[1]), e(g[2])]), 'unknown', 'still progressing');
  assert.equal(j([e(g[0], 'active', { tree: D('d'), instance: { pid: 1, start_time: 5 } }), e(g[1]), e(g[2])]), 'applied');
  assert.equal(j([e(g[0], 'active', { tree: 'unread', instance: { pid: 1, start_time: 5 } }), e(g[1]), e(g[2])]), 'unknown', 'identity unread');
  assert.equal(j([e(g[0], 'active', { tree: D('9'), instance: { pid: 1, start_time: 5 } }), e(g[1]), e(g[2])]), 'conflicting', 'another tree');
  assert.equal(j([e(g[0], 'active', { tree: D('d'), instance: { pid: 1, start_time: 5 } }), e(g[1]), e(g[2]), e(p[1])]), 'partial', 'a prior object survives');
  assert.equal(j([e(`foreign:${g[0]}`)]), 'conflicting');
  assert.equal(j([e('deployment/surety-env-01m4j9jjj4kmqnwqcr5xpptvnj-g9')]), 'conflicting', 'an object of the environment no intent names');
  assert.equal(j(priors, false), 'unknown', 'incomplete');
  assert.equal(j([{ ...e(p[0]), pendingJob: true }]), 'unknown', 'an object being deleted');
  assert.equal(judgeKubernetesReconcile({ failure: 'unavailable' }, x).outcome, 'unknown');
});

void META_TEMPLATE;


// ---- the owner's rulings of 2026-10-29: least privilege, the context, the kubectl pin ------------

test('the everyday permissions are exactly what the operations use; a location naming a qualification namespace is checked there too, with the same verbs and no namespace verb', async (t) => {
  const f = fixture(t, { namespaces: { 'kube-system': KS_UID, 'surety-alpha': 'a1a1a1a1-0000-0000-0000-000000000000', 'surety-qual': 'b2b2b2b2-0000-0000-0000-000000000000' } });
  const loc = { ...f.content.location, qualification_namespace: 'surety-qual' };
  const needed = neededOf(loc);
  assert.equal(needed.length, 2 + 19 + 1 + 19);
  assert.deepEqual([...new Set(needed.map((n) => n.verb))].sort(), ['create', 'delete', 'get', 'list', 'patch']);
  assert.ok(!needed.some((n) => n.resource === 'namespaces' || (n.resource.startsWith('namespaces/') && n.verb !== 'get')), 'namespaces: get by name only');
  const ok = await f.k.connectionCheck({ location: loc, kubectl: f.content.kubectl });
  assert.equal(ok.failure, null, JSON.stringify(ok.failure));
  assert.equal(ok.qualification_namespace, 'surety-qual');
  assert.equal(ok.qualification_namespace_exists, true);
  assert.equal(ok.permissions.filter((p) => p.namespace === 'surety-qual').length, 19);
  // The namespace reader refused for kube-system: forbidden, naming that read.
  f.setScenario({ clusters: { [SERVER]: { uid: KS_UID, reachable: true, username: 'scoped', denied: ['get namespaces/kube-system', 'list namespaces'] } } });
  const no = await f.k.connectionCheck({ location: loc, kubectl: f.content.kubectl });
  assert.equal(no.failure.code, 'forbidden', JSON.stringify(no.failure));
  assert.match(no.failure.reason, /get namespaces\/kube-system \(cluster\)/);
  assert.equal(no.namespaces, null);
  // A qualification namespace the owner has not made: said, never created.
  f.setScenario({ clusters: { [SERVER]: { uid: KS_UID, reachable: true, username: 'scoped', denied: [] } }, namespaces: { 'kube-system': KS_UID, 'surety-alpha': 'a1a1a1a1-0000-0000-0000-000000000000' } });
  const missing = await f.k.connectionCheck({ location: loc, kubectl: f.content.kubectl });
  assert.equal(missing.qualification_namespace_exists, false);
  assert.equal(missing.failure.code, 'forbidden');
  assert.match(missing.failure.reason, /qualification namespace surety-qual does not exist; the engine never creates it/);
  assert.ok(!f.calls().some((c) => ['apply', 'delete', 'create', 'patch'].includes(c.argv.find((a) => !a.startsWith('--')))), 'the checks wrote nothing');
  const portforward = f.calls().find((c) => c.argv.includes('can-i') && c.argv.includes('--subresource=portforward'));
  assert.deepEqual(portforward.argv.slice(portforward.argv.indexOf('can-i')), ['can-i', 'create', 'pods', '--subresource=portforward'], 'a subresource is asked with --subresource, never as pods/<name>');
});

test('a context the kubeconfig does not hold is context_not_found, naming its contexts (names only), at the check and on every call; nothing is issued', async (t) => {
  const f = fixture(t);
  const loc = { ...f.content.location, context: 'mini-k3s' };
  const chk = await f.k.connectionCheck({ location: loc, kubectl: f.content.kubectl });
  assert.equal(chk.failure.code, 'context_not_found');
  assert.deepEqual(chk.failure.contexts, ['alpha-ctx', 'somewhere-else']);
  assert.match(chk.failure.reason, /holds no context "mini-k3s"; its contexts are "alpha-ctx", "somewhere-else"/);
  assert.ok(!chk.failure.reason.includes(SERVER) && !chk.failure.reason.includes('fake-token'), 'no cluster or user data in the refusal');
  const l = located({ ...f.content, location: loc }, 'envc_1');
  const b = await f.k.bound(l);
  assert.equal(b.code, 'context_not_found');
  const c = await f.k.kubectl(l, ['get', 'pods']);
  assert.equal(c.code, 'context_not_found', 'any call');
  assert.deepEqual(c.contexts, ['alpha-ctx', 'somewhere-else']);
  // A deploy against such a location issues nothing.
  f.reads['deploy.kubernetes_target'] = () => ({ environment: ENV, project: 'proj_x', adapter: 'kubernetes', current: 'envc_1', running: null, current_generation: null, units: {}, configs: { envc_1: { ...f.content, location: loc } } });
  const receipt = await f.k.deploy(f.cap(1), ac());
  assert.equal(receipt.result, 'not_issued');
  assert.equal(receipt.steps[0].step, 'context_not_found');
  assert.equal(f.state().objects.length, 0);
  assert.equal(failureCodeOf('error: context "x" does not exist'), 'context_not_found');
  assert.equal(failureCodeOf('Error in configuration: context was not found for specified context: x'), 'context_not_found');
  assert.equal(failureCodeOf('error: cannot locate context x'), 'context_not_found');
});

test('the pinned kubectl within one minor version of its server: a v1.34 client against a v1.36 server is kubectl_version_skew at the check and before every call acts', async (t) => {
  assert.equal(versionSkew('v1.36.6', 'v1.36.5+k3s1'), 0);
  assert.equal(versionSkew('v1.35.0', 'v1.36.5+k3s1'), 1);
  assert.equal(versionSkew('v1.34.2', 'v1.36.5+k3s1'), 2);
  assert.equal(versionSkew('v2.0.0', 'v1.36.5'), Number.POSITIVE_INFINITY);
  assert.equal(versionSkew(null, 'v1.36.5'), null);
  const f = fixture(t, { client_version: 'v1.34.2' });
  const chk = await f.k.connectionCheck({ location: f.content.location, kubectl: f.content.kubectl });
  assert.equal(chk.reachable, true);
  assert.equal(chk.failure.code, 'kubectl_version_skew');
  assert.deepEqual(chk.version_skew, { client: 'v1.34.2', server: 'v1.36.5+k3s1', minor_versions: 2, supported: false });
  assert.match(chk.failure.reason, /kubectl v1\.34\.2 is 2 minor versions from the server v1\.36\.5\+k3s1/);
  const b = await f.k.bound(f.loc);
  assert.equal(b.code, 'kubectl_version_skew');
  const receipt = await f.k.deploy(f.cap(1), ac());
  assert.equal(receipt.result, 'not_issued');
  assert.equal(f.state().objects.length, 0, 'nothing was created');
  f.setScenario({ client_version: 'v1.35.9' });
  assert.equal(await f.k.bound(f.loc), null, 'one minor version apart is supported');
});


test('the kubectl suggestions (the console\'s finding K2): each candidate by path, SHA-256 and the version the engine read from it, the pinned ~/surety-tools/kubectl/<version>/kubectl first, newest first, the system path\'s after; the skew rule stated', async (t) => {
  const base = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'kcand-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const tools = join(base, 'tools');
  const fake = readFileSync(join(root, 'test', 'unit', 'fixtures', 'kubernetes', 'fake-kubectl.mjs'), 'utf8');
  for (const v of ['v1.35.2', 'v1.36.6', 'not-a-version']) {
    mkdirSync(join(tools, v), { recursive: true });
    const p = join(tools, v, 'kubectl');
    writeFileSync(p, `#!${process.execPath}\n${fake}`);
    chmodSync(p, 0o755);
    writeFileSync(join(tools, v, 'scenario.json'), JSON.stringify({ client_version: v }));
  }
  const home = join(base, 'h');
  mkdirSync(home);
  const c = await kubectlCandidates(home, tools);
  const pinned = c.filter((x) => x.source === 'surety_tools');
  assert.deepEqual(pinned.map((x) => [x.path, x.version]), [[join(tools, 'v1.36.6', 'kubectl'), 'v1.36.6'], [join(tools, 'v1.35.2', 'kubectl'), 'v1.35.2']], 'newest first; a directory not named as a version is not offered');
  for (const x of pinned) assert.equal(x.sha256, sha(readFileSync(x.path)));
  assert.ok(c.slice(pinned.length).every((x) => x.source === 'system_path'), 'the system path\'s after the pinned ones');
  assert.ok(c.filter((x) => x.source === 'system_path').length <= 1);
  assert.deepEqual(await hostKubectl(home, tools), { path: pinned[0].path, sha256: pinned[0].sha256, version: 'v1.36.6' }, 'a location naming none is filled with the first');
  assert.match(KUBECTL_SKEW_RULE, /within 1 minor version of its cluster's server version/);
});

// ---- the owner's ruling of 2026-10-29: a missing or expired credential blocks the location -------

const { credentialState, registerDeploySecret } = await import(join(dist, 'setup', 'deploy-secrets.js'));
const { tokenExpiry, expiryFacts, ROTATE_WARNING_DAYS } = await import(join(dist, 'deploy', 'credential-state.js'));
// A synthetic ServiceAccount-shaped JWT (unsigned; never a credential) whose payload carries `exp`.
const jwt = (exp) => `${Buffer.from('{"alg":"RS256","kid":"synthetic"}').toString('base64url')}.${Buffer.from(JSON.stringify({ iss: 'synthetic', sub: 'system:serviceaccount:surety-alpha:surety-deployer', exp })).toString('base64url')}.c2lnbmF0dXJl`;
const kubeconfigWith = (token) =>
  JSON.stringify({
    apiVersion: 'v1',
    kind: 'Config',
    clusters: [{ name: 'alpha', cluster: { server: SERVER, 'certificate-authority-data': CA.toString('base64') } }],
    contexts: [{ name: 'alpha-ctx', context: { cluster: 'alpha', user: 'deployer' } }],
    users: [{ name: 'deployer', user: { token } }],
  });

test('a token the API server rejects (401): the connection check says credential_rejected with the new-token action, every call after it says so, and registering the file again clears it', async (t) => {
  const f = fixture(t);
  assert.equal(failureCodeOf('error: You must be logged in to the server (Unauthorized)'), 'credential_rejected');
  assert.equal(failureCodeOf('Error from server (Forbidden): pods is forbidden: User "system:anonymous" cannot list resource "pods"'), 'credential_rejected');
  assert.equal(failureCodeOf('Error from server (Forbidden): pods is forbidden: User "surety-deployer" cannot list resource "pods"'), 'forbidden', 'a refused verb of a known identity stays forbidden');
  f.setScenario({ clusters: { [SERVER]: { uid: KS_UID, reachable: true, username: 'surety-deployer', unauthorized: true } } });
  const chk = await f.k.connectionCheck({ location: f.content.location, kubectl: f.content.kubectl });
  assert.equal(chk.reachable, false);
  assert.equal(chk.failure.code, 'credential_rejected', JSON.stringify(chk.failure));
  assert.match(chk.failure.action, /^Create a new token and register the file again: .*POST \/v1\/setup\/deploy-secrets \{"ref": "deploy\/kube_alpha"/);
  assert.equal(chk.credential.state, 'rejected');
  assert.match(chk.credential.reason, /the API server rejected the credential at .*Unauthorized/);
  assert.equal(credentialState(f.home, 'deploy/kube_alpha').state, 'rejected');
  const b = await f.k.bound(f.loc);
  assert.equal(b.code, 'credential_rejected', 'every call: the binding read says so');
  const receipt = await f.k.deploy(f.cap(1), ac());
  assert.equal(receipt.result, 'not_issued');
  assert.equal(f.state().objects.length, 0, 'nothing was created');
  // A second check is not run against the server: the state answers it.
  const before = f.calls().length;
  const again = await f.k.connectionCheck({ location: f.content.location, kubectl: f.content.kubectl });
  assert.equal(again.failure.code, 'credential_rejected');
  assert.equal(f.calls().length, before, 'no kubectl call while the credential is rejected');
  // The owner registers a new kubeconfig file for the same reference: rejected no more.
  f.setScenario({ clusters: { [SERVER]: { uid: KS_UID, reachable: true, username: 'surety-deployer' } } });
  const file = join(f.base, 'rotated.kubeconfig');
  writeFileSync(file, kubeconfigWith('fresh-token-not-a-credential'), { mode: 0o600 });
  const reg = registerDeploySecret(f.home, { ref: 'deploy/kube_alpha', path: file, format: 'kubeconfig' });
  assert.equal(reg.secret.state, 'ok');
  const ok = await f.k.connectionCheck({ location: f.content.location, kubectl: f.content.kubectl });
  assert.equal(ok.failure, null, JSON.stringify(ok.failure));
  assert.equal(ok.credential.state, 'ok');
  assert.ok(!JSON.stringify([chk, again, ok, reg]).includes('fresh-token-not-a-credential') && !JSON.stringify([chk, again, ok]).includes('fake-token-not-a-credential'), 'never a token');
});

test('a ServiceAccount token past its exp: expired before any call, its expiry served (never the token or its claims); one under 14 days from expiry warns "rotate"; a token that is not a JWT has none', async (t) => {
  const f = fixture(t);
  const now = Date.now();
  const past = jwt(Math.floor(now / 1000) - 3600);
  holdSecret('deploy/kube_old', kubeconfigWith(past));
  const loc = { ...f.content.location, kubeconfig: 'deploy/kube_old' };
  const before = f.calls().length;
  const chk = await f.k.connectionCheck({ location: loc, kubectl: f.content.kubectl });
  assert.equal(chk.failure.code, 'credential_expired');
  assert.equal(chk.credential.state, 'expired');
  assert.match(chk.credential.reason, /^the token in the kubeconfig deploy\/kube_old expired at \d{4}-\d\d-\d\dT/);
  assert.match(chk.credential.action, /^Create a new token and register the file again: .*--duration=/);
  assert.equal(chk.credential.expires_at, new Date((Math.floor(now / 1000) - 3600) * 1000).toISOString());
  assert.ok(chk.credential.expires_in_days < 0);
  assert.equal(f.calls().length, before, 'an expired token is not sent to the server');
  const text = JSON.stringify(chk);
  assert.ok(!text.includes(past) && !text.includes(past.split('.')[1]) && !text.includes('system:serviceaccount'), 'neither the token nor its claims');
  // Ten days and an hour left: ok, with the rotation warning.
  const soon = Math.floor(now / 1000) + 10 * 86400 + 3600;
  holdSecret('deploy/kube_soon', kubeconfigWith(jwt(soon)));
  const c = credentialState(f.home, 'deploy/kube_soon', now);
  assert.equal(c.state, 'ok');
  assert.equal(c.expires_in_days, 10);
  assert.match(c.warning, /^the token of deploy\/kube_soon expires in 10 days \(.*\): rotate it\./);
  assert.match(c.action, /^Create a new token and register the file again/);
  const sooner = await f.k.connectionCheck({ location: { ...loc, kubeconfig: 'deploy/kube_soon' }, kubectl: f.content.kubectl });
  assert.equal(sooner.failure, null, JSON.stringify(sooner.failure));
  assert.equal(sooner.credential.expires_in_days, 10);
  assert.match(sooner.credential.warning, /rotate it/);
  // Ninety days left: no warning.
  assert.equal(expiryFacts('deploy/x', null, new Date(now + 90 * 86_400_000), now).warning, null);
  assert.equal(ROTATE_WARNING_DAYS, 14);
  assert.equal(tokenExpiry(kubeconfigWith('fake-token-not-a-credential')), null);
  assert.equal(tokenExpiry('users:\n- name: a\n  user:\n    id-token: a.eyJleHAiOjF9.b\n'), null, 'an id-token is not the bearer token');
  assert.equal(tokenExpiry(`users:\n- name: a\n  user:\n    token: ${jwt(1900000000)}\n`).toISOString(), new Date(1900000000 * 1000).toISOString(), 'YAML as JSON');
});

test('a kubeconfig the engine does not hold: the connection check names credential_missing and how to register it, and no call is made', async (t) => {
  const f = fixture(t);
  const before = f.calls().length;
  const chk = await f.k.connectionCheck({ location: { ...f.content.location, kubeconfig: 'deploy/kube_never' }, kubectl: f.content.kubectl });
  assert.equal(chk.failure.code, 'credential_missing');
  assert.equal(chk.credential.state, 'missing');
  assert.match(chk.credential.action, /^Register the kubeconfig: POST \/v1\/setup\/deploy-secrets \{"ref": "deploy\/kube_never", "path": "<absolute path of the kubeconfig file, mode 600>", "format": "kubeconfig"\}\.$/);
  assert.equal(f.calls().length, before);
});

// Row M655: what the adapter can serve a relay with reaches the store worker's memory through its
// reporter (the release operator's store call), each change once.
test('the adapter reports what a relay needs: every pinned kubectl checked, each change once; the host at once; a rejected credential and its acceptance after', async (t) => {
  const f = fixture(t);
  const reports = [];
  f.k.reporter = async (facts) => reports.push(structuredClone(facts));
  const key = kubectlKey(f.content.kubectl);
  assert.equal(f.k.pinned(f.content.kubectl), null);
  assert.equal(f.k.pinned(f.content.kubectl), null);
  assert.deepEqual(reports, [{ kubectl: { [key]: null } }], 'one report for the first check, none for the same answer');
  const other = { path: join(f.base, 'no-kubectl'), sha256: 'e'.repeat(64) };
  assert.match(f.k.pinned(other), /is not a file on this host/);
  assert.deepEqual(reports.at(-1), { kubectl: { [key]: null, [kubectlKey(other)]: `kubectl ${other.path} is not a file on this host` } });
  f.k.reportHost();
  const host = reports.at(-1);
  assert.equal(host.present, true);
  assert.equal(host.credentials['deploy/kube_alpha'].state, 'ok');
  assert.deepEqual(Object.keys(host.kubectl).sort(), [key, kubectlKey(other)].sort());
  // The server rejects the token: the credentials reported rejected; a new
  // file registered and a call answered: reported once more, ok.
  const n = reports.length;
  f.setScenario({ clusters: { [SERVER]: { uid: KS_UID, reachable: true, username: 'surety-deployer', unauthorized: true } } });
  await f.k.connectionCheck({ location: f.content.location, kubectl: f.content.kubectl });
  const rejected = reports.slice(n).filter((r) => r.credentials);
  assert.equal(rejected.length, 1, JSON.stringify(reports.slice(n)));
  assert.equal(rejected[0].credentials['deploy/kube_alpha'].state, 'rejected');
  f.setScenario({ clusters: { [SERVER]: { uid: KS_UID, reachable: true, username: 'surety-deployer' } } });
  const file = join(f.base, 'rotated.kubeconfig');
  writeFileSync(file, kubeconfigWith('fresh-token-not-a-credential'), { mode: 0o600 });
  registerDeploySecret(f.home, { ref: 'deploy/kube_alpha', path: file, format: 'kubeconfig' });
  const m = reports.length;
  assert.equal((await f.k.connectionCheck({ location: f.content.location, kubectl: f.content.kubectl })).failure, null);
  const accepted = reports.slice(m).filter((r) => r.credentials);
  assert.equal(accepted.length, 1, 'the acceptance after a rejection reported once');
  assert.equal(accepted[0].credentials['deploy/kube_alpha'].state, 'ok');
  assert.ok(!JSON.stringify(reports).includes('fresh-token-not-a-credential') && !JSON.stringify(reports).includes('fake-token-not-a-credential'), 'never a token in a report');
});

// ---- service mode (the M7 plan §3n M656 to M662) on the fake kubectl ------------------------------

const { readImage } = await import(join(dist, 'deploy', 'registry.js'));
const { isServiceMode, repositoryOf } = await import(join(dist, 'deploy', 'kubernetes-config.js'));
const IMAGE_DIGEST = `sha256:${'d'.repeat(64)}`;
const IMAGE_REF = `registry.k8sb.test:5000/ticket@${IMAGE_DIGEST}`;
const SECRET_PASSWORD_VALUE = 'never-a-value-in-any-argv-9f3';

// The fixture switched to a service-mode location: the content, the frozen image, the info's images.
function serviceFixture(t, over = {}, content = {}) {
  const f = fixture(t, over);
  const svc = validateConfig({
    adapter: 'kubernetes',
    adapter_version: '1',
    targets: ['app'],
    mode: 'service',
    location: f.content.location,
    kubectl: f.content.kubectl,
    registry: { host: 'registry.k8sb.test:5000', url: 'http://127.0.0.1:1' },
    secret_refs: [{ env: 'DATABASE_PASSWORD', secret: 'ticket-db', key: 'password' }],
    env: { DATABASE_HOST: 'ticket-db' },
    migration_probe: '/__surety/schema',
    port: 8080,
    access: { method: 'port_forward', local_port: 18080 },
    ...content,
  });
  const image = { record: 'img_1', image_ref: IMAGE_REF, image_digest: IMAGE_DIGEST, artifact_digest: f.digest, version: 'v1', identity_source: 'image_label' };
  const images = {};
  const info = () => ({
    environment: ENV,
    project: 'proj_x',
    adapter: 'kubernetes',
    current: 'envc_1',
    running: { config: 'envc_1', generation: 1 },
    current_generation: 1,
    units: Object.fromEntries([1, 2, 3].flatMap((g) => objectsOf(ENV, g, 'service')).map((u) => [u, 'envc_1'])),
    configs: { envc_1: svc },
    images,
  });
  f.reads['deploy.kubernetes_target'] = () => info();
  f.reads['deploy.detail'] = { frozen: { ...f.frozen, static: null, image } };
  const scap = (g, over2 = {}) => {
    images[String(g)] = { image_digest: (over2.image ?? image).image_digest, version: (over2.image ?? image).version, record: 'img_1' };
    const { image: _i, ...rest } = over2;
    return { ...f.cap(g, rest), create_units: objectsOf(ENV, g, 'service') };
  };
  return { ...f, svc, image, scap, images };
}

test('M656: a kubernetes location in service mode validates: a registry, secret references by name and key only, no static-mode field; the image reference names the registry', () => {
  const ok = (body) => validateConfig({ adapter: 'kubernetes', adapter_version: '1', targets: ['app'], mode: 'service', location: { name: 'mini', kubeconfig: 'deploy/kube_alpha', context: 'alpha-ctx', namespace: 'surety-alpha' }, kubectl: { path: '/usr/local/bin/kubectl', sha256: 'c'.repeat(64) }, registry: { host: 'registry.k8sb.test:5000', url: 'http://127.0.0.1:5000/' }, port: 8080, access: { method: 'port_forward', local_port: 18080 }, ...body });
  const c = ok({});
  assert.equal(isServiceMode(c), true);
  assert.deepEqual(c.registry, { host: 'registry.k8sb.test:5000', url: 'http://127.0.0.1:5000' });
  assert.equal(c.readiness_path, '/__surety/identity');
  assert.equal(c.images, undefined);
  assert.equal(c.static, undefined);
  for (const [body, field] of [
    [{ images: IMAGES }, 'images'],
    [{ static: { root: '.' } }, 'static'],
    [{ secret_refs: [{ env: 'X', secret: 'ticket-db', key: 'password', value: 'v' }] }, 'secret_refs.0'],
    [{ secret_refs: [{ env: 'PORT', secret: 'ticket-db', key: 'password' }] }, 'secret_refs.0'],
    [{ registry: { host: 'x', url: 'ftp://x' } }, 'registry'],
    [{ readiness_path: 'healthz' }, 'readiness_path'],
    [{ persistent_state: true }, 'persistent_state'],
  ]) {
    assert.throws(() => ok(body), (err) => err.subject?.field === field, JSON.stringify(body));
  }
  assert.throws(() => validateConfig({ ...kube(), registry: { host: 'x', url: 'http://x' } }), (err) => err.subject?.field === 'registry', 'a service-mode field in static mode');
  assert.equal(repositoryOf(IMAGE_REF, c.registry), 'ticket');
  assert.equal(repositoryOf(`registry.k8sb.test:5000/team/ticket:v1@${IMAGE_DIGEST}`, c.registry), 'team/ticket');
  assert.equal(repositoryOf(`docker.io/library/node@${IMAGE_DIGEST}`, c.registry), null);
});

test('M656: the registry read: the manifest by digest checked against its bytes, the config\'s labels read; an index followed to linux/amd64; a missing manifest and bytes that do not hash are refused', async (t) => {
  const sha = (b) => `sha256:${createHash('sha256').update(b).digest('hex')}`;
  const config = Buffer.from(JSON.stringify({ config: { Labels: { 'io.surety.artifact_digest': `sha256:${'a'.repeat(64)}`, 'io.surety.version': 'v2' } } }));
  const manifest = Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: 'application/vnd.oci.image.manifest.v1+json', config: { digest: sha(config) }, layers: [] }));
  const index = Buffer.from(JSON.stringify({ schemaVersion: 2, manifests: [{ digest: sha(manifest), platform: { os: 'linux', architecture: 'amd64' } }] }));
  const blobs = { [sha(manifest)]: manifest, [sha(index)]: index, [sha(config)]: config, [`sha256:${'e'.repeat(64)}`]: Buffer.from('not the bytes') };
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    const m = /^\/v2\/(.+)\/(manifests|blobs)\/(sha256:[0-9a-f]{64})$/.exec(req.url);
    const b = m && m[1] === 'ticket' ? blobs[m[3]] : undefined;
    if (!b) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200);
    res.end(b);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const one = await readImage(base, 'ticket', sha(manifest));
  assert.deepEqual(one.ok, { image_digest: sha(manifest), config_digest: sha(config), labels: { 'io.surety.artifact_digest': `sha256:${'a'.repeat(64)}`, 'io.surety.version': 'v2' } });
  const viaIndex = await readImage(base, 'ticket', sha(index));
  assert.equal(viaIndex.ok.image_digest, sha(index), 'the digest recorded is the reference\'s');
  assert.equal(viaIndex.ok.labels['io.surety.version'], 'v2');
  assert.equal((await readImage(base, 'ticket', `sha256:${'f'.repeat(64)}`)).failed.code, 'image_not_found');
  assert.equal((await readImage(base, 'ticket', `sha256:${'e'.repeat(64)}`)).failed.code, 'manifest_invalid');
  assert.equal((await readImage('http://127.0.0.1:1', 'ticket', sha(manifest), 2000)).failed.code, 'registry_unreachable');
  assert.ok(seen.every((x) => x.startsWith('GET ')), 'reads only');
});

test('M657, M658: a service-mode deploy applies exactly the Deployment (the image by digest, secretKeyRef only, non-root, read-only root, no token, readiness probe, maxUnavailable 0) and the Service; no ConfigMap; the workload\'s image, identity and schema read and recorded', async (t) => {
  const f = serviceFixture(t);
  const r = await f.k.deploy(f.scap(1), ac());
  assert.equal(r.result, 'issued', JSON.stringify(r.steps));
  const objs = f.state().objects;
  assert.deepEqual(objs.map((o) => `${o.kind}/${o.name}`).sort(), [`Deployment/${objectBase(ENV, 1)}`, `Service/${objectBase(ENV, 1)}`]);
  const dep = objs.find((o) => o.kind === 'Deployment');
  const pod = dep.spec.template.spec;
  const app = pod.containers[0];
  assert.equal(pod.containers.length, 1);
  assert.equal(pod.initContainers, undefined);
  assert.equal(app.image, IMAGE_REF);
  assert.equal(pod.automountServiceAccountToken, false);
  assert.equal(pod.securityContext.runAsNonRoot, true);
  assert.equal(app.securityContext.readOnlyRootFilesystem, true);
  assert.deepEqual(app.readinessProbe.httpGet, { path: '/__surety/identity', port: 'http' });
  assert.deepEqual(dep.spec.strategy, { type: 'RollingUpdate', rollingUpdate: { maxUnavailable: 0, maxSurge: 1 } });
  assert.deepEqual(app.env, [{ name: 'PORT', value: '8080' }, { name: 'DATABASE_HOST', value: 'ticket-db' }, { name: 'DATABASE_PASSWORD', valueFrom: { secretKeyRef: { name: 'ticket-db', key: 'password' } } }]);
  assert.equal(dep.annotations['surety.dev/image-digest'], IMAGE_DIGEST);
  const facts = f.engineCalls.find((x) => x.name === 'deploy.workload_facts');
  assert.ok(facts, 'the workload facts recorded');
  assert.equal(facts.args.facts.image_digest, IMAGE_DIGEST);
  assert.equal(facts.args.facts.artifact_digest, f.digest);
  assert.equal(facts.args.facts.version, 'v1');
  assert.deepEqual(facts.args.facts.schema, { version: 1, applied: ['0001_tickets'] });
  // M658 (a), (b): no value anywhere, no write of a Secret, PVC or StatefulSet.
  const calls = f.calls();
  assert.ok(!JSON.stringify(calls).includes(SECRET_PASSWORD_VALUE));
  const verbOf = (c) => c.argv.filter((a) => !a.startsWith('--'))[0];
  assert.ok(!calls.some((c) => ['create', 'apply', 'patch', 'delete'].includes(verbOf(c)) && /secret|persistentvolumeclaim|statefulset/i.test(`${c.argv.join(' ')} ${(c.stdin ?? '').replace(/secretKeyRef/g, '')}`)), 'no write names a data object');
  everyCallNamed(calls);
});

test('M657 (b), (c): verification reads every running pod\'s image ID against the recorded digest and /__surety/identity against the candidate\'s and the record\'s: match; image_digest_mismatch; identity_differs', async (t) => {
  for (const [scenario, expected] of [
    [{}, { match: 'match', code: undefined }],
    [{ image_id: `sha256:${'9'.repeat(64)}` }, { match: 'differs', code: 'image_digest_mismatch', field: 'image' }],
    [{ identity: `sha256:${'8'.repeat(64)}` }, { match: 'differs', code: 'identity_differs', field: 'tree' }],
    [{ app_version: 'v9' }, { match: 'differs', code: 'identity_differs', field: 'version' }],
  ]) {
    const f = serviceFixture(t, scenario);
    assert.equal((await f.k.deploy(f.scap(1), ac())).result, 'issued');
    const reads = await f.k.verify({ environment: ENV, project: 'proj_x' }, [{ target: 'app', unit: objectsOf(ENV, 1, 'service')[0], generation: 1, digest: f.digest, instance: null }], ac());
    assert.equal(reads[0].match, expected.match, `${JSON.stringify(scenario)}: ${JSON.stringify(reads[0])}`);
    if (expected.code) {
      assert.equal(reads[0].detail.code, expected.code);
      assert.equal(reads[0].detail.field, expected.field);
      assert.ok(reads[0].detail.expected && reads[0].detail.read, 'both named');
    }
  }
});

test('M658 (b): the adapter refuses itself any write of a Secret, PersistentVolumeClaim or StatefulSet; the connection check reads those verbs (data_verbs), never asks for them', async (t) => {
  const f = serviceFixture(t);
  const before = f.calls().length;
  for (const args of [['delete', 'secret', 'ticket-db'], ['create', 'secret', 'generic', 'x'], ['patch', 'statefulsets.apps/ticket-db'], ['delete', 'pvc', 'data-ticket-db-0']]) {
    const r = await f.k.kubectl(f.loc, args);
    assert.equal(r.ok, false);
    assert.match(r.detail, /never issued by the engine/);
  }
  const viaInput = await f.k.kubectl(f.loc, ['apply', '--server-side', '--field-manager=surety', '-f', '-'], { input: 'apiVersion: v1\nkind: Secret\nmetadata:\n  name: x\n' });
  assert.equal(viaInput.ok, false);
  assert.equal(f.calls().length, before, 'none reached kubectl');
  const chk = await f.k.connectionCheck({ location: f.content.location, kubectl: f.content.kubectl });
  assert.deepEqual(chk.data_verbs.map((x) => `${x.verb} ${x.resource}`), ['create secrets', 'create persistentvolumeclaims', 'create statefulsets.apps', 'patch secrets', 'patch persistentvolumeclaims', 'patch statefulsets.apps', 'delete secrets', 'delete persistentvolumeclaims', 'delete statefulsets.apps']);
  assert.ok(chk.permissions.every((p) => !/secret|persistentvolumeclaim|statefulset/.test(p.resource)), 'none among the everyday verbs');
});

test('M659 (a), M660 (a): g2 replaces g1 make-before-break; g3 failing its rollout leaves g2\'s objects serving, nothing deleted, and the reconcile read says partial with the class and the prior intact', async (t) => {
  const f = serviceFixture(t);
  assert.equal((await f.k.deploy(f.scap(1), ac())).result, 'issued');
  const prior1 = objectsOf(ENV, 1, 'service').map((unit) => ({ unit, instance: null }));
  assert.equal((await f.k.deploy(f.scap(2, { prior: prior1 }), ac())).result, 'issued');
  // Service mode keeps g1 until g2 is verified (the Release Operator's settle removes it, M657 (c)).
  assert.deepEqual(f.state().objects.map((o) => o.name).sort(), [objectBase(ENV, 1), objectBase(ENV, 1), objectBase(ENV, 2), objectBase(ENV, 2)]);
  // The settle after g2's `verified`: g1 removed by UID.
  assert.equal(await f.k.removeOwned(ENV, objectsOf(ENV, 1, 'service')), true);
  assert.deepEqual(f.state().objects.map((o) => o.name).sort(), [objectBase(ENV, 2), objectBase(ENV, 2)]);
  f.setScenario({ rollout_by_generation: { 3: 'deadline' } });
  const deletesBefore = f.calls().filter((c) => c.argv.includes('delete')).length;
  const prior2 = objectsOf(ENV, 2, 'service').map((unit) => ({ unit, instance: null }));
  const r = await f.k.deploy(f.scap(3, { prior: prior2 }), ac());
  assert.equal(r.result, 'issued', JSON.stringify(r.steps));
  assert.equal(f.calls().filter((c) => c.argv.includes('delete')).length, deletesBefore, 'nothing deleted');
  assert.ok(f.state().objects.some((o) => o.kind === 'Deployment' && o.name === objectBase(ENV, 2)), 'g2 still there');
  assert.equal(f.engineCalls.filter((x) => x.name === 'deploy.workload_facts').length, 2, 'facts for g1 and g2 only');
  const rec = await f.k.reconcile({ operation: 'op_x', kind: 'deploy', environment: ENV, prefix: '', digest: f.digest, targets: ['app'] }, { attempt: 'a', generation: 3, create_units: objectsOf(ENV, 3, 'service'), prior: prior2, cleanup: [], stop_units: [], recorded_units: objectsOf(ENV, 3, 'service'), expect: [] }, ac());
  const j = judgeKubernetesReconcile({ ok: rec }, { kind: 'deploy', digest: f.digest, create_units: objectsOf(ENV, 3, 'service'), prior: prior2, stop_units: [], recorded: objectsOf(ENV, 3, 'service') });
  assert.equal(j.outcome, 'partial');
  assert.equal(j.read.failure.code, 'rollout_timeout');
  assert.equal(j.read.prior_intact, true);
});

test('M659 (c): two reconcile reads after a deploy issue no apply: one effective rollout', async (t) => {
  const f = serviceFixture(t);
  assert.equal((await f.k.deploy(f.scap(1), ac())).result, 'issued');
  const applies = () => f.calls().filter((c) => c.argv.includes('apply')).length;
  assert.equal(applies(), 1);
  const x = { attempt: 'a', generation: 1, create_units: objectsOf(ENV, 1, 'service'), prior: [], cleanup: [], stop_units: [], recorded_units: objectsOf(ENV, 1, 'service'), expect: [] };
  for (let i = 0; i < 2; i++) {
    const rec = await f.k.reconcile({ operation: 'op_x', kind: 'deploy', environment: ENV, prefix: '', digest: f.digest, targets: ['app'] }, x, ac());
    assert.equal(judgeKubernetesReconcile({ ok: rec }, { kind: 'deploy', digest: f.digest, create_units: x.create_units, prior: [], stop_units: [], recorded: x.recorded_units }).outcome, 'applied');
  }
  assert.equal(applies(), 1, 'one apply in all');
  // And the same deploy capability again is refused (its names are in use), never applied twice.
  assert.equal((await f.k.deploy(f.scap(1), ac())).result, 'refused');
  assert.equal(applies(), 1);
});

test('M662: a service-mode teardown deletes exactly the Deployment and the Service, by UID; a fixture-owned StatefulSet, PVC, Secret and a foreign ConfigMap are never named', async (t) => {
  const f = serviceFixture(t);
  assert.equal((await f.k.deploy(f.scap(1), ac())).result, 'issued');
  const st = f.state();
  for (const [kind, name] of [['StatefulSet', 'ticket-db'], ['PersistentVolumeClaim', 'data-ticket-db-0'], ['Secret', 'ticket-db'], ['ConfigMap', 'someone-elses']]) {
    st.objects.push({ namespace: 'surety-alpha', kind, name, uid: `00000000-0000-0000-0000-${String(st.objects.length).padStart(12, '0')}`, labels: {}, annotations: {}, spec: null });
  }
  f.setState(st);
  const before = f.calls().length;
  const r = await f.k.teardown({ kind: 'teardown', environment: ENV, operation: 'o', attempt: 'a', generation: 2, incarnation: 'i', lease_generation: 1, stop_units: objectsOf(ENV, 1, 'service') }, ac());
  assert.equal(r.result, 'issued', JSON.stringify(r.steps));
  const deletes = f.calls().slice(before).filter((c) => c.argv.includes('delete'));
  assert.equal(deletes.length, 2);
  assert.deepEqual(deletes.map((d) => d.argv.find((a) => a.startsWith('/api'))).sort(), [`/api/v1/namespaces/surety-alpha/services/${objectBase(ENV, 1)}`, `/apis/apps/v1/namespaces/surety-alpha/deployments/${objectBase(ENV, 1)}`]);
  for (const d of deletes) assert.match(JSON.parse(d.stdin).preconditions.uid, /^[0-9a-f-]{36}$/);
  assert.deepEqual(f.state().objects.map((o) => `${o.kind}/${o.name}`).sort(), ['ConfigMap/someone-elses', 'PersistentVolumeClaim/data-ticket-db-0', 'Secret/ticket-db', 'StatefulSet/ticket-db']);
});

// ---- an interrupted read is the engine's, never the cluster's (Verifier 1's M655 finding) ---------

const { runKubectl } = await import(join(dist, 'invoke', 'kubectl.js'));

test('a kubectl call its caller aborts (the engine stopping) is `aborted`, never a deadline; the adapter records no cluster failure for it', async (t) => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'k8s-abort-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const slow = join(dir, 'kubectl');
  writeFileSync(slow, `#!${process.execPath}\nsetTimeout(() => {}, 30000);\n`);
  chmodSync(slow, 0o755);
  const ctl = new AbortController();
  const pending = runKubectl(slow, ['get', 'pods'], { home: dir, timeoutMs: 20_000, outputBytes: 65536, signal: ctl.signal });
  setTimeout(() => ctl.abort(), 200);
  const r = await pending;
  assert.equal(r.ok, false);
  assert.notEqual(r.failure, 'deadline', JSON.stringify(r));
  assert.ok(['aborted', 'unavailable'].includes(r.failure), JSON.stringify(r));
  const before = await runKubectl(slow, ['get', 'pods'], { home: dir, timeoutMs: 20_000, outputBytes: 65536, signal: AbortSignal.abort() });
  assert.equal(before.failure, 'aborted');
  // A real deadline is still one (the cluster did not answer in time).
  const late = await runKubectl(slow, ['get', 'pods'], { home: dir, timeoutMs: 100, outputBytes: 65536 });
  assert.equal(late.failure, 'deadline');
  // Through the adapter: an observer read aborted at the stop records nothing.
  const f = fixture(t);
  assert.equal((await f.k.deploy(f.cap(1), ac())).result, 'issued');
  const call = await f.k.kubectl(f.loc, ['get', 'pods'], { signal: AbortSignal.abort() });
  assert.deepEqual([call.ok, call.failure, call.code], [false, 'aborted', null]);
  const recorded = f.engineCalls.length;
  await assert.rejects(f.k.status({ environment: ENV, project: 'proj_x' }, [{ target: 'app', unit: objectsOf(ENV, 1)[0], generation: 1, digest: f.digest, instance: null }], AbortSignal.abort()));
  const failures = f.engineCalls.slice(recorded).filter((x) => x.name === 'deploy.cluster_read' && x.args.failure !== null);
  assert.deepEqual(failures, [], 'no cluster failure recorded for an interrupted read');
});
