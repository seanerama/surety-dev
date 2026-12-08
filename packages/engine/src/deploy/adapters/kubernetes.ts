// The `kubernetes` adapter (the owner's objective of 2026-10-29; SHAPES.md
// (kubernetes) §§1–4; D4 §§2, 4–7): one stateless static site, in an
// explicitly configured namespace of a named location, through the same
// six calls, capability check, reconcile reads, verification rounds,
// observation, logs, relay and teardown as local_service.
//
// The location (deploy/kubernetes-config.ts): a kubeconfig held as a deploy
// secret (`deploy/<name>`, D4 §7), a context and a namespace, bound at the
// configuration's write to the cluster it reached (`location.cluster`: the
// server, the SHA-256 of its certificate authority, and the UID of the
// cluster's `kube-system` namespace). Every call re-reads the binding and
// acts only while it holds (`location_mismatch` otherwise).
//
// kubectl (invoke/kubectl.ts): the pinned binary, its SHA-256 checked before
// use; every invocation `--kubeconfig=<file> --context=<context>
// --request-timeout=<deadline>` (and `--namespace=<namespace>` where
// namespaced), the file the held kubeconfig's bytes written 0600 under the
// engine home's run/ for the call's duration and removed after; the
// terminal's current context, KUBECONFIG and ~/.kube are never consulted.
// Output bounded, JSON parsed; a kubectl that exits non-zero, or whose
// output does not parse, is a read that failed (unknown), never a default.
// The kubeconfig's credential data is never printed: the binding read asks
// kubectl for the server and the certificate authority only.
//
// What it creates (deploy/kubernetes-objects.ts): a generation's ConfigMap,
// Deployment and Service, labelled, applied server-side with field manager
// `surety`. What it deletes: an object of its frozen intent only, by name,
// after a read shows it carries the environment's and the generation's
// labels, with a delete whose precondition is that object's UID, so an
// object made again under the same name in between is never deleted. A
// same-named object without the labels is left and read `foreign:`. The
// namespace is never created, changed or deleted (but by the adapter
// qualification, in a namespace of its own: deploy/kubernetes-qualify.ts).
//
// Failure classes (SHAPES.md §4), recorded on the environment
// (`deploy.cluster_read`) as the reads find them: cluster_unreachable,
// location_mismatch, forbidden, image_pull_failed, rollout_timeout,
// port_forward_failed. Signals: only to this adapter's own children, by
// their handles.

import { type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { nowMs } from '../../clock.js';
import { runKubectl, startKubectl, type KubectlResult } from '../../invoke/kubectl.js';
import { heldSecret, redactText } from '../../records/redact.js';
import { log } from '../../runtime.js';
import { credentialState, credentialStates, markCredentialAccepted, markCredentialRejected } from '../../setup/deploy-secrets.js';
import { kubectlKey } from '../../store/transitions/settings.js';
import { type CredentialState, kubeconfigText } from '../credential-state.js';
import type { DeployDetail, FrozenImage } from '../../store/transitions/deploy.js';
import type {
  AttemptIntent,
  DeployCapability,
  DeploymentAdapter,
  EffectReceipt,
  EnvRef,
  IdentityRead,
  Instance,
  InventoryEntry,
  LogTail,
  OperationIntent,
  Reconciliation,
  RolloutStatus,
  TargetExpectation,
  TargetInventory,
  TargetStatus,
  TeardownCapability,
} from '../adapter.js';
import { AdapterUnavailable } from '../adapter.js';
import type { ManifestEntry } from '../artifact.js';
import { KUBECTL_VERSION, type KubernetesContent, type KubernetesLocation, READINESS_PATH_DEFAULT } from '../kubernetes-config.js';
import {
  A_ARTIFACT,
  IDENTITY_PATH,
  serviceManifestsOf,
  L_ENV,
  L_GEN,
  MANAGED_BY,
  RESOURCE,
  apiPath,
  kubernetesStart,
  manifestsOf,
  objectBase,
  objectsOf,
  ownObject,
  parseObject,
  selectorText,
  toYaml,
} from '../kubernetes-objects.js';
import { adapterVersion } from '../qualification.js';
import { staticServer } from '../static-site.js';
import { tarGzOfManifest } from '../tarball.js';

// What the adapter read of a service-mode generation once it was available
// (M657, M659): stored on its attempt (operation_attempts.workload_facts).
export interface WorkloadFacts {
  generation: number;
  image_digest: string | null;
  image_ids: string[];
  artifact_digest: string | null;
  version: string | null;
  schema: Record<string, unknown> | null;
  read_at: string;
  // What could not be read, in words (empty when everything was).
  unread: string[];
}

// What the adapter needs of the engine (the Runtime, or a test's stand-in).
export interface KubeRuntime {
  readonly home: string;
  readonly config: { values: { adapter_effect_deadline: number; adapter_read_deadline: number; adapter_output_max_bytes: number } };
  read<T = unknown>(name: string, args?: unknown): Promise<T>;
  engine<T = unknown>(name: string, args?: unknown): Promise<T>;
}

// credential_<state>: the location's deploy credential (its kubeconfig) is
// not usable (deploy/credential-state.ts); credential_rejected is what the
// API server answers a token it does not accept (401 Unauthorized).
export const FAILURE_CODES = ['cluster_unreachable', 'location_mismatch', 'forbidden', 'image_pull_failed', 'rollout_timeout', 'port_forward_failed', 'context_not_found', 'kubectl_version_skew', 'credential_missing', 'credential_unreadable', 'credential_expired', 'credential_rejected'] as const;
export type FailureCode = (typeof FAILURE_CODES)[number];
export interface Failure {
  code: FailureCode;
  reason: string;
  // credential_*: what the owner does about it.
  action?: string | null;
  // context_not_found: the kubeconfig's context names (names only, never a
  // cluster's or a user's data); null when they could not be read.
  contexts?: string[] | null;
  // The read was interrupted by its caller (the engine stopping, an effect's
  // own deadline): no answer of the cluster, so never recorded as its failure.
  interrupted?: boolean;
}

// kubectl's supported version skew against its server: one minor version
// either way (the Kubernetes version skew policy). Outside it the client is
// not a tool the adapter's reads can be trusted through (D4 §2.1: a read
// returns the target's own state or unread), so the location is refused
// at its write and every call answers kubectl_version_skew, never acting.
export const KUBECTL_SKEW_MAX = 1;
export function versionSkew(client: string | null, server: string | null): number | null {
  const m = (v: string | null) => (v === null ? null : /^v?([0-9]+)\.([0-9]+)\./.exec(v));
  const c = m(client);
  const s = m(server);
  if (!c || !s) return null;
  if (c[1] !== s[1]) return Number.POSITIVE_INFINITY;
  return Math.abs(Number(c[2]) - Number(s[2]));
}
export const skewReason = (client: string, server: string, skew: number): string =>
  `kubectl ${client} is ${Number.isFinite(skew) ? `${skew} minor versions` : 'a different major version'} from the server ${server}; kubectl is supported within one minor version of its server: pin a kubectl of the server's minor version (or one either side)`;

// The metadata of every object of the three kinds in the namespace: kind,
// name, uid, deletionTimestamp, labels. Never a ConfigMap's data.
export const META_TEMPLATE = '{range .items[*]}{.kind}{"\\t"}{.metadata.name}{"\\t"}{.metadata.uid}{"\\t"}{.metadata.deletionTimestamp}{"\\t"}{.metadata.labels}{"\\n"}{end}';
// The binding read of the kubeconfig: the context's cluster server and its
// certificate authority, nothing of the user's credential.
export const CLUSTER_TEMPLATE = '{.clusters[0].cluster.server}{"\\n"}{.clusters[0].cluster.certificate-authority-data}{"\\n"}';
const KINDS: Record<string, 'configmap' | 'deployment' | 'service'> = { ConfigMap: 'configmap', Deployment: 'deployment', Service: 'service' };
const IMAGE_PULL = ['ErrImagePull', 'ImagePullBackOff', 'InvalidImageName', 'ErrImageNeverPull', 'RegistryUnavailable'];

const sha = (b: Buffer | string): string => createHash('sha256').update(b).digest('hex');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

// The kubeconfig a held deploy secret carries. A secret file holds its
// credential on one line (`--secret-file`), so a kubeconfig is held either
// as one line of JSON (kubectl reads JSON kubeconfigs: `kubectl config view
// --minify --flatten --raw -o json --context <c>`, compacted), or as the
// base64 of the kubeconfig file; the base64 form is decoded in memory, for
// the call's 0600 file only (deploy/credential-state.ts).
export { kubeconfigText };

// A credential that is not ok as the adapter's failure.
export const credentialFailure = (c: CredentialState): Failure => ({ code: `credential_${c.state}` as FailureCode, reason: `the deployment credential ${c.ref} is ${c.state}: ${c.reason ?? 'not usable'}`, action: c.action });

// What kubectl's error says of the call: the cluster not reached, a verb
// refused, an object not found; null for anything else.
export function failureCodeOf(stderr: string): 'cluster_unreachable' | 'forbidden' | 'not_found' | 'context_not_found' | 'credential_rejected' | null {
  if (CONTEXT_MISSING.test(stderr)) return 'context_not_found';
  // The server did not accept the credential: 401 Unauthorized (an expired,
  // revoked or foreign token), or the call taken as system:anonymous.
  if (CREDENTIAL_REJECTED.test(stderr)) return 'credential_rejected';
  if (/\bforbidden\b/i.test(stderr)) return 'forbidden';
  if (/Unable to connect to the server|connection refused|no route to host|i\/o timeout|no such host|TLS handshake timeout|context deadline exceeded|Client\.Timeout|dial tcp|connection reset|server is currently unable/i.test(stderr)) return 'cluster_unreachable';
  if (/\bNotFound\b|\bnot found\b/i.test(stderr)) return 'not_found';
  return null;
}

// What kubectl says when the API server does not accept the credential.
export const CREDENTIAL_REJECTED = /You must be logged in to the server|\(Unauthorized\)|\b401\b.*Unauthorized|User "system:anonymous" cannot/i;

// What kubectl says when --context names no context of the kubeconfig.
export const CONTEXT_MISSING = /cannot locate context|context was not found for specified context|context "[^"\n]*" does not exist/i;

const firstLine = (s: string): string => s.trim().split('\n')[0]?.slice(0, 300) ?? '';

type Call = { ok: true; stdout: string; stderr: string } | { ok: false; failure: 'unavailable' | 'deadline' | 'output_exceeded' | 'aborted'; code: FailureCode | 'not_found' | null; detail: string; contexts?: string[] | null };

interface TargetInfo {
  environment: string;
  project: string;
  adapter: string;
  current: string | null;
  running: { config: string; generation: number | null } | null;
  current_generation: number | null;
  units: Record<string, string>;
  configs: Record<string, KubernetesContent>;
  // A service-mode generation's recorded image, by generation.
  images?: Record<string, { image_digest: string; version: string | null; record: string }>;
}

export interface Located {
  config: string | null;
  content: KubernetesContent;
  loc: KubernetesLocation;
  namespace: string;
  // The adapter qualification's `unreachable` instrument only: the calls of
  // its own environment pointed at a server that does not answer.
  server?: string;
}

export const located = (content: KubernetesContent, config: string | null = null): Located => ({ config, content, loc: content.location, namespace: content.location.namespace });

// The refusal's words when the location's context is not in its kubeconfig:
// the context names it holds, names only.
export const contextMissing = (l: Located, contexts: string[] | null): string =>
  `the kubeconfig ${l.loc.kubeconfig} holds no context ${JSON.stringify(l.loc.context)}; ${contexts === null ? 'its context names could not be read' : contexts.length === 0 ? 'it holds no context' : `its contexts are ${contexts.map((c) => JSON.stringify(c)).join(', ')}`}`;

interface ObjectRead {
  unit: string;
  kind: 'configmap' | 'deployment' | 'service';
  name: string;
  uid: string;
  deleting: boolean;
  labels: Record<string, string> | null;
}

