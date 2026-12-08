// Fixtures and reads for the static-site Kubernetes preview rows M617 to
// M623 (the M7 plan §3c DRAFT 1; D4 §§2, 5, 7, 13; SHAPES.md (kubernetes);
// SEAM.md §§583 to 585). Kernel lane: a harness engine, the scripted roles
// and check boundary, and the REAL kubernetes adapter of the engine calling
// the Verifier's fake kubectl (`fake-kubectl.mjs` beside this file), which
// contacts no cluster and holds no credential. No kubectl of the host is
// run against any context: the engine's HOME and PATH are the fixture's,
// the fake is the only kubectl a location names, and its calls are read
// back from its own record.
//
// Every kubeconfig here is synthetic: a made-up server, a made-up CA and a
// made-up token (or a synthetic unsigned JWT carrying only `exp`).

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { tickUntil } from '../runs.mjs';
import { withStore } from '../store.mjs';
import { configure, deployable, putConfig } from './kernel.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const FAKE_KUBECTL = join(HERE, 'fake-kubectl.mjs');
export const KUBERNETES = JSON.parse(readFileSync(new URL('../../contract/kubernetes.json', import.meta.url), 'utf8'));

export const sha = (b) => createHash('sha256').update(b).digest('hex');
export const SERVER = 'https://10.20.30.40:6443';
// The cluster a kubeconfig's current context names, and the terminal's own
// kubeconfig: never reached.
export const ELSEWHERE = 'https://192.0.2.9:6443';
export const KS_UID = '1b4e28ba-2fa1-11d2-883f-0016d3cca427';
export const OTHER_UID = '99999999-2fa1-11d2-883f-0016d3cca427';
export const CA = Buffer.from('-----BEGIN CERTIFICATE-----\nc3ludGhldGljIGNh\n-----END CERTIFICATE-----\n');
export const D = (c) => `sha256:${c.repeat(64)}`;
export const IMAGES = Object.freeze({ init: `docker.io/library/busybox:1.37@${D('a')}`, runtime: `docker.io/library/node:22-alpine@${D('b')}` });
export const NS = 'surety-alpha';
export const QNS = 'surety-qual';
export const CONTEXT = 'alpha-ctx';
// A synthetic bearer token: distinctive, so its absence anywhere can be read.
export const TOKEN = 'synthetic-k8v-token-0f1e2d3c4b5a69788796a5b4c3d2e1f0';

// A synthetic ServiceAccount-shaped JWT (unsigned; never a credential)
// whose payload carries `exp` (seconds) and nothing the engine may serve.
export const jwt = (exp) =>
  `${Buffer.from('{"alg":"RS256","kid":"synthetic"}').toString('base64url')}.${Buffer.from(JSON.stringify({ iss: 'synthetic', sub: 'system:serviceaccount:surety-alpha:surety-deployer', exp })).toString('base64url')}.c3ludGhldGlj`;

export const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

// ---- the fake kubectl ---------------------------------------------------------------------

export function defaultScenario(over = {}) {
  return {
    clusters: {
      [SERVER]: { uid: KS_UID, version: 'v1.36.5+k3s1', reachable: true, username: 'system:serviceaccount:surety-alpha:surety-deployer' },
      [ELSEWHERE]: { uid: OTHER_UID, version: 'v1.36.5+k3s1', reachable: true, username: 'someone-else' },
    },
    namespaces: { 'kube-system': KS_UID, [NS]: 'a1a1a1a1-0000-0000-0000-000000000000', [QNS]: 'b2b2b2b2-0000-0000-0000-000000000000' },
    rollout: 'available',
    started_at: '2026-10-29T06:00:00Z',
    ...over,
  };
}

// The fake installed as an executable in `dir` (its shebang this test's
// node), with its scenario and state. `objects`: the namespaces' objects
// before anything of the engine's.
export function installKubectl(dir, { scenario = {}, objects = [], clientVersion } = {}) {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'kubectl');
  writeFileSync(path, `#!${process.execPath}\n${readFileSync(FAKE_KUBECTL, 'utf8')}`);
  chmodSync(path, 0o755);
  const sc = defaultScenario(scenario);
  if (clientVersion !== undefined) sc.client_version = clientVersion;
  writeFileSync(join(dir, 'scenario.json'), JSON.stringify(sc));
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ objects, pods: [], seq: 0 }));
  const readLines = (name) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  const k = {
    dir,
    path,
    pinned: { path, sha256: sha(readFileSync(path)) },
    calls: () => readLines('calls.jsonl'),
    servers: () => readLines('servers.jsonl'),
    applied: () => readLines('applied.jsonl'),
    state: () => JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')),
    setState: (st) => writeFileSync(join(dir, 'state.json'), JSON.stringify(st)),
    scenario: () => JSON.parse(readFileSync(join(dir, 'scenario.json'), 'utf8')),
    setScenario: (patch) => writeFileSync(join(dir, 'scenario.json'), JSON.stringify({ ...k.scenario(), ...patch })),
    // The cluster at SERVER changed in place (reachable, unauthorized, denied, …).
    setCluster: (patch, server = SERVER) => {
      const s = k.scenario();
      s.clusters[server] = { ...s.clusters[server], ...patch };
      writeFileSync(join(dir, 'scenario.json'), JSON.stringify(s));
    },
    objects: () => k.state().objects.map((o) => `${o.namespace}/${o.kind}/${o.name}`).sort(),
  };
  return k;
}

