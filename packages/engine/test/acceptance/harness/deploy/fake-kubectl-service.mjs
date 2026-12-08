// The second §3n Verifier's fake kubectl for the service-mode rows M656 to
// M662 (the M7 plan §3n): a copy of the Builder's developer fixture
// test/unit/fixtures/kubernetes/fake-kubectl.mjs at build/k8s-stateful-app
// 3785bc71 (itself the §3c fake with the service-mode additions), held in
// the acceptance harness so the instrument these rows rely on is the
// Verifier's. It is a test instrument, never kubectl: it contacts no
// cluster and holds no credential. Verifier additions, records and
// scripted answers only (the Builder's behaviour is otherwise the copy's):
//   ready.jsonl   one line per call, written before the call is handled and
//                 again after a call that changed the objects: {n, verb,
//                 phase: 'before'|'after', ready: {<generation>: <ready
//                 pods>}, deployments: [<name>]} (make before break, M659)
//   app.jsonl     one line per request a service-mode app answered through
//                 a port-forward: {generation, method, url, body}
//   scenario.responses / responses_by_generation: {"<METHOD> <path>":
//                 <JSON body>} answered by the service-mode app before the
//                 schema default (the scripted ticket service, M658 (c))
// The fixture's own objects (a Secret, a PVC, a StatefulSet, a foreign
// ConfigMap) are placed in state.json by the test; this fake never creates,
// changes or deletes them, and serves them only to a `get` naming their kind.
//
// A FAKE `kubectl` for the kubernetes adapter's developer tests. It is a
// test instrument, never kubectl: it contacts no cluster and holds no
// credential. A test installs it as an executable (its first line a
// shebang naming the test's own node) in a directory of its own, beside
//   scenario.json  what the "cluster" is and does (read at every call):
//     clusters: { <server>: { uid, version, reachable, username,
//                 denied: ["verb resource", ...], unauthorized } }
//                 (unauthorized: every call reaching the server answers 401)
//     client_version: what `kubectl version` says of the client (default
//                  v1.36.6, the pinned kubectl's minor)
//     namespaces: { <name>: <uid> }    (per cluster server: the same map)
//     rollout: "available" | "progressing" | "image_pull" | "deadline"
//     rollout_by_generation: { "<g>": <rollout> }  (that generation's
//                  Deployment and pods instead of `rollout`)
//     image_id: null | "<sha256:…>" (a service-mode pod's app imageID digest
//               instead of its image reference's own)
//     app_version: the `version` a service-mode app's identity answers
//                  (default "v1"); version_by_generation: { "<g>": "…" }
//     schema: what a service-mode app answers at any other path (default
//             {version: 1, applied: ["0001_tickets"]})
//     apply_fails: null | "after_configmap" (the ConfigMap made, then the
//                  connection lost) | "unreachable"
//     port_forward_fails: false | true
//     identity: null | "<sha256:…>" (what GET /__surety/identity answers
//               instead of the Deployment's artifact annotation)
//     started_at: the app container's startedAt (ISO)
//     logs: the text `kubectl logs` prints
//   state.json     the objects of the namespaces (written by the fake)
//   calls.jsonl    one line per call: its argv (the kubeconfig's path
//                  replaced by <kubeconfig>), the kubeconfig file's mode, the
//                  context and namespace, its standard input
//
// It REFUSES (exit 2) any call without `--kubeconfig=` and `--context=`
// (but `config get-contexts -o name`, which reads the file's context names
// only and needs no context), so a test proves the adapter never relies on
// a current context; the kubeconfig is read as JSON (kubectl reads JSON
// kubeconfigs) or as YAML of kubectl's own shape, and its `current-context`
// is never used.

import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

const DIR = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const scenario = JSON.parse(readFileSync(join(DIR, 'scenario.json'), 'utf8'));
const stateFile = join(DIR, 'state.json');
const state = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : { objects: [], pods: [], seq: 0 };
let saved = false;
const save = () => {
  writeFileSync(stateFile, JSON.stringify(state, null, 1));
  saved = true;
};
process.on('exit', () => {
  if (saved) timeline('after');
});

