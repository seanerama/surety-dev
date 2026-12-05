// The deployment adapter contract (D4 §2, Appendix B). Two calls are effects
// and four are reads; every call carries a deadline and an output bound and
// returns a typed result. An effect's result is a claim (provenance
// `claimed`): no adapter result completes an attempt (§2.3). A read returns
// what it could not read as unread, never as a default (CH 9).
//
// An effect is made only after its capability passed the store check of
// D4 §2.2 (release-operator.ts, `adapterCall`). Reads and effects are
// bounded here by `adapter_effect_deadline`, `adapter_read_deadline` and
// `adapter_output_max_bytes`. Main thread only; no transaction is held
// across a call (D1 §6.1).
//
// In harness mode under `--harness-deploy-adapter scripted` (the default) the
// seam answers the scripted adapter (SEAM.md §247); otherwise the production
// adapter the engine built at start (adapters/local-service.ts), or, where
// none was built, an adapter with nothing to call, whose every effect is
// `not_issued` and every read `unavailable`, so unknown.

import { redactValue } from '../records/redact.js';
import { seamDeploymentAdapter, seamForgeCapability } from '../testing/seam.js';

export type AdapterEffectResult = 'issued' | 'refused' | 'not_issued' | 'uncertain';
export type AdapterReadFailure = 'unavailable' | 'deadline' | 'output_exceeded' | 'invalid_response';
export type ReconcileOutcome = 'applied' | 'absent' | 'partial' | 'conflicting' | 'unknown';
export type IdentityMatch = 'match' | 'differs' | 'unread';
export type Supervision = 'attached' | 'unknown';
export type ReadBy = 'operation' | 'observation';

// A process instance, as /proc names it: a pid and its start time.
export interface Instance {
  pid: number;
  start_time: number;
}

export interface DeployCapability {
  kind: 'deploy';
  environment: string;
  operation: string;
  attempt: string;
  generation: number;
  incarnation: string;
  lease_generation: number;
  artifact_digest: string;
  sealed_path: string;
  config_identity: string;
  config_version: string;
  targets: string[];
  create_units: string[];
  prior: { unit: string; instance: Instance | null }[];
  // The units of earlier attempts of the operation this attempt may clean
  // up (D4 §4.4; E112: only after `partial`, by the human's retry).
  cleanup: string[];
}

export interface TeardownCapability {
  kind: 'teardown';
  environment: string;
  operation: string;
  attempt: string;
  generation: number;
  incarnation: string;
  lease_generation: number;
  // The exact units its frozen intent names; nothing else is stopped.
  stop_units: string[];
}

export type Capability = DeployCapability | TeardownCapability;

export interface EffectReceipt {
  result: AdapterEffectResult;
  steps: { at: string; step: string; detail: string }[];
}

// What a read found of one unit of the environment.
export interface InventoryEntry {
  resource: string;
  kind: 'unit' | 'cgroup' | 'socket' | 'directory';
  recorded: boolean;
  state: string;
  pendingJob: boolean | 'unread';
  // The generation the resource belongs to (a unit's, from its name; a
  // cgroup's, socket's or directory's, as read).
  generation?: number | 'unread' | null;
  invocation_id?: string | 'unread' | null;
  // A unit's cgroup as the target reports it (a real unit's ControlGroup
  // under /sys/fs/cgroup); null when it has none (inactive, failed).
  cgroup?: string | 'unread' | null;
  instance?: Instance | 'unread' | null;
  tree?: string | 'unread' | null;
}

// What `status` reads (D4 §9.3; Appendix B: "reconcile and status take §2.4's
// inventory"): the environment's inventory, whether it was complete, and per
// target its status.
export interface TargetInventory {
  complete: boolean;
  inventory: InventoryEntry[];
  targets: TargetStatus[];
}

export interface TargetStatus {
  target: string;
  unit: string | null;
  active: boolean | 'unread';
  instance: Instance | 'unread' | null;
  generation: number | 'unread' | null;
  supervision: Supervision;
  at: string;
  failure?: AdapterReadFailure;
}

