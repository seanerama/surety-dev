// The Release Operator (D4 §8): engine code, with no model. At each tick it
// intends the deploy work an issued authorization made and the teardowns
// the operator asked for, under the environment lease, and drives every
// operation whose orchestration has not ended, one driver per operation:
//
//   preconditions (manifest) → attempt → capability check → effect, with
//   the launch → receipt → reconcile → confirmation → finalizer → round:
//   first read → checks → second read → row → alpha_complete
//
// Every step is a store transition; between them, with no transaction held,
// the sealed copy is rehashed, the held secrets' digests computed, the
// precondition manifest written as a record, and the adapter called within
// its bounds (deploy/adapter.ts). An operation it cannot take further now
// (admission held, checks not yet recorded, a blocker) is taken up again at
// the next tick. The barriers are SEAM.md §251's.

import { nowIso } from '../clock.js';
import { gateFacts } from '../gates/prepare.js';
import { writeWholeRecord } from '../records/files.js';
import { type Runtime, log } from '../runtime.js';
import type { AdmissionHold, DeployDetail, Fact, PreconditionFacts, RoundDetail, Verdict } from '../store/transitions/deploy.js';
import { pausePoint, seamDeployAdmission, seamRealDeployAdapter, seamTakeDeployFault } from '../testing/seam.js';
import { cgroupInode, readPopulated } from '../boundary/cgroup.js';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { LocalService, showUnits } from './adapters/local-service.js';
import { KubernetesAdapter } from './adapters/kubernetes.js';
import { kubernetesStart } from './kubernetes-objects.js';
import { ServiceHost } from './service-host.js';
import { serviceEnvironment } from './service-profile.js';
import { wholeLinesWithin } from './withhold.js';
import { heldSecret, redactText } from '../records/redact.js';
import {
  type Capability,
  type DeployBounds,
  type IdentityRead,
  type Instance,
  type LaunchChannel,
  type Reconciliation,
  type TargetInventory,
  adapterFor,
  effectCall,
  readCall,
  setProductionAdapter,
} from './adapter.js';
import { type ManifestEntry, rehash, sweepArtifacts } from './artifact.js';
import { heldDigests, secretDigestKey } from './config.js';
import { credentialStates } from '../setup/deploy-secrets.js';
import { judgeKubernetesReconcile, judgeReconcile } from './reconcile.js';
import { staticServer } from './static-site.js';
import { Observer } from './observe.js';

export class ReleaseOperator {
  private readonly driving = new Map<string, Promise<void>>();
  // Attempts whose effect this process issued (D4 §4.3): any other attempt
  // left `started` is an earlier incarnation's.
  private readonly issued = new Set<string>();
  // Effects whose host call has not yet returned (it passed its deadline
  // and is being awaited): no reconcile read and no retry until it has
  // (D4 §2.4, quiescence; review m1).
  private readonly inFlight = new Map<string, Promise<unknown>>();
  // The environment of each attempt whose call is in flight: a preempting
  // teardown's effect waits until every call of its environment has settled
  // (D4 §4.6 step 1).
  private readonly inFlightEnv = new Map<string, string>();
  // Every effect call running now, by attempt, with its environment and the
  // controller a preempting teardown cancels it by (D4 §4.6 step 1).
  private readonly calls = new Map<string, { env: string; ac: AbortController; settled: Promise<unknown> | null }>();

  // A preempting teardown of `env` was intended (the decision's answer,
  // runtime.ts): every effect call of the environment running now is
  // cancelled, through the adapter's own child handles and nothing else.
  cancelCalls(env: string): void {
    for (const c of this.calls.values()) if (c.env === env) c.ac.abort();
  }
  // The admission hold each operation's facts read last (SEAM.md §271).
  private readonly holds = new Map<string, AdmissionHold | null>();

  // The real `local_service` adapter's host side (service-host.ts), built
  // at start when this engine deploys to real units.
  services: ServiceHost | null = null;

  // The kubernetes adapter (adapters/kubernetes.ts), built at every start:
  // inert until a kubernetes environment calls it (it starts no process of
  // its own), and the owner of that environment's relays and links.
  kubernetes: KubernetesAdapter | null = null;

  // The observation job's own loop (D4 §6.2; deploy/observe.ts), never
  // awaited by the tick.
  readonly observer: Observer;

  constructor(private readonly rt: Runtime) {
    this.observer = new Observer(rt, () => this.bounds());
  }

  // Is the real adapter in use (outside harness mode, or with
  // `--harness-deploy-adapter real`, SEAM.md §247)?
  private get real(): boolean {
    return seamRealDeployAdapter();
  }

  bounds(): DeployBounds {
    const v = this.rt.config.values as unknown as Record<string, number>;
    return { effectMs: v.adapter_effect_deadline! * 1000, readMs: v.adapter_read_deadline! * 1000, outputBytes: v.adapter_output_max_bytes! };
  }

