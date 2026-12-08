// The check runner, class `direct` (D3 §§2.1 to 2.7; L1, L2, L4): the
// Checks tick step's admission and one supervisor per admitted execution.
//
// An execution is not a run: no role, no model, no invocation receipt, no
// grant. It reuses D2's launcher, domain init, volatile filesystem, boundary
// and resource envelope, with the check execution in the invocation's place
// (L1): its domain is allocated by the admission transaction; its cgroup is
// made here only while its launch is not closed; the launcher
// (invoke/sandboxed.ts) places itself and is authorized by a transaction
// bound to the execution, the incarnation and the check lease's generation;
// the domain init execs the check's program with no shell and reports
// `started`, the exit and `orphans` on its own channel; termination with
// closure is D2's (boundary/terminate.ts). Nothing here starts a process
// itself: processes start only through the launcher and engine git.
//
// The runner switch (SEAM.md §177): executions are admitted only on the real
// boundary of an engine with a scope, and only while the active host
// qualification has a qualified `check_runner`. On the kernel lane's
// scripted boundary registrations stay `queued`.

import { startKubernetesLink } from '../deploy/kubernetes-link.js';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';

import { createDomainCgroup, verifyLimits } from '../boundary/cgroup.js';
import { type DomainHolder, terminateDomain } from '../boundary/terminate.js';
import { validateReadPaths } from '../invoke/sandbox/plan.js';
import { domainArea } from '../invoke/sandbox/prepare.js';
import { entriesFingerprint, planEntries } from '../invoke/sandbox/mounts.js';
import { type ResolvedTools, engineNode, initNodeCopy, initNodeIn, resolveSandboxTools } from '../invoke/sandbox/tools.js';
import { DOMAIN_MARKER } from '../invoke/processes.js';
import { type BackendLaunch, INIT_SCRIPT, SandboxLaunch } from '../invoke/sandboxed.js';
import { writeWholeRecord } from '../records/files.js';
import { heldSecret, maskLeadingSuffix, maskTrailingPrefix, redactText, scanBytes } from '../records/redact.js';
import type { ServiceLink } from '../deploy/service-host.js';
import { nowIso } from '../clock.js';
import { finishEgress, startEgress } from '../invoke/proxy/egress.js';
import type { DomainProxy } from '../invoke/proxy/proxy.js';
import { FORWARDER_PORT } from '../invoke/sandbox/prepare.js';
import { EGRESS_SOCKET } from '../invoke/sandbox/mounts.js';
import { type Runtime, log } from '../runtime.js';
import type { Admission, ResultFields } from '../store/transitions/checks.js';
import type { DomainRow } from '../store/transitions/boundary.js';
import { pausePoint, seamCheckDomainLimits, seamLauncherBarriers, seamLauncherReached, seamMainFault, seamProfileMaxima, seamScriptedExecution } from '../testing/seam.js';
import { hostIdentity } from '../trust/host.js';
import { type CheckTree, MaterializationFailed, listTrees, materialize, projectionOf, releaseTree } from './checktree.js';
import { checkLimits } from './limits.js';
import { ASSETS_MOUNT, LINK_SOCKET, buildCheckPlan, inputMountConflict, inputOverlayOverlong, inputTargetConflict } from './profile.js';
import { assetVariable } from '../design/asset-inputs.js';
import { isSlug, within } from '../design/paths.js';
import { blobAt } from '../design/tree.js';
import { DESIGN_ROOT } from '../design/inventory.js';
import { protectedSetAt } from '../protected/set.js';
import type { Definition, Governed } from './schema.js';
import { PROJECT_POLICY } from '../config/schema.js';
import { checkSecretVariable, targetValue, targetVariable } from './variables.js';
import { servingProgramPath } from './programs/path.js';
import { SERVING_KIND } from './schema.js';

// The largest manifest the serving check is handed, in bytes of JSON (one
// variable of the check's environment; Linux bounds a string at 128 KiB).
export const SERVING_MANIFEST_MAX = 120_000;

let tools: ResolvedTools | null = null;

// A deployment secret's variable in a check's environment (checks/variables.ts).
export { checkSecretVariable };

// Standard output and error, interleaved as they arrived, keeping the first
// and the last halves of the bound and counting what was dropped between
// them (D3 §2.6). Output volume never cancels a check.
export class OutputCapture {
  private readonly head: Buffer[] = [];
  private headBytes = 0;
  private tail: Buffer = Buffer.alloc(0);
  dropped = 0;

  constructor(private readonly max: number) {}

  push(chunk: Buffer): void {
    const half = Math.floor(this.max / 2);
    let rest = chunk;
    if (this.headBytes < half) {
      const take = rest.subarray(0, half - this.headBytes);
      this.head.push(take);
      this.headBytes += take.length;
      rest = rest.subarray(take.length);
    }
    if (rest.length === 0) return;
    const keep = this.max - half;
    const joined = Buffer.concat([this.tail, rest]);
    if (joined.length > keep) {
      this.dropped += joined.length - keep;
      this.tail = Buffer.from(joined.subarray(joined.length - keep));
    } else this.tail = joined;
  }

  // With bytes dropped between the parts, a held secret cut there leaves a
  // fragment at each edge the redactor cannot recognize: each is masked
  // (records/redact.ts, the slice-28 review's S1).
  bytes(): Buffer {
    if (this.dropped === 0) return Buffer.concat([...this.head, this.tail]);
    return Buffer.concat([maskTrailingPrefix(Buffer.concat(this.head)), maskLeadingSuffix(this.tail)]);
  }
}

const sha256File = (path: string): string | null => {
  try {
    return createHash('sha256').update(readFileSync(path)).digest('hex');
  } catch {
    return null;
  }
};

// The program a check runs, resolved from the governed `check_commands` as
// at launch (D3 §§1.1, 2.7, Q6): its path and the SHA-256 of what is there
// now, recorded whether pinned or not; `problem` when the path is not named,
// cannot be read or is not the pinned program (`toolchain_missing`).
export function resolveProgram(governed: Governed, def: Definition): { name: string; path: string | null; sha256: string | null; problem: string | null } {
  const name = def.command[0]!;
  // The serving check's program is the engine's own (SHAPES.md §3), recorded
  // by path and SHA-256 as any program is.
  if (def.kind === SERVING_KIND) {
    let path: string | null = null;
    try {
      path = servingProgramPath();
    } catch {
      path = null;
    }
    const sha = path === null ? null : sha256File(path);
    return { name, path, sha256: sha, problem: path === null || sha === null ? "the engine's serving program cannot be read" : null };
  }
  const entry = governed.check_commands[name];
  const path = entry?.path ?? null;
  const sha = path === null ? null : sha256File(path);
  const problem =
    path === null ? `${name} is not in check_commands` : sha === null ? `${path} cannot be read` : entry?.sha256 !== undefined && entry.sha256 !== sha ? `${path} is not the pinned program` : null;
  return { name, path, sha256: sha, problem };
}

// Why a definition's `cwd` is not a directory of the check tree, or null
// (D3 §2.7 `definition_invalid`; SEAM.md §209): every component, read
// without following a link, a directory of the source projection or of the
// check's input projection.
export function cwdProblem(roots: string[], cwd: string): string | null {
  if (cwd === '.' || cwd === '') return null;
  const parts = cwd.split('/');
  if (parts.some((p) => p === '' || p === '.' || p === '..')) return `the cwd ${JSON.stringify(cwd)} is not a plain relative path`;
  for (const root of roots) {
    let ok = true;
    let at = root;
    for (const part of parts) {
      at = join(at, part);
      try {
        const st = lstatSync(at);
        if (!st.isDirectory()) {
          ok = false;
          break;
        }
      } catch {
        ok = false;
        break;
      }
    }
    if (ok) return null;
  }
  return `the cwd ${JSON.stringify(cwd)} is not a directory of the check tree`;
}