export interface IdentityRead {
  target: string;
  method: string;
  expected: string;
  read: string | 'unread';
  match: IdentityMatch;
  instance: Instance | 'unread';
  generation: number | 'unread';
  at: string;
  // The read's elapsed time as the engine measured it, and, on anything but
  // `match`, what did not hold (SEAM.md §259).
  duration_ms?: number | null;
  detail?: { field: string; [key: string]: unknown } | null;
}

export interface Reconciliation {
  outcome: ReconcileOutcome;
  complete: boolean;
  inventory: InventoryEntry[];
  reads: TargetStatus[];
  identity: IdentityRead[];
  // The kubernetes adapter's (SHAPES.md (kubernetes) §§3, 4): the rollout of
  // the attempt's generation as read, and the failure class the read found.
  rollout?: RolloutStatus | null;
  failure?: { code: string; reason: string } | null;
}

// A Deployment's rollout as read (SHAPES.md (kubernetes) §3; the console's
// settled interface, point 4).
export interface RolloutStatus {
  phase: 'progressing' | 'available' | 'failed' | 'unknown';
  observed_generation: number | null;
  updated_replicas: number | null;
  available_replicas: number | null;
  conditions: { type: string; status: string; reason: string | null; message: string | null }[];
  pod: { phase: string | null; images: { name: string; digest: string | null }[] } | null;
  // The engine's generation this read is of (the kubernetes adapter's
  // status read names it; absent on reads that do not).
  generation?: number | null;
}

export interface LogTail {
  bytes: number;
  text: string;
}

export interface EnvRef {
  environment: string;
  prefix: string;
  // The attempt whose service a `logs` read collects from (the current
  // generation's, as the store recorded it).
  attempt?: string | null;
}

export interface TargetExpectation {
  target: string;
  digest: string;
  unit: string | null;
  generation: number | null;
  instance: Instance | null;
  // What the real read checks besides (D4 §3.4): the init recorded at the
  // grant, the unit's recorded cgroup and invocation, the runtime and the
  // start command, the sealed copy and its manifest.
  init?: Instance | null;
  attempt?: string | null;
  cgroup?: string | null;
  invocation_id?: string | null;
  exe?: string | null;
  exe_sha256?: string | null;
  argv?: string[] | null;
  sealed_path?: string | null;
  manifest?: unknown[] | null;
}

// What reconcile is given: the operation's frozen intent and the attempt's.
export interface OperationIntent {
  operation: string;
  kind: 'deploy' | 'teardown';
  environment: string;
  prefix: string;
  digest: string | null;
  targets: string[];
}

export interface AttemptIntent {
  attempt: string;
  generation: number;
  create_units: string[];
  prior: { unit: string; instance: Instance | null }[];
  cleanup: string[];
  stop_units: string[];
  // Every unit a frozen intent of the environment names: what the store
  // recorded for it.
  recorded_units: string[];
  // What an identity read of g expects (§3.4), for a deploy's reconcile.
  expect?: TargetExpectation[];
}

// The engine's launch socket, as a service launcher reaches it (D4 §9.2):
// the launch authorization asked once with the init's instance, and the
// init's `started` report of the application. The reply names what the
// launcher is to run.
export interface LaunchChannel {
  // The kernel lane's launch stand-in only (SEAM.md §247): the scripted
  // unit's cgroup and invocation recorded on the domain, as the real
  // launcher's placement records the unit's ControlGroup (SEAM.md §278).
  placed?(p: { unit: string; cgroup: string; invocation_id: string; pid: number }): Promise<void>;
  // Granted, the reply carries the service's environment, its secret
  // values included (D4 §7.2; SEAM.md §313): held in memory by whoever
  // stands in for the init, never written.
  authorize(init: Instance): Promise<{ granted: false } | { granted: true; exe: string; exe_sha256: string | null; argv: string[]; env: Record<string, string> }>;
  started(app: Instance & { exe: string; exe_sha256: string | null; argv: string[] }): Promise<void>;
}