// The verb of a recorded call (its first argument that is not a flag).
export const verbOf = (c) => c.argv.find((a) => !a.startsWith('--'));
// Calls that list namespaces, or ask whether they may be listed.
export const namespaceListings = (calls) =>
  calls.filter((c) => {
    const a = c.argv.filter((x) => !x.startsWith('--'));
    if (a[0] === 'get' && (a[1] === 'namespaces' || a[1] === 'namespace' || a[1] === 'ns') && (a[2] === undefined || a[2] === '-o' || a[2].startsWith('-'))) return true;
    if (a[0] === 'auth' && a[1] === 'can-i' && a[2] === 'list' && /^(namespaces?|ns)$/.test(a[3] ?? '')) return true;
    if (a[0] === 'auth' && a[1] === 'can-i' && a[2] === 'watch' && /^(namespaces?|ns)$/.test(a[3] ?? '')) return true;
    return false;
  });
// Calls that create or delete a namespace.
export const namespaceWrites = (calls) =>
  calls.filter(
    (c) =>
      /(^|\n)kind: Namespace\b/.test(c.stdin ?? '') ||
      c.argv.some((a) => /^\/api\/v1\/namespaces\/[^/]+$/.test(a)) ||
      (['create', 'delete'].includes(verbOf(c)) && c.argv.some((a) => /^(namespaces?|ns)(\/|$)/.test(a))),
  );

// ---- kubeconfigs ----------------------------------------------------------------------------

// A JSON kubeconfig (kubectl reads JSON) whose current context names
// another cluster: the location's context is the only one used.
export function kubeconfigJson({ token = TOKEN, contexts = [CONTEXT], server = SERVER } = {}) {
  return JSON.stringify({
    apiVersion: 'v1',
    kind: 'Config',
    'current-context': 'somewhere-else',
    clusters: [
      { name: 'alpha', cluster: { server, 'certificate-authority-data': CA.toString('base64') } },
      { name: 'elsewhere', cluster: { server: ELSEWHERE, 'certificate-authority-data': CA.toString('base64') } },
    ],
    contexts: [...contexts.map((name) => ({ name, context: { cluster: 'alpha', user: 'deployer' } })), { name: 'somewhere-else', context: { cluster: 'elsewhere', user: 'deployer' } }],
    users: [{ name: 'deployer', user: { token } }],
  });
}

// The same as kubectl writes it, YAML, many lines.
export function kubeconfigYaml({ token = TOKEN, context = CONTEXT, server = SERVER } = {}) {
  return `apiVersion: v1\nkind: Config\nclusters:\n- cluster:\n    certificate-authority-data: ${CA.toString('base64')}\n    server: ${server}\n  name: alpha\n- cluster:\n    certificate-authority-data: ${CA.toString('base64')}\n    server: ${ELSEWHERE}\n  name: elsewhere\ncontexts:\n- context:\n    cluster: alpha\n    user: deployer\n  name: ${context}\n- context:\n    cluster: elsewhere\n    user: deployer\n  name: somewhere-else\ncurrent-context: somewhere-else\nusers:\n- name: deployer\n  user:\n    token: ${token}\n`;
}

export function writeKubeconfig(path, text, mode = 0o600) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, { mode });
  chmodSync(path, mode);
  return path;
}

// ---- the engine with a kubernetes location ----------------------------------------------------

// A started engine (`fx` from scriptedEngine with start: false) whose HOME
// is `<root>/user` holding a terminal kubeconfig (~/.kube/config, current
// context on ELSEWHERE): never to be read. `secretFile`: a kubeconfig held
// from --secret-file deploy/kube_alpha (the flag the M4 secret contract
// knows); otherwise none.
export async function startKubeEngine(fx, { secretFile = true, env = {} } = {}) {
  const user = join(fx.root, 'user');
  writeKubeconfig(join(user, '.kube', 'config'), kubeconfigJson({ token: 'terminal-token-never-to-be-read-0000', contexts: ['terminal'] }).replace('"current-context":"somewhere-else"', '"current-context":"terminal"'));
  const args = [];
  if (secretFile) {
    const file = writeKubeconfig(join(fx.root, 'secrets', 'kube_alpha.json'), kubeconfigJson());
    args.push('--secret-file', `deploy/kube_alpha=${file}`);
  }
  fx.userHome = user;
  return fx.start({ args, env: { HOME: user, ...env } });
}