// A Deployment's rollout read from its JSON and its generation's pods.
export function rolloutOf(dep: Record<string, unknown> | null, pods: Record<string, unknown>[]): {
  status: RolloutStatus;
  failure: Failure | null;
  pod: { name: string; ready: boolean; instance: Instance | null; images: { name: string; digest: string | null }[] } | null;
} {
  const st = isObj(dep?.status) ? (dep!.status as Record<string, unknown>) : {};
  const num = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) ? v : null);
  const conditions = (Array.isArray(st.conditions) ? st.conditions : []).filter(isObj).map((c) => ({
    type: String(c.type ?? ''),
    status: String(c.status ?? ''),
    reason: typeof c.reason === 'string' ? c.reason : null,
    message: typeof c.message === 'string' ? c.message.slice(0, 300) : null,
  }));
  const live = pods.filter((p) => isObj(p.metadata) && !(p.metadata as Record<string, unknown>).deletionTimestamp);
  live.sort((a, b) => String((b.metadata as Record<string, unknown>).creationTimestamp ?? '').localeCompare(String((a.metadata as Record<string, unknown>).creationTimestamp ?? '')));
  const p = live[0] ?? null;
  let pod: { name: string; ready: boolean; instance: Instance | null; images: { name: string; digest: string | null }[] } | null = null;
  let failure: Failure | null = null;
  if (p !== null) {
    const ps = isObj(p.status) ? (p.status as Record<string, unknown>) : {};
    const statuses = [...(Array.isArray(ps.initContainerStatuses) ? ps.initContainerStatuses : []), ...(Array.isArray(ps.containerStatuses) ? ps.containerStatuses : [])].filter(isObj);
    const images = statuses.map((c) => ({ name: String(c.name ?? ''), digest: /sha256:[0-9a-f]{64}/.exec(String(c.imageID ?? ''))?.[0] ?? null }));
    const app = (Array.isArray(ps.containerStatuses) ? ps.containerStatuses : []).filter(isObj).find((c) => c.name === 'app');
    const running = isObj(app?.state) && isObj((app!.state as Record<string, unknown>).running) ? ((app!.state as Record<string, unknown>).running as Record<string, unknown>) : null;
    const started = running && typeof running.startedAt === 'string' ? Date.parse(running.startedAt) : NaN;
    const ready = app?.ready === true && running !== null;
    pod = { name: String((p.metadata as Record<string, unknown>).name ?? ''), ready, instance: Number.isFinite(started) ? { pid: 1, start_time: Math.floor(started / 1000) } : null, images };
    for (const c of statuses) {
      const waiting = isObj(c.state) && isObj((c.state as Record<string, unknown>).waiting) ? ((c.state as Record<string, unknown>).waiting as Record<string, unknown>) : null;
      if (waiting && IMAGE_PULL.includes(String(waiting.reason))) {
        failure = { code: 'image_pull_failed', reason: `the container ${String(c.name)} cannot pull its image (${String(waiting.reason)}${typeof waiting.message === 'string' ? `: ${waiting.message.slice(0, 200)}` : ''})` };
        break;
      }
    }
  }
  const progressing = conditions.find((c) => c.type === 'Progressing');
  if (failure === null && progressing?.status === 'False' && progressing.reason === 'ProgressDeadlineExceeded') {
    failure = { code: 'rollout_timeout', reason: `the rollout did not progress within its deadline (ProgressDeadlineExceeded${progressing.message ? `: ${progressing.message}` : ''})` };
  }
  const meta = isObj(dep?.metadata) ? (dep!.metadata as Record<string, unknown>) : {};
  const observed = num(st.observedGeneration);
  const available =
    dep !== null &&
    conditions.some((c) => c.type === 'Available' && c.status === 'True') &&
    (num(st.availableReplicas) ?? 0) >= 1 &&
    (num(st.updatedReplicas) ?? 0) >= 1 &&
    observed !== null &&
    observed >= (num(meta.generation) ?? 1) &&
    pod !== null &&
    pod.ready;
  const phase: RolloutStatus['phase'] = dep === null ? 'unknown' : failure !== null ? 'failed' : available ? 'available' : 'progressing';
  return {
    status: {
      phase,
      observed_generation: observed,
      updated_replicas: num(st.updatedReplicas),
      available_replicas: num(st.availableReplicas),
      conditions,
      pod: pod ? { phase: p && isObj(p.status) ? (String((p.status as Record<string, unknown>).phase ?? '') || null) : null, images: pod.images } : null,
    },
    failure,
    pod,
  };
}

export class KubernetesAdapter implements DeploymentAdapter {
  readonly id = 'kubernetes';
  get version(): string {
    return adapterVersion('kubernetes')!;
  }
  readonly reach = 'service_link' as const;
  readonly identityMethod = 'tree_digest';
  // Polling interval while a rollout is read (shorter in the tests).
  pollMs = 1000;

  constructor(private readonly rt: KubeRuntime) {}

  private get readMs(): number {
    return this.rt.config.values.adapter_read_deadline * 1000;
  }
  private get effectMs(): number {
    return this.rt.config.values.adapter_effect_deadline * 1000;
  }
  private get outputBytes(): number {
    return this.rt.config.values.adapter_output_max_bytes;
  }

  // ---- kubectl --------------------------------------------------------------------------------

  // ---- what this adapter can serve a relay with, reported to the store (row M655) --------------

  // Set by the release operator at start: how the facts below reach the
  // store worker's memory (store/transitions/settings.ts KubernetesHost),
  // the one source the preview verdict and the relay route read. null: an
  // adapter made for one call (deploy/commands.ts kubernetesOf) reports
  // nothing.
  reporter: ((facts: { present?: boolean; credentials?: Record<string, CredentialState>; kubectl?: Record<string, string | null> }) => Promise<unknown>) | null = null;
  // Every pinned kubectl checked since this start, by kubectlKey: why it
  // cannot be used, or null.
  private readonly pins = new Map<string, string | null>();
  // The deploy credentials this adapter has found the API server rejecting.
  private readonly rejectedRefs = new Set<string>();

  private report(facts: Parameters<NonNullable<KubernetesAdapter['reporter']>>[0]): void {
    if (this.reporter === null) return;
    void this.reporter(facts).catch((err) => log('kubernetes host', err));
  }

  // Everything at once: the adapter present, the deploy credentials as the
  // main thread reads them now, the kubectl checked so far.
  reportHost(): void {
    this.report({ present: true, credentials: credentialStates(this.rt.home), kubectl: Object.fromEntries(this.pins) });
  }

  // The deploy credentials as the main thread reads them now (after a
  // registration, a rejection or an acceptance after one).
  reportCredentials(): void {
    this.report({ credentials: credentialStates(this.rt.home) });
  }

  private readonly hashed = new Map<string, string>();
  // The pinned kubectl: null when it is the configured file, otherwise why
  // not. A change from what was last found is reported.
  pinned(k: { path: string; sha256: string }): string | null {
    const why = this.pinCheck(k);
    const key = kubectlKey(k);
    if (!this.pins.has(key) || this.pins.get(key) !== why) {
      this.pins.set(key, why);
      this.report({ kubectl: Object.fromEntries(this.pins) });
    }
    return why;
  }

  private pinCheck(k: { path: string; sha256: string }): string | null {
    let st;
    try {
      st = statSync(k.path);
    } catch {
      return `kubectl ${k.path} is not a file on this host`;
    }
    if (!st.isFile()) return `kubectl ${k.path} is not a file on this host`;
    const key = `${k.path}:${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}`;
    let digest = this.hashed.get(key);
    if (digest === undefined) {
      try {
        digest = sha(readFileSync(k.path));
      } catch {
        return `kubectl ${k.path} cannot be read`;
      }
      this.hashed.set(key, digest);
    }
    return digest === k.sha256 ? null : `kubectl ${k.path} is not the pinned binary (its SHA-256 is not ${k.sha256})`;
  }