  // Every current configuration whose held values no longer give its
  // digests marked `secrets_changed` (RV5): at start, and when a deploy
  // credential is registered again (a changed kubeconfig is a changed
  // configuration, said at once rather than at the next start).
  async markChangedSecrets(): Promise<string[]> {
    const configs = await this.rt.read<{ config: string; refs: string[]; digests: { ref: string; digest: string }[] }[]>('deploy.configs_with_secrets');
    const changed = configs.map((c) => {
      const now = heldDigests(this.rt.home, c.refs);
      return { config: c.config, changed: c.digests.filter((d) => now[d.ref] !== d.digest).map((d) => d.ref) };
    });
    if (!changed.some((c) => c.changed.length > 0)) return [];
    const r = await this.rt.engine<{ changed: string[] }>('deploy.secrets_changed', { configs: changed });
    return r?.changed ?? [];
  }

  // At start: the HMAC key made if it is not there, and every current
  // configuration whose held values no longer give its digests marked
  // `secrets_changed` (RV5).
  async atStart(): Promise<void> {
    // What an earlier incarnation's request sealed or staged and never
    // recorded (D4-I08; the slice-23 review's m5), removed before the API
    // serves a request that could make one.
    const swept = sweepArtifacts(this.rt.home, await this.rt.read<{ project: string; digest: string; path: string }[]>('deploy.artifact_rows'));
    for (const path of swept.refused) log('artifact sweep', new Error(`not removed: ${path}`));
    secretDigestKey(this.rt.home);
    // Before any launch request is accepted (D4 §9.2; SEAM.md §278): every
    // launch an earlier incarnation granted or left authorizable is closed.
    await this.rt.engine('deploy.close_prior_launches', { incarnation: this.rt.incarnation });
    // A relay lives in the engine that opened it: every one recorded open by
    // an earlier incarnation is recorded closed (D4 §5.2).
    await this.rt.engine('deploy.relays_reset', {});
    this.kubernetes = new KubernetesAdapter(this.rt);
    setProductionAdapter(this.kubernetes);
    // An adapter qualification an earlier incarnation left running ended
    // `interrupted` (D4 §2.6; deploy/qualify.ts); its environment is left.
    // Its sealed fixture copies are rehashed first (the slice-29 review,
    // m7): one its out_of_band case changed and never restored is recorded
    // corrupt and named in the run's record.
    const copies = await this.rt.read<{ run: string; digest: string; path: string; manifest: ManifestEntry[] }[]>('qualify.run_artifacts', { incarnation: this.rt.incarnation });
    const rehashed = copies.map((c) => ({ run: c.run, digest: c.digest, path: c.path, rehash: rehash(c.path, c.manifest) }));
    await this.rt.engine('qualify.interrupt', { incarnation: this.rt.incarnation, rehashed });
    // A design preview's operations an earlier incarnation left under way,
    // ended and their environment's lease released (the slice-40 review's B2).
    await this.rt.engine('design.preview_interrupt', { incarnation: this.rt.incarnation });
    await this.markChangedSecrets();
    // A location whose deploy credential is not usable is recorded blocked,
    // with its action, and the start goes on (the owner's ruling of
    // 2026-10-29: never stop the whole engine, never silently).
    await this.rt.engine('deploy.credentials_at_start', { states: credentialStates(this.rt.home) }).catch((err) => log('deploy credentials', err));
    // What the kubernetes adapter can serve a relay with, in the store
    // worker's memory before the API serves (row M655): the adapter present,
    // the deploy credentials' states, and every pinned kubectl the store's
    // kubernetes configurations name, checked on this host now. From here
    // the adapter reports each change itself (adapters/kubernetes.ts).
    const kubernetes = this.kubernetes;
    kubernetes.reporter = (facts) => this.rt.store.call('deploy.kubernetes_host', facts);
    const pins = await this.rt.read<{ path: string; sha256: string }[]>('deploy.kubernetes_pins').catch((err) => {
      log('kubernetes host', err);
      return [] as { path: string; sha256: string }[];
    });
    for (const p of pins) kubernetes.pinned(p);
    kubernetes.reportHost();
    // The launch socket, once recovery has closed every earlier launch (D4
    // §9.2: before the engine accepts any launch request), and the real
    // adapter that creates the units its launchers connect from.
    if (this.real) {
      this.services = new ServiceHost(this.rt);
      await this.services.start();
      setProductionAdapter(new LocalService(this.rt, this.services));
      // The store's reads and the relay route judge the preview on this
      // fact (row M654; store/transitions/settings.ts serviceHostRunning).
      await this.rt.store.call('deploy.service_host', { present: true });
      // Recovery accounts for every surviving service domain before anything
      // is dispatched (D4 §§4.7, 9.2; E126): a domain whose closure the host
      // now shows is terminated, freeing its reservation; every other keeps
      // it, counted by the envelope from its stored row.
      await this.observeServiceDomains(null).catch((err) => log('service domains', err));
    }
  }

  stop(): void {
    this.services?.stop();
    // Every relay's and link's port-forward ended through its handle.
    void this.kubernetes?.stop().catch((err) => log('kubernetes stop', err));
  }

  // The observer stopped and its reads awaited (the driver's ruling on the
  // slice-27 design, answer 7): no observation's child outlives the engine.
  async stopObserver(): Promise<void> {
    await this.observer.stop();
  }