export interface DeploymentAdapter {
  readonly id: string;
  readonly version: string;
  readonly reach: 'service_link' | 'proxy';
  readonly identityMethod: string;
  deploy(cap: DeployCapability, signal: AbortSignal, launch: LaunchChannel): Promise<EffectReceipt>;
  teardown(cap: TeardownCapability, signal: AbortSignal): Promise<EffectReceipt>;
  reconcile(op: OperationIntent, attempt: AttemptIntent, signal: AbortSignal): Promise<Reconciliation>;
  // `by`: who reads (SEAM.md §247, amended by §291): an operation (the
  // default) or the observation job. The real adapter reads alike for both.
  status(env: EnvRef, expect: TargetExpectation[], signal: AbortSignal, by?: ReadBy): Promise<TargetInventory>;
  verify(env: EnvRef, expect: TargetExpectation[], signal: AbortSignal, by?: ReadBy): Promise<IdentityRead[]>;
  logs(env: EnvRef, target: string, maxBytes: number, signal: AbortSignal): Promise<LogTail>;
}

export interface DeployBounds {
  effectMs: number;
  readMs: number;
  outputBytes: number;
}

const FAILURE_CLASSES: readonly AdapterReadFailure[] = ['unavailable', 'deadline', 'output_exceeded', 'invalid_response'];

export class AdapterUnavailable extends Error {
  constructor(readonly failure: AdapterReadFailure) {
    super(`adapter read failed: ${failure}`);
  }
}

// The class a failed call reported, or `unavailable`: an error the adapter
// raised without one is a call that could not be made.
function failureClass(err: unknown): AdapterReadFailure {
  const f = (err as { failure?: unknown } | null)?.failure;
  return FAILURE_CLASSES.includes(f as AdapterReadFailure) ? (f as AdapterReadFailure) : 'unavailable';
}

// An adapter with nothing to call: nothing is issued and nothing is read.
const none = (id: string): DeploymentAdapter => ({
  id,
  version: 'none',
  reach: 'service_link',
  identityMethod: 'tree_digest',
  deploy: async () => ({ result: 'not_issued', steps: [{ at: new Date().toISOString(), step: 'adapter', detail: `no ${id} adapter is built in this engine` }] }),
  teardown: async () => ({ result: 'not_issued', steps: [{ at: new Date().toISOString(), step: 'adapter', detail: `no ${id} adapter is built in this engine` }] }),
  reconcile: async () => {
    throw new AdapterUnavailable('unavailable');
  },
  status: async () => {
    throw new AdapterUnavailable('unavailable');
  },
  verify: async () => {
    throw new AdapterUnavailable('unavailable');
  },
  logs: async () => {
    throw new AdapterUnavailable('unavailable');
  },
});

// The production adapters this engine built at start (deploy/adapters/).
const production = new Map<string, DeploymentAdapter>();
export function setProductionAdapter(adapter: DeploymentAdapter): void {
  production.set(adapter.id, adapter);
}

export function adapterFor(id: string): DeploymentAdapter {
  return (seamDeploymentAdapter(id) as DeploymentAdapter | null) ?? production.get(id) ?? none(id);
}