  private kubectlHome(): string {
    const dir = join(this.rt.home, 'run', 'kubectl-home');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  // The held kubeconfig, written for one call (0600, exclusive), and its
  // removal. null: the engine does not hold it.
  private kubeconfigFile(ref: string): { path: string; remove: () => void } | null {
    const held = heldSecret(ref);
    if (held === null) return null;
    const value = kubeconfigText(held);
    const run = join(this.rt.home, 'run');
    mkdirSync(run, { recursive: true, mode: 0o700 });
    const path = join(run, `kc-${randomBytes(8).toString('hex')}.kubeconfig`);
    writeFileSync(path, value, { mode: 0o600, flag: 'wx' });
    return { path, remove: () => rmSync(path, { force: true }) };
  }

  private prefix(l: Located, file: string, ms: number, namespaced: boolean): string[] {
    return [`--kubeconfig=${file}`, `--context=${l.loc.context}`, ...(l.server ? [`--server=${l.server}`] : []), `--request-timeout=${Math.max(1, Math.ceil(ms / 1000))}s`, ...(namespaced ? [`--namespace=${l.namespace}`] : [])];
  }

  // One kubectl call for a location. Never throws.
  async kubectl(l: Located, args: string[], o: { ms?: number; signal?: AbortSignal | undefined; input?: string; namespaced?: boolean; outputBytes?: number } = {}): Promise<Call> {
    const ms = o.ms ?? this.readMs;
    // M658 (b): the adapter never writes the application's data objects.
    const writes = ['create', 'apply', 'patch', 'delete', 'replace', 'edit', 'scale', 'label', 'annotate'];
    if (writes.includes(args[0] ?? '') && (args.some((a) => DATA_RESOURCES.some((r) => a === r || a.startsWith(`${r}/`) || a.split(',').includes(r))) || /^kind:\s*(Secret|PersistentVolumeClaim|StatefulSet)\s*$/m.test(o.input ?? '') || /\/(secrets|persistentvolumeclaims|statefulsets)\//.test(args.join(' ')))) {
      return { ok: false, failure: 'unavailable', code: null, detail: `kubectl ${args[0]} on a Secret, PersistentVolumeClaim or StatefulSet is never issued by the engine` };
    }
    const pin = this.pinned(l.content.kubectl);
    if (pin !== null) return { ok: false, failure: 'unavailable', code: null, detail: pin };
    let file: { path: string; remove: () => void } | null;
    try {
      file = this.kubeconfigFile(l.loc.kubeconfig);
    } catch (err) {
      return { ok: false, failure: 'unavailable', code: null, detail: `the kubeconfig could not be written for the call: ${(err as Error).message}` };
    }
    if (file === null) {
      const c = credentialState(this.rt.home, l.loc.kubeconfig);
      return { ok: false, failure: 'unavailable', code: c.state === 'ok' ? null : (`credential_${c.state}` as FailureCode), detail: `the kubeconfig ${l.loc.kubeconfig} is not held by this engine: ${c.reason ?? 'not held'}; ${c.action ?? ''}`.trim() };
    }
    let r: KubectlResult;
    try {
      r = await runKubectl(l.content.kubectl.path, [...this.prefix(l, file.path, ms, o.namespaced !== false), ...args], {
        home: this.kubectlHome(),
        timeoutMs: ms + 2000,
        outputBytes: o.outputBytes ?? this.outputBytes,
        signal: o.signal,
        ...(o.input !== undefined ? { input: o.input } : {}),
      });
    } finally {
      file.remove();
    }
    if (!r.ok) return { ok: false, failure: r.failure, code: r.failure === 'deadline' ? 'cluster_unreachable' : null, detail: redactText(r.detail) };
    if (r.code !== 0) {
      const code = failureCodeOf(r.stderr);
      // On every call: a context the kubeconfig does not hold is said so,
      // with the names it does hold (names only).
      if (code === 'context_not_found' && args[0] !== 'config') {
        const contexts = await this.contextsOf(l);
        return { ok: false, failure: 'unavailable', code, detail: contextMissing(l, contexts), contexts };
      }
      const detail = redactText(`kubectl ${args[0] ?? ''} exit ${r.code}: ${firstLine(r.stderr)}`);
      // The location's credential is then `rejected` until a new value is
      // registered (setup/deploy-secrets.ts), and every call says so.
      if (code === 'credential_rejected') {
        markCredentialRejected(l.loc.kubeconfig, firstLine(r.stderr));
        this.rejectedRefs.add(l.loc.kubeconfig);
        this.reportCredentials();
        const c = credentialState(this.rt.home, l.loc.kubeconfig);
        return { ok: false, failure: 'unavailable', code, detail: `${detail}; the API server does not accept the credential ${l.loc.kubeconfig}: ${c.action ?? 'register a new kubeconfig'}` };
      }
      return { ok: false, failure: 'unavailable', code, detail };
    }
    // The server answered this credential (a `config` call reaches none).
    if (args[0] !== 'config') {
      markCredentialAccepted(l.loc.kubeconfig);
      if (this.rejectedRefs.delete(l.loc.kubeconfig)) this.reportCredentials();
    }
    return { ok: true, stdout: r.stdout, stderr: r.stderr };
  }

  // The context names of the location's kubeconfig (`kubectl config
  // get-contexts -o name`, which reads the file only and prints names only).
  // null: not read.
  async contextsOf(l: Located): Promise<string[] | null> {
    const pin = this.pinned(l.content.kubectl);
    if (pin !== null) return null;
    let file: { path: string; remove: () => void } | null;
    try {
      file = this.kubeconfigFile(l.loc.kubeconfig);
    } catch {
      return null;
    }
    if (file === null) return null;
    try {
      const r = await runKubectl(l.content.kubectl.path, [`--kubeconfig=${file.path}`, 'config', 'get-contexts', '-o', 'name'], { home: this.kubectlHome(), timeoutMs: this.readMs + 2000, outputBytes: 65536 });
      if (!r.ok || r.code !== 0) return null;
      return r.stdout.split('\n').map((x) => x.trim()).filter((x) => x !== '');
    } finally {
      file.remove();
    }
  }

  // null while the location's context is one of its kubeconfig's.
  async contextFailure(l: Located): Promise<Failure | null> {
    const contexts = await this.contextsOf(l);
    if (contexts === null) return null; // not read here: the call that follows says what it finds
    return contexts.includes(l.loc.context) ? null : { code: 'context_not_found', reason: contextMissing(l, contexts), contexts };
  }

  // The client's and the server's versions (`kubectl version -o json`).
  async versions(l: Located, signal?: AbortSignal): Promise<{ client: string | null; server: string } | Failure> {
    const v = await this.json(l, ['version'], { namespaced: false, signal });
    if ('failed' in v) {
      if (v.failed.failure === 'aborted') return { code: 'cluster_unreachable', reason: v.failed.detail, interrupted: true };
      if (v.failed.code === 'context_not_found') return { code: 'context_not_found', reason: v.failed.detail, contexts: v.failed.contexts ?? null };
      if (v.failed.code !== null && v.failed.code.startsWith('credential_')) return { code: v.failed.code as FailureCode, reason: v.failed.detail, action: credentialState(this.rt.home, l.loc.kubeconfig).action };
      return { code: 'cluster_unreachable', reason: v.failed.detail };
    }
    const sv = isObj(v.ok.serverVersion) ? v.ok.serverVersion.gitVersion : null;
    const cv = isObj(v.ok.clientVersion) ? v.ok.clientVersion.gitVersion : null;
    if (typeof sv !== 'string') return { code: 'cluster_unreachable', reason: 'kubectl version read no server version' };
    return { client: typeof cv === 'string' ? cv : null, server: sv };
  }

  // The skew between this location's kubectl and its server: null within
  // the supported skew, a Failure outside it or when it cannot be read.
  async skewFailure(l: Located, signal?: AbortSignal): Promise<Failure | null> {
    const v = await this.versions(l, signal);
    if ('code' in v) return v;
    const skew = versionSkew(v.client, v.server);
    if (skew === null) return { code: 'kubectl_version_skew', reason: `the versions of kubectl (${v.client ?? 'unread'}) and its server (${v.server}) could not be compared` };
    return skew > KUBECTL_SKEW_MAX ? { code: 'kubectl_version_skew', reason: skewReason(v.client!, v.server, skew) } : null;
  }

  private async json(l: Located, args: string[], o: { signal?: AbortSignal | undefined; namespaced?: boolean } = {}): Promise<{ ok: Record<string, unknown> } | { failed: Call & { ok: false } }> {
    const r = await this.kubectl(l, [...args, '-o', 'json'], o);
    if (!r.ok) return { failed: r };
    try {
      const v = JSON.parse(r.stdout) as unknown;
      if (!isObj(v)) throw new Error('not an object');
      return { ok: v };
    } catch {
      return { failed: { ok: false, failure: 'unavailable', code: null, detail: `kubectl ${args[0] ?? ''}: its output is not JSON` } };
    }
  }

  // A long-running kubectl (port-forward) with the kubeconfig kept for its
  // lifetime and removed at its exit.
  private spawnKubectl(l: Located, args: string[]): { child: ChildProcess; exited: Promise<number | null> } | { why: string } {
    const pin = this.pinned(l.content.kubectl);
    if (pin !== null) return { why: pin };
    let file: { path: string; remove: () => void } | null;
    try {
      file = this.kubeconfigFile(l.loc.kubeconfig);
    } catch (err) {
      return { why: (err as Error).message };
    }
    if (file === null) return { why: `the kubeconfig ${l.loc.kubeconfig} is not held by this engine` };
    let child: ChildProcess;
    try {
      child = startKubectl(l.content.kubectl.path, [...this.prefix(l, file.path, this.readMs, true), ...args], { home: this.kubectlHome() });
    } catch (err) {
      file.remove();
      return { why: (err as Error).message };
    }
    const remove = file.remove;
    const exited = new Promise<number | null>((resolve) => {
      child.on('error', () => undefined);
      child.on('close', (code) => {
        remove();
        resolve(code);
      });
    });
    return { child, exited };
  }

  // A port-forward to `target` (pod/<name> or service/<name>) on
  // 127.0.0.1:`local` (0: kubectl picks), ready when kubectl says it
  // forwards. Resolves with the bound port, or why not ('in_use' when the
  // local port is taken).
  async portForward(l: Located, target: string, local: number, remote: number | string, ms: number): Promise<{ child: ChildProcess; exited: Promise<number | null>; port: number } | { why: string; inUse?: boolean }> {
    const s = this.spawnKubectl(l, ['port-forward', target, '--address=127.0.0.1', `${local}:${remote}`]);
    if ('why' in s) return s;
    const { child, exited } = s;
    let out = '';
    let err = '';
    const ready = await new Promise<{ port: number } | { why: string; inUse?: boolean }>((resolve) => {
      const timer = setTimeout(() => resolve({ why: `kubectl port-forward said nothing within ${ms} ms` }), ms);
      child.stdout?.on('data', (c: Buffer) => {
        if (out.length < 65536) out += c.toString('utf8');
        const m = /Forwarding from 127\.0\.0\.1:(\d+) ->/.exec(out);
        if (m) {
          clearTimeout(timer);
          resolve({ port: Number(m[1]) });
        }
      });
      child.stderr?.on('data', (c: Buffer) => {
        if (err.length < 65536) err += c.toString('utf8');
      });
      void exited.then((code) => {
        clearTimeout(timer);
        const inUse = /address already in use/i.test(err);
        resolve({ why: redactText(`kubectl port-forward ended (exit ${code ?? 'signal'}): ${firstLine(err) || 'no message'}`), ...(inUse ? { inUse: true } : {}) });
      });
    });
    if ('why' in ready) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      return ready;
    }
    return { child, exited, port: ready.port };
  }

  // A child of this adapter ended through its own handle: TERM, then KILL.
  static async end(child: ChildProcess, exited: Promise<unknown>): Promise<void> {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    const t = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }, 1000);
    await exited;
    clearTimeout(t);
  }

  // ---- the location and its binding (SHAPES.md §2) ------------------------------------------

  // What the location reaches now: the cluster's server, its certificate
  // authority's SHA-256 and the kube-system namespace's UID.
  async readCluster(l: Located, signal?: AbortSignal): Promise<{ ok: { server: string; ca_sha256: string; id: string } } | Failure | { code: 'unbindable'; reason: string }> {
    const ctx = await this.contextFailure(l);
    if (ctx !== null) return ctx;
    const v = await this.kubectl(l, ['config', 'view', '--minify', '--raw', '-o', `jsonpath=${CLUSTER_TEMPLATE}`], { namespaced: false, signal });
    if (!v.ok) {
      if (v.failure === 'aborted') return { code: 'cluster_unreachable', reason: v.detail, interrupted: true };
      if (v.failure === 'unavailable' && v.code === null && /context|does not exist|not found/i.test(v.detail)) return { code: 'unbindable', reason: `the kubeconfig names no context ${JSON.stringify(l.loc.context)} (${v.detail})` };
      return { code: 'unbindable', reason: v.detail };
    }
    const [server = '', ca = ''] = v.stdout.split('\n').map((x) => x.trim());
    if (!/^https:\/\//.test(server)) return { code: 'unbindable', reason: `the context's cluster names no https server (${JSON.stringify(server.slice(0, 100))})` };
    if (ca === '') return { code: 'unbindable', reason: "the context's cluster carries no certificate-authority-data: the cluster cannot be bound to its certificate authority" };
    let caBytes: Buffer;
    try {
      caBytes = Buffer.from(ca, 'base64');
    } catch {
      return { code: 'unbindable', reason: 'the certificate-authority-data does not decode' };
    }
    const u = await this.kubectl(l, ['get', 'namespace', 'kube-system', '-o', 'jsonpath={.metadata.uid}'], { namespaced: false, signal });
    if (!u.ok) {
      if (u.failure === 'aborted') return { code: 'cluster_unreachable', reason: u.detail, interrupted: true };
      if (u.code === 'forbidden') return { code: 'forbidden', reason: `reading the kube-system namespace (the cluster's identity) was refused: ${u.detail}` };
      if (u.code !== null && u.code.startsWith('credential_')) return { code: u.code as FailureCode, reason: u.detail, action: credentialState(this.rt.home, l.loc.kubeconfig).action };
      return { code: 'cluster_unreachable', reason: `the cluster at ${server} was not reached: ${u.detail}` };
    }
    const id = u.stdout.trim();
    if (!/^[0-9a-f-]{36}$/.test(id)) return { code: 'cluster_unreachable', reason: 'the kube-system namespace UID could not be read' };
    return { ok: { server, ca_sha256: sha(caBytes), id } };
  }

  // The binding re-read before a call acts: null while it holds. Every call:
  // the context is the kubeconfig's, the cluster the one bound, and kubectl
  // within the supported skew of its server.
  async bound(l: Located, signal?: AbortSignal): Promise<Failure | null> {
    const c = await this.readCluster(l, signal);
    if (!('ok' in c)) return c.code === 'unbindable' ? { code: 'location_mismatch', reason: c.reason } : c;
    const skew = await this.skewFailure(l, signal);
    if (skew !== null) return skew;
    const b = l.loc.cluster;
    if (!b) return { code: 'location_mismatch', reason: 'the location was never bound to a cluster' };
    const diff = (['server', 'ca_sha256', 'id'] as const).filter((k) => b[k] !== c.ok[k]);
    if (diff.length > 0) return { code: 'location_mismatch', reason: `the location ${l.loc.name} now reaches another cluster: its ${diff.join(', ')} differ from the binding recorded at its configuration (${diff.map((k) => `${k} ${c.ok[k]} not ${b[k]}`).join('; ')})` };
    return null;
  }

  private async record(env: string, x: { status?: RolloutStatus | null; failure: Failure | null; operation?: string }): Promise<void> {
    // An interrupted read is the engine's own, never the cluster's answer.
    if (x.failure?.interrupted === true) return;
    const failure = x.failure ? { code: x.failure.code, reason: x.failure.reason, at: new Date().toISOString(), ...(x.operation ? { operation: x.operation } : {}) } : null;
    await this.rt.engine('deploy.cluster_read', { environment: env, ...(x.status !== undefined ? { status: x.status } : {}), failure }).catch((err) => log('kubernetes read', err, { environment: env }));
  }

  private async info(env: string): Promise<TargetInfo | null> {
    return this.rt.read<TargetInfo | null>('deploy.kubernetes_target', { environment: env });
  }

  // The environments of a running adapter qualification whose calls are
  // pointed at a server that does not answer (deploy/kubernetes-qualify.ts:
  // `unreadable`, `not_issued`, `receipt_lost`'s control). Nothing else.
  readonly unreachable = new Set<string>();

  private locate(info: TargetInfo, by: { config?: string | null; unit?: string; running?: boolean }): Located | null {
    const off = this.unreachable.has(info.environment) ? 'https://127.0.0.1:1' : undefined;
    const pick = (id: string | null | undefined): Located | null => {
      const c = id ? info.configs[id] : undefined;
      return c && c.adapter === 'kubernetes' && c.location ? { ...located(c, id!), ...(off ? { server: off } : {}) } : null;
    };
    if (by.config) return pick(by.config);
    if (by.unit && info.units[by.unit]) return pick(info.units[by.unit]);
    if (by.running && info.running) return pick(info.running.config) ?? pick(info.current);
    return pick(info.current);
  }

  // ---- the inventory (D4 §2.4) --------------------------------------------------------------

  // Every object of the environment in the namespace (by its label), and
  // every object bearing a name in `known` (one without the environment's
  // labels read `foreign:<kind>/<name>`); the environment's Deployments and
  // pods. null: a read failed (unknown, never empty).
  async inventory(l: Located, env: string, known: readonly string[], signal?: AbortSignal): Promise<{ entries: InventoryEntry[]; objects: ObjectRead[]; deployments: Map<string, Record<string, unknown>>; pods: Record<string, unknown>[] } | Failure | { code: null; reason: string }> {
    const meta = await this.kubectl(l, ['get', 'configmaps,deployments.apps,services', '-o', `jsonpath=${META_TEMPLATE}`], { signal });
    if (!meta.ok) return meta.code === 'cluster_unreachable' || meta.code === 'forbidden' ? { code: meta.code, reason: meta.detail } : { code: null, reason: meta.detail };
    const deps = await this.json(l, ['get', 'deployments.apps', '-l', selectorText(env)], { signal });
    if ('failed' in deps) return deps.failed.code === 'cluster_unreachable' || deps.failed.code === 'forbidden' ? { code: deps.failed.code, reason: deps.failed.detail } : { code: null, reason: deps.failed.detail };
    const pods = await this.json(l, ['get', 'pods', '-l', selectorText(env)], { signal });
    if ('failed' in pods) return pods.failed.code === 'cluster_unreachable' || pods.failed.code === 'forbidden' ? { code: pods.failed.code, reason: pods.failed.detail } : { code: null, reason: pods.failed.detail };
    const deployments = new Map<string, Record<string, unknown>>();
    for (const d of Array.isArray(deps.ok.items) ? deps.ok.items : []) if (isObj(d) && isObj(d.metadata)) deployments.set(String(d.metadata.name), d);
    const podList = (Array.isArray(pods.ok.items) ? pods.ok.items : []).filter(isObj);
    const objects: ObjectRead[] = [];
    const entries: InventoryEntry[] = [];
    for (const line of meta.stdout.split('\n')) {
      if (line.trim() === '') continue;
      const [kindName = '', name = '', uid = '', deletion = '', labelsText = ''] = line.split('\t');
      const kind = KINDS[kindName];
      if (!kind) continue;
      const unit = `${kind}/${name}`;
      let labels: Record<string, string> | null = null;
      if (labelsText.trim() !== '') {
        try {
          const v = JSON.parse(labelsText) as unknown;
          labels = isObj(v) ? (Object.fromEntries(Object.entries(v).map(([k, x]) => [k, String(x)])) as Record<string, string>) : null;
        } catch {
          labels = null;
        }
      } else labels = {};
      const ours = labels !== null && labels[L_ENV] === env;
      if (!ours && !known.includes(unit)) continue;
      const deleting = deletion.trim() !== '';
      objects.push({ unit, kind, name, uid, deleting, labels });
      const parsed = parseObject(unit);
      const consistent = ours && parsed !== null && parsed.environment === env && labels![L_GEN] === String(parsed.generation) && labels![MANAGED_BY] === 'surety';
      if (labels === null) {
        entries.push({ resource: known.includes(unit) ? unit : `foreign:${unit}`, kind: 'unit', recorded: false, state: 'unread', pendingJob: deleting, generation: 'unread' });
        continue;
      }
      if (!consistent) {
        entries.push({ resource: `foreign:${unit}`, kind: 'unit', recorded: false, state: 'present', pendingJob: deleting, generation: null, invocation_id: null });
        continue;
      }
      let state = 'present';
      if (kind === 'deployment') {
        const r = rolloutOf(deployments.get(name) ?? null, podList.filter((p) => isObj(p.metadata) && isObj((p.metadata as Record<string, unknown>).labels) && ((p.metadata as Record<string, unknown>).labels as Record<string, unknown>)[L_GEN] === String(parsed!.generation)));
        state = r.status.phase === 'available' ? 'active' : r.status.phase === 'failed' ? 'failed' : r.status.phase === 'progressing' ? 'activating' : 'unread';
      }
      entries.push({ resource: unit, kind: 'unit', recorded: known.includes(unit), state, pendingJob: deleting, generation: parsed!.generation, invocation_id: null, cgroup: null });
    }
    return { entries, objects, deployments, pods: podList };
  }

  private rolloutOfGeneration(inv: { deployments: Map<string, Record<string, unknown>>; pods: Record<string, unknown>[] }, env: string, g: number): ReturnType<typeof rolloutOf> | null {
    const dep = inv.deployments.get(objectBase(env, g)) ?? null;
    if (dep === null) return null;
    const pods = inv.pods.filter((p) => isObj(p.metadata) && isObj((p.metadata as Record<string, unknown>).labels) && ((p.metadata as Record<string, unknown>).labels as Record<string, unknown>)[L_GEN] === String(g));
    return rolloutOf(dep, pods);
  }

  // ---- identity, through a port-forward to the pod (SHAPES.md §3) --------------------------

  // The pod's identity: the engine's static server's {manifest_digest,
  // files}, or a service-mode app's {artifact_digest, version} (its
  // artifact digest is the tree digest the identity reads compare).
  async identityOf(l: Located, pod: string, port: number, signal?: AbortSignal): Promise<{ manifest_digest: string; files: number | null; version: string | null } | Failure> {
    const got = await this.podJson(l, pod, port, IDENTITY_PATH, signal);
    if ('code' in got) return got;
    const v = got.ok;
    if (typeof v.artifact_digest === 'string' && /^sha256:[0-9a-f]{64}$/.test(v.artifact_digest)) return { manifest_digest: v.artifact_digest, files: null, version: typeof v.version === 'string' ? v.version : null };
    if (typeof v.manifest_digest !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(v.manifest_digest) || !Number.isInteger(v.files)) {
      return { code: 'port_forward_failed', reason: `GET ${IDENTITY_PATH} of ${pod} did not answer {manifest_digest, files} or {artifact_digest, version}` };
    }
    return { manifest_digest: v.manifest_digest, files: v.files as number, version: null };
  }

  // GET `path` of a pod through a port-forward of its own, as JSON.
  async podJson(l: Located, pod: string, port: number, path: string, signal?: AbortSignal): Promise<{ ok: Record<string, unknown> } | Failure> {
    const started = nowMs();
    const pf = await this.portForward(l, `pod/${pod}`, 0, port, this.readMs);
    if ('why' in pf) return { code: 'port_forward_failed', reason: pf.why };
    try {
      const left = Math.max(500, this.readMs - (nowMs() - started));
      const body = await new Promise<string | null>((resolve) => {
        const req = http.request({ host: '127.0.0.1', port: pf.port, path, method: 'GET', agent: false, timeout: left }, (res) => {
          const chunks: Buffer[] = [];
          let n = 0;
          res.on('data', (c: Buffer) => {
            n += c.length;
            if (n > 65536) req.destroy();
            else chunks.push(c);
          });
          res.on('end', () => resolve(res.statusCode === 200 ? Buffer.concat(chunks).toString('utf8') : null));
          res.on('error', () => resolve(null));
        });
        req.on('timeout', () => req.destroy());
        req.on('error', () => resolve(null));
        signal?.addEventListener('abort', () => req.destroy(), { once: true });
        req.end();
      });
      if (body === null) return { code: 'port_forward_failed', reason: `GET ${path} through the port-forward to ${pod} answered nothing readable` };
      const v = JSON.parse(body) as unknown;
      if (!isObj(v)) return { code: 'port_forward_failed', reason: `GET ${path} of ${pod} did not answer a JSON object` };
      return { ok: v };
    } catch (err) {
      return { code: 'port_forward_failed', reason: (err as Error).message };
    } finally {
      await KubernetesAdapter.end(pf.child, pf.exited);
    }
  }

  // ---- deletion of one owned object (D4 §4.6) -----------------------------------------------

  // Delete `unit` of environment `env` only when the read shows it carries
  // the environment's and its generation's labels and is ours; the delete's
  // precondition its UID. Returns what was done.
  async deleteOwned(l: Located, env: string, unit: string, signal?: AbortSignal): Promise<'deleted' | 'absent' | 'gone' | { left: string } | { failed: string }> {
    const o = parseObject(unit);
    if (o === null || o.environment !== env) return { left: `${unit} is not an object name of ${env}` };
    const r = await this.kubectl(l, ['get', RESOURCE[o.kind], '--field-selector', `metadata.name=${o.name}`, '-o', `jsonpath=${META_TEMPLATE}`], { signal });
    if (!r.ok) return { failed: r.detail };
    const line = r.stdout.split('\n').find((x) => x.split('\t')[1] === o.name);
    if (line === undefined) return 'absent';
    const [, , uid = '', deletion = '', labelsText = ''] = line.split('\t');
    let labels: Record<string, unknown> = {};
    try {
      labels = labelsText.trim() === '' ? {} : (JSON.parse(labelsText) as Record<string, unknown>);
    } catch {
      return { left: `${unit}: its labels could not be read; left alone` };
    }
    if (labels[L_ENV] !== env || labels[L_GEN] !== String(o.generation) || labels[MANAGED_BY] !== 'surety') return { left: `${unit} exists without the labels ${L_ENV}=${env}, ${L_GEN}=${o.generation}: not the engine's; left alone` };
    if (deletion.trim() !== '') return 'deleted';
    if (!/^[0-9a-f-]{36}$/.test(uid)) return { left: `${unit}: its uid could not be read; left alone` };
    const body = JSON.stringify({ apiVersion: 'v1', kind: 'DeleteOptions', preconditions: { uid }, propagationPolicy: 'Background' });
    const d = await this.kubectl(l, ['delete', '--raw', apiPath(o.kind, l.namespace, o.name), '-f', '-'], { signal, input: body, namespaced: false });
    if (!d.ok) {
      if (d.code === 'not_found') return 'gone';
      return { failed: d.detail };
    }
    return 'deleted';
  }

  // ---- the effects ----------------------------------------------------------------------------

  async deploy(cap: DeployCapability, signal: AbortSignal): Promise<EffectReceipt> {
    const steps: EffectReceipt['steps'] = [];
    const step = (s: string, d: string) => steps.push({ at: new Date().toISOString(), step: s, detail: d });
    const deadline = nowMs() + this.effectMs;
    const env = cap.environment;
    // The guard: every name, before any call (two objects in service mode,
    // three in static mode; the frozen intent says which, read below).
    const mode = cap.create_units.length === 2 ? 'service' : 'static';
    const expected = objectsOf(env, cap.generation, mode);
    if (cap.create_units.length !== expected.length || expected.some((u) => !cap.create_units.includes(u))) {
      step('guard', `the intent's objects are not generation ${cap.generation}'s (${expected.join(', ')})`);
      return { result: 'refused', steps };
    }
    const cleanup = cap.cleanup ?? [];
    for (const u of [...cap.prior.map((p) => p.unit), ...cleanup]) {
      const why = ownObject(env, u);
      const g = parseObject(u)?.generation ?? cap.generation;
      if (why !== null || g >= cap.generation) {
        step('guard', why ?? `${u} is not of an earlier generation`);
        return { result: 'refused', steps };
      }
    }
    const info = await this.info(env);
    const l = info ? this.locate(info, { config: cap.config_version }) : null;
    if (l === null) {
      step('location', `the configuration ${cap.config_version} is not a kubernetes location`);
      return { result: 'refused', steps };
    }
    const mismatch = await this.bound(l, signal);
    if (mismatch !== null) {
      step(mismatch.code, mismatch.reason);
      await this.record(env, { failure: mismatch, operation: cap.operation });
      return { result: 'not_issued', steps };
    }
    const detail = await this.rt.read<DeployDetail | null>('deploy.detail', { operation: cap.operation });
    const frozen = detail?.frozen;
    if (frozen && mode === 'service') {
      if (!frozen.image || l.content.mode !== 'service') {
        step('intent', 'the operation froze no recorded image for a service-mode location');
        return { result: 'refused', steps };
      }
      return this.deployService(cap, frozen.image, l, info, expected, deadline, steps, signal);
    }
    if (!frozen || !frozen.static || !Array.isArray(frozen.manifest) || frozen.image) {
      step('intent', 'the operation froze no static site');
      return { result: 'refused', steps };
    }
    let tarGz: Buffer;
    let server: string;
    try {
      tarGz = tarGzOfManifest(cap.sealed_path, frozen.manifest as ManifestEntry[]);
      const s = staticServer();
      if (s.digest !== frozen.static.server_digest) {
        step('server', `the engine's static server is ${s.digest}, not the ${frozen.static.server_digest} the intent froze`);
        return { result: 'refused', steps };
      }
      server = readFileSync(s.path, 'utf8');
      if (`sha256:${sha(server)}` !== frozen.static.server_digest) {
        step('server', 'the static server changed while it was read');
        return { result: 'refused', steps };
      }
    } catch (err) {
      step('artifact', (err as Error).message);
      return { result: 'not_issued', steps };
    }
    if (tarGz.length > l.content.artifact_max_bytes) {
      step('artifact_too_large', `the gzipped artifact is ${tarGz.length} bytes, more than artifact_max_bytes (${l.content.artifact_max_bytes})`);
      return { result: 'refused', steps };
    }
    // A name in use is refused, ours or not.
    const before = await this.kubectl(l, ['get', 'configmaps,deployments.apps,services', '-o', `jsonpath=${META_TEMPLATE}`], { signal });
    if (!before.ok) {
      step('read', before.detail);
      if (before.code === 'cluster_unreachable' || before.code === 'forbidden') await this.record(env, { failure: { code: before.code, reason: before.detail }, operation: cap.operation });
      return { result: 'not_issued', steps };
    }
    const taken = before.stdout
      .split('\n')
      .map((x) => x.split('\t'))
      .filter((f) => KINDS[f[0] ?? ''] !== undefined)
      .map((f) => `${KINDS[f[0]!]}/${f[1]}`)
      .filter((u) => expected.includes(u));
    if (taken.length > 0) {
      step('read', `${taken.join(', ')} exists already: a name in use is refused`);
      return { result: 'refused', steps };
    }
    const content = l.content;
    const yaml = toYaml(
      manifestsOf({
        environment: env,
        operation: cap.operation,
        attempt: cap.attempt,
        generation: cap.generation,
        namespace: l.namespace,
        artifactDigest: cap.artifact_digest,
        manifestJson: JSON.stringify(frozen.manifest),
        tarGz,
        server,
        serverDigest: frozen.static.server_digest,
        images: content.images,
        nodeSelector: content.node_selector,
        resources: content.resources,
        port: content.port as number,
        root: frozen.static.root,
        entry: frozen.static.entry,
        env: (content.env as Record<string, string> | undefined) ?? {},
        progressDeadlineSeconds: progressDeadlineOf(this.rt.config.values.adapter_effect_deadline),
      }),
    );
    const applied = await this.kubectl(l, ['apply', '--server-side', '--field-manager=surety', '-f', '-', '-o', 'name'], {
      signal,
      input: yaml,
      ms: Math.max(1000, deadline - nowMs() - 2000),
    });
    step('apply', applied.ok ? `applied: ${applied.stdout.trim().split('\n').join(', ')}` : applied.detail);
    if (!applied.ok) {
      if (applied.code === 'cluster_unreachable' || applied.code === 'forbidden') await this.record(env, { failure: { code: applied.code, reason: applied.detail }, operation: cap.operation });
      // What the apply made, if anything, is for reconcile to say.
      return { result: 'uncertain', steps };
    }
    // The authorized cleanup (earlier attempts' objects of this operation,
    // none of them serving): deleted, owned only.
    let uncertain = false;
    const remove = async (units: readonly string[], what: string): Promise<void> => {
      for (const u of units) {
        const ul = info ? (this.locate(info, { unit: u }) ?? l) : l;
        const d = await this.deleteOwned(ul, env, u, signal);
        step(what, `${u}: ${typeof d === 'string' ? d : 'left' in d ? d.left : `failed: ${d.failed}`}`);
        if (typeof d !== 'string') uncertain = true;
      }
    };
    await remove(cleanup, 'replace');
    // Make before break (D4 §5.2; COMPARISON §1, the defect of
    // build/kubernetes-adapter): the prior generation keeps serving until
    // this generation's Deployment is available. It is deleted (owned only)
    // after that, and never when the rollout fails, is still progressing at
    // the effect's deadline or the effect is aborted: the reconcile read then
    // finds it there and says so (`partial` with the failure class, or
    // `unknown` while progressing), and nothing that served is taken down.
    const priorUnits = cap.prior.map((p) => p.unit);
    const kept = (why: string) => {
      if (priorUnits.length > 0) step('replace', `${priorUnits.join(', ')}: kept serving (${why})`);
    };
    // The rollout, read until available, failed or the deadline.
    for (;;) {
      if (signal.aborted) {
        kept('the effect was aborted before this generation was available');
        return { result: 'uncertain', steps };
      }
      const r = await this.rollout(l, env, cap.generation, signal);
      if (r !== null && !('code' in r)) {
        await this.record(env, { status: r.status, failure: r.failure, operation: cap.operation });
        if (r.status.phase === 'available' && r.pod?.instance) {
          await this.rt.engine('deploy.workload_started', { attempt: cap.attempt, app: { ...r.pod.instance, exe: 'node', exe_sha256: null, argv: kubernetesStart(frozen.static.root, frozen.static.entry) } });
          step('rollout', `available: pod ${r.pod.name}, started at ${r.pod.instance.start_time}`);
          await remove(priorUnits, 'replace');
          return { result: uncertain ? 'uncertain' : 'issued', steps };
        }
        if (r.status.phase === 'failed' && r.failure) {
          step('rollout', `${r.failure.code}: ${r.failure.reason}`);
          kept(`generation ${cap.generation}'s rollout failed`);
          return { result: uncertain ? 'uncertain' : 'issued', steps };
        }
      }
      if (nowMs() > deadline - this.pollMs - 1000) {
        step('rollout', 'still progressing at the effect deadline: the reconcile read takes it up');
        kept(`generation ${cap.generation} is not available yet`);
        return { result: uncertain ? 'uncertain' : 'issued', steps };
      }
      await sleep(this.pollMs);
    }
  }

  // A service-mode generation (the M7 plan §3n M657): its Deployment (the
  // candidate's recorded image by digest) and Service applied server-side,
  // the rollout read until available, failed or the deadline; once
  // available its workload recorded and what it serves read (the image IDs
  // its pods run, /__surety/identity, the schema probe), then the prior
  // generation deleted (make before break, as static mode).
  private async deployService(cap: DeployCapability, image: FrozenImage, l: Located, info: TargetInfo | null, expected: string[], deadline: number, steps: EffectReceipt['steps'], signal: AbortSignal): Promise<EffectReceipt> {
    const step = (s: string, d: string) => steps.push({ at: new Date().toISOString(), step: s, detail: d });
    const env = cap.environment;
    const content = l.content;
    if (image.artifact_digest !== cap.artifact_digest) {
      step('intent', `the recorded image ${image.record} is of artifact ${image.artifact_digest}, not ${cap.artifact_digest}`);
      return { result: 'refused', steps };
    }
    const before = await this.kubectl(l, ['get', 'configmaps,deployments.apps,services', '-o', `jsonpath=${META_TEMPLATE}`], { signal });
    if (!before.ok) {
      step('read', before.detail);
      if (before.code === 'cluster_unreachable' || before.code === 'forbidden') await this.record(env, { failure: { code: before.code, reason: before.detail }, operation: cap.operation });
      return { result: 'not_issued', steps };
    }
    const taken = before.stdout
      .split('\n')
      .map((x) => x.split('\t'))
      .filter((f) => KINDS[f[0] ?? ''] !== undefined)
      .map((f) => `${KINDS[f[0]!]}/${f[1]}`)
      .filter((u) => expected.includes(u));
    if (taken.length > 0) {
      step('read', `${taken.join(', ')} exists already: a name in use is refused`);
      return { result: 'refused', steps };
    }
    const yaml = toYaml(
      serviceManifestsOf({
        environment: env,
        operation: cap.operation,
        attempt: cap.attempt,
        generation: cap.generation,
        namespace: l.namespace,
        artifactDigest: cap.artifact_digest,
        imageRef: image.image_ref,
        imageDigest: image.image_digest,
        imageRecord: image.record,
        nodeSelector: content.node_selector,
        resources: content.resources,
        port: content.port as number,
        env: (content.env as Record<string, string> | undefined) ?? {},
        secretRefs: content.secret_refs ?? [],
        readinessPath: content.readiness_path ?? READINESS_PATH_DEFAULT,
        progressDeadlineSeconds: progressDeadlineOf(this.rt.config.values.adapter_effect_deadline),
      }),
    );
    const applied = await this.kubectl(l, ['apply', '--server-side', '--field-manager=surety', '-f', '-', '-o', 'name'], { signal, input: yaml, ms: Math.max(1000, deadline - nowMs() - 2000) });
    step('apply', applied.ok ? `applied: ${applied.stdout.trim().split('\n').join(', ')}` : applied.detail);
    if (!applied.ok) {
      if (applied.code === 'cluster_unreachable' || applied.code === 'forbidden') await this.record(env, { failure: { code: applied.code, reason: applied.detail }, operation: cap.operation });
      return { result: 'uncertain', steps };
    }
    let uncertain = false;
    const remove = async (units: readonly string[]): Promise<void> => {
      for (const u of units) {
        const ul = info ? (this.locate(info, { unit: u }) ?? l) : l;
        const d = await this.deleteOwned(ul, env, u, signal);
        step('replace', `${u}: ${typeof d === 'string' ? d : 'left' in d ? d.left : `failed: ${d.failed}`}`);
        if (typeof d !== 'string') uncertain = true;
      }
    };
    await remove(cap.cleanup ?? []);
    const priorUnits = cap.prior.map((p) => p.unit);
    const kept = (why: string) => {
      if (priorUnits.length > 0) step('replace', `${priorUnits.join(', ')}: kept serving (${why})`);
    };
    // In service mode the prior generation is kept serving until this one is
    // verified (M657 (c)): removed by the Release Operator after the round.
    for (;;) {
      if (signal.aborted) {
        kept('the effect was aborted before this generation was available');
        return { result: 'uncertain', steps };
      }
      const r = await this.rollout(l, env, cap.generation, signal);
      if (r !== null && !('code' in r)) {
        await this.record(env, { status: r.status, failure: r.failure, operation: cap.operation });
        if (r.status.phase === 'available' && r.pod?.instance) {
          await this.rt.engine('deploy.workload_started', { attempt: cap.attempt, app: { ...r.pod.instance, exe: image.image_ref, exe_sha256: null, argv: [] } });
          step('rollout', `available: pod ${r.pod.name}, started at ${r.pod.instance.start_time}`);
          const facts = await this.workloadFacts(l, env, cap.generation, signal);
          await this.rt.engine('deploy.workload_facts', { attempt: cap.attempt, facts });
          step('workload', `image ${facts.image_digest ?? 'unread'}, identity ${facts.artifact_digest ?? 'unread'}, version ${facts.version ?? 'unread'}${facts.schema ? `, schema ${JSON.stringify(facts.schema)}` : ''}`);
          kept(`generation ${cap.generation} is available; the prior is removed once it is verified`);
          return { result: uncertain ? 'uncertain' : 'issued', steps };
        }
        if (r.status.phase === 'failed' && r.failure) {
          step('rollout', `${r.failure.code}: ${r.failure.reason}`);
          kept(`generation ${cap.generation}'s rollout failed`);
          return { result: uncertain ? 'uncertain' : 'issued', steps };
        }
      }
      if (nowMs() > deadline - this.pollMs - 1000) {
        step('rollout', 'still progressing at the effect deadline: the reconcile read takes it up');
        kept(`generation ${cap.generation} is not available yet`);
        return { result: uncertain ? 'uncertain' : 'issued', steps };
      }
      await sleep(this.pollMs);
    }
  }

  // What a service-mode generation serves, read once its rollout is
  // available (M657, M659): the image ID digest of every running pod's app
  // container (one digest when they agree; null and `image_ids` listing
  // them otherwise), the app's /__surety/identity {artifact_digest,
  // version}, and, with `migration_probe` configured, the schema facts the
  // app serves there. Unread is null, never a value.
  async workloadFacts(l: Located, env: string, generation: number, signal?: AbortSignal): Promise<WorkloadFacts> {
    const facts: WorkloadFacts = { generation, image_digest: null, image_ids: [], artifact_digest: null, version: null, schema: null, read_at: new Date().toISOString(), unread: [] };
    const pods = await this.json(l, ['get', 'pods', '-l', selectorText(env, generation)], { signal });
    if ('failed' in pods) {
      facts.unread.push(`pods: ${pods.failed.detail}`);
      return facts;
    }
    const items = (Array.isArray(pods.ok.items) ? pods.ok.items : []).filter(isObj).filter((p) => isObj(p.metadata) && !(p.metadata as Record<string, unknown>).deletionTimestamp);
    const ids = items.map((p) => {
      const cs = (Array.isArray((p.status as Record<string, unknown> | undefined)?.containerStatuses) ? ((p.status as Record<string, unknown>).containerStatuses as unknown[]) : []).filter(isObj);
      const app = cs.find((c) => c.name === 'app');
      return /sha256:[0-9a-f]{64}/.exec(String(app?.imageID ?? ''))?.[0] ?? null;
    });
    facts.image_ids = ids.filter((x): x is string => x !== null);
    if (ids.length > 0 && ids.every((x) => x !== null && x === ids[0])) facts.image_digest = ids[0]!;
    else facts.unread.push(ids.length === 0 ? 'no pod of the generation is read' : 'the pods run different images, or one is unread');
    const r = rolloutOf({ status: {}, metadata: {} }, items);
    if (!r.pod?.ready) {
      facts.unread.push('no ready pod to read the identity of');
      return facts;
    }
    const id = await this.podJson(l, r.pod.name, l.content.port as number, IDENTITY_PATH, signal);
    if ('code' in id) facts.unread.push(`identity: ${id.reason}`);
    else {
      if (typeof id.ok.artifact_digest === 'string') facts.artifact_digest = id.ok.artifact_digest;
      if (typeof id.ok.version === 'string') facts.version = id.ok.version;
    }
    if (l.content.migration_probe) {
      const sc = await this.podJson(l, r.pod.name, l.content.port as number, l.content.migration_probe, signal);
      if ('code' in sc) facts.unread.push(`schema: ${sc.reason}`);
      else facts.schema = sc.ok;
    }
    return facts;
  }

  // Delete owned objects of an environment by name, label and UID (the
  // service mode's settle after a decided round). true when every one is
  // deleted or already gone.
  async removeOwned(env: string, units: readonly string[]): Promise<boolean> {
    const info = await this.info(env);
    if (info === null) return false;
    let ok = true;
    for (const u of units) {
      if (ownObject(env, u) !== null) return false;
      const l = this.locate(info, { unit: u }) ?? this.locate(info, { running: true });
      if (l === null) return false;
      const d = await this.deleteOwned(l, env, u);
      if (typeof d !== 'string') ok = false;
    }
    return ok;
  }

  // One generation's rollout, read: its Deployment and its pods.
  async rollout(l: Located, env: string, g: number, signal?: AbortSignal): Promise<ReturnType<typeof rolloutOf> | Failure | null> {
    const dep = await this.json(l, ['get', 'deployments.apps', objectBase(env, g)], { signal });
    if ('failed' in dep) {
      if (dep.failed.code === 'not_found') return null;
      return { code: dep.failed.code === 'forbidden' ? 'forbidden' : 'cluster_unreachable', reason: dep.failed.detail };
    }
    const pods = await this.json(l, ['get', 'pods', '-l', selectorText(env, g)], { signal });
    if ('failed' in pods) return { code: pods.failed.code === 'forbidden' ? 'forbidden' : 'cluster_unreachable', reason: pods.failed.detail };
    return rolloutOf(dep.ok, (Array.isArray(pods.ok.items) ? pods.ok.items : []).filter(isObj));
  }

  async teardown(cap: TeardownCapability, signal: AbortSignal): Promise<EffectReceipt> {
    const steps: EffectReceipt['steps'] = [];
    const step = (s: string, d: string) => steps.push({ at: new Date().toISOString(), step: s, detail: d });
    const env = cap.environment;
    for (const u of cap.stop_units) {
      const why = ownObject(env, u, cap.stop_units);
      if (why !== null) {
        step('guard', why);
        return { result: 'refused', steps };
      }
    }
    const info = await this.info(env);
    if (info === null) {
      step('location', 'the environment is not known');
      return { result: 'refused', steps };
    }
    let uncertain = false;
    let reached = false;
    const checked = new Set<string>();
    for (const u of cap.stop_units) {
      const l = this.locate(info, { unit: u }) ?? this.locate(info, { running: true });
      if (l === null) {
        step('left', `${u}: no kubernetes location is recorded for it`);
        uncertain = true;
        continue;
      }
      const key = `${l.config}`;
      if (!checked.has(key)) {
        const mismatch = await this.bound(l, signal);
        if (mismatch !== null) {
          step(mismatch.code, mismatch.reason);
          await this.record(env, { failure: mismatch, operation: cap.operation });
          if (!reached) return { result: 'not_issued', steps };
          return { result: 'uncertain', steps };
        }
        checked.add(key);
      }
      const d = await this.deleteOwned(l, env, u, signal);
      reached = true;
      step('delete', `${u}: ${typeof d === 'string' ? d : 'left' in d ? d.left : `failed: ${d.failed}`}`);
      if (typeof d !== 'string') uncertain = true;
    }
    return { result: uncertain ? 'uncertain' : 'issued', steps };
  }

  // ---- the reads ------------------------------------------------------------------------------

  async reconcile(op: OperationIntent, attempt: AttemptIntent, signal: AbortSignal): Promise<Reconciliation> {
    const env = op.environment;
    const incomplete = (failure: { code: string; reason: string } | null = null): Reconciliation => ({ outcome: 'unknown', complete: false, inventory: [], reads: [], identity: [], rollout: null, failure });
    const info = await this.info(env);
    if (info === null) return incomplete();
    const l = op.kind === 'deploy' ? this.locate(info, { unit: attempt.create_units[0] ?? '' }) : (this.locate(info, { unit: attempt.stop_units[0] ?? '' }) ?? this.locate(info, { running: true }));
    if (l === null) return incomplete({ code: 'location_mismatch', reason: 'no kubernetes location is recorded for the operation' });
    const mismatch = await this.bound(l, signal);
    if (mismatch !== null) {
      await this.record(env, { failure: mismatch, operation: op.operation });
      return incomplete(mismatch);
    }
    const known = [...new Set([...attempt.recorded_units, ...attempt.create_units, ...attempt.prior.map((p) => p.unit), ...attempt.cleanup, ...attempt.stop_units])];
    const inv = await this.inventory(l, env, known, signal);
    if ('code' in inv) {
      const f = inv.code === null ? null : { code: inv.code, reason: inv.reason };
      if (f) await this.record(env, { failure: f, operation: op.operation });
      return incomplete(f);
    }
    const identity: IdentityRead[] = [];
    let rollout: RolloutStatus | null = null;
    let failure: Failure | null = null;
    if (op.kind === 'deploy') {
      const r = this.rolloutOfGeneration(inv, env, attempt.generation);
      rollout = r?.status ?? null;
      failure = r?.failure ?? null;
      const gDep = inv.entries.find((e) => e.resource === attempt.create_units[0]);
      if (gDep && gDep.state === 'active' && r?.pod) {
        const expect = (attempt.expect ?? [])[0];
        const id = await this.identityOf(l, r.pod.name, l.content.port as number, signal);
        const read = 'code' in id ? 'unread' : id.manifest_digest;
        gDep.tree = read;
        gDep.instance = r.pod.instance ?? 'unread';
        if ('code' in id) failure = id;
        identity.push({
          target: expect?.target ?? 'app',
          method: 'tree_digest',
          expected: op.digest ?? '',
          read,
          match: read === 'unread' ? 'unread' : read === op.digest ? 'match' : 'differs',
          instance: r.pod.instance ?? 'unread',
          generation: attempt.generation,
          at: new Date().toISOString(),
          detail: 'code' in id ? { field: 'tree', failure: id.code, why: id.reason } : read === op.digest ? null : { field: 'tree', expected: op.digest, read },
        });
      }
      await this.record(env, { status: rollout, failure, operation: op.operation });
    } else await this.record(env, { failure: null });
    return { outcome: 'unknown', complete: true, inventory: inv.entries, reads: [], identity, rollout, failure };
  }

  async status(ref: EnvRef, expect: TargetExpectation[], signal: AbortSignal): Promise<TargetInventory> {
    const env = ref.environment;
    const info = await this.info(env);
    const l = info ? this.locate(info, { running: true }) : null;
    if (info === null || l === null) throw new AdapterUnavailable('unavailable');
    const mismatch = await this.bound(l, signal);
    if (mismatch !== null) {
      await this.record(env, { failure: mismatch });
      throw new AdapterUnavailable('unavailable');
    }
    const known = [...new Set([...Object.keys(info.units), ...expect.map((e) => e.unit).filter((u): u is string => typeof u === 'string')])];
    const inv = await this.inventory(l, env, known, signal);
    if ('code' in inv) {
      if (inv.code !== null) await this.record(env, { failure: { code: inv.code, reason: inv.reason } });
      throw new AdapterUnavailable('unavailable');
    }
    const g = expect[0]?.generation ?? info.running?.generation ?? info.current_generation;
    const r = typeof g === 'number' ? this.rolloutOfGeneration(inv, env, g) : null;
    await this.record(env, { status: r ? { ...r.status, generation: g as number } : null, failure: r?.failure ?? null });
    const targets = expect.map((e): TargetStatus => {
      const o = e.unit ? parseObject(e.unit) : null;
      const rr = o ? this.rolloutOfGeneration(inv, env, o.generation) : null;
      const entry = e.unit ? inv.entries.find((x) => x.resource === e.unit) : undefined;
      return {
        target: e.target,
        unit: e.unit,
        active: entry ? entry.state === 'active' : false,
        instance: rr?.pod ? (rr.pod.ready && rr.pod.instance ? rr.pod.instance : null) : null,
        generation: o?.generation ?? 'unread',
        supervision: 'attached',
        at: new Date().toISOString(),
      };
    });
    return { complete: true, inventory: inv.entries, targets };
  }

  async verify(ref: EnvRef, expect: TargetExpectation[], signal: AbortSignal): Promise<IdentityRead[]> {
    const env = ref.environment;
    const info = await this.info(env);
    const l = info ? this.locate(info, { running: true }) : null;
    if (info === null || l === null) throw new AdapterUnavailable('unavailable');
    const mismatch = await this.bound(l, signal);
    if (mismatch !== null) {
      await this.record(env, { failure: mismatch });
      throw new AdapterUnavailable('unavailable');
    }
    const pods = await this.json(l, ['get', 'pods', '-l', selectorText(env)], { signal });
    if ('failed' in pods) {
      if (pods.failed.code === 'cluster_unreachable' || pods.failed.code === 'forbidden') await this.record(env, { failure: { code: pods.failed.code, reason: pods.failed.detail } });
      throw new AdapterUnavailable('unavailable');
    }
    const items = (Array.isArray(pods.ok.items) ? pods.ok.items : []).filter(isObj);
    const out: IdentityRead[] = [];
    for (const x of expect) {
      const started = nowMs();
      const o = x.unit ? parseObject(x.unit) : null;
      const g = x.generation ?? o?.generation ?? null;
      const base = { target: x.target, method: 'tree_digest', expected: x.digest, at: new Date().toISOString() };
      if (g === null) {
        out.push({ ...base, read: 'unread', match: 'unread', instance: 'unread', generation: 'unread', duration_ms: nowMs() - started, detail: { field: 'generation', why: 'no generation is expected' } });
        continue;
      }
      const ofGen = (n: number) => items.filter((p) => ((p.metadata as Record<string, unknown>)?.labels as Record<string, unknown> | undefined)?.[L_GEN] === String(n));
      const r = rolloutOf({ status: {}, metadata: {} }, ofGen(g));
      // Another generation's ready pod answers there: the read differs.
      // (A pod being deleted, the prior generation's after a make-before-break
      // replacement, answers nothing: it is not counted.)
      const other = items.find((p) => {
        if (isObj(p.metadata) && (p.metadata as Record<string, unknown>).deletionTimestamp) return false;
        const gen = Number(((p.metadata as Record<string, unknown>)?.labels as Record<string, unknown> | undefined)?.[L_GEN]);
        return gen !== g && rolloutOf({ status: {}, metadata: {} }, [p]).pod?.ready === true;
      });
      // In service mode the prior generation is kept serving until this one
      // is verified (M657 (c)): its pods are expected beside g, and the
      // identity is read from g's own pod, never through a Service.
      if (other && !info.images?.[String(g)]) {
        const gen = Number(((other.metadata as Record<string, unknown>).labels as Record<string, unknown>)[L_GEN]);
        out.push({ ...base, read: 'unread', match: 'differs', instance: 'unread', generation: gen, duration_ms: nowMs() - started, detail: { field: 'generation', expected: g, read: gen } });
        continue;
      }
      if (!r.pod || !r.pod.ready || !r.pod.instance) {
        out.push({ ...base, read: 'unread', match: 'unread', instance: r.pod?.instance ?? 'unread', generation: g, duration_ms: nowMs() - started, detail: { field: 'instance', why: `no ready pod of generation ${g} is read` } });
        continue;
      }
      // A service-mode generation (M657 (b), (c)): every running pod's app
      // container runs the recorded image's digest, or the read differs
      // (image_digest_mismatch, both digests named).
      const recorded = info.images?.[String(g)];
      if (recorded) {
        const running = ofGen(g).filter((p) => isObj(p.metadata) && !(p.metadata as Record<string, unknown>).deletionTimestamp);
        const ids = running.map((p) => {
          const cs = (Array.isArray((p.status as Record<string, unknown> | undefined)?.containerStatuses) ? ((p.status as Record<string, unknown>).containerStatuses as unknown[]) : []).filter(isObj);
          return /sha256:[0-9a-f]{64}/.exec(String(cs.find((c) => c.name === 'app')?.imageID ?? ''))?.[0] ?? null;
        });
        if (ids.some((d) => d === null)) {
          out.push({ ...base, read: 'unread', match: 'unread', instance: r.pod.instance, generation: g, duration_ms: nowMs() - started, detail: { field: 'image', why: 'a running pod\'s image ID is not read' } });
          continue;
        }
        const other = ids.find((d) => d !== recorded.image_digest);
        if (other !== undefined) {
          out.push({ ...base, read: 'unread', match: 'differs', instance: r.pod.instance, generation: g, duration_ms: nowMs() - started, detail: { field: 'image', code: 'image_digest_mismatch', expected: recorded.image_digest, read: other } });
          continue;
        }
      }
      const id = await this.identityOf(l, r.pod.name, l.content.port as number, signal);
      if ('code' in id) {
        await this.record(env, { failure: id });
        out.push({ ...base, read: 'unread', match: 'unread', instance: r.pod.instance, generation: g, duration_ms: nowMs() - started, detail: { field: 'tree', failure: id.code, why: id.reason } });
        continue;
      }
      const instanceDiffers = x.instance !== null && (x.instance.pid !== r.pod.instance.pid || x.instance.start_time !== r.pod.instance.start_time);
      const treeDiffers = id.manifest_digest !== x.digest;
      // The version the app says against the recorded image's label.
      const versionDiffers = recorded !== undefined && recorded.version !== null && id.version !== recorded.version;
      out.push({
        ...base,
        read: id.manifest_digest,
        match: treeDiffers || instanceDiffers || versionDiffers ? 'differs' : 'match',
        instance: r.pod.instance,
        generation: g,
        duration_ms: nowMs() - started,
        detail: treeDiffers
          ? { field: 'tree', ...(recorded ? { code: 'identity_differs' } : {}), expected: x.digest, read: id.manifest_digest }
          : versionDiffers
            ? { field: 'version', code: 'identity_differs', expected: recorded!.version, read: id.version }
            : instanceDiffers
              ? { field: 'instance', expected: x.instance, read: r.pod.instance }
              : null,
      });
    }
    return out;
  }

  async logs(ref: EnvRef, _target: string, maxBytes: number, signal: AbortSignal): Promise<LogTail> {
    const env = ref.environment;
    const info = await this.info(env);
    const l = info ? this.locate(info, { running: true }) : null;
    const g = info?.running?.generation ?? null;
    if (info === null || l === null || g === null) throw new AdapterUnavailable('unavailable');
    if ((await this.bound(l, signal)) !== null) throw new AdapterUnavailable('unavailable');
    const pods = await this.json(l, ['get', 'pods', '-l', selectorText(env, g)], { signal });
    if ('failed' in pods) throw new AdapterUnavailable('unavailable');
    const r = rolloutOf({ status: {}, metadata: {} }, (Array.isArray(pods.ok.items) ? pods.ok.items : []).filter(isObj));
    if (!r.pod) throw new AdapterUnavailable('unavailable');
    const t = await this.kubectl(l, ['logs', `pod/${r.pod.name}`, '-c', 'app', '--tail=2000', `--limit-bytes=${maxBytes}`], { signal, outputBytes: maxBytes + 65536 });
    if (!t.ok) throw new AdapterUnavailable('unavailable');
    const bytes = Buffer.from(t.stdout, 'utf8').subarray(0, maxBytes);
    return { bytes: bytes.length, text: bytes.toString('utf8') };
  }

  // ---- the relay (D4 §5.2; SHAPES.md §3) ------------------------------------------------------

  private readonly relays = new Map<string, { attempt: string; port: number; child: ChildProcess; exited: Promise<number | null>; closing: boolean }>();

  // `kubectl port-forward service/<name> 127.0.0.1:<port>:80` as the
  // environment's relay, owned by this engine. 'in_use' when the local
  // port has another listener (untouched).
  async openRelay(args: { environment: string; attempt: string; generation: number | null; port: number; config: string | null }): Promise<'opened' | 'in_use' | { failed: string }> {
    const info = await this.info(args.environment);
    const l = info ? this.locate(info, { config: args.config }) ?? this.locate(info, { running: true }) : null;
    if (l === null || args.generation === null) return { failed: 'no kubernetes location is recorded for the running generation' };
    const mismatch = await this.bound(l);
    if (mismatch !== null) {
      await this.record(args.environment, { failure: mismatch });
      return { failed: `${mismatch.code}: ${mismatch.reason}` };
    }
    const existing = this.relays.get(args.environment);
    if (existing && existing.attempt === args.attempt && existing.port === args.port && existing.child.exitCode === null) return 'opened';
    if (existing) await this.dropRelay(args.environment);
    if (!(await portFree(args.port))) return 'in_use';
    const pf = await this.portForward(l, `service/${objectBase(args.environment, args.generation)}`, args.port, 80, this.readMs);
    if ('why' in pf) {
      if (pf.inUse) return 'in_use';
      await this.record(args.environment, { failure: { code: 'port_forward_failed', reason: pf.why } });
      return { failed: `port_forward_failed: ${pf.why}` };
    }
    const relay = { attempt: args.attempt, port: args.port, child: pf.child, exited: pf.exited, closing: false };
    this.relays.set(args.environment, relay);
    // A port-forward that ends by itself: the relay is recorded closed.
    void pf.exited.then(async (code) => {
      if (this.relays.get(args.environment) === relay) this.relays.delete(args.environment);
      if (relay.closing) return;
      await this.record(args.environment, { failure: { code: 'port_forward_failed', reason: `the relay's kubectl port-forward ended (exit ${code ?? 'signal'})` } });
      await this.rt.engine('deploy.relay_closed', { environment: args.environment, attempt: args.attempt, reason: 'port_forward_failed' }).catch((err) => log('kubernetes relay', err, { environment: args.environment }));
    });
    return 'opened';
  }

  relayOpen(environment: string): boolean {
    return this.relays.has(environment);
  }

  async dropRelay(environment: string): Promise<boolean> {
    const r = this.relays.get(environment);
    if (!r) return false;
    r.closing = true;
    this.relays.delete(environment);
    await KubernetesAdapter.end(r.child, r.exited);
    return true;
  }

  async closeRelays(match: { environment?: string; attempt?: string }, reason: string): Promise<void> {
    for (const [env, r] of [...this.relays.entries()]) {
      if ((match.environment && match.environment !== env) || (match.attempt && match.attempt !== r.attempt)) continue;
      await this.dropRelay(env);
      await this.rt.engine('deploy.relay_closed', { environment: env, attempt: r.attempt, reason }).catch((err) => log('kubernetes relay', err, { environment: env }));
    }
  }

  // At engine stop: every relay's port-forward ended through its handle.
  async stop(): Promise<void> {
    await Promise.all([...this.relays.keys()].map((env) => this.dropRelay(env)));
    await Promise.all([...this.links].map((x) => x.close()));
  }

  // ---- the connection and permission check (SHAPES.md §4) ----------------------------------

  async connectionCheck(content: { location: KubernetesLocation; kubectl: { path: string; sha256: string; version?: string } }): Promise<ConnectionAnswer> {
    const l = located({ location: content.location, kubectl: content.kubectl } as KubernetesContent);
    const at = new Date().toISOString();
    const qns = content.location.qualification_namespace ?? null;
    const answer: ConnectionAnswer = {
      reachable: false,
      server_version: null,
      client_version: null,
      version_skew: null,
      identity: null,
      contexts: null,
      namespace_exists: null,
      qualification_namespace: qns,
      qualification_namespace_exists: null,
      permissions: [],
      data_verbs: [],
      cluster: null,
      // The owner's ruling of 2026-10-29: namespace listing stays disabled;
      // the namespaces are configured explicitly and each read by name.
      namespaces: null,
      namespaces_refused: NAMESPACES_EXPLICIT,
      credential: credentialState(this.rt.home, content.location.kubeconfig),
      failure: null,
      at,
    };
    const pin = this.pinned(content.kubectl);
    if (pin !== null) return { ...answer, failure: { code: 'cluster_unreachable', reason: pin } };
    if (answer.credential.state !== 'ok' || heldSecret(content.location.kubeconfig) === null) return { ...answer, failure: credentialFailure(answer.credential) };
    answer.contexts = await this.contextsOf(l);
    if (answer.contexts !== null && !answer.contexts.includes(content.location.context)) return { ...answer, failure: { code: 'context_not_found', reason: contextMissing(l, answer.contexts), contexts: answer.contexts } };
    const v = await this.versions(l);
    if ('code' in v) return { ...answer, credential: credentialState(this.rt.home, content.location.kubeconfig), failure: v };
    answer.reachable = true;
    answer.server_version = v.server;
    answer.client_version = v.client;
    const skew = versionSkew(v.client, v.server);
    answer.version_skew = { client: v.client, server: v.server, minor_versions: skew === null || !Number.isFinite(skew) ? null : skew, supported: skew !== null && skew <= KUBECTL_SKEW_MAX };
    if (skew === null || skew > KUBECTL_SKEW_MAX) answer.failure = { code: 'kubectl_version_skew', reason: skew === null ? `the versions of kubectl (${v.client ?? 'unread'}) and its server (${v.server}) could not be compared` : skewReason(v.client!, v.server, skew) };
    const c = await this.readCluster(l);
    if ('ok' in c) answer.cluster = c.ok;
    else if (c.code !== 'forbidden' && answer.failure === null) answer.failure = { code: c.code === 'unbindable' ? 'location_mismatch' : c.code, reason: c.reason };
    if ('ok' in c && content.location.cluster) {
      const b = content.location.cluster;
      const diff = (['server', 'ca_sha256', 'id'] as const).filter((k) => b[k] !== c.ok[k]);
      if (diff.length > 0) answer.failure = { code: 'location_mismatch', reason: `the location reaches another cluster than its binding: its ${diff.join(', ')} differ` };
    }
    const who = await this.json(l, ['auth', 'whoami'], { namespaced: false });
    if (!('failed' in who)) {
      const ui = isObj(who.ok.status) && isObj(who.ok.status.userInfo) ? who.ok.status.userInfo : null;
      answer.identity = ui && typeof ui.username === 'string' ? { username: ui.username } : null;
    }
    const exists = async (name: string): Promise<boolean | null> => {
      const r = await this.kubectl(l, ['get', 'namespace', name, '-o', 'jsonpath={.metadata.name}'], { namespaced: false });
      return r.ok ? r.stdout.trim() === name : r.code === 'not_found' ? false : null;
    };
    answer.namespace_exists = await exists(content.location.namespace);
    if (qns !== null) answer.qualification_namespace_exists = await exists(qns);
    for (const n of neededOf(content.location)) answer.permissions.push({ ...n, allowed: await this.canI(l, n.verb, n.resource, n.namespace) });
    for (const [verb, resource] of DATA_VERBS) answer.data_verbs.push({ verb, resource, namespace: content.location.namespace, allowed: await this.canI(l, verb, resource, content.location.namespace) });
    // What the calls above learnt of the credential (rejected, or accepted).
    answer.credential = credentialState(this.rt.home, content.location.kubeconfig);
    if (answer.credential.state !== 'ok' && (answer.failure === null || answer.failure.code === 'cluster_unreachable')) answer.failure = credentialFailure(answer.credential);
    const refused = answer.permissions.filter((p) => p.allowed !== true);
    if (answer.failure === null && refused.length > 0) {
      answer.failure = { code: 'forbidden', reason: `the identity may not ${refused.map((p) => `${p.verb} ${p.resource} ${p.namespace === null ? '(cluster)' : `in ${p.namespace}`}${p.allowed === null ? ' (unread)' : ''}`).join(', ')}` };
    }
    if (answer.failure === null && answer.namespace_exists === false) answer.failure = { code: 'forbidden', reason: `the namespace ${content.location.namespace} does not exist; the engine never creates it` };
    if (answer.failure === null && qns !== null && answer.qualification_namespace_exists === false) answer.failure = { code: 'forbidden', reason: `the qualification namespace ${qns} does not exist; the engine never creates it (the owner makes it: QUALIFICATION-BOOTSTRAP.md)` };
    return answer;
  }

  // `kubectl auth can-i`, read from its printed answer whatever its exit
  // status: true, false, or null (not read). `namespace` null: a cluster-
  // scoped question.
  private async canI(l: Located, verb: string, resource: string, namespace: string | null): Promise<boolean | null> {
    const pin = this.pinned(l.content.kubectl);
    if (pin !== null) return null;
    let file: { path: string; remove: () => void } | null;
    try {
      file = this.kubeconfigFile(l.loc.kubeconfig);
    } catch {
      return null;
    }
    if (file === null) return null;
    try {
      const at = namespace === null ? l : { ...l, namespace };
      const r = await runKubectl(l.content.kubectl.path, [...this.prefix(at, file.path, this.readMs, namespace !== null), 'auth', 'can-i', verb, ...canIResource(resource)], { home: this.kubectlHome(), timeoutMs: this.readMs + 2000, outputBytes: 65536 });
      if (!r.ok) return null;
      const said = r.stdout.trim();
      return said === 'yes' ? true : said === 'no' ? false : null;
    } finally {
      file.remove();
    }
  }

  // ---- the service link of a post-deploy check (D4 §5.2; J8) --------------------------------

  private readonly links = new Set<{ close: () => Promise<void> }>();
  registerLink(x: { close: () => Promise<void> }): () => void {
    this.links.add(x);
    return () => this.links.delete(x);
  }
  // A located port-forward to the frozen generation's ready pod (for the link).
  async podForward(environment: string, generation: number): Promise<{ child: ChildProcess; exited: Promise<number | null>; port: number } | { why: string }> {
    const info = await this.info(environment);
    const l = info ? (this.locate(info, { unit: objectsOf(environment, generation)[0]! }) ?? this.locate(info, { running: true })) : null;
    if (l === null) return { why: 'no kubernetes location is recorded for the generation' };
    const mismatch = await this.bound(l);
    if (mismatch !== null) return { why: `${mismatch.code}: ${mismatch.reason}` };
    const r = await this.rollout(l, environment, generation);
    if (r === null || 'code' in r || !r.pod?.ready) return { why: `no ready pod of generation ${generation}` };
    return this.portForward(l, `pod/${r.pod.name}`, 0, l.content.port as number, this.readMs);
  }
}

