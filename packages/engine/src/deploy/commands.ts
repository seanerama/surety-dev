// The deployment's API commands, prepared on the main thread before their
// transaction (as projects/commands.ts prepares a project's): what needs the
// held secrets, git or the filesystem is done here, with no transaction
// open; the transaction then records it (store/transitions/deploy.ts).

import { createHash } from 'node:crypto';
import { createReadStream, statSync } from 'node:fs';

import { nowMs } from '../clock.js';
import { gateFacts } from '../gates/prepare.js';
import { log } from '../runtime.js';
import { Refusal } from '../refusal.js';
import type { Runtime } from '../runtime.js';
import { type ConfigContent, DESIGN_PREVIEW_ENV, type SealedArtifact, environmentReserved } from '../store/transitions/deploy.js';
import { seamArtifactFreeBytes } from '../testing/seam.js';
import { ArtifactRefused, BUILDER, type PrepareBounds, type Sealed, artifactDigestOf, homeFreeBytes, removeUnrecorded, sealArtifact } from './artifact.js';
import { candidateTree } from './compatibility-eval.js';
import { contentNeeds } from './compatibility.js';
import { configIdentity, homeHash, refuseLanguageMismatch, secretDigests, validateConfig } from './config.js';
import { hostRuntimes } from './host-runtimes.js';
import { checkServingEntry, checkStaticEntry, servingSpec, staticSpec } from './static-site.js';
import { type ServingProposal, prepareServingProposal } from './serving-install.js';
import { confirmRequired } from '../store/transitions/deploy-target.js';
import { KUBECTL_SKEW_MAX, KubernetesAdapter, hostKubectl, skewReason, versionSkew } from './adapters/kubernetes.js';
import { type KubernetesContent, checkKubectl, checkLocation, isKubernetes, isServiceMode, repositoryOf } from './kubernetes-config.js';
import { LABEL_ARTIFACT, LABEL_VERSION, readImage } from './registry.js';
import { IMAGE_DIGEST_PART, IMAGE_REFERENCE } from '../config/schema.js';
import { tarGzOfManifest } from './tarball.js';
import type { ManifestEntry } from './artifact.js';
import { type CredentialCall, credentialStates, requireCredential } from '../setup/deploy-secrets.js';

// A kubernetes location's credential checked before a call that uses it
// (the owner's ruling of 2026-10-29: a missing or expired credential blocks
// that location with an actionable explanation): refused credential_<state>
// (409) with the action, the refusal recorded as deploy.credential_blocked.
export function locationCredential(rt: Runtime, ref: string, call: CredentialCall, where: { project?: string | null; environment?: string | null } = {}): Promise<unknown> {
  return requireCredential(rt.home, ref, call, (args) => rt.engine('deploy.credential_blocked', args), where);
}

// PUT /v1/projects/:p/environments/:e/config (D4 §3.2; Q5): the body is the
// version's content. Validated, its secret references resolved to digests
// of the values the engine holds, its identity computed.
// `written`: the owner's body (PUT); false for the stored content written
// again by resolve-secrets, which the language check does not re-judge.
export async function prepareConfig(rt: Runtime, project: string, name: string, body: unknown, written = true): Promise<Record<string, unknown>> {
  if (!/^[a-z][a-z0-9_-]{0,31}$/.test(name)) {
    throw new Refusal(422, 'config_invalid', `"${name}" is not an environment name.`, 'Name the environment with lower-case letters, digits, "-" and "_".', { field: 'environment' });
  }
  // The design preview's environment is the engine's (D7 §5.7; G4).
  if (name === DESIGN_PREVIEW_ENV) throw environmentReserved(project);
  let content: ConfigContent = validateConfig(body);
  // Row M649: a start file and a runtime of different languages, refused
  // before anything is resolved or written.
  if (written) refuseLanguageMismatch(content, hostRuntimes());
  if (isKubernetes(content)) await locationCredential(rt, content.location.kubeconfig, 'configure', { project, environment: name });
  const digests = secretDigests(rt.home, content);
  // A kubernetes location is bound to the cluster it reaches now (SHAPES.md
  // (kubernetes) §2), before the identity is computed, so the binding is
  // part of it.
  if (isKubernetes(content)) content = await bindLocation(rt, content);
  // A static configuration, or a service configuration explicitly declaring
  // `serving` (DECISIONS item 41; the owner's ruling of 2026-11-24): the
  // engine's own serving check proposed with it when the project has none
  // (the owner's ruling of 2026-10-29). validateConfig fills a declared
  // `serving` whatever its values, so servingSpec is non-null exactly when
  // the body named the key. A service declaring none: no proposal, and the
  // answer says why.
  const serving = await servingProposalOf(rt, project, name, content);
  // The current candidate's tree, for the deployment compatibility the
  // configuration's transaction records (the static-preview shapes, §5);
  // not read is recorded as not read, and the configuration stands.
  // With it, the facts this configuration needs to stand as evidence of
  // what the candidate is when its tree does not say (row M652).
  const tree = await candidateTree(rt, project, contentNeeds(content as unknown as Record<string, unknown>)).catch(() => null);
  return { project, name, content, identity: configIdentity(content, digests), secretDigests: digests, homeHash: homeHash(rt.home), serving, tree };
}