// The environment of a check, constructed, never inherited (D3 §2.3).
export function checkEnvironment(args: {
  governed: Governed;
  def: Definition;
  ids: { check: string; candidate: string; revision: string; version: string };
  marker: string;
  proxy: boolean;
}): Record<string, string> {
  return {
    PATH: args.governed.runner_config.direct.path.join(':'),
    HOME: '/surety/home',
    TMPDIR: '/tmp',
    LANG: 'C.UTF-8',
    TZ: 'UTC',
    CI: 'true',
    ...args.governed.runner_config.direct.env,
    ...args.def.env,
    SURETY_CHECK: args.ids.check,
    SURETY_CANDIDATE: args.ids.candidate,
    SURETY_SOURCE_REVISION: args.ids.revision,
    SURETY_PROTECTED_VERSION: args.ids.version,
    [DOMAIN_MARKER]: args.marker,
    ...(args.proxy ? { HTTPS_PROXY: `http://127.0.0.1:${FORWARDER_PORT}` } : {}),
  };
}

// The cwd of a check inside its domain.
export const checkCwd = (def: Definition): string => (def.cwd === '.' ? '/surety/workspace' : join('/surety/workspace', def.cwd));

// The limits of a check domain: the configured ones, or the test seam's
// below them (SEAM.md §212).
// `memoryMax`: the maximum recorded on the domain at admission (D6 K2,
// B09); without one (the runner self-test's box), the engine's default check
// profile under the ceiling.
export function checkDomainLimits(rt: Runtime, memoryMax?: number): { memoryMax: number; tasksMax: number; volBytes: number; volInodes: number } {
  const below = seamCheckDomainLimits();
  return {
    memoryMax: below?.memory_max ?? memoryMax ?? defaultCheckProfileMax(rt),
    tasksMax: below?.pids_max ?? rt.setting('domain_tasks_max'),
    volBytes: below?.writable_bytes ?? rt.setting('domain_writable_bytes'),
    volInodes: below?.writable_inodes ?? rt.setting('domain_writable_inodes'),
  };
}

// The engine's default check profile maximum on the main thread: the
// harness's profile maxima, else min(the schema default, the ceiling).
export function defaultCheckProfileMax(rt: Runtime): number {
  return seamProfileMaxima()?.check ?? Math.min(PROJECT_POLICY.check_memory_max!.default, rt.setting('domain_memory_max'));
}

// The exit report as recorded (A.2 InitReport `exit`): the status or signal,
// and whether the engine had begun cancelling the check before it arrived,
// with why; so that a restart can record the execution from what the init
// had reported (D3 §2.6 "Interrupted"; SEAM.md §205).
export interface ExitDetail {
  code: number | null;
  signal: number | null;
  cancelled: boolean;
  cause: 'deadline' | 'lease' | 'egress' | 'preempted' | null;
  interleaved?: boolean;
}

// The init's `setup_failed` detail as the engine records it: whole up to
// this bound, else cut with the cut named (never silently shortened).
export const SETUP_FAILURE_MAX_BYTES = 16 * 1024;
export function boundedSetupFailure(detail: string): string {
  const buf = Buffer.from(detail);
  if (buf.length <= SETUP_FAILURE_MAX_BYTES) return detail;
  return `${buf.subarray(0, SETUP_FAILURE_MAX_BYTES).toString()} [cut: ${buf.length - SETUP_FAILURE_MAX_BYTES} bytes more]`;
}

// What a restart, or a quarantine's observed end, can record of an
// execution from its recorded reports alone, once its domain's closure is
// observed: a row when the init's exit report (or a failed exec) had been
// recorded, else nothing (it ends `interrupted`). The output captured before
// is not held across a restart: the row names no output record, which every
// evaluation then reads as EVIDENCE_MISSING (never an empty record claimed).
//
// `cause` says what ended the supervision of the execution: a `restart` (or
// a quarantine's end, observed after one), or a `failure` in the engine that
// admitted it, before its init reported anything. The reason recorded names
// the one that happened (objection 055: a link that could not be set up was
// recorded as an engine restart, though none had).
export function fromReports(args: {
  reports: { kind: string; detail: Record<string, unknown> | null }[];
  authorized: boolean;
  // `unknown`: whether an engine restarted is not recorded (a domain with no
  // recorded owner); said so, never taken for either.
  cause?: 'restart' | 'failure' | 'unknown';
}): { kind: 'interrupt'; why: string } | { kind: 'record'; fields: Omit<ResultFields, 'execution' | 'output' | 'output_dropped_bytes'> } {
  const started = args.reports.some((r) => r.kind === 'started');
  const execFailed = args.reports.some((r) => r.kind === 'exec_failed');
  const exit = args.reports.filter((r) => r.kind === 'exit').at(-1)?.detail ?? null;
  if (!execFailed && (!started || exit === null)) {
    const cause = args.cause ?? 'restart';
    // A recorded setup failure names the interruption (objection 056), and
    // what ended the supervision is said as it happened (objection 055): a
    // restart keeps its text, a failure in this engine claims none, and a
    // cause not recorded is said to be unknown.
    const setup = args.reports.filter((r) => r.kind === 'setup_failed').at(-1)?.detail?.text;
    if (!started && typeof setup === 'string' && setup !== '') {
      const named = `the domain's setup failed before the check started: ${setup}`;
      return {
        kind: 'interrupt',
        why:
          cause === 'restart'
            ? `the engine restarted before the check's exit report was recorded; ${named.replace(/^the domain's setup failed/, "its domain's setup had failed")}`
            : cause === 'failure'
              ? `${named} (no engine restarted)`
              : `${named} (whether an engine restarted meanwhile is not recorded)`,
      };
    }
    return {
      kind: 'interrupt',
      why:
        cause === 'restart'
          ? 'the engine restarted before the check\'s exit report was recorded'
          : cause === 'failure'
            ? 'the check\'s setup or supervision failed in the engine that admitted it, before its exit report was recorded (no engine restarted)'
            : 'the check\'s supervision ended before its exit report was recorded; whether by an engine restart or by a failure in the engine that admitted it is not recorded',
    };
  }
  const o = args.reports.filter((r) => r.kind === 'orphans').at(-1)?.detail ?? null;
  const count = o?.count;
  const e = (exit ?? {}) as Partial<ExitDetail>;
  if (!execFailed) {
    // Whether the engine had begun cancelling the check before its exit
    // report arrived must be recorded; a report that does not say (written
    // by an earlier engine) is never taken for the check's own exit: nothing
    // is established of it, and it ends interrupted (review m1).
    if (typeof e.cancelled !== 'boolean') return { kind: 'interrupt', why: 'the recorded exit report does not say whether the engine had begun cancelling the check before it, so its exit is not known to be its own' };
    // A lapsed check lease is no verdict, as it is live (review m2); a
    // cancellation whose cause is not recorded is not known to be a deadline.
    if (e.cancelled && e.cause === 'lease') return { kind: 'interrupt', why: 'the check lease lapsed: the engine did not hold the execution throughout' };
    if (e.cancelled && e.cause !== 'deadline' && e.cause !== 'egress') return { kind: 'interrupt', why: 'the recorded exit report does not say why the engine cancelled the check' };
  }
  const cancelled = e.cancelled === true;
  return decideResult({
    leaseLost: false,
    authorized: args.authorized,
    started,
    execFailed,
    report: exit === null ? null : { code: typeof e.code === 'number' ? e.code : null, signal: typeof e.signal === 'number' ? e.signal : null },
    cancelAt: cancelled ? 0 : null,
    cancelCause: cancelled ? (e.cause as ExitDetail['cause']) : null,
    reportAt: exit === null ? null : cancelled ? 1 : 0,
    orphans: typeof count === 'number' && Number.isInteger(count) && count >= 0 ? count > 0 : null,
  }) as ReturnType<typeof fromReports>;
}