// The verbs on the application's data the adapter never issues (M658 (b)):
// the connection check reads them (`kubectl auth can-i`), never asks for them.
export const DATA_VERBS: readonly (readonly [string, string])[] = Object.freeze(
  ['create', 'patch', 'delete'].flatMap((v) => ['secrets', 'persistentvolumeclaims', 'statefulsets.apps'].map((r) => [v, r] as const)),
);
const DATA_RESOURCES = ['secret', 'secrets', 'persistentvolumeclaim', 'persistentvolumeclaims', 'pvc', 'statefulset', 'statefulsets', 'statefulsets.apps'];

export interface ConnectionAnswer {
  reachable: boolean;
  server_version: string | null;
  // The pinned kubectl's client version and its skew against the server
  // (supported within one minor version either way).
  client_version: string | null;
  version_skew: { client: string | null; server: string; minor_versions: number | null; supported: boolean } | null;
  identity: { username: string } | null;
  // The kubeconfig's context names (names only), null when not read.
  contexts: string[] | null;
  namespace_exists: boolean | null;
  qualification_namespace: string | null;
  qualification_namespace_exists: boolean | null;
  permissions: { verb: string; resource: string; namespace: string | null; why: string; allowed: boolean | null }[];
  // The verbs on the application's data the engine never uses (M658 (b)):
  // create, patch and delete on Secrets, PersistentVolumeClaims and
  // StatefulSets in the deployment namespace, each with whether the identity
  // may (expected false: the scoped ServiceAccount holds none). Read, never
  // asked for; one allowed is said, never a failure of the check.
  data_verbs: { verb: string; resource: string; namespace: string; allowed: boolean | null }[];
  cluster: { server: string; ca_sha256: string; id: string } | null;
  // Always null: namespace listing is disabled (the owner's ruling of
  // 2026-10-29); namespaces_refused says so in a sentence.
  namespaces: null;
  namespaces_refused: string;
  // The location's deploy credential (deploy/credential-state.ts): its
  // state, reason, action and the token's expiry; never a value.
  credential: CredentialState;
  failure: Failure | null;
  at: string;
}

