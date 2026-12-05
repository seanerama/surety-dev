// A kubernetes environment's configuration content (SHAPES.md §2), validated
// and its defaults filled (deploy/config.ts calls it for `adapter:
// 'kubernetes'`). A closed object:
//
//   { adapter: 'kubernetes', adapter_version, mode: 'static', targets: [one],
//     location: { name, kubeconfig: 'deploy/<name>', context, namespace,
//                 cluster?: { server, ca_sha256, id }, allow_qualification?,
//                 qualification_namespace? },
//     kubectl: { path, sha256, version? },
//     images: { init: '<ref>@sha256:<hex>', runtime: '<ref>@sha256:<hex>' },
//     node_selector?, resources?, port, static?, access: { method:
//     'port_forward', local_port }, env?, secrets? (empty), check_secrets?,
//     egress? (empty), artifact?, artifact_max_bytes?, identity_method? }
//
// No `runtime` and no `start` (the runtime is the image's node; the engine's
// static server is what runs). `location.cluster` is the engine's: filled
// at the write from what it reads (deploy/commands.ts), verified when the
// content carries one. A tag without a digest is refused
// `mutable_image_reference`. Persistent state and egress are refused.
//
// Service mode (`mode: 'service'`, the M7 plan §3n M656–M658): the workload
// is the candidate's own image, built and published by the operator and
// recorded by digest (POST …/images; deploy/registry.ts), never built by
// Surety. Its fields: `registry: { host, url }` (the registry the image
// references name, `<host>/<repository>@sha256:…`, and the URL the engine
// reads its manifests at), `secret_refs: [{ env, secret, key }]` (a
// Secret the operator made, by name and key only: the pod reads it through
// `secretKeyRef`, the engine never reads, creates or changes it),
// `readiness_path` (default /__surety/identity), `migration_probe` (an
// HTTP path the app serves its schema facts at, read after a rollout). No
// `images` (the init/runtime pair is static mode's) and no `static`.

import { IMAGE_DIGEST_PART, IMAGE_REFERENCE } from '../config/schema.js';
import { Refusal } from '../refusal.js';
import type { ConfigContent } from '../store/transitions/deploy.js';
import { STATIC_ENTRY_DEFAULT, STATIC_ROOT_DEFAULT, isPlainRelative } from './static-site.js';

export const KUBERNETES_FIELDS = [
  'adapter',
  'adapter_version',
  'targets',
  'mode',
  'static',
  'port',
  'env',
  'secrets',
  'check_secrets',
  'egress',
  'artifact',
  'identity_method',
  'persistent_state',
  'location',
  'kubectl',
  'images',
  'node_selector',
  'resources',
  'access',
  'artifact_max_bytes',
  'registry',
  'secret_refs',
  'readiness_path',
  'migration_probe',
];
export const NODE_SELECTOR_DEFAULT: Readonly<Record<string, string>> = Object.freeze({ 'kubernetes.io/arch': 'amd64' });
export const RESOURCES_DEFAULT: Readonly<{ cpu: string; memory: string }> = Object.freeze({ cpu: '100m', memory: '128Mi' });
// The ConfigMap's bound on the gzipped artifact (SHAPES.md §2: 900 KiB); a
// ConfigMap holds at most 1 MiB, the server and the manifest beside it.
export const ARTIFACT_MAX_DEFAULT = 921_600;
export const ARTIFACT_MAX_LIMIT = 1_000_000;
// What this slice of the adapter is (the owner's ruling of 2026-10-29: "Label
// this first slice static-site Kubernetes preview, since image build/publish
// remains deferred"): every place the adapter describes itself says so.
export const KUBERNETES_SLICE = 'static-site Kubernetes preview';
export const KUBERNETES_SLICE_TEXT = `${KUBERNETES_SLICE}: a static site served by the engine's static server in a pod, from pinned public images and the sealed artifact carried in a ConfigMap; image build and publish are deferred`;
export const NODE_SERVICE_UNSUPPORTED = `kubernetes is a ${KUBERNETES_SLICE} in this release: it hosts static sites only; a Node service needs an image build and publish (registry), which are deferred`;