  // The service domains of a project whose closure the host now shows (D2
  // §3.2; D4 §9.2): a recorded cgroup absent and the exact unit not loaded,
  // or a directory made again at the recorded path; for a domain never
  // placed whose attempt has ended, its unit not loaded. Observed, never
  // caused: nothing here stops or kills anything. A unit still loaded under
  // another cgroup than the one recorded is not terminated: its
  // observation is `unknown` and its reservation unaccounted (the driver's
  // ruling on slice 26, item A). A quarantined domain is observed again
  // once kill_grace has passed since its quarantine.
  async observeServiceDomains(project: string | null): Promise<void> {
    if (!this.real || this.services === null) return;
    const open = await this.rt.read<
      { id: string; attempt: string; status: string; cgroup_path: string | null; cgroup_inode: number | null; unit: string | null; runtime_dir: string | null; environment: string; observed_at: string | null }[]
    >('deploy.service_domains', project === null ? {} : { project });
    const grace = this.rt.setting('kill_grace') * 1000;
    for (const d of open) {
      if (d.status === 'quarantined' && d.observed_at !== null && Date.parse(nowIso()) - Date.parse(d.observed_at) < grace) continue;
      // The harness fault `control_channel_dropped` (SEAM.md §277): the
      // engine closes its own end of the current domain's control channel.
      if (d.status === 'launched' && seamTakeDeployFault(d.environment, 'control_channel_dropped')) this.services.dropChannel(d.attempt);
      let closed = false;
      let observed = '';
      if (d.cgroup_path !== null) {
        const p = readPopulated(d.cgroup_path);
        if (p.state === 'unreadable') continue;
        const inode = p.state === 'absent' ? null : cgroupInode(d.cgroup_path);
        if (p.state === 'absent' && existsSync(dirname(d.cgroup_path))) {
          const show = d.unit === null ? [] : await showUnits([d.unit], { home: this.rt.home, env: d.environment, timeoutMs: this.bounds().readMs }).catch(() => null);
          const s = show?.[0];
          if (d.unit === null || s?.LoadState === 'not-found') {
            closed = true;
            observed = `${d.cgroup_path} is gone and ${d.unit ?? 'no unit'} is not loaded`;
          } else if (s && s.LoadState === 'loaded' && !s.ControlGroup && s.ActiveState !== 'active' && s.ActiveState !== 'activating') {
            // Loaded but ended (failed or inactive), with no cgroup at all.
            closed = true;
            observed = `${d.cgroup_path} is gone and ${d.unit} is ${s.ActiveState} with no cgroup`;
          } else if (s && s.LoadState === 'loaded' && s.ControlGroup && join('/sys/fs/cgroup', s.ControlGroup) !== d.cgroup_path) {
            await this.rt.engine('deploy.domain_observed', { domain: d.id, observation: 'unknown' });
            continue;
          }
        } else if (d.cgroup_inode !== null && inode !== null && inode !== d.cgroup_inode) {
          // A directory made again at the recorded path is another cgroup
          // (D2 §3.4): the domain's own is gone.
          closed = true;
          observed = `${d.cgroup_path} was made again (inode ${inode}, recorded ${d.cgroup_inode}): the domain's own cgroup is gone`;
        } else if (p.state !== 'absent') {
          await this.rt.engine('deploy.domain_observed', { domain: d.id, observation: 'running' });
        }
      } else if (d.unit !== null) {
        const lk = await this.rt.read<{ status: string } | null>('deploy.launch_lookup', { attempt: d.attempt });
        if (lk && lk.status !== 'started' && !this.inFlight.has(d.attempt)) {
          const show = await showUnits([d.unit], { home: this.rt.home, env: d.environment, timeoutMs: this.bounds().readMs }).catch(() => null);
          if (show?.[0]?.LoadState === 'not-found') {
            closed = true;
            observed = `${d.unit} was never placed and is not loaded`;
          }
        }
      }
      if (!closed) continue;
      await this.rt.engine('deploy.domain_closed', { domain: d.id, observed });
      this.services.dispose({ attempt: d.attempt, runtimeDir: d.runtime_dir });
    }
  }

  // One tick's work for a project.
  async step(project: string): Promise<void> {
    // Closures the host shows now, before any operation reads the target.
    await this.observeServiceDomains(project).catch((err) => log('service domains', err, { project }));
    const work = await this.rt.read<{ intend: { work_item: string }[]; teardowns: string[]; drive: string[] }>('deploy.work', { project });
    for (const w of work.intend) {
      // The engine's static server, by path and SHA-256, for a static
      // configuration's intent (SHAPES.md §2); null when it cannot be read.
      let staticServerNow: { path: string; digest: string } | null = null;
      try {
        const s = staticServer();
        staticServerNow = { path: s.path, digest: s.digest };
      } catch (err) {
        log('static server', err, { project });
      }
      const made = await this.rt.engine<{ operation?: string }>('deploy.intend', { workItem: w.work_item, incarnation: this.rt.incarnation, staticServer: staticServerNow });
      if (made.operation) {
        await pausePoint('deploy.intended');
        work.drive.push(made.operation);
      }
    }
    for (const env of work.teardowns) {
      const made = await this.rt.engine<{ operation?: string }>('deploy.intend_teardown', { environment: env, incarnation: this.rt.incarnation });
      if (made.operation) work.drive.push(made.operation);
    }
    // Each operation is driven as far as it can go now; the tick waits for
    // it, every adapter call bounded by its deadline.
    for (const op of [...new Set(work.drive)]) await this.drive(op);
    await this.observeServiceDomains(project).catch((err) => log('service domains', err, { project }));
    await this.collectLogs(project).catch((err) => log('log collection', err, { project }));
  }