export const NAMESPACES_EXPLICIT = 'Namespaces are configured explicitly: the engine never lists namespaces (the owner\'s ruling of 2026-10-29). Name the deployment namespace and the qualification namespace; each is read by name only (get namespace <name>).';

// `kubectl auth can-i` reads TYPE/NAME as an object's name: a subresource
// is asked with --subresource (pods/log, pods/portforward), a named object
// (namespaces/kube-system) as TYPE/NAME.
const SUBRESOURCES = ['log', 'portforward', 'exec', 'status'];
export function canIResource(resource: string): string[] {
  const [type, sub] = resource.split('/');
  return sub !== undefined && SUBRESOURCES.includes(sub) ? [type!, `--subresource=${sub}`] : [resource];
}

// What the everyday operations need, and nothing more (the owner's ruling
// of 2026-10-29: the scoped ServiceAccount is the everyday credential). In
// the deployment namespace: the generation's ConfigMap, Deployment and
// Service made (server-side apply: create, patch), read (get, list) and
// deleted by UID (delete); its pods read (get, list), their logs (get
// pods/log) and the port-forward of the relay, the identity read and the
// post-deploy link (create pods/portforward). Cluster-scoped, by name only:
// the kube-system namespace (its UID is the cluster's identity, bound at
// the location's write and re-read on every call) and the deployment
// namespace itself (whether it exists). No watch, no events, no secrets, no
// pod deletion, no namespace create, list or delete. The qualification
// namespace, when the location names one, needs the same namespaced verbs
// and its own name: the qualification runs with this same credential there.
export const NAMESPACED_NEEDED: readonly (readonly [string, string, string])[] = [
  ...['create', 'get', 'list', 'patch', 'delete'].flatMap((v) => ['configmaps', 'deployments.apps', 'services'].map((r) => [v, r, v === 'create' || v === 'patch' ? 'deploy (server-side apply)' : v === 'delete' ? 'replace and teardown (by UID)' : 'reconcile, status and teardown reads'] as const)),
  ['get', 'pods', 'rollout and identity reads'],
  ['list', 'pods', 'rollout and identity reads'],
  ['get', 'pods/log', 'logs'],
  ['create', 'pods/portforward', 'relay, identity read and post-deploy link'],
];
// The names only (SHAPES.md §4's first list), kept for the developer tests.
export const NEEDED: readonly (readonly [string, string])[] = NAMESPACED_NEEDED.map(([v, r]) => [v, r] as const);