// Record, or end interrupted, an execution whose domain is established
// terminated with closure and which no supervisor holds (recovery; a
// quarantine re-observed after a restart; a supervisor whose setup failed,
// `cause: 'failure'`).
export async function settleFromReports(rt: Runtime, execution: string, why: string, cause: 'restart' | 'failure' | 'unknown' = 'restart'): Promise<void> {
  const x = await rt.read<{ id: string; domain: string | null; init_reports: string } | null>('checks.execution', { execution });
  if (x === null) return;
  const reports = JSON.parse(x.init_reports) as { kind: string; detail: Record<string, unknown> | null }[];
  let authorized = false;
  if (x.domain !== null) {
    const d = await rt.read<DomainRow | null>('domain.row', { domain: x.domain });
    const binding = d?.launch_binding ? (JSON.parse(d.launch_binding) as { check_execution?: string }) : null;
    authorized = d !== null && d.launch_authorized_at !== null && binding?.check_execution === execution;
  }
  const decided = fromReports({ reports, authorized, cause });
  if (decided.kind === 'interrupt') {
    await rt.engine('checks.interrupt', { execution, why: `${why}: ${decided.why}` });
    return;
  }
  await rt.engine('checks.collecting', { execution });
  await rt.engine('checks.record', { execution, ...decided.fields, output: null, output_dropped_bytes: null } satisfies ResultFields);
}

export class Supervisor implements DomainHolder {
  readonly claim: { domain: string };
  sandbox: SandboxLaunch | null = null;
  backendStarted = false;
  terminal = null;
  quarantined = false;
  private authorized = false;
  private execFailed: Record<string, unknown> | null = null;
  // What the init reported at the check's own exit (L4): true or false, or
  // null while unreported or unreadable, which is never a pass.
  private orphans: boolean | null = null;
  private cancelAt: number | null = null;
  private cancelCause: 'deadline' | 'lease' | 'egress' | 'preempted' | null = null;
  // The domain's egress proxy, only when the definition names hosts.
  private egress: DomainProxy | null = null;
  // The execution's service link, only when it is bound to a deployment.
  private link: ServiceLink | null = null;
  // The deployment secrets this execution receives, by variable, in memory
  // only (D4 §7.2): set at its start, placed in its environment at launch.
  private readonly secretEnv: Record<string, string> = {};
  private secretRefs: string[] = [];
  // The serving check's variables (SHAPES.md §3), set before its launch.
  private servingEnv: Record<string, string> | null = null;
  // The effective asset files the definition's asset_inputs name (D7 §6.5).
  private assetFiles: { slot: string; variant: string; format: string; bytes: Buffer }[] | null = null;
  private secretRefsRecorded = false;
  private fireCancel: () => void = () => {};

  // The engine's cancellation of a running execution from outside it: a
  // preempting teardown cancelled it in its transaction (D4 §4.6 step 2;
  // SEAM.md §296), so its process is ended and its domain closed as a
  // deadline ends it; nothing of it is recorded as a result.
  cancel(): void {
    if (this.cancelAt === null && this.sandbox?.exitReport == null) {
      this.cancelAt = performance.now();
      this.cancelCause = 'preempted';
    }
    this.fireCancel();
  }
  // The check lease lapsed (D2 §3.5's case for checks): ended with no row.
  private leaseLost = false;
  private released = false;
  private reportAt: number | null = null;
  private capture: OutputCapture;
  private outputDone: Promise<void> = Promise.resolve();
  // When the init's `started` report arrived (the deadline counts from it).
  private startedAt: number | null = null;
  private renewing = false;
  // The init's `setup_failed` detail (a mount's own stderr, with the tool's
  // command line), when the sandbox could not be built: the execution ends
  // `interrupted` with that reason, never with an unnamed one.
  private setupFailure: string | null = null;

  constructor(
    private readonly rt: Runtime,
    readonly a: Admission,
  ) {
    this.claim = { domain: a.domain };
    const governed = a.governed as unknown as Governed | null;
    this.capture = new OutputCapture(governed?.result_collection.output_max_bytes ?? 65536);
  }

  get project(): string {
    return this.a.project;
  }

  private engine<T = unknown>(name: string, args: unknown): Promise<T> {
    return this.rt.engine<T>(name, args);
  }

  // Known not to have started, before anything was launched (D3 §2.7): the
  // domain closed with nothing in it, and a row with the reason.
  private async notRun(reason: ResultFields['not_run_reason'], why: string): Promise<void> {
    log('check not run', new Error(why), { execution: this.a.execution, reason });
    await this.engine('domain.close', { domain: this.a.domain, cause: 'not_run' });
    await this.engine('checks.never_launched', { domain: this.a.domain });
    await this.engine('checks.record', {
      execution: this.a.execution,
      established: false,
      exit_status: null,
      signaled: false,
      deadline_hit: false,
      orphans: false,
      not_run_reason: reason,
      output: null,
      output_dropped_bytes: null,
    } satisfies ResultFields);
    await this.release();
  }

  // The proxy closed and its log published as the domain's `egress_log`
  // record, the project's, with no run (SEAM.md §201): once the domain is
  // established terminated, or when nothing was launched.
  async finishEgress(): Promise<void> {
    // The service link closes with the domain: no tunnel outlives it. Its
    // log is the execution's `service_link_log` record, through the
    // redactor (D4 §5.2; SEAM.md §268).
    const link = this.link;
    this.link = null;
    if (link !== null) {
      link.close();
      const text = link
        .entries()
        .map((e) => `${redactText(JSON.stringify(e))}\n`)
        .join('');
      // Tied to its execution (the review's m5). A record that cannot be
      // written is logged, as D2's egress log is; the execution then names
      // none.
      try {
        const record = await writeWholeRecord(this.rt, { project: this.a.project, run: null, kind: 'service_link_log', content: Buffer.from(text) });
        await this.engine('checks.link_log', { execution: this.a.execution, record });
      } catch (err) {
        log('service link log', err, { execution: this.a.execution });
      }
    }
    const egress = this.egress;
    if (egress === null) return;
    this.egress = null;
    await finishEgress(this.rt, egress, { project: this.a.project, run: null }).catch((err) => log('check egress', err, { execution: this.a.execution }));
  }

  // The check trees nothing references any more go, once this execution's
  // domain is established terminated (never from a quarantine or a failure
  // whose termination is unknown).
  async release(): Promise<void> {
    await this.finishEgress();
    if (this.released) return;
    this.released = true;
    await releaseUnreferenced(this.rt, this.a.project, this.a.execution);
  }