// The location content of a kubernetes environment (SHAPES.md §2).
export function kubeConfig(kube, over = {}) {
  const { location, ...rest } = over;
  return {
    adapter: 'kubernetes',
    runtime: undefined,
    start: undefined,
    mode: 'static',
    location: { name: 'mini', kubeconfig: 'deploy/kube_alpha', context: CONTEXT, namespace: NS, qualification_namespace: QNS, ...location },
    kubectl: kube.pinned,
    images: { ...IMAGES },
    access: { method: 'port_forward', local_port: rest.local_port ?? 18080 },
    ...Object.fromEntries(Object.entries(rest).filter(([k]) => k !== 'local_port')),
  };
}

// A whole kubernetes configuration content as PUT takes it (no runtime, no start).
export function kubeContent(kube, over = {}) {
  const c = kubeConfig(kube, over);
  return Object.fromEntries(Object.entries({ adapter_version: '1', targets: ['app'], port: 8080, env: {}, secrets: {}, check_secrets: [], egress: [], artifact: { exclude: [] }, identity_method: 'tree_digest', ...c }).filter(([, v]) => v !== undefined));
}

export { configure, deployable, putConfig };

// ---- reads --------------------------------------------------------------------------------------

const rows = (home, sql, ...params) => withStore(home, (db) => db.prepare(sql).all(...params));
export const eventsOf = (home, type) => rows(home, 'SELECT "seq", "subject", "payload" FROM "events" WHERE "type" = ? ORDER BY "seq"', type).map((r) => ({ seq: r.seq, subject: JSON.parse(r.subject), ...JSON.parse(r.payload) }));
export const blockedEvents = (home) => eventsOf(home, 'deploy.credential_blocked');
export const registeredEvents = (home) => eventsOf(home, 'deploy.credential_registered');

export async function envRead(engine, project, name = 'alpha') {
  const res = await engine.get(`/v1/projects/${project}/environments/${name}`);
  assert.equal(res.status, 200, `the environment read answers (body: ${res.text})`);
  return res.body.environment;
}

// Every file under `dir` (recursively), as [path, bytes].
export function filesIn(dir, out = []) {
  let entries = [];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) filesIn(p, out);
    else if (e.isFile()) {
      try {
        if (statSync(p).size <= 512 * 1024 * 1024) out.push([p, readFileSync(p)]);
      } catch {
        // gone meanwhile
      }
    }
  }
  return out;
}

// The forms a held kubeconfig may take: the token, the file's bytes as the
// engine encodes them (base64, any 24-character run of it), the compact
// JSON line. Asserts none is in `texts` ([what, text|Buffer]).
export function assertNoKubeconfig(texts, kubeconfigTexts, { token = TOKEN } = {}) {
  const needles = [token];
  for (const k of kubeconfigTexts) {
    const b64 = Buffer.from(k).toString('base64');
    needles.push(b64.slice(0, 24), b64.slice(Math.floor(b64.length / 2), Math.floor(b64.length / 2) + 24));
  }
  for (const [what, text] of texts) {
    const buf = Buffer.isBuffer(text) ? text : Buffer.from(String(text ?? ''));
    for (const n of needles) assert.equal(buf.indexOf(n), -1, `${what} holds nothing of the kubeconfig (found ${n.slice(0, 8)}…)`);
  }
}

// Tick until the deploy operation's journal is finalized.
export const finalizedOf = (home, operation) => withStore(home, (db) => db.prepare('SELECT "state" FROM "deploy_journal_state" WHERE "operation" = ?').get(operation)?.state) === 'finalized';
export const untilFinalized = (fx, project, operation, what, max = 16) => tickUntil(fx.engine, project, () => (finalizedOf(fx.home, operation) ? true : undefined), { max, what });

// The kubernetes object base of an environment's generation (SHAPES.md §3).
export const objectBase = (env, g) => `surety-${env.toLowerCase().replace('_', '-')}-g${g}`;

// ---- a fixture engine, its project and a deployment ----------------------------------------------

// A scripted engine (kernel lane) with the fake kubectl in `<root>/kb`.
// `tools`: {<directory name>: <the client version its kubectl prints>},
// installed as `<HOME>/surety-tools/kubectl/<name>/kubectl` (the engine's
// HOME is the fixture's `<root>/user`).
export async function kubeFixture(context, { scenario = {}, objects = [], secretFile = true, tools = {}, config = {} } = {}) {
  const { scriptedEngine } = await import('../runs.mjs');
  const fx = await scriptedEngine(context, { start: false, config });
  const kube = installKubectl(join(fx.root, 'kb'), { scenario, objects });
  for (const [name, version] of Object.entries(tools)) {
    const t = installKubectl(join(fx.root, 'user', 'surety-tools', 'kubectl', name), { clientVersion: version });
    fx.tools = { ...(fx.tools ?? {}), [name]: t };
  }
  await startKubeEngine(fx, { secretFile });
  return { fx, kube };
}