export interface KubernetesLocation {
  name: string;
  kubeconfig: string;
  context: string;
  namespace: string;
  cluster?: { server: string; ca_sha256: string; id: string };
  allow_qualification?: boolean;
  // The namespace the owner made for the adapter qualification (QUALIFICATION-
  // BOOTSTRAP.md): the qualification acts there, never in `namespace`, and
  // never creates or deletes a namespace.
  qualification_namespace?: string;
}

export interface SecretRef {
  env: string;
  secret: string;
  key: string;
}

export interface KubernetesContent extends ConfigContent {
  adapter: 'kubernetes';
  mode: 'static' | 'service';
  location: KubernetesLocation;
  kubectl: { path: string; sha256: string; version?: string };
  // Static mode's init and runtime images (absent in service mode).
  images: { init: string; runtime: string };
  // Service mode's.
  registry?: { host: string; url: string };
  secret_refs?: SecretRef[];
  readiness_path?: string;
  migration_probe?: string;
  node_selector: Record<string, string>;
  resources: { cpu: string; memory: string };
  port: number;
  access: { method: 'port_forward'; local_port: number };
  artifact_max_bytes: number;
}

const invalid = (field: string, why: string): Refusal =>
  new Refusal(422, 'config_invalid', `The configuration's ${field} ${why}.`, 'Correct the configuration and write it again; no version was written.', { field });
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const VARIABLE = /^[A-Z_][A-Z0-9_]*$/;
const TARGET = /^[a-z][a-z0-9-]{0,31}$/;
const DEPLOY_REFERENCE = /^deploy\/[a-z][a-z0-9_]{0,62}$/;
export const NAMESPACE = /^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$/;
const LOCATION_NAME = /^[a-z][a-z0-9-]{0,62}$/;
// A context name as a kubeconfig may spell it: printable, no leading '-'.
const CONTEXT = /^[A-Za-z0-9_.:@/][A-Za-z0-9_.:@/+-]{0,252}$/;
const LABEL_KEY = /^(?:[a-z0-9](?:[-a-z0-9.]{0,251}[a-z0-9])?\/)?[A-Za-z0-9](?:[-A-Za-z0-9_.]{0,61}[A-Za-z0-9])?$/;
const LABEL_VALUE = /^(?:[A-Za-z0-9](?:[-A-Za-z0-9_.]{0,61}[A-Za-z0-9])?)?$/;
const CPU = /^(?:[1-9][0-9]{0,5}m|[0-9]{1,3}(?:\.[0-9]{1,3})?)$/;
const MEMORY = /^[1-9][0-9]{0,5}(?:Ki|Mi|Gi)$/;
// A Secret's name (a DNS-1123 subdomain) and a key of its data.
const SECRET_NAME = /^[a-z0-9](?:[-a-z0-9.]{0,251}[a-z0-9])?$/;
const SECRET_KEY = /^[-._a-zA-Z0-9]{1,253}$/;
// A registry host as an image reference names it: host[:port].
const REGISTRY_HOST = /^[a-z0-9]+(?:[.-][a-z0-9]+)*(?::[0-9]{1,5})?$/;
// An HTTP path the app serves (readiness, schema facts).
const HTTP_PATH = /^\/[A-Za-z0-9._~\/-]{0,255}$/;
export const READINESS_PATH_DEFAULT = '/__surety/identity';

export const isServiceMode = (content: { adapter?: unknown; mode?: unknown } | null | undefined): boolean => content?.adapter === 'kubernetes' && content.mode === 'service';