  async run(): Promise<void> {
    const a = this.a;
    const def = a.definition as unknown as Definition;
    const governed = a.governed as unknown as Governed | null;
    if (governed === null || !Array.isArray(def.command)) return this.notRun('definition_invalid', 'the check has no discovered definition to run');
    // Deployment secrets (D4 §7.2; SEAM.md §311): only to an execution bound
    // to a deployment, only the references its definition names and the
    // environment's `check_secrets` allows, each held now; anything else
    // refuses the launch with nothing delivered. Names only are recorded.
    const secretEnv = this.secretEnv;
    if (Array.isArray(def.secrets) && def.secrets.length > 0) {
      const granted = await this.rt.read<{ allowed: boolean; refs: string[] }>('checks.execution_secrets', { execution: a.execution });
      if (!a.link || !granted.allowed) return this.notRun('secret_not_allowed', 'a secret reference the definition names is not one the environment allows checks');
      for (const ref of granted.refs) {
        const value = heldSecret(ref);
        if (value === null) return this.notRun('secret_not_allowed', `the secret ${ref} is not held by this engine`);
        secretEnv[checkSecretVariable(ref)] = value;
      }
      this.secretRefs = granted.refs;
    }
    // The design's asset inputs (D7 §6.5; G14): the effective file of each
    // slot and variant at the version the execution was registered with.
    if (Array.isArray((def as { asset_inputs?: unknown[] }).asset_inputs) && (def as { asset_inputs?: unknown[] }).asset_inputs!.length > 0) {
      const got = await this.rt.read<{ repo: string; files: { slot: string; variant: string; revision: string; file: string; format: string; digest: string }[] | null; missing: string | null }>('checks.asset_files', { execution: a.execution });
      if (got.files === null) return this.notRun('mount_plan_refused', `an asset input cannot be placed: ${got.missing ?? 'the execution names no asset inputs'}`);
      const files: { slot: string; variant: string; format: string; bytes: Buffer }[] = [];
      for (const f of got.files) {
        if (!isSlug(f.slot) || !isSlug(f.variant) || !isSlug(f.format)) return this.notRun('mount_plan_refused', `the asset input ${JSON.stringify(`${f.slot}/${f.variant}.${f.format}`)} is not a slot, variant and format the engine places`);
        const bytes = await blobAt(got.repo, f.revision, `${DESIGN_ROOT}${f.file}`);
        if (bytes === null || createHash('sha256').update(bytes).digest('hex') !== f.digest.replace(/^sha256:/, '')) return this.notRun('mount_plan_refused', `the effective file of ${f.slot}/${f.variant} could not be read as recorded`);
        files.push({ slot: f.slot, variant: f.variant, format: f.format, bytes });
      }
      this.assetFiles = files;
    }
    // The serving check (SHAPES.md §3): bound to a deployment, the
    // deployment's artifact read from the store; its manifest is handed over
    // in a variable, within the bound one variable can carry.
    if (def.kind === SERVING_KIND) {
      const s = a.serving;
      if (!a.link || s === null) return this.notRun('environment_unbound', 'the serving check is bound to no deployment whose artifact the engine recorded');
      const manifest = JSON.stringify(s.manifest);
      if (Buffer.byteLength(manifest) > SERVING_MANIFEST_MAX) return this.notRun('mount_plan_refused', `the sealed artifact's manifest (${Buffer.byteLength(manifest)} bytes) is larger than the serving check can be handed (${SERVING_MANIFEST_MAX} bytes)`);
      this.servingEnv = {
        SURETY_SERVING_URL: targetValue(a.link.port),
        SURETY_STATIC_ROOT: s.root,
        SURETY_STATIC_ENTRY: s.entry,
        SURETY_ARTIFACT_DIGEST: s.execution_digest ?? '',
        SURETY_DEPLOYED_ARTIFACT_DIGEST: s.deployed_digest,
        SURETY_ARTIFACT_MANIFEST: manifest,
      };
    }
    // The program, resolved now and recorded whether pinned or not (Q6).
    const program = resolveProgram(governed, def);
    await this.engine('checks.toolchain', { execution: a.execution, toolchain: { name: program.name, path: program.path, sha256: program.sha256 } });
    if (program.problem !== null) return this.notRun('toolchain_missing', program.problem);
    // The toolchain's read paths, validated as D2 §2.3 validates a role's.
    const mount = await this.rt.read<{ context: { repositories: string[]; workspaces: string[]; checkouts: string[] } }>('mount.context', { project: a.project });
    const refused = await validateReadPaths(governed.runner_config.direct.read_paths, { ...mount.context, home: this.rt.home });
    if (refused !== null) return this.notRun('mount_plan_refused', `${refused.path}: ${refused.detail}`);
    let readPaths: string[];
    try {
      readPaths = governed.runner_config.direct.read_paths.map((p) => realpathSync(p));
    } catch (err) {
      return this.notRun('mount_plan_refused', `a read path cannot be resolved: ${(err as Error).message}`);
    }
    // The candidate's own protected fingerprint, under the roots of the
    // version the execution is bound to, over the manifest (D3 §1.5; L6;
    // SEAM.md §196): a copy that differs from the effective version's is
    // visible in the read, and never mounted. Null when git cannot say.
    const own = await protectedSetAt(a.repo, a.revision, a.roots).catch(() => null);
    await this.engine('checks.candidate_fingerprint', { execution: a.execution, fingerprint: own?.fingerprint ?? null });
    // The input namespace must be mountable (B01): refused before any tree
    // is built or launcher started.
    const unmountable = inputMountConflict(a.manifest);
    if (unmountable !== null) return this.notRun('mount_plan_refused', unmountable);
    // The check tree (D3 §2.4).
    await pausePoint('checks.before_materialize');
    let tree;
    try {
      tree = await materialize({
        home: this.rt.home,
        scratch: this.rt.scratch,
        repo: a.repo,
        project: a.project,
        revision: a.revision,
        version: a.version,
        roots: a.roots,
        manifests: a.manifests,
        maxEntries: checkLimits().checktree_max_entries,
        maxBytes: checkLimits().checktree_max_bytes,
        maxAllBytes: checkLimits().checktrees_max_bytes,
        held: () => this.rt.read<boolean>('checks.tree_held', { project: a.project, revision: a.revision, version: a.version, except: a.execution }),
      });
    } catch (err) {
      if (err instanceof MaterializationFailed) return this.notRun('materialization_failed', err.message);
      throw err;
    }
    await pausePoint('checks.materialized');
    // Every input's target, and each of its ancestors, must be a directory
    // of the source projection or absent there (S1): a link or a file at
    // one refuses the plan before any launcher starts.
    // A deployment verification's check sees no candidate source (D4 §5.1;
    // D3 X3; SEAM.md §265): its source projection is empty, so no input
    // target can conflict with it.
    const conflict = a.deployment ? null : inputTargetConflict(tree.src, a.manifest);
    if (conflict !== null) return this.notRun('mount_plan_refused', conflict);
    // An input overlay whose option string the init's mount cannot carry
    // (objection 056): refused with the reason before any domain starts.
    const overlong = a.deployment ? null : inputOverlayOverlong(realpathSync(tree.src), realpathSync(projectionOf(tree, a.manifest)), a.manifest);
    if (overlong !== null) return this.notRun('mount_plan_refused', overlong);
    // The definition's cwd must be a directory of the check tree (D3 §2.7;
    // SEAM.md §209).
    const badCwd = cwdProblem(a.deployment ? [projectionOf(tree, a.manifest)] : [tree.src, projectionOf(tree, a.manifest)], def.cwd);
    if (badCwd !== null) return this.notRun('definition_invalid', badCwd);
    // The domain's cgroup, only while its launch is not closed (D2 §3.2),
    // and only at this domain's directory in this engine's own scope.
    const scope = this.rt.scope;
    const may = await this.rt.read<{ cgroup_path: string | null; may: boolean }>('domain.may_create', { domain: a.domain });
    if (scope === null || !may.may || may.cgroup_path === null || may.cgroup_path !== join(scope.path, a.domain)) {
      await this.engine('domain.close', { domain: a.domain, cause: 'not_created' });
      await this.engine('checks.never_launched', { domain: a.domain });
      await this.engine('checks.interrupt', { execution: a.execution, why: 'the domain could not be created in this engine scope' });
      return;
    }
    const bounds = checkDomainLimits(this.rt, a.memory_max);
    const limits = { memoryMax: bounds.memoryMax, tasksMax: bounds.tasksMax };
    const inode = createDomainCgroup(may.cgroup_path, limits);
    await this.engine('domain.cgroup_created', { domain: a.domain, inode });
    await this.launch(def, governed, tree, readPaths, limits, bounds);
  }