  // The log collection command's read (D4 §§6.1, 9.3; SEAM.md §294): one
  // bounded `logs` read per environment asked for, recorded as a
  // `deployment_logs` record through the redactor. A read that fails leaves
  // the collection pending.
  private async collectLogs(project: string): Promise<void> {
    const due = await this.rt.read<{ environment: string; prefix: string; adapter: string; generation: number | null; target: string; attempt: string | null; withheld: boolean }[]>('deploy.logs_due', { project });
    for (const l of due) {
      // A service of unknown supervision: refused, never read (D4 §7.3; E116).
      if (l.withheld) {
        await this.rt.engine('deploy.logs_refused', { environment: l.environment, reason: 'redaction_unavailable' });
        continue;
      }
      const max = this.bounds().outputBytes;
      // The text is bounded by `max` bytes; its JSON form may be larger, so
      // the read's own bound leaves room for escapes.
      const r = await readCall((signal) => adapterFor(l.adapter).logs({ environment: l.environment, prefix: l.prefix, attempt: l.attempt }, l.target, max, signal), { ...this.bounds(), outputBytes: max * 8 + 1024 });
      if ('failure' in r || !r.ok || typeof (r.ok as { text?: unknown }).text !== 'string') continue;
      // Redacted before disk (writeWholeRecord), then within the bound: a
      // record cut at its front starts after its first line end.
      // Redacted before disk (writeWholeRecord again), and published as whole
      // lines within the bound only (the slice-28 review, S1).
      const content = wholeLinesWithin(Buffer.from(redactText((r.ok as { text: string }).text), 'utf8'), max);
      const record = await writeWholeRecord(this.rt, { project, run: null, kind: 'deployment_logs', content });
      await this.rt.engine('deploy.logs_collected', { environment: l.environment, record, generation: l.generation, at: nowIso(), bytes: content.length });
    }
  }

  drive(operation: string): Promise<void> {
    const running = this.driving.get(operation);
    if (running) return running;
    const p = this.advance(operation)
      .catch((err) => log('deploy', err, { operation }))
      .finally(() => this.driving.delete(operation));
    this.driving.set(operation, p);
    return p;
  }

  private detail(operation: string): Promise<DeployDetail | null> {
    return this.rt.read<DeployDetail | null>('deploy.detail', { operation });
  }

  private async advance(operation: string): Promise<void> {
    for (let guard = 0; guard < 32; guard++) {
      const d = await this.detail(operation);
      if (!d || d.journal === 'failed') return;
      // An ended operation is still driven while a round of it is open: an
      // older round finishing late is recorded (SEAM.md §267).
      if (d.stage === 'ended' && !d.rounds.some((r) => r.status === 'open')) return;
      const latest = d.attempts.at(-1);
      if (d.journal === 'confirmed') {
        await pausePoint('deploy.before_finalizer');
        const fin = await this.rt.engine<{ round: string | null; replay: boolean }>('deploy.finalize', { operation });
        if (fin.round !== null && !fin.replay) await pausePoint('deploy.round_registered');
        continue;
      }
      if (d.journal === 'finalized') {
        if (d.kind === 'teardown') return;
        if (!(await this.verify(d))) return;
        continue;
      }
      // After `reconciled_absent`, or `reconciled_partial` once the human's
      // retry of `rollout_partial` is consumed (D4 §4.4; E112).
      if (latest !== undefined && latest.status === 'reconciled_partial' && d.retry !== null) {
        // The human's retry: the target read again first; a read that differs
        // from the state its preview bound withdraws it, and the question is
        // asked again (the slice-26 review, m5).
        await this.reconcile(d, latest.id);
        const again = await this.detail(operation);
        const now = again?.attempts.at(-1);
        if (!again || again.retry === null || now?.id !== latest.id || now.status !== 'reconciled_partial') continue;
        if (!(await this.attempt(again))) return;
        continue;
      }
      if (latest === undefined || latest.status === 'reconciled_absent') {
        if (!(await this.attempt(d))) return;
        continue;
      }
      if (latest.status === 'started' && !this.issued.has(latest.id)) {
        await this.rt.engine('deploy.orphaned', { attempt: latest.id, incarnation: this.rt.incarnation });
        continue;
      }
      if (latest.status === 'started') return;
      // Ambiguous or partial: read again, never retried (§2.4). A read that
      // settles nothing waits for the next tick.
      if (!(await this.reconcile(d, latest.id))) return;
    }
  }

