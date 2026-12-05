// What the kubernetes adapter creates (SHAPES.md §3): the names of a
// generation's three objects, their labels, and the manifests the deploy
// effect applies, generated here deterministically (the same inputs give
// byte-identical YAML). Pure: no host call, no store read.
//
// Names: `surety-<env id>-g<g>` (the id lower-cased, `_` as `-`, so a
// DNS-1123 label of at most 63 characters), the ConfigMap `…-artifact`.
// The frozen intent names exactly these objects as `<kind>/<name>`
// (`create_units`), the Deployment first, so the store's generic notion of
// "the generation's unit" is the Deployment.
//
// Labels on every object (and the pod template): `app.kubernetes.io/
// managed-by: surety`, `surety.dev/environment: <env id>`, `surety.dev/
// operation`, `surety.dev/attempt`, `surety.dev/generation: "<g>"`,
// `surety.dev/artifact: <the first 32 hex of the artifact digest>` (a label
// value holds at most 63 characters: the whole digest is in the
// annotations).
//
// The pod: two init containers of `images.init`, with no shell (a shell is
// never named, BS4 §5): `sha256sum -c` of the tar.gz against the line the
// pod's own annotation carries (projected by the downward API), then `tar
// -xzf` into an emptyDir; then the container of `images.runtime` running
// the engine's static server (`--static … --identity --host=0.0.0.0`) on
// `port`, its readiness probe GET /__surety/identity; non-root, read-only
// root filesystem, no privilege escalation, every capability dropped, no
// service account token, the configured resources as requests and limits.

import { createHash } from 'node:crypto';

export const K8S_KINDS = ['deployment', 'service', 'configmap'] as const;
export type K8sKind = (typeof K8S_KINDS)[number];

const ULID = '[0-9A-HJKMNP-TV-Z]{26}';
const ENV_ID = new RegExp(`^env_${ULID}$`);
const OBJECT = /^(deployment|service|configmap)\/surety-env-([0-9a-hjkmnp-tv-z]{26})-g([1-9][0-9]{0,8})(-artifact)?$/;

export const MANAGED_BY = 'app.kubernetes.io/managed-by';
export const L_ENV = 'surety.dev/environment';
export const L_OP = 'surety.dev/operation';
export const L_ATTEMPT = 'surety.dev/attempt';
export const L_GEN = 'surety.dev/generation';
export const L_ARTIFACT = 'surety.dev/artifact';
export const A_ARTIFACT = 'surety.dev/artifact-digest';
export const A_TAR = 'surety.dev/artifact-tar-sha256';
export const A_CHECK = 'surety.dev/artifact-check';
export const A_SERVER = 'surety.dev/server-digest';
export const A_IMAGES = 'surety.dev/image-digests';

// Where things are in the pod.
export const ARTIFACT_DIR = '/surety/artifact';
export const SERVER_DIR = '/surety/server';
export const APP_DIR = '/surety/app';
export const PODINFO_DIR = '/surety/podinfo';
export const TARBALL = 'artifact.tar.gz';
export const IDENTITY_PATH = '/__surety/identity';

export const objectBase = (env: string, generation: number): string => `surety-${env.toLowerCase().replace(/_/g, '-')}-g${generation}`;

// The generation's objects, as the frozen intent names them: three in
// static mode, the Deployment and the Service in service mode (the
// workload is the candidate's image; no ConfigMap carries an artifact).
export function objectsOf(env: string, generation: number, mode: 'static' | 'service' = 'static'): string[] {
  const b = objectBase(env, generation);
  return mode === 'service' ? [`deployment/${b}`, `service/${b}`] : [`deployment/${b}`, `service/${b}`, `configmap/${b}-artifact`];
}

export interface ObjectName {
  kind: K8sKind;
  name: string;
  environment: string;
  generation: number;
}

// A unit name the adapter derives, parsed; null for anything else.
export function parseObject(unit: string): ObjectName | null {
  if (typeof unit !== 'string') return null;
  const m = OBJECT.exec(unit);
  if (!m) return null;
  const kind = m[1] as K8sKind;
  if ((kind === 'configmap') !== (m[4] !== undefined)) return null;
  return { kind, name: unit.slice(kind.length + 1), environment: `env_${m[2]!.toUpperCase()}`, generation: Number(m[3]) };
}

// The guard: null when `unit` may be named by a call for `env` (and, given
// `permitted`, is one of those names); otherwise why not.
export function ownObject(env: string, unit: string, permitted?: readonly string[]): string | null {
  if (!ENV_ID.test(env)) return `${JSON.stringify(env)} is not an environment id`;
  const o = parseObject(unit);
  if (o === null) return `${JSON.stringify(unit)} is not an object name the engine derives`;
  if (o.environment !== env) return `${unit} is another environment's object`;
  if (permitted !== undefined && !permitted.includes(unit)) return `${unit} is not named in the attempt's frozen intent`;
  return null;
}