export function neededOf(loc: KubernetesLocation): { verb: string; resource: string; namespace: string | null; why: string }[] {
  const out: { verb: string; resource: string; namespace: string | null; why: string }[] = [
    { verb: 'get', resource: 'namespaces/kube-system', namespace: null, why: "the cluster's identity (kube-system UID), bound at the write and re-read on every call" },
    { verb: 'get', resource: `namespaces/${loc.namespace}`, namespace: null, why: 'whether the deployment namespace exists' },
    ...NAMESPACED_NEEDED.map(([verb, resource, why]) => ({ verb, resource, namespace: loc.namespace, why })),
  ];
  const q = loc.qualification_namespace;
  if (q !== undefined) {
    out.push({ verb: 'get', resource: `namespaces/${q}`, namespace: null, why: 'whether the qualification namespace exists' });
    for (const [verb, resource, why] of NAMESPACED_NEEDED) out.push({ verb, resource, namespace: q, why: `the adapter qualification: ${why}` });
  }
  return out;
}

// A Deployment's progressDeadlineSeconds from the effect deadline: the
// rollout fails (`rollout_timeout`) within the deploy effect's own bound
// when it can, never under 30 seconds.
export const progressDeadlineOf = (effectSeconds: number): number => Math.max(30, effectSeconds - 30);