  private async launch(
    def: Definition,
    governed: Governed,
    tree: CheckTree,
    readPaths: string[],
    limits: { memoryMax: number; tasksMax: number },
    bounds: { volBytes: number; volInodes: number },
  ): Promise<void> {
    const a = this.a;
    const rt = this.rt;
    tools ??= await resolveSandboxTools();
    const t = tools.paths;
    if (!t.unshare || !t.setpriv || !t.ip || !t.mount || !t.umount || !t.pivot_root || !t.mknod) throw new Error(`the sandbox's tools are missing: ${tools.missing.join(', ')}`);
    const made = domainArea(rt.home, a.domain);
    for (const d of ['root', 'vol']) mkdirSync(join(made, d), { recursive: true, mode: 0o700 });
    const area = realpathSync(made);
    const copy = await initNodeCopy(rt.home);
    // Egress (D3 §2.2; D2 §2.4): only when the definition names hosts, then
    // through the domain's own proxy, its allow list exactly those hosts (a
    // subset of `runner_config.direct.egress_allow`, checked at discovery).
    // Its log's bound cancels the check, which then never passes.
    const hosts = Array.isArray(def.egress) ? def.egress : [];
    if (hosts.length > 0) {
      this.egress = await startEgress(rt, {
        area,
        domain: a.domain,
        run: null,
        invocation: null,
        profile: 'check',
        allow: hosts,
        onLogBound: () => {
          log('check egress', new Error(`the egress log reached egress_log_max_bytes (${rt.setting('egress_log_max_bytes')} bytes): the check is cancelled`), { execution: a.execution });
          if (this.cancelAt === null && this.sandbox?.exitReport == null) {
            this.cancelAt = performance.now();
            this.cancelCause = 'egress';
          }
          this.fireCancel();
        },
      });
    }
    // The service link (D4 §5.2; J8): an execution bound to a deployment
    // reaches the frozen generation's service through a socket the engine
    // relays, forwarded inside the check's namespace to its target's port.
    // A kubernetes deployment's link relays to its pod through the
    // adapter's port-forward (deploy/kubernetes-link.ts).
    const kubeLink = a.link && rt.deploy?.kubernetes ? await rt.read<{ adapter: string } | null>('deploy.link_adapter', { environment: a.link.environment }).catch(() => null) : null;
    if (a.link && rt.deploy?.kubernetes && kubeLink?.adapter === 'kubernetes') {
      this.link = await startKubernetesLink(rt, rt.deploy.kubernetes, {
        execution: a.execution,
        attempt: a.link.attempt,
        environment: a.link.environment,
        generation: a.link.generation,
        checkDomain: a.domain,
        limits: {
          connectTimeoutMs: rt.config.values.service_link_connect_timeout * 1000,
          tunnelMaxMs: rt.config.values.service_link_tunnel_max_seconds * 1000,
          tunnelsMax: rt.config.values.service_link_tunnels_max,
          bufferMaxBytes: rt.config.values.service_link_buffer_max_bytes,
          logMaxBytes: rt.setting('egress_log_max_bytes'),
        },
        onLogBound: () => {
          if (this.cancelAt === null && this.sandbox?.exitReport == null) {
            this.cancelAt = performance.now();
            this.cancelCause = 'egress';
          }
          this.fireCancel();
        },
      });
    } else if (a.link && rt.deploy?.services) {
      this.link = await rt.deploy.services.startLink({
        execution: a.execution,
        attempt: a.link.attempt,
        environment: a.link.environment,
        generation: a.link.generation,
        checkDomain: a.domain,
        limits: {
          connectTimeoutMs: rt.config.values.service_link_connect_timeout * 1000,
          tunnelMaxMs: rt.config.values.service_link_tunnel_max_seconds * 1000,
          tunnelsMax: rt.config.values.service_link_tunnels_max,
          bufferMaxBytes: rt.config.values.service_link_buffer_max_bytes,
          logMaxBytes: rt.setting('egress_log_max_bytes'),
        },
        // The log's bound cancels the check, which then never passes (as
        // D2's egress log's does; the slice-25 design Q8).
        onLogBound: () => {
          if (this.cancelAt === null && this.sandbox?.exitReport == null) {
            this.cancelAt = performance.now();
            this.cancelCause = 'egress';
          }
          this.fireCancel();
        },
      });
    }
    // The empty source projection of a deployment verification's check (D4
    // §5.1), in the domain's own area, removed with it.
    let source = tree.src;
    if (a.deployment) {
      source = join(area, 'empty-source');
      mkdirSync(source, { mode: 0o755 });
    }
    let assets: string | null = null;
    if (this.assetFiles !== null) {
      assets = join(area, 'assets');
      for (const f of this.assetFiles) {
        const target = within(assets, `${f.slot}/${f.variant}.${f.format}`);
        if (target === null) throw new Error(`the asset input ${f.slot}/${f.variant} would be placed outside the domain's assets`);
        mkdirSync(dirname(target), { recursive: true, mode: 0o755 });
        writeFileSync(target, f.bytes, { mode: 0o444 });
      }
    }
    const plan = buildCheckPlan({
      assets,
      linkSocket: this.link?.path ?? null,
      area,
      source: realpathSync(source),
      projection: realpathSync(projectionOf(tree, a.manifest)),
      manifest: a.manifest,
      egressSocket: this.egress?.socketPath ?? null,
      readPaths,
      volBytes: bounds.volBytes,
      volInodes: bounds.volInodes,
      shmBytes: Math.min(bounds.volBytes, 64 * 1024 * 1024),
      tools: { mount: t.mount, umount: t.umount, pivot_root: t.pivot_root, ip: t.ip, unshare: t.unshare, setpriv: t.setpriv, mknod: t.mknod },
      node: engineNode(),
      initNodeCopy: await initNodeIn(area, copy),
      initScript: INIT_SCRIPT,
      // The serving check's program, the engine's own, read-only at its path.
      ...(def.kind === SERVING_KIND ? { programs: [servingProgramPath()] } : {}),
    });
    // The validated plan, recorded on the domain before the launcher starts.
    const entries = planEntries(plan);
    const fingerprint = entriesFingerprint(entries, { area, workspace: source });
    const record = await writeWholeRecord(rt, {
      project: a.project,
      run: null,
      kind: 'qualification_evidence',
      content: Buffer.from(JSON.stringify({ profile: 'check', fingerprint, domain: a.domain, check_execution: a.execution, entries }, null, 2)),
    });
    await this.engine('domain.plan', { domain: a.domain, fingerprint, mounts: entries, record });
    // The environment, constructed, never inherited (D3 §2.3).
    const env = checkEnvironment({ governed, def, ids: { check: a.key, candidate: a.candidate, revision: a.revision, version: a.version }, marker: a.domain, proxy: this.egress !== null });
    if (this.link && a.link) for (const t of a.link.targets) env[targetVariable(t)] = targetValue(a.link.port);
    Object.assign(env, this.secretEnv);
    if (this.servingEnv !== null) Object.assign(env, this.servingEnv);
    for (const f of this.assetFiles ?? []) env[assetVariable(f.slot, f.variant)] = `${ASSETS_MOUNT}/${f.slot}/${f.variant}.${f.format}`;
    const backend: BackendLaunch = {
      // The serving check: the engine's node running the engine's program.
      argv: def.kind === SERVING_KIND ? [engineNode(), servingProgramPath()] : [governed.check_commands[def.command[0]!]!.path, ...def.command.slice(1)],
      env,
      cwd: checkCwd(def),
      stdin: null,
      forwarder: this.egress ? { port: FORWARDER_PORT, socket: EGRESS_SOCKET } : null,
      ...(this.link && a.link ? { forwarders: [{ port: a.link.port, socket: LINK_SOCKET }] } : {}),
      check: true,
    };
    let deadline: NodeJS.Timeout | null = null;
    let fireDeadline: () => void = () => {};
    const deadlineHit = new Promise<void>((resolve) => (fireDeadline = resolve));
    this.fireCancel = () => fireDeadline();
    // Cancelled before its launch (a preempting teardown): ended at once.
    if (this.cancelCause === 'preempted') fireDeadline();
    const w = seamLauncherBarriers(rt.home);
    const launch = new SandboxLaunch(
      {
        domain: a.domain,
        invocation: a.execution,
        incarnation: rt.incarnation,
        generation: a.lease_generation,
        cgroup: a.cgroup_path,
        unshare: t.unshare,
        node: engineNode(),
        ...(w ? { waits: w.barriers, releaseDir: w.releaseDir } : {}),
      },
      {
        barrier: (name) => pausePoint(name),
        reached: (name, action) => seamLauncherReached(name, action),
        placed: async (pid) => {
          await this.engine('domain.placed', { domain: a.domain, pid });
        },
        authorize: async () => {
          if (this.cancelAt !== null) return false;
          const wrong = verifyLimits(a.cgroup_path, limits);
          if (wrong !== null) {
            log('check launch', new Error(`the domain's limits do not read as written: ${wrong}`), { execution: a.execution });
            return false;
          }
          const r = await this.engine<{ granted: boolean; reason: string | null }>('checks.authorize', {
            domain: a.domain,
            execution: a.execution,
            incarnation: rt.incarnation,
            generation: a.lease_generation,
            pid: launch.pid,
            startTime: launch.startTime,
          });
          this.authorized = r.granted;
          return r.granted;
        },
        plan: () => plan,
        // The references delivered are recorded as the backend message that
        // carries them is sent (the slice-28 review, m4), names only.
        backend: () => {
          if (this.secretRefs.length > 0 && !this.secretRefsRecorded) {
            this.secretRefsRecorded = true;
            void this.engine('checks.secret_refs', { execution: a.execution, refs: this.secretRefs }).catch((err) => log('check secrets', err, { execution: a.execution }));
          }
          return backend;
        },
        started: async (pid) => {
          this.backendStarted = true;
          this.startedAt = performance.now();
          // `timeout_s` from the arrival of the init's `started` report; never
          // extended, and disarmed once the check has exited by itself.
          deadline = armDeadline(def.timeout_s * 1000, () => launch.exitReport !== null || launch.dropExitReport, () => {
            if (this.cancelAt === null) {
              this.cancelAt = performance.now();
              this.cancelCause = 'deadline';
            }
            fireDeadline();
          });
          await pausePoint('checks.before_started');
          await this.engine('checks.init_report', { execution: a.execution, kind: 'started', detail: { pid } });
          await pausePoint('checks.started');
        },
        // The sandbox could not be built: the init's detail (the failed
        // mount's command line and stderr) is logged, recorded as an init
        // report, and names the interruption (objection 056).
        setupFailed: (detail) => {
          this.setupFailure = boundedSetupFailure(detail);
          log('check launch', new Error(`the sandbox could not be built: ${detail}`), { execution: a.execution });
          void this.engine('checks.init_report', { execution: a.execution, kind: 'setup_failed', detail: { text: this.setupFailure } }).catch((err) => log('check report', err, { execution: a.execution }));
        },
        report: (kind, detail) => {
          if (kind === 'orphans') {
            // A count the init could not read, or none, is unknown.
            this.orphans = typeof detail.count === 'number' && Number.isInteger(detail.count) && detail.count >= 0 ? detail.count > 0 : null;
            void this.engine('checks.init_report', { execution: a.execution, kind: 'orphans', detail }).catch((err) => log('check report', err, { execution: a.execution }));
          } else this.execFailed = detail;
        },
        dropExit: () => seamMainFault('init_report_lost'),
      },
    );
    this.sandbox = launch;
    this.outputDone = new Promise<void>((resolve) => {
      launch.output.on('data', (chunk: Buffer) => this.capture.push(chunk));
      launch.output.on('end', () => resolve());
      launch.output.on('error', () => resolve());
    });
    void launch.backendDone.then(() => {
      if (launch.exitReport !== null && this.reportAt === null) this.reportAt = performance.now();
      if (deadline !== null) clearTimeout(deadline);
    });
    // The check lease, renewed while supervised, and re-granted after a pause
    // only by D2 §3.5's fresh challenge (D3 §2.5; SEAM.md §205).
    const renew = setInterval(() => {
      void this.renewOrRegrant(launch, def, () => fireDeadline()).catch((err) => log('check lease', err, { execution: a.execution }));
    }, (rt.setting('lease_ttl') * 1000) / 4);
    renew.unref?.();
    try {
      await Promise.race([launch.backendDone, deadlineHit]);
      if (launch.exitReport !== null && this.reportAt === null) this.reportAt = performance.now();
      const report = launch.exitReport;
      if (report !== null) {
        launch.ackExit();
        await this.engine('checks.init_report', {
          execution: a.execution,
          kind: report.startFailed === true ? 'exec_failed' : 'exit',
          detail: report.startFailed === true ? (this.execFailed ?? {}) : this.exitDetail(report),
        });
        await pausePoint('checks.exit_recorded');
      }
      // Termination with closure, whatever the check did (D3 §2.6).
      const d = await rt.read<DomainRow>('domain.row', { domain: a.domain });
      const verdict = await terminateDomain({ rt, d, incarnation: rt.incarnation, handle: this });
      if (deadline !== null) clearTimeout(deadline);
      // An exit report that arrived during termination is the engine's own
      // cancellation's, never the check's exit status.
      if (launch.exitReport !== null && report === null) {
        this.reportAt ??= performance.now();
        await this.engine('checks.init_report', { execution: a.execution, kind: launch.exitReport.startFailed === true ? 'exec_failed' : 'exit', detail: this.exitDetail(launch.exitReport) });
      }
      if (!verdict.terminated) {
        this.quarantined = true;
        // Its service link closes now: no tunnel of a domain whose
        // termination is unknown stays open to the service (D4 §4.7); its log
        // is written once the closure is observed.
        this.link?.close();
        await this.engine('checks.quarantine', { execution: a.execution, why: verdict.unknown ?? 'termination not established' });
        return;
      }
      await this.finishEgress();
      await this.collect();
      await this.release();
    } finally {
      clearInterval(renew);
      if (deadline !== null) clearTimeout(deadline);
      launch.closeChannel();
    }
  }