export const isObjectUnit = (unit: string): boolean => parseObject(unit) !== null;

// The kubectl resource of a kind (for get and delete).
export const RESOURCE: Record<K8sKind, string> = { deployment: 'deployments.apps', service: 'services', configmap: 'configmaps' };
// The API path of an object (for the delete with a uid precondition).
export const apiPath = (kind: K8sKind, namespace: string, name: string): string =>
  kind === 'deployment' ? `/apis/apps/v1/namespaces/${namespace}/deployments/${name}` : `/api/v1/namespaces/${namespace}/${kind === 'service' ? 'services' : 'configmaps'}/${name}`;

export interface ManifestInputs {
  environment: string;
  operation: string;
  attempt: string;
  generation: number;
  namespace: string;
  artifactDigest: string;
  manifestJson: string;
  tarGz: Buffer;
  server: string;
  serverDigest: string;
  images: { init: string; runtime: string };
  nodeSelector: Record<string, string>;
  resources: { cpu: string; memory: string };
  port: number;
  root: string;
  entry: string;
  env: Record<string, string>;
  progressDeadlineSeconds: number;
}

export function labelsOf(x: { environment: string; operation: string; attempt: string; generation: number; artifactDigest: string }): Record<string, string> {
  return {
    [MANAGED_BY]: 'surety',
    [L_ENV]: x.environment,
    [L_OP]: x.operation,
    [L_ATTEMPT]: x.attempt,
    [L_GEN]: String(x.generation),
    [L_ARTIFACT]: x.artifactDigest.replace(/^sha256:/, '').slice(0, 32),
  };
}

export const selectorOf = (environment: string, generation: number): Record<string, string> => ({ [L_ENV]: environment, [L_GEN]: String(generation) });
export const selectorText = (environment: string, generation?: number): string => (generation === undefined ? `${L_ENV}=${environment}` : `${L_ENV}=${environment},${L_GEN}=${generation}`);

const sha256 = (b: Buffer | string): string => createHash('sha256').update(b).digest('hex');