  // The preconditions' facts, read with no transaction held (D4 §4.1).
  // Admission is read first: it alone may wait, and the facts read after a
  // grant are read after it, nearest the effect (the sealed copy last).
  async facts(d: DeployDetail): Promise<Record<string, unknown>> {
    const f = d.frozen;
    // Admission (D4 §4.7): the kernel lane's scripted answer; with the real
    // adapter, the resource envelope's for a service domain and the check
    // capacity it keeps (store/transitions/envelope.ts); with neither, none
    // is granted: the operation waits, and fails at its orchestration
    // deadline with nothing applied (review m3).
    const scripted = seamDeployAdmission(f.environment);
    let admission: 'granted' | 'held';
    let hold: AdmissionHold | null = null;
    if (f.adapter === 'kubernetes') {
      // A kubernetes workload runs in the cluster: no service domain of this
      // host is admitted for it (SHAPES.md (kubernetes) §3).
      admission = 'granted';
    } else if (scripted !== null && scripted !== undefined) {
      admission = scripted;
      if (admission !== 'granted') hold = { code: 'resource_envelope', reason: "the service's admission is not granted (SEAM.md §247)", subject: { limit: 'scripted_admission' } };
    } else if (this.real) {
      const a = await this.rt.read<{ admission: 'granted' | 'held'; hold: AdmissionHold | null }>('deploy.admission', { project: d.project, preview: f.preview !== undefined && f.preview !== null });
      admission = a.admission;
      hold = a.hold;
    } else {
      admission = 'held';
      hold = { code: 'resource_envelope', reason: 'no deployment adapter admits a service domain in this engine', subject: { limit: 'no_adapter' } };
    }
    this.holds.set(d.id, hold);
    const gate = d.kind === 'deploy' && f.candidate ? await gateFacts(this.rt, d.project, f.candidate) : {};
    const secretDigests = heldDigests(this.rt.home, f.secret_digests.map((s) => s.ref));
    // The environment's inventory, for a unit of unknown ownership (D4 §§4.1,
    // 9.2; SEAM.md §278): the adapter's `status`, a read. Not read where no
    // adapter admits a service (nothing is deployed there).
    let inventory: PreconditionFacts['inventory'] = null;
    // A teardown's too: its frozen intent names only the units the read
    // shows positively owned (D4 §4.6; SEAM.md §295).
    if (d.kind === 'teardown' || admission === 'granted' || scripted !== null || this.real) {
      const r = await readCall((signal) => adapterFor(f.adapter).status({ environment: f.environment, prefix: d.prefix }, [], signal), this.bounds());
      if ('failure' in r) inventory = { failure: r.failure };
      else if (!r.ok || typeof r.ok !== 'object' || !Array.isArray((r.ok as TargetInventory).inventory)) inventory = { failure: 'invalid_response' };
      else inventory = { complete: (r.ok as TargetInventory).complete === true, inventory: (r.ok as TargetInventory).inventory };
    }
    const rehashed = f.manifest && f.artifact_path ? rehash(f.artifact_path, f.manifest as ManifestEntry[]) : 'none';
    return { rehash: rehashed, secretDigests, admission, gate, inventory, now: nowIso() };
  }

  // A deploy waiting for its service's admission: the hold on its work item
  // (D4 §4.7, A.2; SEAM.md §271).
  private async admissionWait(d: DeployDetail): Promise<void> {
    if (d.kind !== 'deploy') return;
    const hold = this.holds.get(d.id) ?? { code: 'resource_envelope' as const, reason: "the service's admission is held", subject: { limit: 'admission' } };
    await this.rt.engine('deploy.admission_wait', { operation: d.id, hold });
  }

  // The manifest of a precondition read, as a record (SEAM.md §250).
  manifest(d: DeployDetail, facts: Fact[]): Promise<string> {
    const content = Buffer.from(JSON.stringify({ operation: d.id, attempt: null, facts }));
    return writeWholeRecord(this.rt, { project: d.project, run: null, kind: 'deploy_precondition_manifest', content });
  }

  // Preconditions, the attempt, the capability check, the effect, the
  // receipt and the reconcile read. false: nothing more to do now.
  private async attempt(d: DeployDetail): Promise<boolean> {
    // A teardown's effect starts only once every call of its environment
    // has settled (D4 §4.6 step 1: the preempted call awaited; §2.4).
    if (d.kind === 'teardown') {
      this.cancelCalls(d.frozen.environment);
      if ([...this.calls.values()].some((c) => c.env === d.frozen.environment) || [...this.inFlightEnv.values()].includes(d.frozen.environment)) return false;
    }
    const facts = await this.facts(d);
    if (facts.rehash === 'corrupt' && d.frozen.artifact_digest) await this.rt.engine('deploy.artifact_corrupt', { project: d.project, digest: d.frozen.artifact_digest });
    const v = await this.rt.engine<Verdict>('deploy.preconditions', { operation: d.id, facts });
    if (v.verdict === 'wait' && facts.admission !== 'granted') await this.admissionWait(d);
    if (v.verdict === 'none' || v.verdict === 'wait') return false;
    const manifest = await this.manifest(d, v.facts);
    if (v.verdict === 'fail') {
      await this.rt.engine('deploy.precondition_failed', { operation: d.id, fact: v.fact, manifest });
      return false;
    }
    const made = await this.rt.engine<{ attempt?: string; capability?: Capability; retry?: true }>('deploy.attempt', {
      operation: d.id,
      incarnation: this.rt.incarnation,
      facts,
      manifest,
      service: { home: this.rt.home, checkCapacity: this.rt.setting('domain_memory_max') },
    });
    if (!made.attempt || !made.capability) {
      // Held at the attempt's own admission (the envelope moved since the
      // facts were read): shown, and taken up at the next tick.
      if (made.retry) await this.admissionWait(d);
      return false;
    }
    this.issued.add(made.attempt);
    const cap = made.capability;
    // adapterCall's check (D4 §2.2) is made in effectCall, the one entry
    // point, and nowhere else (the slice-28 review, m7).
    const attempt = made.attempt;
    const launch = this.launchChannel(attempt, cap.lease_generation);
    // A teardown's effect waits for every manager job of the environment
    // (D4 §§2.4, 4.6; the slice-26 review, S1): a job pending, or a listing
    // that cannot be read, leaves the attempt ambiguous with no host call.
    return this.issue(d, attempt, cap, launch);
  }