// Whether 127.0.0.1:port has no listener (bound and released at once).
export function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)));
  });
}


// The kubectl binaries this host offers (SHAPES.md (kubernetes) §1: the
// adapter read's `kubectl`; D4 §13.1: the adapter read serves what the host
// can pin, so a location is proposed without a human typing a hash). In
// order: the pinned kubectl directories of the engine user's
// ~/surety-tools/kubectl/<version>/kubectl, newest version first, then the
// first kubectl of the system directories. Each by its real path, its
// SHA-256 and its client version (`kubectl version --client`, which reaches
// no cluster); null members where they cannot be read. Which one fits a
// cluster is the skew rule's (within KUBECTL_SKEW_MAX minor versions of the
// server), known once the connection check reads the server version.
export interface KubectlCandidate {
  path: string;
  sha256: string | null;
  version: string | null;
  source: 'surety_tools' | 'system_path';
}
const candidateCache = new Map<string, { sha256: string | null; version: string | null }>();
async function describeKubectl(path: string, home: string): Promise<{ sha256: string | null; version: string | null }> {
  let key: string;
  try {
    const st = statSync(path);
    key = `${path}:${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}`;
  } catch {
    return { sha256: null, version: null };
  }
  const cached = candidateCache.get(key);
  if (cached) return cached;
  let digest: string | null = null;
  try {
    digest = sha(readFileSync(path));
  } catch {
    digest = null;
  }
  const dir = join(home, 'run', 'kubectl-home');
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch {
    // the call reports
  }
  const r = await runKubectl(path, ['version', '--client', '-o', 'json'], { home: dir, timeoutMs: 10_000, outputBytes: 65536 });
  let version: string | null = null;
  if (r.ok && r.code === 0) {
    try {
      const v = JSON.parse(r.stdout) as { clientVersion?: { gitVersion?: unknown } };
      version = typeof v.clientVersion?.gitVersion === 'string' ? v.clientVersion.gitVersion : null;
    } catch {
      version = null;
    }
  }
  const out = { sha256: digest, version };
  if (digest !== null && version !== null) candidateCache.set(key, out);
  return out;
}