// The engine's serving check proposal prepared for a configuration, or why
// none is (captured by the configuration's transaction, writeConfigVersion).
async function servingProposalOf(rt: Runtime, project: string, name: string, content: ConfigContent): Promise<{ proposal: ServingProposal | null; why: string | null; declared: boolean }> {
  const st = staticSpec(content);
  if (st !== null) return { ...(await prepareServingProposal(rt, project, name, { mode: 'static', ...st })), declared: true };
  const sv = servingSpec(content);
  if (sv !== null) return { ...(await prepareServingProposal(rt, project, name, { mode: 'service', ...sv })), declared: true };
  return {
    proposal: null,
    why: `environment ${name}'s service configuration declares no serving root and entry: the engine proposes its serving check only for a static configuration or a service configuration declaring serving {root, entry}`,
    declared: false,
  };
}

// The kubernetes adapter of this engine (built at start), or one made for
// the call where none is (it holds nothing between calls).
export const kubernetesOf = (rt: Runtime): KubernetesAdapter => rt.deploy?.kubernetes ?? new KubernetesAdapter(rt);

// The location's binding (SHAPES.md (kubernetes) §2): the pinned kubectl
// checked, then the cluster's server, certificate authority SHA-256 and
// kube-system UID read through the location's own kubeconfig and context
// (never the current context of any kubeconfig). A content that carries a
// binding must name what is read (`location_mismatch` otherwise); one that
// does not is given it.
export async function bindLocation(rt: Runtime, content: KubernetesContent, call: CredentialCall = 'configure'): Promise<KubernetesContent> {
  const k = kubernetesOf(rt);
  const pin = k.pinned(content.kubectl);
  if (pin !== null) throw invalid('kubectl', `names ${pin}`);
  const l = { config: null, content, loc: content.location, namespace: content.location.namespace };
  const read = await k.readCluster(l);
  if (!('ok' in read) && read.code === 'context_not_found') {
    throw new Refusal(422, 'context_not_found', `The configuration's location names a context its kubeconfig does not hold: ${read.reason}.`, 'Name one of the kubeconfig\'s contexts in location.context (or register the kubeconfig that holds it), then write the configuration again; no version was written.', {
      field: 'location.context',
      context: content.location.context,
      contexts: read.contexts ?? null,
    });
  }
  if (!('ok' in read)) {
    if (read.code === 'unbindable') throw new Refusal(422, 'config_invalid', `The configuration's location cannot be bound: ${read.reason}.`, 'Correct the location (its kubeconfig reference or context), then write the configuration again; no version was written.', { field: 'location.context' });
    if (read.code.startsWith('credential_')) {
      await rt.engine('deploy.credential_blocked', { ref: content.location.kubeconfig, state: read.code.slice('credential_'.length), path: null, source: null, reason: read.reason, action: read.action ?? null, expires_at: null, call, project: null, environment: null }).catch(() => undefined);
      throw new Refusal(409, read.code, `The location ${content.location.name} cannot be bound: ${read.reason}.`, `${read.action ?? 'Register a new kubeconfig (POST /v1/setup/deploy-secrets).'} Then write the configuration again; no version was written.`, { field: 'location.kubeconfig', ref: content.location.kubeconfig, class: read.code });
    }
    const what = read.code === 'forbidden' ? 'Grant the identity get on the kube-system namespace by name (the binding reads its UID; the proposed ClusterRole surety-namespace-reader), then write the configuration again.' : 'Make the cluster reachable from this host, then write the configuration again; no version was written.';
    throw new Refusal(409, read.code, `The location ${content.location.name} cannot be bound: ${read.reason}.`, what, { field: 'location', class: read.code });
  }
  const given = content.location.cluster;
  if (given) {
    const diff = (['server', 'ca_sha256', 'id'] as const).filter((x) => given[x] !== read.ok[x]);
    if (diff.length > 0) {
      throw new Refusal(409, 'location_mismatch', `The location ${content.location.name} reaches another cluster than the binding the configuration names: its ${diff.join(', ')} differ.`, 'Write the location without a cluster binding to bind it to the cluster it reaches now, or correct the kubeconfig or context; no version was written.', {
        field: 'location.cluster',
        class: 'location_mismatch',
        differs: diff,
        read: read.ok,
      });
    }
  }
  // The pinned kubectl's version, read from the binary, recorded with the
  // pin; the location refused when it is outside the supported skew of the
  // server it reaches (the owner's ruling of 2026-10-29: pin a compatible
  // kubectl).
  const v = await k.versions(l);
  if ('code' in v) throw new Refusal(409, v.code, `The location ${content.location.name} cannot be bound: ${v.reason}.`, 'Make the cluster reachable from this host, then write the configuration again; no version was written.', { field: 'location', class: v.code });
  if (v.client === null) throw invalid('kubectl', `names ${content.kubectl.path}, whose client version could not be read`);
  if (content.kubectl.version !== undefined && content.kubectl.version !== v.client) throw invalid('kubectl.version', `is ${content.kubectl.version}, but the pinned binary says it is ${v.client}`);
  const skew = versionSkew(v.client, v.server);
  if (skew === null || skew > KUBECTL_SKEW_MAX) {
    throw new Refusal(422, 'kubectl_version_skew', `The pinned kubectl cannot be used with this cluster: ${skew === null ? `the versions ${v.client} and ${v.server} could not be compared` : skewReason(v.client, v.server, skew)}.`, `Pin a kubectl of the server's minor version (${v.server}) or one either side, then write the configuration again; no version was written.`, {
      field: 'kubectl',
      client_version: v.client,
      server_version: v.server,
      skew: skew === null || !Number.isFinite(skew) ? null : skew,
    });
  }
  return { ...content, kubectl: { ...content.kubectl, version: v.client }, location: { ...content.location, cluster: read.ok } };
}