  // The kernel lane's launch stand-in (SEAM.md §247) speaks through this
  // channel; the real launcher through the launch socket (service-host.ts).
  // The design preview's deploys use it too (design/preview.ts).
  launchChannel(attempt: string, leaseGeneration: number): LaunchChannel {
    const cap = { lease_generation: leaseGeneration };
    return {
      placed: async (p) => {
        const lk = await this.rt.read<{ domain: { id: string } | null } | null>('deploy.launch_lookup', { attempt });
        if (!lk?.domain) return;
        await this.rt.engine('deploy.launcher_placed', { attempt, domain: lk.domain.id, incarnation: this.rt.incarnation, lease_generation: cap.lease_generation, pid: p.pid, cgroup: p.cgroup, inode: null, invocation_id: p.invocation_id, unit: p.unit });
      },
      authorize: async (init: Instance) => {
        // The reply's environment, built here on the main thread where the
        // values are held, as the real init's `backend` is (SEAM.md §313),
        // before the grant: a secret not held, or a launch that cannot be
        // looked up, refuses it, as the real launcher's hello is refused
        // (the slice-28 review, m1).
        const lk = await this.rt.read<{ env: Record<string, string>; secrets: Record<string, string>; port: number | null } | null>('deploy.launch_lookup', { attempt });
        const built = lk ? serviceEnvironment(lk, heldSecret) : null;
        if (built === null || !('env' in built)) {
          log('service launch', new Error(built === null ? 'refused: the launch could not be looked up' : `refused: the secret ${built.unheld} is not held`), { attempt });
          return { granted: false as const };
        }
        const grant = await this.rt.engine<{ granted: false } | { granted: true; exe: string; exe_sha256: string | null; argv: string[] }>('deploy.launch_authorize', {
          attempt,
          incarnation: this.rt.incarnation,
          lease_generation: cap.lease_generation,
          init,
        });
        if (!grant.granted) return grant;
        await pausePoint('deploy.launch_granted');
        return { ...grant, env: built.env };
      },
      started: async (app) => {
        await pausePoint('init.app_started');
        await this.rt.engine('deploy.app_started', { attempt, app });
      },
    };
  }

  private async issue(d: DeployDetail, attempt: string, cap: Capability, launch: LaunchChannel): Promise<boolean> {
    if (d.kind === 'teardown') {
      // A teardown closes the environment's relay before its effect (D4 §5.2).
      await this.services?.closeRelays({ environment: d.frozen.environment }, 'teardown');
      await this.kubernetes?.closeRelays({ environment: d.frozen.environment }, 'teardown');
      const jobs = await this.pendingJobs(d);
      if (jobs !== null) {
        await this.rt.engine('deploy.receipt', { attempt, receipt: { result: 'uncertain', steps: [{ at: nowIso(), step: 'jobs', detail: jobs }] }, bound: 'pending_job' });
        return false;
      }
    }
    await pausePoint('adapter.before_host_call');
    const ac = new AbortController();
    const call = { env: d.frozen.environment, ac, settled: null as Promise<unknown> | null };
    this.calls.set(attempt, call);
    const guard = async (presented: Capability): Promise<string | null> =>
      (await this.rt.read<{ field: string } | null>('deploy.capability_check', { capability: presented, incarnation: this.rt.incarnation }))?.field ?? null;
    const { receipt, bound, settled, refused: refusedAt } = await effectCall(adapterFor(d.frozen.adapter), cap, launch, this.bounds(), {
      guard,
      cancel: ac.signal,
      onStart: (s) => {
        call.settled = s;
        void s.finally(() => {
          if (this.calls.get(attempt) === call) this.calls.delete(attempt);
          this.rt.services?.requestTick();
        });
      },
    });
    if (refusedAt !== null) {
      // Refused at adapterCall: nothing issued, the attempt failed with
      // nothing applied (D4 §2.2).
      if (this.calls.get(attempt) === call) this.calls.delete(attempt);
      await this.rt.engine('deploy.capability_refused', { attempt, field: refusedAt });
      return false;
    }
    if (bound !== null) {
      this.inFlight.set(attempt, settled);
      this.inFlightEnv.set(attempt, d.frozen.environment);
      void settled.finally(() => {
        this.inFlight.delete(attempt);
        this.inFlightEnv.delete(attempt);
        this.rt.services?.requestTick();
      });
    }
    await pausePoint('adapter.after_host_call');
    const r = await this.rt.engine<{ reconcile: boolean }>('deploy.receipt', { attempt, receipt, bound });
    await pausePoint('deploy.receipt_recorded');
    if (!r.reconcile) return false;
    const now = await this.detail(d.id);
    return now !== null && this.reconcile(now, attempt);
  }