const flag = (name) => {
  const a = argv.find((x) => x.startsWith(`--${name}=`));
  return a === undefined ? null : a.slice(name.length + 3);
};
const kubeconfig = flag('kubeconfig');
const context = flag('context');
const namespace = flag('namespace');
const serverFlag = flag('server');
const rest = argv.filter((x) => !/^--(kubeconfig|context|namespace|request-timeout|server)=/.test(x));

let stdin = '';
const readStdin = () => {
  try {
    stdin = readFileSync(0, 'utf8');
  } catch {
    stdin = '';
  }
};
if (rest.includes('-f') && rest[rest.indexOf('-f') + 1] === '-') readStdin();

let mode = null;
try {
  mode = kubeconfig ? (statSync(kubeconfig).mode & 0o777).toString(8) : null;
} catch {
  mode = 'unreadable';
}
appendFileSync(join(DIR, 'calls.jsonl'), `${JSON.stringify({ argv: argv.map((a) => (a.startsWith('--kubeconfig=') ? '--kubeconfig=<kubeconfig>' : a)), kubeconfig_mode: mode, context, namespace, stdin: stdin.length > 4096 ? `${stdin.slice(0, 4096)}…(${stdin.length})` : stdin })}\n`);


// ---- the Verifier's ready timeline (M659: make before break) ----
const readyNow = () => {
  const ready = {};
  for (const p of state.pods ?? []) {
    if (p.deletionTimestamp) continue;
    const g = p.labels?.['surety.dev/generation'] ?? '?';
    const cs = p.status?.containerStatuses ?? [];
    if (cs.length > 0 && cs.every((c) => c.ready === true)) ready[g] = (ready[g] ?? 0) + 1;
  }
  return ready;
};
const timeline = (phase) => {
  const n = existsSync(join(DIR, 'calls.jsonl')) ? readFileSync(join(DIR, 'calls.jsonl'), 'utf8').split('\n').filter(Boolean).length : 0;
  appendFileSync(join(DIR, 'ready.jsonl'), `${JSON.stringify({ n, verb: argv.find((a) => !a.startsWith('--')) ?? null, phase, ready: readyNow(), deployments: (state.objects ?? []).filter((o) => o.kind === 'Deployment').map((o) => o.name).sort() })}\n`);
};
timeline('before');
const out = (s) => process.stdout.write(s);
const fail = (msg, code = 1) => {
  process.stderr.write(`${msg}\n`);
  process.exit(code);
};

const CLIENT = scenario.client_version ?? 'v1.36.6';
if (rest[0] === 'version' && rest.includes('--client')) {
  out(`${JSON.stringify({ clientVersion: { gitVersion: CLIENT } })}\n`);
  process.exit(0);
}
const loadKubeconfig = () => {
  const text = readFileSync(kubeconfig, 'utf8');
  try {
    return JSON.parse(text);
  } catch {
    try {
      return parseYaml(text)[0];
    } catch {
      return fail(`error: error loading config file "${kubeconfig}": neither JSON nor YAML`);
    }
  }
};
if (rest[0] === 'config' && rest[1] === 'get-contexts') {
  if (!kubeconfig) fail('fake kubectl refuses: get-contexts names --kubeconfig=', 2);
  out((loadKubeconfig().contexts ?? []).map((c) => `${c.name}\n`).join(''));
  process.exit(0);
}
if (!kubeconfig || !context) fail('fake kubectl refuses: every call must name --kubeconfig= and --context= (the current context is never used)', 2);
const kc = loadKubeconfig();
const ctx = (kc.contexts ?? []).find((c) => c.name === context);
if (!ctx) fail(`error: context "${context}" does not exist`);
const clusterEntry = (kc.clusters ?? []).find((c) => c.name === ctx.context.cluster);
if (!clusterEntry) fail(`error: cluster "${ctx.context.cluster}" does not exist`);
// `--server=` overrides the context's server, as kubectl's does (the
// qualification's `unreachable` instrument points its calls at one that does not answer).
const server = serverFlag ?? clusterEntry.cluster.server;
const cluster = scenario.clusters?.[server] ?? null;