// The generation's manifests as objects, in the order they are applied:
// the ConfigMap, the Deployment, the Service.
export function manifestsOf(x: ManifestInputs): Record<string, unknown>[] {
  const base = objectBase(x.environment, x.generation);
  const labels = labelsOf(x);
  const tarSha = sha256(x.tarGz);
  const images = `${x.images.init} ${x.images.runtime}`;
  const annotations = { [A_ARTIFACT]: x.artifactDigest, [A_TAR]: tarSha, [A_SERVER]: x.serverDigest, [A_IMAGES]: images };
  const container = { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, runAsNonRoot: true, capabilities: { drop: ['ALL'] } };
  const resources = { requests: { cpu: x.resources.cpu, memory: x.resources.memory }, limits: { cpu: x.resources.cpu, memory: x.resources.memory } };
  const configMap = {
    apiVersion: 'v1',
    kind: 'ConfigMap',
    metadata: { name: `${base}-artifact`, namespace: x.namespace, labels, annotations },
    immutable: true,
    data: { 'manifest.json': x.manifestJson, 'server.mjs': x.server },
    binaryData: { [TARBALL]: x.tarGz.toString('base64') },
  };
  const env = [{ name: 'PORT', value: String(x.port) }, ...Object.keys(x.env).sort().filter((k) => k !== 'PORT').map((k) => ({ name: k, value: x.env[k]! }))];
  const deployment = {
    apiVersion: 'apps/v1',
    kind: 'Deployment',
    metadata: { name: base, namespace: x.namespace, labels, annotations },
    spec: {
      replicas: 1,
      revisionHistoryLimit: 1,
      progressDeadlineSeconds: x.progressDeadlineSeconds,
      // Never fewer ready pods than wanted while one is replaced (make before
      // break within the generation's Deployment: a restart of its pod).
      strategy: { type: 'RollingUpdate', rollingUpdate: { maxUnavailable: 0, maxSurge: 1 } },
      selector: { matchLabels: selectorOf(x.environment, x.generation) },
      template: {
        metadata: { labels, annotations: { ...annotations, [A_CHECK]: `${tarSha}  ${ARTIFACT_DIR}/${TARBALL}\n` } },
        spec: {
          automountServiceAccountToken: false,
          enableServiceLinks: false,
          nodeSelector: x.nodeSelector,
          securityContext: { runAsNonRoot: true, runAsUser: 65534, runAsGroup: 65534, fsGroup: 65534, seccompProfile: { type: 'RuntimeDefault' } },
          initContainers: [
            {
              name: 'verify',
              image: x.images.init,
              imagePullPolicy: 'IfNotPresent',
              command: ['sha256sum', '-c', `${PODINFO_DIR}/artifact.sha256`],
              securityContext: container,
              resources,
              volumeMounts: [
                { name: 'artifact', mountPath: ARTIFACT_DIR, readOnly: true },
                { name: 'podinfo', mountPath: PODINFO_DIR, readOnly: true },
              ],
            },
            {
              name: 'unpack',
              image: x.images.init,
              imagePullPolicy: 'IfNotPresent',
              command: ['tar', '-xzf', `${ARTIFACT_DIR}/${TARBALL}`, '-C', APP_DIR],
              securityContext: container,
              resources,
              volumeMounts: [
                { name: 'artifact', mountPath: ARTIFACT_DIR, readOnly: true },
                { name: 'app', mountPath: APP_DIR },
              ],
            },
          ],
          containers: [
            {
              name: 'app',
              image: x.images.runtime,
              imagePullPolicy: 'IfNotPresent',
              command: kubernetesStart(x.root, x.entry),
              workingDir: APP_DIR,
              env,
              ports: [{ name: 'http', containerPort: x.port, protocol: 'TCP' }],
              readinessProbe: { httpGet: { path: IDENTITY_PATH, port: 'http' }, periodSeconds: 5, timeoutSeconds: 2, failureThreshold: 3 },
              securityContext: container,
              resources,
              volumeMounts: [
                { name: 'server', mountPath: SERVER_DIR, readOnly: true },
                { name: 'app', mountPath: APP_DIR, readOnly: true },
              ],
            },
          ],
          volumes: [
            { name: 'artifact', configMap: { name: `${base}-artifact`, items: [{ key: TARBALL, path: TARBALL }] } },
            { name: 'server', configMap: { name: `${base}-artifact`, items: [{ key: 'server.mjs', path: 'server.mjs' }, { key: 'manifest.json', path: 'manifest.json' }] } },
            { name: 'podinfo', downwardAPI: { items: [{ path: 'artifact.sha256', fieldRef: { fieldPath: `metadata.annotations['${A_CHECK}']` } }] } },
            { name: 'app', emptyDir: { sizeLimit: '64Mi' } },
          ],
        },
      },
    },
  };
  const service = {
    apiVersion: 'v1',
    kind: 'Service',
    metadata: { name: base, namespace: x.namespace, labels, annotations },
    spec: { type: 'ClusterIP', selector: selectorOf(x.environment, x.generation), ports: [{ name: 'http', port: 80, targetPort: 'http', protocol: 'TCP' }] },
  };
  return [configMap, deployment, service];
}

// ---- service mode (the M7 plan §3n M657, M658) ---------------------------------------------

export const A_IMAGE_DIGEST = 'surety.dev/image-digest';
export const A_IMAGE_RECORD = 'surety.dev/image-record';

export interface ServiceManifestInputs {
  environment: string;
  operation: string;
  attempt: string;
  generation: number;
  namespace: string;
  artifactDigest: string;
  // The recorded image, by digest (<registry host>/<repository>@sha256:…).
  imageRef: string;
  imageDigest: string;
  imageRecord: string;
  nodeSelector: Record<string, string>;
  resources: { cpu: string; memory: string };
  port: number;
  env: Record<string, string>;
  // A Secret the operator made, by name and key: the pod reads it through
  // `secretKeyRef`; no value is ever part of a manifest.
  secretRefs: { env: string; secret: string; key: string }[];
  readinessPath: string;
  progressDeadlineSeconds: number;
}