  // Whether a manager job of the environment is pending, by the inventory's
  // listing of its exact prefix (the adapter's `status`): null when none is;
  // otherwise what was read (a failed or incomplete listing included).
  async pendingJobs(d: DeployDetail): Promise<string | null> {
    const r = await readCall((signal) => adapterFor(d.frozen.adapter).status({ environment: d.frozen.environment, prefix: d.prefix }, [], signal), this.bounds());
    if ('failure' in r) return `the listing of the environment's jobs failed (${r.failure})`;
    const inv = r.ok as TargetInventory | null;
    if (!inv || !Array.isArray(inv.inventory)) return 'the listing of the environment\'s jobs was not an inventory';
    if (inv.complete !== true) return "the listing of the environment's jobs was incomplete";
    const pending = inv.inventory.filter((e) => e.pendingJob !== false).map((e) => `${e.resource} (${e.pendingJob === true ? 'job pending' : 'job unread'})`);
    return pending.length > 0 ? `a manager job of the environment is pending or unread: ${pending.join(', ')}` : null;
  }

  private async reconcile(d: DeployDetail, attempt: string): Promise<boolean> {
    // An effect whose call is still out is not quiescent: nothing is read
    // as its outcome yet; the attempt stays ambiguous.
    if (this.inFlight.has(attempt)) return false;
    const judged = await this.judge(d, attempt);
    if (judged === null) return false;
    const way = await this.rt.engine<{ way: string }>('deploy.reconciled', { attempt, outcome: judged.outcome, read: judged.read });
    return way.way === 'confirmed' || way.way === 'retry';
  }

  // The reconcile read of an attempt and its outcome by D4 §2.4, recorded by
  // the caller (the Release Operator above; the adapter qualification's
  // reads, deploy/qualify.ts). null: no such attempt or generation.
  async judge(d: DeployDetail, attempt: string): Promise<{ outcome: string; read: unknown } | null> {
    const a = d.attempts.find((x) => x.id === attempt);
    if (!a || a.generation === null) return null;
    const f = d.frozen;
    const result = await readCall(
      (signal) =>
        adapterFor(f.adapter).reconcile(
          { operation: d.id, kind: d.kind, environment: f.environment, prefix: d.prefix, digest: f.artifact_digest, targets: f.target_set },
          {
            attempt: a.id,
            generation: a.generation!,
            create_units: a.intent?.create_units ?? [],
            prior: a.intent?.prior ?? [],
            cleanup: a.intent?.cleanup ?? [],
            stop_units: a.intent?.resources ?? [],
            recorded_units: d.recorded_units,
            expect: a.expect,
          },
          signal,
        ),
      this.bounds(),
    );
    if (f.adapter === 'kubernetes') {
      // The workload read running by this reconcile (its Deployment
      // available and its pod's identity read): its instance recorded once,
      // before the outcome is taken (adapters/kubernetes.ts).
      const ok = 'ok' in result ? (result.ok as Reconciliation) : null;
      const read = ok?.identity?.find((r) => r && typeof r.instance === 'object' && r.instance !== null);
      if (d.kind === 'deploy' && a.app_instance === null && read && read.match === 'match' && typeof read.instance === 'object') {
        await this.rt.engine('deploy.workload_started', { attempt: a.id, app: { ...read.instance, exe: 'node', exe_sha256: null, argv: f.static ? kubernetesStart(f.static.root, f.static.entry) : [] } });
      }
      const k = judgeKubernetesReconcile(result as { ok: Reconciliation } | { failure: never }, {
        kind: d.kind,
        digest: f.artifact_digest,
        create_units: a.intent?.create_units ?? [],
        prior: a.intent?.prior ?? [],
        stop_units: a.intent?.resources ?? [],
        recorded: d.recorded_units,
        cleanup: a.intent?.cleanup ?? [],
        keep_prior: Boolean(f.image),
      });
      return { outcome: k.outcome, read: k.read };
    }
    const judged = judgeReconcile(result as { ok: Reconciliation } | { failure: never }, {
      kind: d.kind,
      prefix: f.prefix,
      digest: f.artifact_digest,
      create_units: a.intent?.create_units ?? [],
      prior: a.intent?.prior ?? [],
      stop_units: a.intent?.resources ?? [],
      recorded: d.recorded_units,
      recorded_cgroups: d.recorded_cgroups,
      // A launch granted is a launch granted, whatever its state now: the
      // grant's record, the init's instance, outlives the closure (S2).
      launch_granted: a.init_instance !== null || a.launch_state === 'authorized',
      app_instance: a.app_instance,
      binding_conflict: a.app_disagreement !== null,
    });
    return { outcome: judged.outcome, read: judged.read };
  }