// ---- config view (no cluster reached) ----
if (rest[0] === 'config' && rest[1] === 'view') {
  const o = rest[rest.indexOf('-o') + 1] ?? '';
  if (!o.startsWith('jsonpath=')) fail('fake kubectl: config view only with the binding template', 2);
  out(`${server}\n${clusterEntry.cluster['certificate-authority-data'] ?? ''}\n`);
  process.exit(0);
}
if (cluster === null || cluster.reachable === false) fail(`Unable to connect to the server: dial tcp ${server.replace(/^https:\/\//, '')}: i/o timeout`);
// A credential the server does not accept (an expired or revoked token): 401 on every call.
if (cluster.unauthorized === true) fail('error: You must be logged in to the server (Unauthorized)');
const denied = new Set(cluster.denied ?? []);
const forbidden = (verb, resource, name = '') => fail(`Error from server (Forbidden): ${resource}${name ? ` "${name}"` : ''} is forbidden: User "${cluster.username ?? 'fake'}" cannot ${verb} resource "${resource}"`);

const LKEYS = (labels) => labels ?? {};
const matches = (labels, sel) =>
  sel
    .split(',')
    .filter((x) => x !== '')
    .every((kv) => {
      const [k, v] = kv.split('=');
      return LKEYS(labels)[k] === v;
    });