// The verbs the relay itself needs in the location's namespace (item 75):
// what `kubectl port-forward service/<name>` does — the Service read, its
// pods read and listed, and the port-forward subresource created.
export const RELAY_VERBS: readonly (readonly [string, string])[] = Object.freeze([
  ['get', 'services'],
  ['get', 'pods'],
  ['list', 'pods'],
  ['create', 'pods/portforward'],
]);
const RELAY_FAILURE_CODES = ['cluster_unreachable', 'location_mismatch', 'context_not_found', 'kubectl_version_skew'];

interface RelayCheckAnswer {
  failure: { code: string; reason: string } | null;
  namespace_exists: boolean | null;
  permissions: { verb: string; resource: string; namespace: string | null; allowed: boolean | null }[];
}

// What a connection check of the written location establishes about the
// relay: a failure to store, null to clear the stored one, undefined to
// change nothing.
export function relayEvidence(answer: RelayCheckAnswer, namespace: string): { code: string; reason: string } | null | undefined {
  const f = answer.failure;
  if (f === null) return null;
  if (RELAY_FAILURE_CODES.includes(f.code) || f.code.startsWith('credential_')) return { code: f.code, reason: f.reason };
  if (f.code === 'forbidden') {
    const denied = answer.permissions.filter((p) => p.namespace === namespace && p.allowed !== true && RELAY_VERBS.some(([v, r]) => v === p.verb && r === p.resource));
    if (denied.length > 0) return { code: 'forbidden', reason: `the identity may not ${denied.map((p) => `${p.verb} ${p.resource} in ${namespace}${p.allowed === null ? ' (unread)' : ''}`).join(', ')}, which the relay needs` };
    if (answer.namespace_exists === false) return { code: 'forbidden', reason: `the namespace ${namespace} does not exist; the relay has nothing to reach` };
  }
  return undefined;
}

// POST /v1/projects/:p/environments/:e/connection-check (SHAPES.md
// (kubernetes) §4; the console's settled interface, point 1): with no body
// or {}, the environment's written location (404 when none is written);
// with {location, kubectl?}, that location before it is written (kubectl:
// the host's found kubectl when not named). Nothing is created or written
// in the cluster. For the written location only (item 75, M655 (e)) its
// outcome is evidence stored with the environment's cluster read: a failure
// that establishes the relay cannot open replaces the stored failure, a
// check answering `failure: null` clears it, a refused verb the relay does
// not need changes nothing; the `{location, kubectl}` form records nothing.
export async function connectionCheck(rt: Runtime, project: string, name: string, body: unknown): Promise<Record<string, unknown>> {
  if (body !== undefined && body !== null && !isObject(body)) throw new Refusal(400, 'invalid_value', 'The request body must be a JSON object.', 'Send {} or {"location": {...}}.', { field: null });
  const b = (body ?? {}) as Record<string, unknown>;
  for (const k of Object.keys(b)) if (k !== 'location' && k !== 'kubectl') throw new Refusal(400, 'unknown_field', `"${k}" is not a field of this command.`, 'Send {} or {"location": {...}, "kubectl": {...}}.', { field: k });
  let target: { location: KubernetesContent['location']; kubectl: { path: string; sha256: string; version?: string } };
  if (b.location === undefined) {
    if (b.kubectl !== undefined) throw new Refusal(400, 'invalid_value', '"kubectl" is given only with "location".', 'Send {} or {"location": {...}, "kubectl": {...}}.', { field: 'kubectl' });
    const content = await rt.read<ConfigContent | null>('environment.config_content', { project, name });
    if (content === null || !isKubernetes(content)) throw new Refusal(404, 'not_found', `No kubernetes location is written for "${name}".`, 'Write its configuration first (PUT …/config), or send {"location": {...}} to check one before writing it.', { environment: name });
    target = { location: content.location, kubectl: content.kubectl };
  } else {
    const loc = isObject(b.location) ? { name: 'check', ...b.location } : b.location;
    const location = checkLocation(loc);
    let kubectl: { path: string; sha256: string; version?: string };
    if (b.kubectl !== undefined) kubectl = checkKubectl(b.kubectl);
    else {
      const host = await hostKubectl(rt.home);
      if (host.path === null || host.sha256 === null) throw new Refusal(409, 'cluster_unreachable', 'No kubectl was found on this host, and the check names none.', 'Install kubectl, or name it ({"kubectl": {"path", "sha256"}}).', { field: 'kubectl' });
      kubectl = { path: host.path, sha256: host.sha256 };
    }
    target = { location, kubectl };
  }
  await locationCredential(rt, target.location.kubeconfig, 'connection_check', { project, environment: name });
  const answer = await kubernetesOf(rt).connectionCheck(target);
  if (b.location === undefined) {
    const evidence = relayEvidence(answer as unknown as RelayCheckAnswer, target.location.namespace);
    if (evidence !== undefined) await rt.engine('deploy.connection_check_read', { project, environment: name, failure: evidence });
  }
  return answer as unknown as Record<string, unknown>;
}