  // The verification rounds and completion (D4 §§5.3, 5.5). Every open round
  // of the operation is driven, in order, whatever order they finish in; the
  // newest registered decides (E114). Completion is evaluated at the tick
  // after the deciding row (SEAM.md §270). false: nothing more now.
  private async verify(d: DeployDetail): Promise<boolean> {
    const open = d.rounds.filter((r) => r.status === 'open');
    if (open.length === 0) {
      if (d.stage !== 'completion') return false;
      // Completion may release the lease: never while an execution of the
      // operation's rounds may still hold its service link open (D4 §4.7;
      // the review's m1).
      const live = await this.rt.read<{ count: number }>('deploy.live_executions', { operation: d.id });
      if (live.count > 0) return false;
      // A kubernetes service-mode deploy (M657 (c), M659 (a)): once its
      // round is decided, the prior generation is deleted only after a
      // `verified`; on any other outcome the new generation's objects are
      // deleted and the prior one is recorded serving again. Idempotent: a
      // delete of an object already gone is `absent`.
      if (!(await this.settleKubernetes(d))) return false;
      await pausePoint('deploy.before_completion');
      const candidate = d.frozen.candidate!;
      const facts = await gateFacts(this.rt, d.project, candidate);
      await this.rt.engine('gate.evaluate', { ...facts, project: d.project, candidate, kind: 'alpha_complete', operation: d.id });
      return false;
    }
    let more = false;
    for (const r of open) more = (await this.driveRound(d, r.id)) || more;
    return more;
  }

  // A kubernetes service-mode deploy's settle once its round is decided
  // (M657 (c), M659 (a)): after a `verified` the prior generation's objects
  // are deleted by UID; after any other outcome the new generation's are,
  // and the prior generation is recorded serving again. Run when the round
  // is decided and again before completion (idempotent: an object already
  // gone is `absent`). false: not settled yet.
  private async settleKubernetes(d: DeployDetail): Promise<boolean> {
    if (d.frozen.adapter !== 'kubernetes' || !d.frozen.image || !this.kubernetes) return true;
    const due = await this.rt.read<{ outcome: string; environment: string; retire: string[]; remove: string[] } | null>('deploy.kubernetes_settle', { operation: d.id });
    if (due === null) return true;
    const units = due.outcome === 'verified' ? due.retire : due.remove;
    const done = await this.kubernetes.removeOwned(due.environment, units);
    if (!done) return false;
    if (due.outcome !== 'verified') await this.rt.engine('deploy.kubernetes_restore', { operation: d.id });
    return true;
  }

  // One step of one open round. true: it can go further now.
  private async driveRound(d: DeployDetail, round: string): Promise<boolean> {
    const rd = await this.rt.read<RoundDetail | null>('deploy.round', { round });
    if (!rd || rd.status !== 'open') return false;
    const recorded = async () => {
      await pausePoint('verify.row_recorded');
      this.rt.services?.requestTick();
    };
    const finalize = async (args: Record<string, unknown>) => {
      await this.rt.engine('deploy.round_finalize', { round: rd.id, ...args });
      await recorded();
    };
    // The deadline (§4.7; E115; CD1): the round's own, or the operation's;
    // never renewed; reached, the round is `unknown`, `missing` naming what
    // was absent.
    if (Date.parse(nowIso()) > Date.parse(rd.deadline)) {
      await finalize({ reads: null, failure: null, reason: 'deadline' });
      return false;
    }
    // A channel loss this incarnation saw must be durable before the round
    // can be decided on (the review's m4).
    if (this.services !== null && !(await this.services.lossRecorded(rd.attempt))) return false;
    // Its bindings, its service's supervision and its lease, before any read.
    const step = await this.rt.engine<{ state: string; step?: string }>('deploy.round_step', { round: rd.id, incarnation: this.rt.incarnation });
    if (step.state === 'superseded') return true;
    if (step.state === 'decided') {
      await this.settleKubernetes(d);
      await recorded();
      return false;
    }
    if (step.state !== 'go') return false;
    const read = async (): Promise<{ reads: IdentityRead[] | null; failure: string | null }> => {
      const r = await readCall((signal) => adapterFor(d.frozen.adapter).verify({ environment: rd.environment.id, prefix: rd.environment.prefix }, rd.expect, signal), this.bounds());
      return 'failure' in r ? { reads: null, failure: r.failure } : { reads: Array.isArray(r.ok) ? (r.ok as IdentityRead[]) : null, failure: Array.isArray(r.ok) ? null : 'invalid_response' };
    };
    if (step.step === 'first_read') {
      await this.rt.engine('deploy.round_first_read', { round: rd.id, ...(await read()) });
      await pausePoint('verify.after_first_read');
      return true;
    }
    if (step.step === 'checks') {
      const done = await this.rt.engine<{ done: boolean }>('deploy.round_checks_done', { round: rd.id });
      if (!done.done) return false;
    }
    // A first read that did not match left no checks to bracket: the second
    // read is not made.
    if (rd.executions.length > 0) {
      await pausePoint('verify.before_second_read');
      // The deadline, again: reached while the second read was outstanding,
      // the read is never made and the round is `unknown` (SEAM.md §279).
      if (Date.parse(nowIso()) > Date.parse(rd.deadline)) {
        await finalize({ reads: null, failure: null, reason: 'deadline' });
        return false;
      }
    }
    const r = rd.executions.length > 0 ? await read() : { reads: null, failure: null };
    await finalize(r);
    await this.settleKubernetes(d);
    return false;
  }
}