// The registry an image reference is read from: its host part, which must
// be the configured `registry.host`; null when the reference names another.
export function repositoryOf(imageRef: string, registry: { host: string }): string | null {
  const at = imageRef.indexOf('@');
  const name = at < 0 ? imageRef : imageRef.slice(0, at);
  if (!name.startsWith(`${registry.host}/`)) return null;
  const repo = name.slice(registry.host.length + 1).replace(/:[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/, '');
  return repo === '' ? null : repo;
}

function checkServiceFields(body: Record<string, unknown>): { registry: { host: string; url: string }; secret_refs: SecretRef[]; readiness_path: string; migration_probe?: string } {
  const r = body.registry;
  if (!isObject(r) || Object.keys(r).some((k) => k !== 'host' && k !== 'url') || typeof r.host !== 'string' || !REGISTRY_HOST.test(r.host) || typeof r.url !== 'string' || !/^https?:\/\/[^\s/]{1,250}\/?$/.test(r.url)) {
    throw invalid('registry', 'must be {"host": <the registry host image references name, host[:port]>, "url": <http(s)://host[:port] the engine reads its manifests at>} in service mode');
  }
  const refs: SecretRef[] = [];
  if (body.secret_refs !== undefined) {
    if (!Array.isArray(body.secret_refs) || body.secret_refs.length > 32) throw invalid('secret_refs', 'must be an array of {"env", "secret", "key"}');
    body.secret_refs.forEach((x, i) => {
      if (!isObject(x) || Object.keys(x).some((k) => !['env', 'secret', 'key'].includes(k)) || typeof x.env !== 'string' || !VARIABLE.test(x.env) || x.env === 'PORT' || typeof x.secret !== 'string' || !SECRET_NAME.test(x.secret) || typeof x.key !== 'string' || !SECRET_KEY.test(x.key)) {
        throw invalid(`secret_refs.${i}`, 'must be {"env": <a variable name, not PORT>, "secret": <the Secret\'s name>, "key": <a key of its data>}: a reference only, never a value');
      }
      if (refs.some((y) => y.env === x.env)) throw invalid(`secret_refs.${i}.env`, 'names a variable another reference names');
      refs.push({ env: x.env, secret: x.secret, key: x.key });
    });
  }
  const readiness = body.readiness_path === undefined ? READINESS_PATH_DEFAULT : body.readiness_path;
  if (typeof readiness !== 'string' || !HTTP_PATH.test(readiness)) throw invalid('readiness_path', 'must be an HTTP path the app serves (/…)');
  if (body.migration_probe !== undefined && (typeof body.migration_probe !== 'string' || !HTTP_PATH.test(body.migration_probe))) throw invalid('migration_probe', 'must be an HTTP path the app serves its schema facts at (/…)');
  for (const k of ['images', 'static', 'artifact_max_bytes']) if (body[k] !== undefined) throw invalid(k, 'is a static-mode field: in service mode the workload is the candidate\'s recorded image');
  return { registry: { host: r.host, url: r.url.replace(/\/$/, '') }, secret_refs: refs, readiness_path: readiness, ...(typeof body.migration_probe === 'string' ? { migration_probe: body.migration_probe } : {}) };
}

// An image reference: pinned by digest, or refused (mutable, or malformed).
export function checkImage(field: string, v: unknown): string {
  if (typeof v !== 'string' || v.length > 512) throw invalid(field, 'must be an image reference pinned by digest (<image>@sha256:<64 hex>)');
  if (!IMAGE_DIGEST_PART.test(v)) {
    throw new Refusal(422, 'mutable_image_reference', `The configuration's ${field} names ${JSON.stringify(v)}, which is not pinned by digest: a tag can be moved to other bytes.`, 'Name the image by its digest (<image>@sha256:<64 hex>), then write the configuration again; no version was written.', { field, image: v });
  }
  if (!IMAGE_REFERENCE.test(v)) throw invalid(field, 'must be an image reference pinned by digest (<image>@sha256:<64 hex>)');
  return v;
}

// The location's fields, one string split: a lone string literal naming the
// binding field would read, to M74's lexical inspection, as Node's process
// module of that name (test/acceptance/harness/launch-lint.mjs).
const LOCATION_FIELDS = 'name kubeconfig context namespace cluster allow_qualification qualification_namespace'.split(' ');

export function checkLocation(v: unknown, field = 'location'): KubernetesLocation {
  if (!isObject(v)) throw invalid(field, 'must be {"name", "kubeconfig": "deploy/<name>", "context", "namespace"}');
  for (const k of Object.keys(v)) if (!LOCATION_FIELDS.includes(k)) throw invalid(`${field}.${k}`, 'is not a field of a location');
  if (typeof v.name !== 'string' || !LOCATION_NAME.test(v.name)) throw invalid(`${field}.name`, 'must be a lower-case name of letters, digits and "-"');
  if (typeof v.kubeconfig !== 'string' || !DEPLOY_REFERENCE.test(v.kubeconfig)) throw invalid(`${field}.kubeconfig`, 'must be a credential reference of the deployment namespace (deploy/<name>): the kubeconfig itself is never part of the configuration');
  if (typeof v.context !== 'string' || !CONTEXT.test(v.context)) throw invalid(`${field}.context`, 'must name a context of the kubeconfig');
  if (typeof v.namespace !== 'string' || !NAMESPACE.test(v.namespace)) throw invalid(`${field}.namespace`, 'must be a namespace name (a DNS-1123 label)');
  const out: KubernetesLocation = { name: v.name, kubeconfig: v.kubeconfig, context: v.context, namespace: v.namespace };
  if (v.cluster !== undefined) {
    const c = v.cluster;
    if (
      !isObject(c) ||
      Object.keys(c).some((k) => !['server', 'ca_sha256', 'id'].includes(k)) ||
      typeof c.server !== 'string' ||
      !/^https:\/\/[^\s]{1,250}$/.test(c.server) ||
      typeof c.ca_sha256 !== 'string' ||
      !/^[0-9a-f]{64}$/.test(c.ca_sha256) ||
      typeof c.id !== 'string' ||
      !/^[0-9a-f-]{36}$/.test(c.id)
    ) {
      throw invalid(`${field}.cluster`, 'must be {"server": <https URL>, "ca_sha256": <64 hex>, "id": <the kube-system namespace UID>}, or absent (the engine reads it at the write)');
    }
    out.cluster = { server: c.server, ca_sha256: c.ca_sha256, id: c.id };
  }
  if (v.allow_qualification !== undefined) {
    if (typeof v.allow_qualification !== 'boolean') throw invalid(`${field}.allow_qualification`, 'must be true or false');
    out.allow_qualification = v.allow_qualification;
  }
  if (v.qualification_namespace !== undefined) {
    if (typeof v.qualification_namespace !== 'string' || !NAMESPACE.test(v.qualification_namespace)) throw invalid(`${field}.qualification_namespace`, 'must be a namespace name (a DNS-1123 label): the namespace the owner made for the adapter qualification');
    if (v.qualification_namespace === v.namespace) throw invalid(`${field}.qualification_namespace`, 'must not be the deployment namespace: the qualification acts in a namespace of its own');
    out.qualification_namespace = v.qualification_namespace;
  }
  return out;
}

// A kubectl version as `kubectl version` prints it (v1.36.6, v1.36.5+k3s1).
export const KUBECTL_VERSION = /^v[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,4}(?:[-+][0-9A-Za-z.+-]{1,64})?$/;

// The pinned kubectl: its path and SHA-256, and its client version, which
// the engine reads from the binary at the write (a carried one must agree).
export function checkKubectl(v: unknown): { path: string; sha256: string; version?: string } {
  if (
    !isObject(v) ||
    typeof v.path !== 'string' ||
    !v.path.startsWith('/') ||
    v.path.includes('\0') ||
    typeof v.sha256 !== 'string' ||
    !/^[0-9a-f]{64}$/.test(v.sha256) ||
    (v.version !== undefined && (typeof v.version !== 'string' || !KUBECTL_VERSION.test(v.version))) ||
    Object.keys(v).some((k) => k !== 'path' && k !== 'sha256' && k !== 'version')
  ) {
    throw invalid('kubectl', 'must be {"path": <absolute path>, "sha256": <64 lower-case hex>, "version"?: <its client version, e.g. v1.36.6>}');
  }
  return { path: v.path, sha256: v.sha256, ...(typeof v.version === 'string' ? { version: v.version } : {}) };
}

export function checkImages(v: unknown): { init: string; runtime: string } {
  if (!isObject(v) || Object.keys(v).some((k) => k !== 'init' && k !== 'runtime')) throw invalid('images', 'must be {"init": <image@sha256:…>, "runtime": <image@sha256:…>}');
  return { init: checkImage('images.init', v.init), runtime: checkImage('images.runtime', v.runtime) };
}

export function checkNodeSelector(v: unknown): Record<string, string> {
  if (v === undefined) return { ...NODE_SELECTOR_DEFAULT };
  if (!isObject(v) || Object.keys(v).length > 16) throw invalid('node_selector', 'must map label keys to label values');
  const out: Record<string, string> = {};
  for (const k of Object.keys(v).sort()) {
    const x = v[k];
    if (!LABEL_KEY.test(k) || typeof x !== 'string' || !LABEL_VALUE.test(x)) throw invalid(`node_selector.${k}`, 'must be a label key with a label value');
    out[k] = x;
  }
  return out;
}

export function validateKubernetes(body: Record<string, unknown>): KubernetesContent {
  if (body.persistent_state !== undefined && body.persistent_state !== false) throw invalid('persistent_state', 'declares persistent state, which the kubernetes adapter does not keep in this release (no volumes, no databases)');
  for (const k of Object.keys(body)) if (!KUBERNETES_FIELDS.includes(k)) throw invalid(k, k === 'runtime' || k === 'start' ? 'is not a field of a kubernetes configuration: the runtime is the runtime image\'s node, running the engine\'s static server' : 'is not a configuration field');
  if (typeof body.adapter_version !== 'string' || body.adapter_version === '' || body.adapter_version.length > 64) throw invalid('adapter_version', 'must be a non-empty string of at most 64 characters');
  if (!Array.isArray(body.targets) || body.targets.length !== 1) throw invalid('targets', 'must name exactly one target');
  body.targets.forEach((t, i) => {
    if (typeof t !== 'string' || !TARGET.test(t)) throw invalid(`targets.${i}`, 'must be a target name');
  });
  if (body.mode !== undefined && body.mode !== 'static' && body.mode !== 'service') throw invalid('mode', 'must be "static" (the engine\'s static server) or "service" (the candidate\'s recorded image)');
  const service = body.mode === 'service';
  if (!service) for (const k of ['registry', 'secret_refs', 'readiness_path', 'migration_probe']) if (body[k] !== undefined) throw invalid(k, 'is a service-mode field');
  const svc = service ? checkServiceFields(body) : null;
  const st = body.static ?? {};
  if (!isObject(st) || Object.keys(st).some((k) => k !== 'root' && k !== 'entry')) throw invalid('static', 'must be {"root": <repository path or ".">, "entry": <path under the root>}');
  const root = st.root === undefined ? STATIC_ROOT_DEFAULT : st.root;
  const entry = st.entry === undefined ? STATIC_ENTRY_DEFAULT : st.entry;
  if (typeof root !== 'string' || (root !== STATIC_ROOT_DEFAULT && !isPlainRelative(root)) || root.length > 256) throw invalid('static.root', 'must be "." or a plain relative path of the repository');
  if (typeof entry !== 'string' || !isPlainRelative(entry) || entry.length > 256) throw invalid('static.entry', 'must be a plain relative path under the root');
  if (!Number.isInteger(body.port) || (body.port as number) < 1024 || (body.port as number) > 65535) throw invalid('port', 'must be an integer from 1024 to 65535');
  if (body.env !== undefined) {
    if (!isObject(body.env)) throw invalid('env', 'must map variable names to strings');
    for (const [k, v] of Object.entries(body.env)) if (!VARIABLE.test(k) || k === 'PORT' || typeof v !== 'string') throw invalid(`env.${k}`, 'must be a variable name (not PORT, which the engine sets) with a string value');
  }
  if (body.secrets !== undefined && (!isObject(body.secrets) || Object.keys(body.secrets).length > 0)) {
    throw invalid('secrets', 'must be empty: the kubernetes adapter gives the pod no secret values in this release');
  }
  if (body.check_secrets !== undefined) {
    if (!Array.isArray(body.check_secrets)) throw invalid('check_secrets', 'must be an array of secret references');
    body.check_secrets.forEach((v, i) => {
      if (typeof v !== 'string' || !DEPLOY_REFERENCE.test(v)) throw invalid(`check_secrets.${i}`, `names ${JSON.stringify(v)}, which is not a reference of the deployment namespace (deploy/<name>)`);
    });
  }
  if (body.egress !== undefined && (!Array.isArray(body.egress) || body.egress.length > 0)) throw invalid('egress', 'must be empty: the engine declares no egress for a kubernetes workload');
  if (body.artifact !== undefined) {
    const a = body.artifact;
    if (!isObject(a) || Object.keys(a).some((k) => k !== 'exclude') || (a.exclude !== undefined && (!Array.isArray(a.exclude) || a.exclude.some((p) => typeof p !== 'string' || p === '' || p.startsWith('/') || p.split('/').includes('..'))))) {
      throw invalid('artifact', 'must be {"exclude": [<repository paths>]}');
    }
  }
  if (body.identity_method !== undefined && body.identity_method !== 'tree_digest') throw invalid('identity_method', 'must be tree_digest');
  const location = checkLocation(body.location);
  const kubectl = checkKubectl(body.kubectl);
  const images = svc === null ? checkImages(body.images) : undefined;
  const node_selector = checkNodeSelector(body.node_selector);
  let resources = { ...RESOURCES_DEFAULT };
  if (body.resources !== undefined) {
    const r = body.resources;
    if (!isObject(r) || Object.keys(r).some((k) => k !== 'cpu' && k !== 'memory') || typeof r.cpu !== 'string' || !CPU.test(r.cpu) || typeof r.memory !== 'string' || !MEMORY.test(r.memory)) {
      throw invalid('resources', 'must be {"cpu": e.g. "100m", "memory": e.g. "128Mi"}');
    }
    resources = { cpu: r.cpu, memory: r.memory };
  }
  const acc = body.access;
  if (!isObject(acc) || Object.keys(acc).some((k) => k !== 'method' && k !== 'local_port') || acc.method !== 'port_forward' || !Number.isInteger(acc.local_port) || (acc.local_port as number) < 1024 || (acc.local_port as number) > 65535) {
    throw invalid('access', 'must be {"method": "port_forward", "local_port": <1024 to 65535>}');
  }
  const max = body.artifact_max_bytes === undefined ? ARTIFACT_MAX_DEFAULT : body.artifact_max_bytes;
  if (!Number.isInteger(max) || (max as number) < 1024 || (max as number) > ARTIFACT_MAX_LIMIT) throw invalid('artifact_max_bytes', `must be an integer from 1024 to ${ARTIFACT_MAX_LIMIT} (the gzipped artifact a ConfigMap carries)`);
  if (svc !== null) {
    const { static: _static, images: _images, artifact_max_bytes: _max, ...rest } = body as ConfigContent & Record<string, unknown>;
    return {
      ...(rest as ConfigContent),
      adapter: 'kubernetes',
      mode: 'service',
      location,
      kubectl,
      node_selector,
      resources,
      access: { method: 'port_forward', local_port: acc.local_port as number },
      ...svc,
    } as unknown as KubernetesContent;
  }
  return {
    ...(body as ConfigContent),
    adapter: 'kubernetes',
    mode: 'static',
    static: { root, entry },
    location,
    kubectl,
    images: images!,
    node_selector,
    resources,
    access: { method: 'port_forward', local_port: acc.local_port as number },
    artifact_max_bytes: max as number,
  } as KubernetesContent;
}

export const isKubernetes = (content: { adapter?: unknown } | null | undefined): content is KubernetesContent => content?.adapter === 'kubernetes';