  // The exit report as the engine records it: whether its own cancellation
  // had begun before the report arrived.
  private exitDetail(report: { code: number | null; signal: number | null; interleaved?: boolean }): ExitDetail {
    const at = this.reportAt ?? performance.now();
    const cancelled = this.cancelAt !== null && at >= this.cancelAt;
    return { code: report.code, signal: report.signal, cancelled, cause: cancelled ? this.cancelCause : null, ...(typeof report.interleaved === 'boolean' ? { interleaved: report.interleaved } : {}) };
  }

  // A renewal of the check lease; after a pause that let it expire, a
  // re-grant by a fresh challenge on the init's channel, on the same
  // generation (D2 §3.5; SEAM.md §205). A check whose `timeout_s` passed in
  // the pause is ended at its deadline instead: the pause extends nothing.
  // Without a re-grant the lease has lapsed: no verdict, `interrupted` once
  // the domain's closure is observed.
  private async renewOrRegrant(launch: SandboxLaunch, def: Definition, fire: () => void): Promise<void> {
    const a = this.a;
    if (this.renewing || this.leaseLost) return;
    this.renewing = true;
    try {
      const ok = await this.engine<boolean>('checks.renew', { execution: a.execution, generation: a.lease_generation, incarnation: this.rt.incarnation });
      if (ok || this.leaseLost || this.cancelAt !== null || launch.exitReport !== null) return;
      if (this.startedAt !== null && performance.now() - this.startedAt >= def.timeout_s * 1000) {
        this.cancelAt = performance.now();
        this.cancelCause = 'deadline';
        fire();
        return;
      }
      if (this.startedAt !== null && launch.alive) {
        const facts = await this.rt.read<{ eligible: boolean }>('checks.regrant_facts', { execution: a.execution, incarnation: this.rt.incarnation, generation: a.lease_generation });
        if (facts.eligible && this.cancelAt === null) {
          const sentAt = nowIso();
          const response = await launch.challenge(a.execution, a.lease_generation, this.rt.setting('pause_challenge_timeout') * 1000, seamMainFault('challenge_response_dropped'));
          if (this.cancelAt !== null) return;
          if (response !== null && response.backend.state === 'exited') return;
          if (response !== null) {
            const at = await this.engine<string | null>('checks.regrant', {
              execution: a.execution,
              generation: a.lease_generation,
              incarnation: this.rt.incarnation,
              challenge: { nonce: response.nonce, sent_at: sentAt, answered_at: nowIso(), backend_state: response.backend.state },
            });
            if (at !== null) return;
          }
        }
      }
      if (this.cancelAt !== null || launch.exitReport !== null) return;
      this.leaseLost = true;
      this.cancelAt = performance.now();
      this.cancelCause = 'lease';
      fire();
    } finally {
      this.renewing = false;
    }
  }