// A service-mode generation's manifests, in the order they are applied: the
// Deployment (the candidate's image by digest, its configured variables and
// secret references, non-root, a read-only root filesystem with an
// emptyDir /tmp, no service account token, the readiness probe on the
// configured path, never fewer ready pods than wanted while one is
// replaced) and the Service. No ConfigMap, no volume of data: the
// application's data lives in what the operator made beside it.
export function serviceManifestsOf(x: ServiceManifestInputs): Record<string, unknown>[] {
  const base = objectBase(x.environment, x.generation);
  const labels = labelsOf(x);
  const annotations = { [A_ARTIFACT]: x.artifactDigest, [A_IMAGE_DIGEST]: x.imageDigest, [A_IMAGE_RECORD]: x.imageRecord };
  const container = { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, runAsNonRoot: true, capabilities: { drop: ['ALL'] } };
  const resources = { requests: { cpu: x.resources.cpu, memory: x.resources.memory }, limits: { cpu: x.resources.cpu, memory: x.resources.memory } };
  const env: Record<string, unknown>[] = [
    { name: 'PORT', value: String(x.port) },
    ...Object.keys(x.env)
      .sort()
      .filter((k) => k !== 'PORT' && !x.secretRefs.some((r) => r.env === k))
      .map((k) => ({ name: k, value: x.env[k]! })),
    ...[...x.secretRefs].sort((a, b) => (a.env < b.env ? -1 : 1)).map((r) => ({ name: r.env, valueFrom: { secretKeyRef: { name: r.secret, key: r.key } } })),
  ];
  const deployment = {
    apiVersion: 'apps/v1',
    kind: 'Deployment',
    metadata: { name: base, namespace: x.namespace, labels, annotations },
    spec: {
      replicas: 1,
      revisionHistoryLimit: 1,
      progressDeadlineSeconds: x.progressDeadlineSeconds,
      strategy: { type: 'RollingUpdate', rollingUpdate: { maxUnavailable: 0, maxSurge: 1 } },
      selector: { matchLabels: selectorOf(x.environment, x.generation) },
      template: {
        metadata: { labels, annotations },
        spec: {
          automountServiceAccountToken: false,
          enableServiceLinks: false,
          nodeSelector: x.nodeSelector,
          securityContext: { runAsNonRoot: true, runAsUser: 65534, runAsGroup: 65534, fsGroup: 65534, seccompProfile: { type: 'RuntimeDefault' } },
          containers: [
            {
              name: 'app',
              image: x.imageRef,
              imagePullPolicy: 'IfNotPresent',
              env,
              ports: [{ name: 'http', containerPort: x.port, protocol: 'TCP' }],
              readinessProbe: { httpGet: { path: x.readinessPath, port: 'http' }, periodSeconds: 5, timeoutSeconds: 2, failureThreshold: 3 },
              securityContext: container,
              resources,
              volumeMounts: [{ name: 'tmp', mountPath: '/tmp' }],
            },
          ],
          volumes: [{ name: 'tmp', emptyDir: { sizeLimit: '64Mi' } }],
        },
      },
    },
  };
  const service = {
    apiVersion: 'v1',
    kind: 'Service',
    metadata: { name: base, namespace: x.namespace, labels, annotations },
    spec: { type: 'ClusterIP', selector: selectorOf(x.environment, x.generation), ports: [{ name: 'http', port: 80, targetPort: 'http', protocol: 'TCP' }] },
  };
  return [deployment, service];
}

// The command the runtime container runs (frozen on the intent as `start`).
export const kubernetesStart = (root: string, entry: string): string[] => ['node', `${SERVER_DIR}/server.mjs`, '--static', `--root=${root}`, `--entry=${entry}`, '--identity', '--host=0.0.0.0'];

// ---- YAML, deterministically -----------------------------------------------------------------

const PLAIN = /^[A-Za-z0-9_][A-Za-z0-9_./-]*$/;
const RESERVED = /^(?:true|false|yes|no|on|off|null|y|n|~|[0-9][0-9_.eE+-]*)$/i;
const scalar = (v: unknown): string => {
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (v === null) return 'null';
  const s = String(v);
  return PLAIN.test(s) && !RESERVED.test(s) ? s : JSON.stringify(s);
};
const key = (k: string): string => (PLAIN.test(k) && !RESERVED.test(k) ? k : JSON.stringify(k));

function emit(v: unknown, indent: string, out: string[]): void {
  if (Array.isArray(v)) {
    for (const item of v) {
      if (item !== null && typeof item === 'object' && !Array.isArray(item) && Object.keys(item).length > 0) {
        const lines: string[] = [];
        emit(item, `${indent}  `, lines);
        out.push(`${indent}- ${lines[0]!.trimStart()}`, ...lines.slice(1));
      } else out.push(`${indent}- ${inline(item)}`);
    }
    return;
  }
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    if (x !== null && typeof x === 'object' && (Array.isArray(x) ? x.length > 0 : Object.keys(x).length > 0)) {
      out.push(`${indent}${key(k)}:`);
      emit(x, Array.isArray(x) ? indent : `${indent}  `, out);
    } else out.push(`${indent}${key(k)}: ${inline(x)}`);
  }
}
const inline = (x: unknown): string => (Array.isArray(x) ? '[]' : x !== null && typeof x === 'object' ? '{}' : scalar(x));

// One YAML document per object, `---` between them, LF line ends.
export function toYaml(objects: Record<string, unknown>[]): string {
  return objects
    .map((o) => {
      const lines: string[] = [];
      emit(o, '', lines);
      return `${lines.join('\n')}\n`;
    })
    .join('---\n');
}