// POST /v1/projects/:p/environments/:e/config/resolve-secrets (D4 §3.2;
// SEAM.md §313; `surety env config <env> --resolve-secrets`): the current
// version's content written again with the digests of the values the engine
// holds now. Unchanged, the same version answers (200); otherwise a new one.
export async function prepareResolveSecrets(rt: Runtime, project: string, name: string, body: unknown): Promise<Record<string, unknown>> {
  if (name === DESIGN_PREVIEW_ENV) throw environmentReserved(project);
  if (body !== undefined && (!isObject(body) || Object.keys(body).length > 0)) {
    const [extra] = isObject(body) ? Object.keys(body) : [];
    throw new Refusal(400, extra === undefined ? 'invalid_value' : 'unknown_field', 'This command takes no fields.', 'Send {} or no body.', { field: extra ?? null });
  }
  const content = await rt.read<ConfigContent | null>('environment.config_content', { project, name });
  if (content === null) throw new Refusal(404, 'not_found', `No configured environment "${name}".`, 'Write its configuration first (PUT …/config).', { environment: name });
  return prepareConfig(rt, project, name, content, false);
}

// POST /v1/projects/:p/environments/:e/relay (`surety env open`; D4 §5.2;
// Q7; SEAM.md §317): the relay bound on the main thread, on 127.0.0.1 and the
// running generation's configured port, before its transaction records it;
// a port another listener holds is refused, that listener untouched.
export async function prepareRelayOpen(rt: Runtime, project: string, name: string, body: unknown): Promise<Record<string, unknown>> {
  noBody(body);
  const t = await rt.read<{ environment: string; adapter: string; config: string | null; attempt: string; generation: number | null; port: number }>('environment.relay_target', { project, environment: name, credentials: credentialStates(rt.home) });
  // A kubernetes environment's relay (SHAPES.md (kubernetes) §3): the
  // engine's `kubectl port-forward` to its Service on 127.0.0.1:<local_port>.
  if (t.adapter === 'kubernetes') {
    const opened = await kubernetesOf(rt).openRelay({ environment: t.environment, attempt: t.attempt, generation: t.generation, port: t.port, config: t.config });
    if (opened === 'in_use') {
      throw new Refusal(409, 'relay_port_in_use', `Port ${t.port} on 127.0.0.1 has another listener; the relay was not opened and that listener was not touched.`, 'Free the port (or configure another access.local_port), then open the relay again.', { environment: t.environment, port: t.port });
    }
    if (opened !== 'opened') {
      const code = opened.failed.startsWith('location_mismatch') ? 'location_mismatch' : opened.failed.startsWith('cluster_unreachable') ? 'cluster_unreachable' : 'port_forward_failed';
      throw new Refusal(409, code, `The relay to ${name} was not opened: ${opened.failed}.`, 'Read the environment, then open the relay again.', { environment: t.environment, port: t.port, class: code });
    }
    return { environment: t.environment, attempt: t.attempt, generation: t.generation, port: t.port };
  }
  const services = rt.deploy?.services ?? null;
  if (services === null) throw new Refusal(409, 'relay_unavailable', 'This engine runs no service host (no real deployment adapter), so it has no relay to open.', 'Open the relay on an engine that deploys with local_service.', { environment: t.environment });
  const v = rt.config.values;
  const bound = await services.openRelay({
    environment: t.environment,
    attempt: t.attempt,
    generation: t.generation,
    port: t.port,
    limits: { connectTimeoutMs: v.service_link_connect_timeout * 1000, tunnelMaxMs: v.service_link_tunnel_max_seconds * 1000, tunnelsMax: v.service_link_tunnels_max, bufferMaxBytes: v.service_link_buffer_max_bytes },
  });
  if (bound === 'in_use') {
    throw new Refusal(409, 'relay_port_in_use', `Port ${t.port} on 127.0.0.1 has another listener; the relay was not opened and that listener was not touched.`, 'Free the port (or configure another), then open the relay again.', { environment: t.environment, port: t.port });
  }
  return { environment: t.environment, attempt: t.attempt, generation: t.generation, port: t.port };
}

// Whatever the transaction did, a listener the store does not record open
// is closed (a failed transaction leaves no relay behind).
export async function settleRelayOpen(rt: Runtime, prepared: unknown): Promise<void> {
  const p = prepared as { environment?: string; attempt?: string } | undefined;
  if (!p?.environment || !p.attempt) return;
  const open = await rt.read<boolean>('deploy.relay_check', { environment: p.environment, attempt: p.attempt }).catch(() => false);
  if (!open) {
    rt.deploy?.services?.dropRelay(p.environment);
    await rt.deploy?.kubernetes?.dropRelay(p.environment);
  }
}

// DELETE …/relay (`surety env close`): the listener and its tunnels closed
// on the main thread, then recorded.
export async function prepareRelayClose(rt: Runtime, project: string, name: string, body: unknown): Promise<Record<string, unknown>> {
  noBody(body);
  const read = await rt.read<{ environment: { id: string } }>('environment.read', { project, environment: name });
  rt.deploy?.services?.dropRelay(read.environment.id);
  await rt.deploy?.kubernetes?.dropRelay(read.environment.id);
  return { environment: read.environment.id, reason: 'command' };
}