  // At a tick, a quarantined execution's domain is observed again; once its
  // termination is observed, the row is recorded from what the init had
  // reported (D3 §2.6).
  async reobserve(): Promise<boolean> {
    const d = await this.rt.read<DomainRow>('domain.row', { domain: this.a.domain });
    const verdict = await terminateDomain({ rt: this.rt, d, incarnation: this.rt.incarnation, handle: this, observeOnly: true });
    if (!verdict.terminated) return false;
    this.quarantined = false;
    await this.finishEgress();
    await this.collect();
    await this.release();
    return true;
  }

  // After termination: the output record and the result row.
  private async collect(): Promise<void> {
    const a = this.a;
    const launch = this.sandbox!;
    await this.engine('checks.collecting', { execution: a.execution });
    await pausePoint('collect.before_read');
    const report = launch.exitReport;
    const pre = decideResult({
      leaseLost: this.leaseLost,
      authorized: this.authorized,
      started: this.backendStarted,
      execFailed: this.execFailed !== null,
      report,
      cancelAt: this.cancelAt,
      cancelCause: this.cancelCause,
      reportAt: this.reportAt,
      orphans: this.orphans,
      setupFailed: this.setupFailure,
    });
    if (pre.kind === 'interrupt') {
      await this.engine('checks.interrupt', { execution: a.execution, why: pre.why });
      return;
    }
    const whole = await Promise.race([this.outputDone.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 2000))]);
    // What was dropped is known only when the init said the output ended:
    // otherwise bytes may be missing that nothing counted.
    const dropped = whole && launch.outputEof ? this.capture.dropped : null;
    let output: string | null = null;
    const bytes = this.capture.bytes();
    // The secret screen first (D3 §2.6; D2 §2.5; D1 §14.2): a hit refuses the
    // publication, raises the Critical finding and names no record, which
    // every evaluation selecting the result reads as EVIDENCE_MISSING.
    const screened = scanBytes(bytes);
    if (screened.hit) {
      await this.engine('checks.output_refused', { execution: a.execution, by: screened.by });
    } else {
      try {
        output = await writeWholeRecord(this.rt, { project: a.project, run: null, kind: 'check_output', content: bytes });
      } catch (err) {
        log('check output', err, { execution: a.execution });
      }
    }
    const fields: ResultFields = { execution: a.execution, ...pre.fields, output, output_dropped_bytes: dropped };
    await this.engine('checks.record', fields);
  }
}

// A check's deadline (D3 §2.5): armed when the init's `started` report
// arrives, firing `fire` after `ms` unless the check has exited by itself
// by then (`exited`), and disarmed by clearing it once it has.
export function armDeadline(ms: number, exited: () => boolean, fire: () => void): NodeJS.Timeout {
  const t = setTimeout(() => {
    if (!exited()) fire();
  }, ms);
  t.unref?.();
  return t;
}

export interface Observed {
  leaseLost: boolean;
  authorized: boolean;
  started: boolean;
  execFailed: boolean;
  report: { code: number | null; signal: number | null; startFailed?: boolean } | null;
  cancelAt: number | null;
  cancelCause: 'deadline' | 'lease' | 'egress' | 'preempted' | null;
  reportAt: number | null;
  orphans: boolean | null;
  // The init's `setup_failed` detail, when the sandbox could not be built.
  setupFailed?: string | null;
}

// What an execution established, from what the engine itself observed of
// it (D3 §§2.6, 2.7): never from anything check code wrote.
// - a lapsed check lease: no verdict, `interrupted` (D2 §3.5's case);
// - neither `started` nor `exec_failed`: not known to have started, no row;
// - `exec_failed`: not established, skipped;
// - otherwise established with its launch authorized and `started` seen;
//   the exit status is the check's own only when its exit report reached
//   the engine before the engine began cancelling it; a deadline sets
//   `deadline_hit` and `signaled`; `orphans` unknown stays unknown (null),
//   which never passes.
export function decideResult(o: Observed): { kind: 'interrupt'; why: string } | { kind: 'record'; fields: Omit<ResultFields, 'execution' | 'output' | 'output_dropped_bytes'> } {
  if (o.leaseLost) return { kind: 'interrupt', why: 'the check lease lapsed: the engine did not hold the execution throughout' };
  const execFailed = o.report?.startFailed === true || (o.execFailed && !o.started);
  if (!o.started && !execFailed) {
    // A sandbox the init could not build names its failure (objection 056).
    if (typeof o.setupFailed === 'string' && o.setupFailed !== '') return { kind: 'interrupt', why: `the domain's setup failed before the check started: ${o.setupFailed}` };
    return { kind: 'interrupt', why: 'the domain ended with neither a started nor an exec_failed report' };
  }
  if (execFailed) return { kind: 'record', fields: { established: false, exit_status: null, signaled: false, deadline_hit: false, orphans: false, not_run_reason: 'exec_failed' } };
  const cancelledFirst = o.cancelAt !== null && (o.reportAt === null || o.reportAt >= o.cancelAt);
  const own = o.report !== null && !cancelledFirst;
  return {
    kind: 'record',
    fields: {
      established: o.authorized && o.started,
      exit_status: own && o.report!.signal === null ? o.report!.code : null,
      signaled: (own && o.report!.signal !== null) || cancelledFirst,
      deadline_hit: cancelledFirst && o.cancelCause === 'deadline',
      orphans: o.orphans,
      not_run_reason: null,
    },
  };
}