const KIND = { configmaps: 'ConfigMap', 'deployments.apps': 'Deployment', deployments: 'Deployment', services: 'Service', pods: 'Pod' };
const uid = () => {
  state.seq = (state.seq ?? 0) + 1;
  const h = createHash('sha256').update(`${state.seq}:${Date.now()}:${Math.random()}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
};
const inNs = (o) => o.namespace === namespace;
const meta = (o) => `${o.kind}\t${o.name}\t${o.uid}\t${o.deletionTimestamp ?? ''}\t${o.labels && Object.keys(o.labels).length > 0 ? JSON.stringify(o.labels) : ''}\n`;

const ns = scenario.namespaces ?? {};

// ---- version, auth ----
if (rest[0] === 'version') {
  out(`${JSON.stringify({ clientVersion: { gitVersion: CLIENT }, serverVersion: { gitVersion: cluster.version ?? 'v1.36.5+k3s1' } })}\n`);
  process.exit(0);
}
if (rest[0] === 'auth' && rest[1] === 'whoami') {
  out(`${JSON.stringify({ kind: 'SelfSubjectReview', status: { userInfo: { username: cluster.username ?? 'fake-user', groups: ['system:authenticated'] } } })}\n`);
  process.exit(0);
}
if (rest[0] === 'auth' && rest[1] === 'can-i') {
  // A subresource is asked as kubectl asks it: `can-i create pods --subresource=portforward`
  // (a `pods/portforward` argument would be a pod NAMED portforward, and is refused here).
  if (rest[3]?.startsWith('pods/')) fail(`fake kubectl: can-i ${rest[3]} names a pod; a subresource needs --subresource`, 2);
  const sub = argv.find((x) => x.startsWith('--subresource='))?.slice(14);
  const key = `${rest[2]} ${rest[3]}${sub ? `/${sub}` : ''}`;
  if (denied.has(key)) {
    out('no\n');
    process.exit(1);
  }
  out('yes\n');
  process.exit(0);
}

// ---- namespaces ----
if (rest[0] === 'get' && (rest[1] === 'namespace' || rest[1] === 'namespaces') && rest[2] && !rest[2].startsWith('-')) {
  if (denied.has('get namespaces') || denied.has(`get namespaces/${rest[2]}`)) forbidden('get', 'namespaces', rest[2]);
  const id = ns[rest[2]];
  if (id === undefined) fail(`Error from server (NotFound): namespaces "${rest[2]}" not found`);
  const o = rest[rest.indexOf('-o') + 1] ?? '';
  out(o === 'jsonpath={.metadata.uid}' ? id : rest[2]);
  process.exit(0);
}
if (rest[0] === 'get' && rest[1] === 'namespaces') {
  if (denied.has('list namespaces')) forbidden('list', 'namespaces');
  out(Object.keys(ns).map((n) => `${n}\n`).join(''));
  process.exit(0);
}
if (namespace !== null && ns[namespace] === undefined && !(rest[0] === 'delete' && rest[1] === '--raw')) fail(`Error from server (NotFound): namespaces "${namespace}" not found`);

// ---- a tiny reader of the adapter's own YAML (maps, sequences, JSON-quoted or plain scalars) ----
function parseYaml(text) {
  const docs = text.split(/^---\n/m).filter((d) => d.trim() !== '');
  return docs.map((d) => {
    const lines = d.split('\n').filter((l) => l.trim() !== '');
    let i = 0;
    const indentOf = (l) => l.length - l.trimStart().length;
    const scalar = (s) => {
      s = s.trim();
      if (s.startsWith('"')) return JSON.parse(s);
      if (s === '{}') return {};
      if (s === '[]') return [];
      if (s === 'true') return true;
      if (s === 'false') return false;
      if (s === 'null') return null;
      if (/^-?[0-9]+$/.test(s)) return Number(s);
      return s;
    };
    const splitKey = (s) => {
      if (s.startsWith('"')) {
        let j = 1;
        while (j < s.length && !(s[j] === '"' && s[j - 1] !== '\\')) j++;
        return [JSON.parse(s.slice(0, j + 1)), s.slice(j + 2)];
      }
      const c = s.indexOf(':');
      return [s.slice(0, c), s.slice(c + 1)];
    };
    const block = (ind) => {
      if (lines[i].trimStart().startsWith('- ')) {
        const arr = [];
        while (i < lines.length && indentOf(lines[i]) === ind && lines[i].trimStart().startsWith('- ')) {
          const body = lines[i].trimStart().slice(2);
          if (/^("[^"]*"|[A-Za-z0-9_./-]+):( |$)/.test(body)) {
            lines[i] = `${' '.repeat(ind + 2)}${body}`;
            arr.push(block(ind + 2));
          } else {
            arr.push(scalar(body));
            i++;
          }
        }
        return arr;
      }
      const obj = {};
      while (i < lines.length && indentOf(lines[i]) === ind && !lines[i].trimStart().startsWith('- ')) {
        const [k, v] = splitKey(lines[i].trimStart());
        i++;
        if (v.trim() === '') {
          const next = lines[i];
          const ni = indentOf(next);
          obj[k] = block(next.trimStart().startsWith('- ') && ni === ind ? ind : ni);
        } else obj[k] = scalar(v);
      }
      return obj;
    };
    return block(0);
  });
}

// ---- the static site inside a ConfigMap's tar.gz (for port-forward) ----
function untar(gz) {
  const tar = gunzipSync(gz);
  const files = new Map();
  for (let p = 0; p + 512 <= tar.length; ) {
    const h = tar.subarray(p, p + 512);
    if (h.every((b) => b === 0)) break;
    const name = h.subarray(0, 100).toString('utf8').replace(/\0.*$/s, '');
    const prefix = h.subarray(345, 500).toString('utf8').replace(/\0.*$/s, '');
    const size = parseInt(h.subarray(124, 136).toString('ascii').replace(/\0.*$/s, '').trim() || '0', 8);
    const type = String.fromCharCode(h[156]);
    const full = prefix ? `${prefix}/${name}` : name;
    if (type === '0') files.set(full, tar.subarray(p + 512, p + 512 + size));
    p += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}

const now = () => new Date().toISOString();
const rolloutFor = (o) => (scenario.rollout_by_generation ?? {})[o.labels?.['surety.dev/generation']] ?? scenario.rollout ?? 'available';
function makePods(dep) {
  const tmpl = dep.spec.template;
  const r = rolloutFor(dep);
  const podName = `${dep.name}-${createHash('sha256').update(dep.uid).digest('hex').slice(0, 10)}-abcde`;
  // A service-mode Deployment: one container, the recorded image.
  if (!tmpl.spec.initContainers) {
    const app = tmpl.spec.containers.find((c) => c.name === 'app');
    const digest = /sha256:[0-9a-f]{64}/.exec(app.image)?.[0];
    const repo = app.image.slice(0, app.image.indexOf('@'));
    const status =
      r === 'image_pull'
        ? { phase: 'Pending', containerStatuses: [{ name: 'app', image: app.image, imageID: '', ready: false, state: { waiting: { reason: 'ImagePullBackOff', message: `Back-off pulling image "${app.image}"` } } }] }
        : r === 'available'
          ? { phase: 'Running', containerStatuses: [{ name: 'app', image: app.image, imageID: `${repo}@${scenario.image_id ?? digest}`, ready: true, state: { running: { startedAt: scenario.started_at ?? '2026-10-29T06:00:00Z' } } }] }
          : { phase: 'Running', containerStatuses: [{ name: 'app', image: app.image, imageID: `${repo}@${digest}`, ready: false, state: { running: { startedAt: scenario.started_at ?? '2026-10-29T06:00:00Z' } } }] };
    state.pods.push({ kind: 'Pod', namespace: dep.namespace, name: podName, uid: uid(), labels: tmpl.metadata.labels, creationTimestamp: now(), status, owner: dep.uid });
    return;
  }
  const images = [...(tmpl.spec.initContainers ?? []), ...tmpl.spec.containers].map((c) => ({ name: c.name, image: c.image, digest: /sha256:[0-9a-f]{64}/.exec(c.image)?.[0] }));
  const status =
    r === 'image_pull'
      ? {
          phase: 'Pending',
          initContainerStatuses: [{ name: 'verify', image: images[0].image, imageID: '', ready: false, state: { waiting: { reason: 'ImagePullBackOff', message: `Back-off pulling image "${images[0].image}"` } } }],
          containerStatuses: [{ name: 'app', image: images[2].image, imageID: '', ready: false, state: { waiting: { reason: 'PodInitializing' } } }],
        }
      : r === 'available'
        ? {
            phase: 'Running',
            initContainerStatuses: images.slice(0, 2).map((x) => ({ name: x.name, image: x.image, imageID: `docker.io/library/x@${x.digest}`, ready: true, state: { terminated: { exitCode: 0 } } })),
            containerStatuses: [{ name: 'app', image: images[2].image, imageID: `docker.io/library/node@${images[2].digest}`, ready: true, state: { running: { startedAt: scenario.started_at ?? '2026-10-29T06:00:00Z' } } }],
          }
        : { phase: 'Pending', containerStatuses: [{ name: 'app', image: images[2].image, imageID: '', ready: false, state: { waiting: { reason: 'ContainerCreating' } } }] };
  state.pods.push({ kind: 'Pod', namespace: dep.namespace, name: podName, uid: uid(), labels: tmpl.metadata.labels, creationTimestamp: now(), status, owner: dep.uid });
}
function depStatus(dep) {
  const r = rolloutFor(dep);
  const base = { observedGeneration: 1, replicas: 1, updatedReplicas: 1 };
  if (r === 'available') return { ...base, availableReplicas: 1, readyReplicas: 1, conditions: [{ type: 'Available', status: 'True', reason: 'MinimumReplicasAvailable' }, { type: 'Progressing', status: 'True', reason: 'NewReplicaSetAvailable' }] };
  if (r === 'deadline') return { ...base, unavailableReplicas: 1, conditions: [{ type: 'Available', status: 'False', reason: 'MinimumReplicasUnavailable' }, { type: 'Progressing', status: 'False', reason: 'ProgressDeadlineExceeded', message: `ReplicaSet "${dep.name}-x" has timed out progressing.` }] };
  return { ...base, unavailableReplicas: 1, conditions: [{ type: 'Available', status: 'False', reason: 'MinimumReplicasUnavailable' }, { type: 'Progressing', status: 'True', reason: 'ReplicaSetUpdated' }] };
}
const asJson = (o) => {
  if (o.kind === 'Deployment') return { apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: o.name, namespace: o.namespace, uid: o.uid, generation: 1, labels: o.labels, annotations: o.annotations, ...(o.deletionTimestamp ? { deletionTimestamp: o.deletionTimestamp } : {}) }, spec: o.spec, status: depStatus(o) };
  if (o.kind === 'Pod') return { apiVersion: 'v1', kind: 'Pod', metadata: { name: o.name, namespace: o.namespace, uid: o.uid, labels: o.labels, creationTimestamp: o.creationTimestamp }, status: o.status };
  return { apiVersion: 'v1', kind: o.kind, metadata: { name: o.name, namespace: o.namespace, uid: o.uid, labels: o.labels, annotations: o.annotations } };
};

// ---- apply ----
if (rest[0] === 'apply') {
  if (!rest.includes('--server-side') || !rest.includes('--field-manager=surety')) fail('fake kubectl: apply only server-side with field manager surety', 2);
  const docs = parseYaml(stdin);
  if (scenario.apply_fails === 'unreachable') fail(`Unable to connect to the server: dial tcp ${server}: connection refused`);
  const made = [];
  for (const d of docs) {
    if (denied.has(`create ${d.kind === 'Deployment' ? 'deployments.apps' : `${d.kind.toLowerCase()}s`}`)) forbidden('create', d.kind.toLowerCase());
    const existing = state.objects.find((o) => o.namespace === d.metadata.namespace && o.kind === d.kind && o.name === d.metadata.name);
    if (existing) fail(`Error from server (Conflict): Apply failed with 1 conflict: conflict with "someone-else"`);
    const o = { namespace: d.metadata.namespace, kind: d.kind, name: d.metadata.name, uid: uid(), labels: d.metadata.labels ?? {}, annotations: d.metadata.annotations ?? {}, spec: d.spec ?? null, data: d.data ?? null, binaryData: d.binaryData ?? null };
    state.objects.push(o);
    if (d.kind === 'Deployment') makePods(o);
    made.push(`${d.kind.toLowerCase()}/${d.metadata.name}`);
    if (scenario.apply_fails === 'after_configmap' && d.kind === 'ConfigMap') {
      save();
      fail('Unable to connect to the server: net/http: TLS handshake timeout');
    }
  }
  save();
  out(made.map((m) => `${m.replace(/^configmap/, 'configmap').replace(/^deployment/, 'deployment.apps')} serverside-applied\n`).join(''));
  process.exit(0);
}

// ---- get ----
if (rest[0] === 'get') {
  const res = rest[1];
  const o = rest[rest.indexOf('-o') + 1] ?? '';
  const l = rest.includes('-l') ? rest[rest.indexOf('-l') + 1] : null;
  const fsel = rest.includes('--field-selector') ? rest[rest.indexOf('--field-selector') + 1].replace(/^metadata\.name=/, '') : null;
  const name = rest[2] && !rest[2].startsWith('-') ? rest[2] : null;
  const kinds = res.split(',').map((r) => KIND[r]);
  for (const r of res.split(',')) if (denied.has(`list ${r}`) || denied.has(`get ${r}`)) forbidden('list', r);
  if (kinds.includes('Pod')) {
    const items = state.pods.filter((p) => p.namespace === namespace && (l === null || matches(p.labels, l)));
    out(`${JSON.stringify({ kind: 'List', items: items.map(asJson) })}\n`);
    process.exit(0);
  }
  let items = state.objects.filter((x) => inNs(x) && kinds.includes(x.kind) && (l === null || matches(x.labels, l)) && (fsel === null || x.name === fsel));
  if (name !== null) {
    items = items.filter((x) => x.name === name);
    if (items.length === 0) fail(`Error from server (NotFound): ${res} "${name}" not found`);
    if (o === 'json') {
      out(`${JSON.stringify(asJson(items[0]))}\n`);
      process.exit(0);
    }
    if (o === 'jsonpath={.metadata.name}') {
      out(items[0].name);
      process.exit(0);
    }
  }
  if (o.startsWith('jsonpath=')) {
    out(items.map(meta).join(''));
    process.exit(0);
  }
  out(`${JSON.stringify({ kind: 'List', items: items.map(asJson) })}\n`);
  process.exit(0);
}

// ---- patch (a Deployment's pod template: its ReplicaSet replaces the pod) ----
if (rest[0] === 'patch') {
  const name = rest[2];
  const dep = state.objects.find((x) => inNs(x) && x.kind === 'Deployment' && x.name === name);
  if (!dep) fail(`Error from server (NotFound): deployments.apps "${name}" not found`);
  if (denied.has('patch deployments.apps')) forbidden('patch', 'deployments.apps', name);
  const body = JSON.parse(rest[rest.indexOf('-p') + 1] ?? '{}');
  const ann = body?.spec?.template?.metadata?.annotations ?? {};
  dep.spec.template.metadata.annotations = { ...(dep.spec.template.metadata.annotations ?? {}), ...ann };
  state.pods = state.pods.filter((p) => p.owner !== dep.uid);
  const was = scenario.started_at;
  scenario.started_at = new Date(Date.now() + 1000).toISOString();
  makePods(dep);
  scenario.started_at = was;
  save();
  out(`deployment.apps/${name} patched\n`);
  process.exit(0);
}

// ---- delete --raw with a uid precondition ----
if (rest[0] === 'delete' && rest[1] === '--raw') {
  const path = rest[2];
  const m = /^\/apis?\/(?:apps\/)?v1\/namespaces\/([^/]+)\/(configmaps|deployments|services)\/([^/]+)$/.exec(path);
  if (!m) fail(`fake kubectl: delete --raw of ${path} is not an object path`, 2);
  const kind = KIND[m[2]];
  if (denied.has(`delete ${m[2] === 'deployments' ? 'deployments.apps' : m[2]}`)) forbidden('delete', m[2], m[3]);
  const body = JSON.parse(stdin || '{}');
  const at = state.objects.findIndex((x) => x.namespace === m[1] && x.kind === kind && x.name === m[3]);
  if (at < 0) fail(`Error from server (NotFound): ${m[2]} "${m[3]}" not found`);
  const target = state.objects[at];
  if (body?.preconditions?.uid !== target.uid) fail(`Error from server (Conflict): Operation cannot be fulfilled on ${m[2]} "${m[3]}": Precondition failed: UID in precondition: ${body?.preconditions?.uid}, UID in object meta: ${target.uid}`);
  state.objects.splice(at, 1);
  state.pods = state.pods.filter((p) => p.owner !== target.uid);
  save();
  out(`${JSON.stringify({ kind: 'Status', apiVersion: 'v1', status: 'Success', details: { name: m[3], kind: m[2], uid: target.uid } })}\n`);
  process.exit(0);
}

// ---- logs ----
if (rest[0] === 'logs') {
  const lim = Number((rest.find((x) => x.startsWith('--limit-bytes=')) ?? '--limit-bytes=1000000').split('=')[1]);
  out(String(scenario.logs ?? 'GET / 200\n').slice(0, lim));
  process.exit(0);
}

// ---- port-forward: a local listener answering as the pod's server would ----
if (rest[0] === 'port-forward') {
  if (scenario.port_forward_fails) fail('error: error upgrading connection: unable to upgrade connection: pod not found');
  const target = rest[1];
  const [local, remote] = rest[rest.length - 1].split(':');
  const [tkind, tname] = target.split('/');
  let dep = null;
  if (tkind === 'service') dep = state.objects.find((x) => inNs(x) && x.kind === 'Deployment' && x.name === tname);
  else {
    const pod = state.pods.find((p) => p.namespace === namespace && p.name === tname);
    if (!pod) fail(`Error from server (NotFound): pods "${tname}" not found`);
    dep = state.objects.find((x) => x.uid === pod.owner);
  }
  if (!dep) fail(`error: no pod for ${target}`);
  // A service-mode app: its identity {artifact_digest, version} and its schema facts.
  if (dep.annotations?.['surety.dev/image-digest']) {
    const gen = dep.labels?.['surety.dev/generation'];
    const app = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        // Read at each request: the test may change what the app answers.
        const sc = JSON.parse(readFileSync(join(DIR, 'scenario.json'), 'utf8'));
        const body = Buffer.concat(chunks).toString();
        appendFileSync(join(DIR, 'app.jsonl'), `${JSON.stringify({ generation: gen, method: req.method, url: req.url, body })}\n`);
        const key = `${req.method} ${req.url}`;
        const scripted = sc.responses_by_generation?.[gen]?.[key] ?? sc.responses?.[key];
        res.writeHead(scripted?.status ?? 200, { 'content-type': 'application/json' });
        if (scripted !== undefined) res.end(`${JSON.stringify(scripted.body ?? scripted)}\n`);
        else if (req.url === '/__surety/identity') res.end(`${JSON.stringify({ artifact_digest: sc.identity ?? dep.annotations['surety.dev/artifact-digest'], version: sc.version_by_generation?.[gen] ?? sc.app_version ?? 'v1' })}\n`);
        else res.end(`${JSON.stringify(sc.schema_by_generation?.[gen] ?? sc.schema ?? { version: 1, applied: ['0001_tickets'] })}\n`);
      });
    });
    app.on('error', () => fail(`Unable to listen on port ${local}: Listeners failed to create with the following errors: [unable to create listener: Error listen tcp4 127.0.0.1:${local}: bind: address already in use]`));
    app.listen(Number(local), '127.0.0.1', () => out(`Forwarding from 127.0.0.1:${app.address().port} -> ${remote}\n`));
    process.on('SIGTERM', () => process.exit(0));
  } else {
  const cm = state.objects.find((x) => inNs(x) && x.kind === 'ConfigMap' && x.name === `${dep.name}-artifact`);
  const files = cm?.binaryData?.['artifact.tar.gz'] ? untar(Buffer.from(cm.binaryData['artifact.tar.gz'], 'base64')) : new Map();
  const cmd = dep.spec.template.spec.containers[0].command;
  const entry = (cmd.find((x) => x.startsWith('--entry=')) ?? '--entry=index.html').slice(8);
  const root = (cmd.find((x) => x.startsWith('--root=')) ?? '--root=.').slice(7);
  const srv = http.createServer((req, res) => {
    if (req.url === '/__surety/identity') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(`${JSON.stringify({ manifest_digest: scenario.identity ?? dep.annotations['surety.dev/artifact-digest'], files: files.size })}\n`);
      return;
    }
    const rel = req.url === '/' ? entry : req.url.slice(1);
    const f = files.get(root === '.' ? rel : `${root}/${rel}`);
    if (!f) {
      res.writeHead(404);
      res.end('not found\n');
      return;
    }
    res.writeHead(200);
    res.end(f);
  });
  srv.on('error', (e) => fail(`Unable to listen on port ${local}: Listeners failed to create with the following errors: [unable to create listener: Error listen tcp4 127.0.0.1:${local}: bind: address already in use]`));
  srv.listen(Number(local), '127.0.0.1', () => {
    out(`Forwarding from 127.0.0.1:${srv.address().port} -> ${remote}\n`);
  });
  process.on('SIGTERM', () => process.exit(0));
  }
} else {
  fail(`fake kubectl: unknown command ${rest.join(' ')}`, 2);
}