const SYSTEM_DIRS = ['/usr/local/sbin', '/usr/local/bin', '/usr/sbin', '/usr/bin', '/sbin', '/bin'];
// `toolsDir`: where the pinned binaries live (the engine user's
// ~/surety-tools/kubectl by default; a test names its own).
export async function kubectlCandidates(home: string, toolsDir: string = join(homedir(), 'surety-tools', 'kubectl')): Promise<KubectlCandidate[]> {
  const found: { path: string; source: KubectlCandidate['source'] }[] = [];
  let versions: string[] = [];
  try {
    versions = readdirSync(toolsDir).filter((d) => KUBECTL_VERSION.test(d));
  } catch {
    versions = [];
  }
  const key = (v: string) => v.replace(/^v/, '').split(/[.+-]/).slice(0, 3).map((n) => Number(n));
  versions.sort((a, b) => {
    const x = key(a);
    const y = key(b);
    for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (y[i] ?? 0) - (x[i] ?? 0);
    return 0;
  });
  for (const v of versions) {
    const p = join(toolsDir, v, 'kubectl');
    try {
      if (statSync(p).isFile()) found.push({ path: p, source: 'surety_tools' });
    } catch {
      // not there
    }
  }
  for (const dir of SYSTEM_DIRS) {
    const p = join(dir, 'kubectl');
    try {
      if (statSync(p).isFile()) {
        found.push({ path: p, source: 'system_path' });
        break;
      }
    } catch {
      // not here
    }
  }
  const out: KubectlCandidate[] = [];
  for (const f of found) out.push({ ...f, ...(await describeKubectl(f.path, home)) });
  return out;
}

// The first candidate (the newest pinned kubectl when there is one): what a
// location is filled with when it names none. Null members when there is none.
export async function hostKubectl(home: string, toolsDir?: string): Promise<{ path: string | null; sha256: string | null; version: string | null }> {
  const c = (await kubectlCandidates(home, toolsDir))[0];
  return c ? { path: c.path, sha256: c.sha256, version: c.version } : { path: null, sha256: null, version: null };
}

// The skew rule as the adapter read states it.
export const KUBECTL_SKEW_RULE = `A location's kubectl must be within ${KUBECTL_SKEW_MAX} minor version of its cluster's server version (the Kubernetes version skew policy); the engine reads both at the location's write and on every call, and refuses kubectl_version_skew otherwise. Which candidate fits is known once the connection check reads the server version.`;