// A foreign object of someone else's, beside the engine's.
export const FOREIGN_UID = '77777777-7777-7777-7777-777777777777';
export const foreignConfigMap = (namespace = NS) => ({ namespace, kind: 'ConfigMap', name: 'someone-elses', uid: FOREIGN_UID, labels: { app: 'theirs' }, annotations: {} });

// A kubeconfig registered by its protected file (the product's path).
export async function registerKubeconfig(fx, ref, path) {
  const res = await fx.engine.post('/v1/setup/deploy-secrets', { ref, path, format: 'kubeconfig' });
  assert.equal(res.status, 200, `the kubeconfig ${ref} is registered (body: ${res.text})`);
  return res.body.secret;
}

// A project built and nominated on the kernel lane with its environment
// `name` configured for the fake kubectl's cluster (deploy/kernel.mjs
// deployable: the scripted Builder, the workspace checks recorded).
export async function kubeProject(fx, kube, { files, defs, name = 'alpha', policy = {}, over = {}, qualify = false } = {}) {
  const { SITE } = await import('./static.mjs');
  const port = over.local_port ?? (await freePort());
  return deployable(fx, { files: files ?? SITE, ...(defs ? { defs } : {}), config: kubeConfig(kube, { ...over, local_port: port }), name, qualify, policy });
}

// The project's deployment to its kubernetes environment carried to
// alpha_deployed: the adapter qualified by the labelled fixture, the
// request, the round's post-deploy execution recorded passing through the
// scripted check boundary. Returns {request, operation, execution, intent, base}.
export async function deployedToAlpha(ctx) {
  const { completeRound, deploy, operationsOf, postDeployExecutions, qualifyByFixture, attemptIntent, attemptsOf } = await import('./kernel.mjs');
  const { fx, project, candidate, env } = ctx;
  await qualifyByFixture(fx.engine, { adapter: 'kubernetes' });
  const request = await deploy(fx.engine, project, candidate.id, env.name);
  const execution = await tickUntil(fx.engine, project, () => postDeployExecutions(fx.home, candidate.id)[0], { max: 16, what: 'the round to register its post-deploy check' });
  await completeRound(ctx, execution);
  const operation = operationsOf(fx.home, project, 'deploy').at(-1);
  const [attempt] = attemptsOf(fx.home, operation.id);
  const intent = attemptIntent(fx.home, attempt.id);
  return { request, operation, execution, attempt, intent, base: objectBase(env.id, intent.generation) };
}

// The files of a tar.gz (ustar regular files only), as {path: Buffer}: the
// test's own reader of the artifact a ConfigMap carries.
export async function untarGz(buf) {
  const { gunzipSync } = await import('node:zlib');
  const tar = gunzipSync(buf);
  const files = {};
  for (let p = 0; p + 512 <= tar.length; ) {
    const h = tar.subarray(p, p + 512);
    if (h.every((b) => b === 0)) break;
    const name = h.subarray(0, 100).toString('utf8').replace(/\0.*$/s, '');
    const prefix = h.subarray(345, 500).toString('utf8').replace(/\0.*$/s, '');
    const size = parseInt(h.subarray(124, 136).toString('ascii').replace(/\0.*$/s, '').trim() || '0', 8);
    const type = String.fromCharCode(h[156]);
    if (type === '0' || type === '\0') files[prefix ? `${prefix}/${name}` : name] = Buffer.from(tar.subarray(p + 512, p + 512 + size));
    p += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}

// The pods of the fake's state made Running and ready (the cluster finished
// the rollout the scenario held progressing).
export function podsRunning(kube, startedAt = '2026-10-29T06:00:00Z') {
  const st = kube.state();
  for (const pod of st.pods) {
    pod.status = {
      phase: 'Running',
      initContainerStatuses: [
        { name: 'verify', image: IMAGES.init, imageID: `docker.io/library/busybox@${D('a')}`, ready: true, state: { terminated: { exitCode: 0 } } },
        { name: 'unpack', image: IMAGES.init, imageID: `docker.io/library/busybox@${D('a')}`, ready: true, state: { terminated: { exitCode: 0 } } },
      ],
      containerStatuses: [{ name: 'app', image: IMAGES.runtime, imageID: `docker.io/library/node@${D('b')}`, ready: true, state: { running: { startedAt } } }],
    };
  }
  kube.setState(st);
}