// Every check tree of the project no execution or current candidate
// references any more is removed (D3 §2.4).
async function releaseUnreferenced(rt: Runtime, project: string, except: string): Promise<void> {
  for (const t of listTrees(rt.home, project)) {
    try {
      if (!(await rt.read<boolean>('checks.tree_in_use', { project, revision: t.revision, version: t.version, except }))) releaseTree(rt.home, project, t.revision, t.version);
    } catch (err) {
      log('check tree', err, { project, tree: `${t.revision}-${t.version}` });
    }
  }
}

export class CheckRunner {
  private readonly live = new Map<string, Supervisor>();
  // True while this start's runner self-test is in progress: nothing
  // `direct` is admitted meanwhile (SEAM.md §208).
  selfTestRunning = false;

  constructor(private readonly rt: Runtime) {}

  // A running execution this engine supervises, cancelled (Supervisor.cancel);
  // false: none here.
  cancel(execution: string): boolean {
    const s = this.live.get(execution);
    if (!s) return false;
    s.cancel();
    return true;
  }

  // Quarantined executions no supervisor of this engine holds (left by a
  // prior incarnation, recovery could not establish their closure): each
  // observed again at the tick, signalling nothing; once termination is
  // observed, recorded from its reports or ended interrupted (D3 §2.6).
  private async reobserveHeldByNone(project: string): Promise<void> {
    const live = await this.rt.read<{ id: string; project: string; status: string; domain: string | null }[]>('checks.live');
    for (const x of live) {
      if (x.project !== project || x.status !== 'quarantined' || x.domain === null || this.live.has(x.id) || seamScriptedExecution(x.domain)) continue;
      try {
        const d = await this.rt.read<DomainRow>('domain.row', { domain: x.domain });
        const owner = await this.rt.read<{ incarnation: string } | null>('checks.domain_owner', { domain: d.id });
        const v = d.status === 'terminated' ? { terminated: true as const } : await terminateDomain({ rt: this.rt, d, incarnation: owner?.incarnation ?? this.rt.incarnation, handle: undefined, observeOnly: true });
        // What ended its supervision is read, not assumed (objection 055):
        // a domain this incarnation owns was quarantined by a failure here,
        // no engine restarted; one owned by an earlier incarnation outlived
        // a restart; one with no recorded owner says neither.
        const cause = owner === null ? 'unknown' : owner.incarnation === this.rt.incarnation ? 'failure' : 'restart';
        if (v.terminated) await settleFromReports(this.rt, x.id, 'its quarantine ended', cause);
      } catch (err) {
        log('check quarantine', err, { execution: x.id });
      }
    }
  }

  // The tick step "Checks", after Gates (L2): registrations owed to a
  // trigger whose facts are now read, re-observation of quarantined
  // executions, and admission of queued ones within the envelope and
  // `max_concurrent_checks`.
  async step(project: string): Promise<void> {
    await this.rt.engine('checks.register_due', { project });
    if (this.rt.boundary() !== 'real' || this.rt.scope === null) return;
    for (const s of this.live.values()) {
      if (s.project !== project || !s.quarantined) continue;
      if (await s.reobserve().catch((err) => (log('check quarantine', err, { execution: s.a.execution }), false))) this.live.delete(s.a.execution);
    }
    await this.reobserveHeldByNone(project);
    const host = hostIdentity();
    if (host === null) return;
    for (let i = 0; i < 8; i++) {
      const a = await this.rt.engine<Admission | null>('checks.admit', { project, incarnation: this.rt.incarnation, scope: this.rt.scope.path, hostId: host, selfTestRunning: this.selfTestRunning });
      if (a === null) return;
      const s = new Supervisor(this.rt, a);
      this.live.set(a.execution, s);
      void s
        .run()
        .catch(async (err) => {
          log('check execution', err, { execution: a.execution });
          // Whatever failed, nothing is claimed of the check: its domain is
          // terminated if it can be, and the execution ends with no row.
          try {
            const d = await this.rt.read<DomainRow>('domain.row', { domain: a.domain });
            const v = d.status === 'terminated' ? { terminated: true as const } : await terminateDomain({ rt: this.rt, d, incarnation: this.rt.incarnation, handle: s });
            if (v.terminated) {
              // The failure is this engine's, not a restart's (objection 055).
              await settleFromReports(this.rt, a.execution, (err as Error).message, 'failure');
              await s.release();
            }
            else {
              s.quarantined = true;
              await this.rt.engine('checks.quarantine', { execution: a.execution, why: v.unknown ?? 'termination not established' });
            }
          } catch (inner) {
            log('check execution', inner, { execution: a.execution });
          }
        })
        .finally(() => {
          if (!s.quarantined) this.live.delete(a.execution);
          this.rt.services?.requestTick();
        });
    }
  }
}

// At start (D3 §2.6, T07): an execution a prior incarnation left past
// `queued` is never recorded as run or not run. Its domain's closure is
// established first; then it is recorded from the init's reports if its exit
// report was recorded, or ends `interrupted` with no row and is registered
// again as `recovery`. One whose termination cannot be established stays
// quarantined.
// `priorUnknown`: per prior incarnation, why its domains are unknown (its
// supervisor leaf could not be closed, D2 §3.3); such a domain is never taken
// for terminated, so its execution stays quarantined.
export async function recoverChecks(rt: Runtime, priorUnknown: ReadonlyMap<string, string> = new Map()): Promise<void> {
  const live = await rt.read<{ id: string; domain: string | null }[]>('checks.live');
  for (const x of live) {
    try {
      if (seamScriptedExecution(x.domain)) continue;
      if (x.domain === null) {
        await rt.engine('checks.interrupt', { execution: x.id, why: 'the engine restarted before its domain was allocated' });
        continue;
      }
      const d = await rt.read<DomainRow & { incarnation?: string }>('domain.row', { domain: x.domain });
      if (d.cgroup_inode === null) {
        await rt.engine('domain.close', { domain: d.id, cause: 'recovery' });
        if (d.status !== 'terminated') await rt.engine('checks.never_launched', { domain: d.id });
        await rt.engine('checks.interrupt', { execution: x.id, why: 'the engine restarted before its domain was created' });
        continue;
      }
      const owner = await rt.read<{ incarnation: string } | null>('checks.domain_owner', { domain: d.id });
      const known = owner === null ? 'the domain has no recorded owner' : (priorUnknown.get(owner.incarnation) ?? null);
      const v = d.status === 'terminated' ? { terminated: true as const } : await terminateDomain({ rt, d, incarnation: owner?.incarnation ?? rt.incarnation, handle: undefined, knownUnknown: known });
      // Closure first; then an execution whose exit report was recorded is
      // recorded from the init's reports, any other ends interrupted with no
      // row and is registered again (D3 §§2.6, 2.7; SEAM.md §205).
      if (v.terminated) await settleFromReports(rt, x.id, 'the engine restarted during the execution');
      else await rt.engine('checks.quarantine', { execution: x.id, why: v.unknown ?? 'termination not established' });
    } catch (err) {
      log('check recovery', err, { execution: x.id });
    }
  }
}