function noBody(body: unknown): void {
  if (body === undefined || body === null) return;
  if (!isObject(body)) throw new Refusal(400, 'invalid_value', 'The request body must be a JSON object.', 'Send {} or no body.', { field: null });
  const [extra] = Object.keys(body);
  if (extra !== undefined) throw new Refusal(400, 'unknown_field', `"${extra}" is not a field of this command.`, 'Send {} or no body.', { field: extra });
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const invalid = (field: string, why: string): Refusal =>
  new Refusal(422, 'config_invalid', `The configuration's ${field} ${why}.`, 'Write a configuration version that the host can run, then request the deployment again; nothing was authorized.', { field });

// The runtime's bytes hashed, cached by its identity on disk.
const hashed = new Map<string, string>();
function sha256File(path: string): Promise<string> {
  const st = statSync(path);
  const key = `${path}:${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}`;
  const known = hashed.get(key);
  if (known) return Promise.resolve(known);
  return new Promise((resolve, reject) => {
    const h = createHash('sha256');
    createReadStream(path)
      .on('data', (d) => h.update(d))
      .on('error', reject)
      .on('end', () => {
        const hex = h.digest('hex');
        hashed.set(key, hex);
        resolve(hex);
      });
  });
}

// What M4 can run on this host (D4 §§3.2, 9.2, Appendix B; SEAM.md §261),
// checked before anything is sealed or authorized: the runtime present and
// of the pinned hash, the start command's program the runtime.
async function checkRuntime(content: ConfigContent): Promise<void> {
  const runtime = content.runtime;
  if (!runtime) throw invalid('runtime', 'is missing');
  let regular = false;
  try {
    regular = statSync(runtime.path).isFile();
  } catch {
    regular = false;
  }
  if (!regular) throw invalid('runtime.path', `names ${runtime.path}, which is not a file on this host`);
  let digest: string;
  try {
    digest = await sha256File(runtime.path);
  } catch {
    throw invalid('runtime.path', `names ${runtime.path}, which cannot be read`);
  }
  if (digest !== runtime.sha256) throw invalid('runtime.sha256', `is not the SHA-256 of ${runtime.path} on this host`);
  // A static configuration names no start command: the engine's server runs
  // under the runtime (SHAPES.md §2).
  if (staticSpec(content) !== null) return;
  const start = content.start ?? [];
  if (start[0] !== runtime.path) throw invalid('start.0', `must be the configured runtime ${runtime.path}, not ${JSON.stringify(start[0])}`);
}

// The start command's arguments against the projection's paths (SEAM.md
// §§259, 261): the entry point, `start[1]`, is a path in the artifact,
// relative to /surety/app (or under it); no argument names an absolute path
// outside /surety/app.
export function checkStart(start: string[], paths: Set<string>): void {
  const entry = start[1];
  const rel = typeof entry === 'string' && entry.startsWith('/surety/app/') ? entry.slice('/surety/app/'.length) : entry;
  if (typeof rel !== 'string' || rel.startsWith('/') || !paths.has(rel)) throw invalid('start.1', `names ${JSON.stringify(entry)}, which is not a file of the sealed artifact`);
  start.forEach((arg, i) => {
    if (i === 0) return;
    for (const m of arg.matchAll(/(?:^|[=:,])(\/[^\s=:,]*)/g)) {
      const p = m[1]!;
      if (p !== '/surety/app' && !p.startsWith('/surety/app/')) throw invalid(`start.${i}`, `names the host path ${p}: the service runs only from its artifact`);
    }
  });
}

// One request per project at a time, from its preparation to its cleanup
// (the slice-23 review's m5): what a request seals and does not record is
// removed before another request can reuse it.
const locks = new Map<string, Promise<void>>();
async function lock(project: string): Promise<() => void> {
  const before = locks.get(project) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((resolve) => (release = resolve));
  const chained = before.then(() => mine);
  locks.set(project, chained);
  await before;
  return () => {
    release();
    if (locks.get(project) === chained) locks.delete(project);
  };
}

interface Prepared {
  project: string;
  sealed: SealedArtifact | null;
  [key: string]: unknown;
}
const pendingCleanup = new WeakMap<object, { release: () => void; sealed: Sealed | null }>();

// POST /v1/projects/:p/deployments {candidate, environment} (D4 §4.1; J3):
// nothing else. A digest, an identity or targets from the caller are
// refused, naming the field, and nothing is recorded. Before anything is
// sealed: a request that would coalesce seals nothing; one whose
// configuration is `secrets_changed`, or names a runtime or start command
// the host cannot run (M312), is refused. Then the artifact is sealed from
// the candidate's revision under the current configuration, within its
// bounds; the gate's facts are read.
export async function prepareDeployment(rt: Runtime, project: string, body: unknown): Promise<Prepared> {
  if (!isObject(body)) throw new Refusal(400, 'invalid_value', 'The body must be a JSON object.', 'Send {"candidate", "environment"}.', { field: null });
  for (const key of Object.keys(body)) {
    if (key !== 'candidate' && key !== 'environment' && key !== 'preview_hash') {
      throw new Refusal(400, 'unknown_field', `"${key}" is not a field of a deployment request: the engine derives the authorization's binding itself.`, 'Send only candidate and environment.', { field: key });
    }
  }
  for (const field of ['candidate', 'environment']) {
    if (typeof body[field] !== 'string' || (body[field] as string) === '') throw new Refusal(400, 'invalid_value', `"${field}" must be a non-empty string.`, 'Send {"candidate", "environment"}.', { field });
  }
  const startedMs = nowMs();
  const release = await lock(project);
  let sealed: Sealed | null = null;
  try {
    const facts = await rt.read<{ candidate: string; revision: string; environment: string; name: string; config: { status: string; content: ConfigContent }; repo: string; pending: boolean }>('deploy.request_facts', {
      project,
      candidate: body.candidate,
      environment: body.environment,
    });
    // A kubernetes location whose credential is not usable is refused for
    // that, with its action, before anything else of the request (and
    // before what its absence also changed: a configuration whose recorded
    // digest the held value no longer gives).
    if (isKubernetes(facts.config.content)) {
      const kc = facts.config.content as KubernetesContent;
      await locationCredential(rt, kc.location.kubeconfig, 'deploy', { project, environment: facts.environment });
      // The location's cluster read now (M618 (e); the Verifier's decision
      // 2 of 2026-10-29): one that reaches another cluster than its binding
      // is refused location_mismatch before anything is authorized, naming
      // what differs. A read that fails (unreachable, ...) refuses nothing
      // here: the effect's own binding read decides, as before.
      const bound = kc.location.cluster;
      if (bound) {
        const read = await kubernetesOf(rt).readCluster({ config: null, content: kc, loc: kc.location, namespace: kc.location.namespace });
        if ('ok' in read) {
          const differs = (['server', 'ca_sha256', 'id'] as const).filter((x) => bound[x] !== read.ok[x]);
          if (differs.length > 0) {
            throw new Refusal(409, 'location_mismatch', `The location ${kc.location.name} of ${facts.name} now reaches another cluster than its binding: its ${differs.map((x) => `${x} ${read.ok[x]} (bound ${bound[x]})`).join('; ')}.`, 'Nothing was authorized. Correct the kubeconfig or context, or write the location again without a cluster binding to bind it to the cluster it reaches now, then request the deployment again.', {
              environment: facts.environment,
              field: 'location.cluster',
              class: 'location_mismatch',
              differs,
              read: read.ok,
              bound,
            });
          }
        }
      }
    }
    // D4 (DECISIONS item 57): outside the approved brief's target, the
    // owner's decision first (raised now, committed); the request sent again
    // with its preview_hash confirms it. Nothing is sealed before.
    const target = await rt.engine<{ required: boolean; decision?: string; preview_hash?: string; confirmed?: boolean; origin?: string }>('deploy.target_confirm', { project, candidate: facts.candidate, environment: body.environment, preview_hash: body.preview_hash });
    if (target.required && target.confirmed !== true) throw confirmRequired({ environment: facts.name, decision: target.decision!, preview_hash: target.preview_hash!, origin: target.origin! });
    const gate = await gateFacts(rt, project, facts.candidate);
    const base = { project, candidate: facts.candidate, environment: body.environment, builder: BUILDER, facts: gate, ...(typeof body.preview_hash === 'string' ? { preview_hash: body.preview_hash } : {}) };
    if (facts.pending) {
      const prepared: Prepared = { ...base, sealed: null, specFingerprint: '' };
      pendingCleanup.set(prepared, { release, sealed: null });
      return prepared;
    }
    if (facts.config.status === 'secrets_changed') {
      throw new Refusal(409, 'config_secrets_changed', `A secret the current configuration of ${facts.name} names has a value other than its version records.`, 'Write a new configuration version, then request the deployment again.', {
        environment: facts.environment,
      });
    }
    const kube = isKubernetes(facts.config.content);
    const service = isServiceMode(facts.config.content);
    // A kubernetes location in service mode deploys the candidate's recorded
    // image (M656 (c)): with none recorded, refused before anything is
    // sealed or authorized, naming the operator's step.
    if (service) {
      const image = await rt.read<unknown>('deploy.image_record_for', { environment: facts.environment, candidate: facts.candidate });
      if (image === null) throw imageNotRecorded(project, facts.name, facts.candidate, facts.environment);
    }
    if (kube) {
      const pin = kubernetesOf(rt).pinned((facts.config.content as KubernetesContent).kubectl);
      if (pin !== null) throw invalid('kubectl', `names ${pin}`);
    } else await checkRuntime(facts.config.content);
    const exclude = ((facts.config.content.artifact as { exclude?: string[] } | undefined)?.exclude ?? []).slice();
    const v = rt.config.values as unknown as Record<string, number>;
    try {
      sealed = await sealArtifact({
        home: rt.home,
        project,
        repo: facts.repo,
        revision: facts.revision,
        exclude,
        bounds: {
          maxEntries: v.artifact_max_entries!,
          maxBytes: v.artifact_max_bytes!,
          totalMax: v.artifacts_max_bytes!,
          reserveDisk: v.host_reserve_disk!,
          deadlineSeconds: v.artifact_prepare_deadline!,
          startedMs,
          freeBytes: () => seamArtifactFreeBytes() ?? homeFreeBytes(rt.home),
          admission: (digest) => rt.read('deploy.artifact_admission', { project, digest }),
          inspect: (paths) => {
            // A service-mode location's workload is its image: the tree
            // holds no start the engine runs.
            if (service) return;
            const spec = staticSpec(facts.config.content);
            if (spec !== null) checkStaticEntry(spec, paths);
            else {
              checkStart(facts.config.content.start ?? [], paths);
              // A service's declared serving entry (M625 (a)).
              const serving = servingSpec(facts.config.content);
              if (serving !== null) checkServingEntry(serving, paths);
            }
          },
        },
      });
    } catch (err) {
      if (err instanceof ArtifactRefused) {
        const { refusal, ...detail } = err.subject as { refusal: string };
        await rt.engine('deploy.artifact_refused', { project, refusal, detail, candidate: facts.candidate, environment: facts.environment });
      }
      throw err;
    }
    if (sealed.reused === 'corrupt') {
      // The sealed copy no longer rehashes (D4 §3.1): the artifact `failed`
      // and its finding recorded, then the request refused.
      await rt.engine('deploy.artifact_corrupt', { project, digest: sealed.digest, where: 'reuse' });
      throw new Refusal(409, 'artifact_corrupt', `The sealed artifact ${sealed.digest} failed its rehash and is not deployed.`, 'Nothing was authorized. Read the security finding; the sealed copy must be replaced by hand.', {
        artifact_digest: sealed.digest,
      });
    }
    // The kubernetes image path (SHAPES.md (kubernetes) §§2, 3): the sealed
    // artifact travels gzipped in a ConfigMap, within artifact_max_bytes,
    // refused before any authorization when it does not fit.
    if (kube && !service) {
      const max = (facts.config.content as KubernetesContent).artifact_max_bytes;
      const size = tarGzOfManifest(sealed.path, sealed.manifest as ManifestEntry[]).length;
      if (size > max) {
        throw new Refusal(422, 'artifact_too_large', `The artifact gzipped is ${size} bytes, more than the location's artifact_max_bytes (${max}): it does not fit in the ConfigMap that carries it.`, 'Exclude what the site does not need (artifact.exclude), or deploy it on local_service; an image build and registry are not supported yet. Nothing was authorized.', {
          size,
          limit: max,
          artifact_digest: sealed.digest,
        });
      }
    }
    const { spec, created: _created, ...artifact } = sealed;
    const prepared: Prepared = { ...base, sealed: artifact, specFingerprint: spec };
    pendingCleanup.set(prepared, { release, sealed });
    return prepared;
  } catch (err) {
    await cleanup(rt, project, sealed).catch((e) => log('deployment request', e, { what: 'cleanup' }));
    release();
    throw err;
  }
}

// After the request's transaction, whatever its answer: a sealed directory
// this request made and no row records is removed, then the project's lock
// released.
export async function settleDeployment(rt: Runtime, prepared: unknown): Promise<void> {
  const held = typeof prepared === 'object' && prepared !== null ? pendingCleanup.get(prepared) : undefined;
  if (!held) return;
  pendingCleanup.delete(prepared as object);
  try {
    await cleanup(rt, (prepared as Prepared).project, held.sealed);
  } catch (err) {
    log('deployment request', err, { what: 'cleanup' });
  } finally {
    held.release();
  }
}

async function cleanup(rt: Runtime, project: string, sealed: Sealed | null): Promise<void> {
  if (sealed === null || !sealed.created) return;
  // Recorded by its project and digest, whatever the spelling of its path.
  const rows = await rt.read<{ project: string; digest: string; path: string }[]>('deploy.artifact_rows');
  if (rows.some((r) => r.project === project && r.digest === sealed.digest)) return;
  removeUnrecorded(rt.home, sealed.path, rows.some((r) => r.project === project));
}


// ---- the kubernetes service mode's image record (the M7 plan §3n M656) ------------------------

export function imageNotRecorded(project: string, name: string, candidate: string, environment: string): Refusal {
  return new Refusal(
    409,
    'image_not_recorded',
    `No image of candidate ${candidate} is recorded for ${name}: a kubernetes location in service mode runs the candidate's own image, which the operator builds and publishes.`,
    `Build the image from the candidate with its artifact digest as the io.surety.artifact_digest label (GET /v1/projects/${project}/environments/${name}/images names it), publish it to the location's registry, then record it: POST /v1/projects/${project}/environments/${name}/images {"candidate": "${candidate}", "image_ref": "<registry host>/<repository>@sha256:<digest>", "built_by": "<who built it>", "published_by": "<who published it>"}. Then request the deployment again.`,
    { environment, candidate },
  );
}

function artifactBounds(rt: Runtime, project: string, startedMs: number): PrepareBounds {
  const v = rt.config.values as unknown as Record<string, number>;
  return {
    maxEntries: v.artifact_max_entries!,
    maxBytes: v.artifact_max_bytes!,
    totalMax: v.artifacts_max_bytes!,
    reserveDisk: v.host_reserve_disk!,
    deadlineSeconds: v.artifact_prepare_deadline!,
    startedMs,
    freeBytes: () => seamArtifactFreeBytes() ?? homeFreeBytes(rt.home),
    admission: (digest) => rt.read('deploy.artifact_admission', { project, digest }),
    inspect: () => undefined,
  };
}

// The artifact digest a candidate seals to in an environment (its
// configuration's exclusions), computed from its tree.
async function candidateArtifactDigest(rt: Runtime, project: string, facts: { repo: string; revision: string; config: { content: ConfigContent } }): Promise<string> {
  const exclude = ((facts.config.content.artifact as { exclude?: string[] } | undefined)?.exclude ?? []).slice();
  return (await artifactDigestOf({ repo: facts.repo, revision: facts.revision, exclude, bounds: artifactBounds(rt, project, nowMs()) })).digest;
}

const IMAGE_FIELDS = ['candidate', 'image_ref', 'built_by', 'published_by'];

// POST /v1/projects/:p/environments/:e/images {candidate, image_ref,
// built_by, published_by}: the image read from the location's registry by
// its digest (a tag is refused), tied to the candidate by its
// io.surety.artifact_digest label (another candidate's is refused), or, when
// the registry gives no label, by the running /__surety/identity at
// verification (`identity_source runtime_identity`). Surety builds and
// publishes nothing; it records who the operator says did.
export async function prepareImageRecord(rt: Runtime, project: string, name: string, body: unknown): Promise<Record<string, unknown>> {
  if (!isObject(body)) throw new Refusal(400, 'invalid_value', 'The body must be a JSON object.', 'Send {"candidate", "image_ref", "built_by", "published_by"}.', { field: null });
  for (const k of Object.keys(body)) if (!IMAGE_FIELDS.includes(k)) throw new Refusal(400, 'unknown_field', `"${k}" is not a field of an image record.`, 'Send {"candidate", "image_ref", "built_by", "published_by"}.', { field: k });
  for (const k of IMAGE_FIELDS) {
    const v = body[k];
    if (typeof v !== 'string' || v === '' || v.length > (k === 'image_ref' ? 512 : 200)) throw new Refusal(400, 'invalid_value', `"${k}" must be a non-empty string.`, 'Send {"candidate", "image_ref", "built_by", "published_by"}.', { field: k });
  }
  const ref = body.image_ref as string;
  if (!IMAGE_DIGEST_PART.test(ref)) {
    throw new Refusal(400, 'mutable_image_reference', `The image ${JSON.stringify(ref)} is not named by its digest: a tag can be moved to other bytes.`, 'Name the image by its digest (<registry host>/<repository>@sha256:<64 hex>); nothing was recorded.', { field: 'image_ref', image: ref });
  }
  if (!IMAGE_REFERENCE.test(ref)) throw new Refusal(400, 'invalid_value', `"image_ref" ${JSON.stringify(ref)} is not an image reference.`, 'Send <registry host>/<repository>@sha256:<64 hex>.', { field: 'image_ref' });
  const facts = await rt.read<{ candidate: string; revision: string; environment: string; name: string; config: { status: string; content: ConfigContent }; repo: string }>('deploy.request_facts', { project, candidate: body.candidate, environment: name });
  if (!isServiceMode(facts.config.content)) {
    throw new Refusal(409, 'not_service_mode', `${facts.name} is not a kubernetes location in service mode: an image is recorded only for one.`, 'Write the environment\'s configuration with mode "service", then record the image.', { environment: facts.environment });
  }
  const registry = (facts.config.content as KubernetesContent).registry!;
  const repository = repositoryOf(ref, registry);
  if (repository === null) {
    throw new Refusal(422, 'image_not_in_registry', `The image ${ref} is not in the location's registry ${registry.host}.`, `Publish it to ${registry.host} and name it there; nothing was recorded.`, { field: 'image_ref', registry: registry.host });
  }
  const digest = ref.slice(ref.lastIndexOf('@') + 1);
  const read = await readImage(registry.url, repository, digest, (rt.config.values as unknown as Record<string, number>).adapter_read_deadline! * 1000);
  if ('failed' in read) {
    throw new Refusal(read.failed.code === 'image_not_found' ? 404 : 409, read.failed.code, `The image ${ref} could not be read from ${registry.url}: ${read.failed.reason}.`, 'Publish the image to the location\'s registry (or make the registry reachable), then record it again; nothing was recorded.', { image: ref, registry: registry.url });
  }
  const artifact = await candidateArtifactDigest(rt, project, facts);
  const label = read.ok.labels[LABEL_ARTIFACT] ?? null;
  if (label !== null && label !== artifact) {
    throw new Refusal(409, 'image_not_of_candidate', `The image ${ref} is labelled ${LABEL_ARTIFACT}=${label}, which is not candidate ${facts.candidate}'s artifact digest ${artifact}.`, 'Build the image from this candidate (its artifact digest as the label), publish it, then record it; nothing was recorded.', {
      image: ref,
      label,
      artifact_digest: artifact,
      candidate: facts.candidate,
    });
  }
  return {
    project,
    environment: name,
    candidate: facts.candidate,
    artifact_digest: artifact,
    image_ref: ref,
    image_digest: read.ok.image_digest,
    version: read.ok.labels[LABEL_VERSION] ?? null,
    built_by: body.built_by,
    published_by: body.published_by,
    identity_source: label !== null ? 'image_label' : 'runtime_identity',
  };
}

// GET /v1/projects/:p/environments/:e/images: the records, and the current
// candidate with the artifact digest its image must carry (what the
// operator builds with).
export async function readImageRecords(rt: Runtime, project: string, name: string): Promise<Record<string, unknown>> {
  const listed = await rt.read<{ environment: string; records: unknown[]; candidate: string | null }>('environment.images', { project, environment: name });
  let current: Record<string, unknown> | null = null;
  if (listed.candidate !== null) {
    const facts = await rt.read<{ candidate: string; revision: string; repo: string; config: { content: ConfigContent } }>('deploy.request_facts', { project, candidate: listed.candidate, environment: name });
    let artifact: string | null = null;
    let why: string | null = null;
    try {
      artifact = await candidateArtifactDigest(rt, project, facts);
    } catch (err) {
      why = err instanceof Error ? err.message : String(err);
    }
    current = { id: facts.candidate, revision: facts.revision, artifact_digest: artifact, ...(why !== null ? { artifact_digest_unread: why } : {}), label: LABEL_ARTIFACT };
  }
  return { environment: listed.environment, records: listed.records, candidate: current };
}