// A call bounded by its deadline and its output bound. The signal is
// aborted at the deadline; an adapter that does not settle then is left,
// and its outcome is `deadline`.
async function bounded<T>(
  call: (signal: AbortSignal) => Promise<T>,
  ms: number,
  outputBytes: number,
  settled?: (p: Promise<unknown>) => void,
  external?: AbortSignal,
): Promise<{ ok: T } | { failure: AdapterReadFailure }> {
  const ctl = new AbortController();
  // A cancellation from outside the call (a preempting teardown, D4 §4.6
  // step 1) aborts it as its deadline would: the adapter's own children are
  // killed through their handles, and nothing else.
  if (external) {
    if (external.aborted) ctl.abort();
    else external.addEventListener('abort', () => ctl.abort(), { once: true });
  }
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<{ failure: AdapterReadFailure }>((resolve) => {
    timer = setTimeout(() => {
      ctl.abort();
      resolve({ failure: 'deadline' });
    }, ms);
  });
  try {
    const done = call(ctl.signal).then(
      (value): { ok: T } | { failure: AdapterReadFailure } => {
        let size: number;
        try {
          size = Buffer.byteLength(JSON.stringify(value) ?? '', 'utf8');
        } catch {
          return { failure: 'invalid_response' };
        }
        return size > outputBytes ? { failure: 'output_exceeded' } : { ok: value };
      },
      (err): { failure: AdapterReadFailure } => ({ failure: failureClass(err) }),
    );
    // The call itself, settled however long it takes after its deadline:
    // an effect is reconciled only once its host calls have returned or
    // been awaited (D4 §2.4, quiescence).
    settled?.(done);
    return await Promise.race([done, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

// An effect: `adapterCall`, the adapter's one entry point for effects (D4
// §2.2). The capability it presents (as minted, or as SEAM.md §315's fault
// forged it, harness only) is checked by `guard` against the store before
// anything else: a member that fails refuses the call with nothing issued,
// and the adapter is never reached. Past its deadline or its output bound,
// or answered in a way that cannot be interpreted, it is `uncertain`:
// ambiguous until a read settles it (§2.1).
export async function effectCall(
  adapter: DeploymentAdapter,
  minted: Capability,
  launch: LaunchChannel,
  b: DeployBounds,
  opts: { guard: (cap: Capability) => Promise<string | null>; cancel?: AbortSignal; onStart?: (settled: Promise<unknown>) => void },
): Promise<{ receipt: EffectReceipt; bound: AdapterReadFailure | null; settled: Promise<unknown>; refused: string | null }> {
  const cap = seamForgeCapability(minted);
  const failed = await opts.guard(cap);
  if (failed !== null) {
    return { receipt: { result: 'refused', steps: [{ at: new Date().toISOString(), step: 'capability', detail: `refused: ${failed}` }] }, bound: null, settled: Promise.resolve(), refused: failed };
  }
  const { cancel, onStart } = opts;
  let settled: Promise<unknown> = Promise.resolve();
  const r = await bounded(
    (signal) => (cap.kind === 'deploy' ? adapter.deploy(cap, signal, launch) : adapter.teardown(cap, signal)),
    b.effectMs,
    b.outputBytes,
    (p) => {
      settled = p.catch(() => undefined);
      onStart?.(settled);
    },
    cancel,
  );
  const at = new Date().toISOString();
  if ('failure' in r) return { receipt: { result: 'uncertain', steps: [{ at, step: 'bound', detail: r.failure }] }, bound: r.failure, settled, refused: null };
  const receipt = r.ok;
  if (!receipt || !['issued', 'refused', 'not_issued', 'uncertain'].includes(receipt.result)) {
    return { receipt: { result: 'uncertain', steps: [{ at, step: 'bound', detail: 'invalid_response' }] }, bound: 'invalid_response', settled, refused: null };
  }
  const steps = Array.isArray(receipt.steps) ? receipt.steps.map((s) => ({ at: String(s.at), step: String(s.step), detail: String(s.detail).slice(0, 2000) })) : [];
  return { receipt: { result: receipt.result, steps }, bound: null, settled, refused: null };
}

// `cancel`: the engine's own stop (the observer's, at shutdown) aborts the
// read as its deadline would.
// Every value a read returns passes the redactor before the engine keeps or
// answers with any of it: what the host says about a service's processes
// (arguments, error details) is untrusted output for publication (D4 §7.3).
export async function readCall<T>(call: (signal: AbortSignal) => Promise<T>, b: DeployBounds, cancel?: AbortSignal): Promise<{ ok: T } | { failure: AdapterReadFailure }> {
  const r = await bounded(call, b.readMs, b.outputBytes, undefined, cancel);
  return 'failure' in r ? r : { ok: redactValue(r.ok) };
}
