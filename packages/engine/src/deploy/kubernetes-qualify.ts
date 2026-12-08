// Qualifying the kubernetes adapter (D4 §2.6, A.3; SHAPES.md (kubernetes)
// §1): `POST /v1/adapters/kubernetes/qualify {location, kubectl, images,
// node_selector?, resources?}`, by the operator's command only. It mutates
// the cluster, so it is refused `qualification_not_allowed` unless the
// location says `allow_qualification: true` (the owner's word) and names
// `qualification_namespace`, a namespace THE OWNER made for it
// (QUALIFICATION-BOOTSTRAP.md; the owner's ruling of 2026-10-29: "Prepare a
// separate qualification bootstrap procedure without broadening the
// everyday deployment credential"). The run uses the location's everyday
// credential, bound there by a second RoleBinding of the same Role: it
// creates no namespace and deletes none, and no verb beyond the everyday
// ones is used. In that namespace it makes only labelled objects (its
// environment's generations, and one object of its own, `surety-qual-
// foreign-<hex>`, labelled with the run, which teardown must leave) and
// deletes exactly them: the environment's by its teardown, the run's own
// object at its end, by name and UID, only while it carries the run's label.
//
// D4 §2.6's nine cases, through the same attempt, frozen intent, capability
// check (`effectCall`), reconcile reads, observation and teardown as any
// deployment, each judged by its assertions beside a control that shows the
// same read able to answer otherwise:
//   deploy_read_back  deploy A: applied; verify reads A's digest (control: B's differs)
//   replace           deploy B over A: applied, A's objects gone (control: A's differs)
//   receipt_lost      deploy A, its receipt discarded: reconcile confirms it
//                     (control: the same read with the cluster unreachable is unknown)
//   not_issued        a deploy while the cluster is unreachable: not issued,
//                     nothing of its generation (control: the running objects read)
//   late_launcher     (kubernetes: a late effect) a capability whose operation
//                     ended is refused before any call, nothing made (control:
//                     a current capability was accepted)
//   out_of_band       the running pod replaced by hand (a restart patched onto
//                     its Deployment's pod template, an everyday verb): the
//                     observation records the restart (control: none before)
//   unreadable        the cluster unreachable: every read unknown, never
//                     empty (control: the same reads complete)
//   refused           an effect naming another environment's objects is
//                     refused by the adapter, nothing made (control: the read sees ours)
//   teardown          our objects gone; an object of the run's own, not the
//                     engine's, left (control: it is read present)
// "Unreachable" here points only this run's environment's calls at a server
// that does not answer (`--server=https://127.0.0.1:1`); the cluster is
// untouched.

import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { nowMs } from '../clock.js';
import { git, repoContext } from '../git/exec.js';
import { writeWholeRecord } from '../records/files.js';
import { Refusal } from '../refusal.js';
import { type Runtime, log } from '../runtime.js';
import type { DeployDetail, PreconditionFacts, Verdict } from '../store/transitions/deploy.js';
import { ensureFixtureProject } from '../trust/fixture.js';
import { type Capability, type DeployCapability, type IdentityRead, type TargetExpectation, type TargetInventory, effectCall, readCall } from './adapter.js';
import { KubernetesAdapter, hostKubectl, located } from './adapters/kubernetes.js';
import { homeFreeBytes, sealArtifact } from './artifact.js';
import { bindLocation, locationCredential } from './commands.js';
import { configIdentity, homeHash, secretDigests, validateConfig } from './config.js';
import { type KubernetesContent, checkLocation } from './kubernetes-config.js';
import { MANAGED_BY, apiPath, objectBase, objectsOf } from './kubernetes-objects.js';
import { adapterVersion } from './qualification.js';
import { ADAPTER_QUALIFICATION_CASES, type AdapterQualificationCase, type CaseResult } from './qualify-cases.js';
import type { ReleaseOperator } from './release-operator.js';
import { checkStaticEntry, staticServer } from './static-site.js';

interface Entry {
  case: AdapterQualificationCase;
  result: CaseResult;
  control: CaseResult;
  detail: Record<string, unknown>;
}
interface Assertion {
  what: string;
  held: boolean;
  read: unknown;
}
class NotExercised extends Error {}

const IDENTITY = { GIT_AUTHOR_NAME: 'Surety Engine', GIT_AUTHOR_EMAIL: 'engine@surety.invalid', GIT_COMMITTER_NAME: 'Surety Engine', GIT_COMMITTER_EMAIL: 'engine@surety.invalid' };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const mono = (): number => performance.now();
const L_QUAL = 'surety.dev/qualification';
const noLaunch = { authorize: async () => ({ granted: false as const }), started: async () => undefined };

export class KubernetesQualification {
  private run = '';
  private env = '';
  private prefix = '';
  private project = '';
  private namespace = '';
  private readonly foreign = `surety-qual-foreign-${randomBytes(6).toString('hex')}`;
  private content: KubernetesContent | null = null;
  private artifacts: { A: { digest: string; path: string; manifest: unknown[] }; B: { digest: string; path: string; manifest: unknown[] } } | null = null;
  private lastApplied: { operation: string; attempt: string; generation: number } | null = null;
  private acceptedCapability = false;
  private readonly identityReads: { case: string; duration_ms: number; match: string; generation: unknown }[] = [];
  private readonly started = mono();
  private foreignMade = false;

  constructor(
    private readonly rt: Runtime,
    private readonly body: Record<string, unknown>,
    private readonly signal: AbortSignal,
  ) {}

  private get ro(): ReleaseOperator {
    if (!this.rt.deploy) throw new Error('the Release Operator is not running');
    return this.rt.deploy;
  }
  private get k(): KubernetesAdapter {
    if (!this.ro.kubernetes) throw new Error('the kubernetes adapter is not built');
    return this.ro.kubernetes;
  }

  // The run's content: the owner's location (allow_qualification and
  // qualification_namespace required), acting in the qualification
  // namespace with the location's own credential, bound to its cluster.
  private async prepare(): Promise<KubernetesContent> {
    const loc = this.body.location;
    const given = checkLocation(typeof loc === 'object' && loc !== null ? { name: 'qualify', namespace: 'placeholder', ...(loc as Record<string, unknown>) } : loc);
    if (given.allow_qualification !== true) {
      throw new Refusal(409, 'qualification_not_allowed', `The location ${given.name} does not allow an adapter qualification: it creates and deletes objects in the cluster.`, 'Set "allow_qualification": true in the location to allow it (the owner\'s decision), then ask again.', { location: given.name });
    }
    if (given.qualification_namespace === undefined) {
      throw new Refusal(409, 'qualification_not_allowed', `The location ${given.name} names no qualification_namespace: the qualification runs only in a namespace the owner made for it, never in the deployment namespace, and the engine creates none.`, 'Make the qualification namespace and bind the everyday Role there (QUALIFICATION-BOOTSTRAP.md), name it in location.qualification_namespace, then ask again.', { location: given.name });
    }
    this.namespace = given.qualification_namespace;
    // The location's credential usable (the owner's ruling of 2026-10-29):
    // otherwise refused credential_<state> with its action, nothing made.
    await locationCredential(this.rt, given.kubeconfig, 'qualify');
    const host = this.body.kubectl === undefined ? await hostKubectl(this.rt.home) : null;
    const kubectl = this.body.kubectl ?? (host?.path && host.sha256 ? { path: host.path, sha256: host.sha256 } : undefined);
    const content = validateConfig({
      adapter: 'kubernetes',
      adapter_version: adapterVersion('kubernetes'),
      targets: ['app'],
      location: { ...given, namespace: this.namespace, qualification_namespace: undefined }, // the run's namespace is the owner's qualification namespace
      kubectl,
      images: this.body.images,
      ...(this.body.node_selector !== undefined ? { node_selector: this.body.node_selector } : {}),
      ...(this.body.resources !== undefined ? { resources: this.body.resources } : {}),
      port: 8080,
      access: { method: 'port_forward', local_port: 18080 },
      identity_method: 'tree_digest',
    }) as KubernetesContent;
    secretDigests(this.rt.home, content);
    const bound = await bindLocation(this.rt, content, 'qualify');
    // The namespace is the owner's: it must exist; the engine never makes it.
    const ns = await this.k.kubectl(located(bound, null), ['get', 'namespace', this.namespace, '-o', 'jsonpath={.metadata.name}'], { namespaced: false });
    if (!ns.ok || ns.stdout.trim() !== this.namespace) {
      const missing = !ns.ok && ns.code === 'not_found';
      throw new Refusal(409, missing ? 'qualification_namespace_missing' : ns.ok ? 'cluster_unreachable' : (ns.code ?? 'cluster_unreachable'), missing ? `The qualification namespace ${this.namespace} does not exist; the engine never creates a namespace.` : `Whether the qualification namespace ${this.namespace} exists could not be read: ${ns.ok ? 'no name read' : ns.detail}.`, 'Make it and bind the everyday Role in it (QUALIFICATION-BOOTSTRAP.md), then ask again; nothing was made.', { namespace: this.namespace });
    }
    return bound;
  }

  async execute(): Promise<string> {
    const version = adapterVersion('kubernetes')!;
    const content = await this.prepare();
    this.content = content;
    this.project = await ensureFixtureProject(this.rt, this.rt.store);
    const begun = await this.rt.engine<{ run: string; environment: string; prefix: string }>('qualify.begin', {
      paths: [],
      adapter: 'kubernetes',
      adapterVersion: version,
      project: this.project,
      incarnation: this.rt.incarnation,
      homeHash: homeHash(this.rt.home),
      content,
      identity: configIdentity(content, secretDigests(this.rt.home, content)),
    });
    this.run = begun.run;
    this.env = begun.environment;
    this.prefix = begun.prefix;
    const entries = new Map<AdapterQualificationCase, Entry>();
    const record = (e: Entry) => entries.set(e.case, e);
    try {
      await this.makeForeign();
      await this.seal();
      await this.cases(record);
    } catch (err) {
      log('kubernetes qualification', err, { run: this.run });
    } finally {
      this.k.unreachable.delete(this.env);
      const teardown = await this.teardownCase().catch((err): Entry => ({ case: 'teardown', result: err instanceof NotExercised ? 'not_exercised' : 'failed', control: 'not_exercised', detail: { reason: (err as Error).message } }));
      if (!entries.has('teardown')) record(this.signal.aborted ? { case: 'teardown', result: 'not_exercised', control: 'not_exercised', detail: { reason: 'the engine stopped during the qualification', cleanup: teardown.detail } } : teardown);
      const foreign = await this.removeForeign().catch((err) => ({ deleted: false, detail: (err as Error).message }));
      const t = entries.get('teardown')!;
      t.detail = { ...t.detail, namespace: { name: this.namespace, made: false, deleted: false, detail: "the owner's; never made or deleted by the engine" }, run_object: { name: this.foreign, ...foreign } };
    }
    const interrupted = this.signal.aborted;
    const cases = ADAPTER_QUALIFICATION_CASES.map((c): Entry => {
      const e = entries.get(c) ?? { case: c, result: 'not_exercised' as const, control: 'not_exercised' as const, detail: { reason: interrupted ? 'the engine stopped during the qualification' : 'not reached' } };
      if (!interrupted || (e.result === 'passed' && e.control === 'passed')) return e;
      return { case: c, result: 'not_exercised', control: 'not_exercised', detail: { reason: 'the engine stopped during the qualification', observed: { result: e.result, control: e.control } } };
    });
    const host = await this.rt.read<{ facts: unknown; unknown: string | null; unread: string[]; unrun: boolean }>('qualify.host_facts').catch(() => ({ facts: null, unknown: 'host_id', unread: [], unrun: false }));
    const qualified = !interrupted && host.unknown === null && cases.every((c) => c.result === 'passed' && c.control === 'passed');
    const evidence = {
      run: this.run,
      adapter: 'kubernetes',
      adapter_version: version,
      environment: this.env,
      location: { name: content.location.name, context: content.location.context, cluster: content.location.cluster, namespace: this.namespace },
      kubectl: content.kubectl,
      images: content.images,
      incarnation: this.rt.incarnation,
      host_time_ms: Math.max(1, Math.round(mono() - this.started)),
      identity_reads: this.identityReads,
      host_facts: { facts: host.facts, unknown: host.unknown },
      unread_host_facts: host.unread,
      interrupted,
      cases,
      qualified,
    };
    let rec: string | null = null;
    try {
      rec = await writeWholeRecord(this.rt, { project: null, run: null, kind: 'qualification_evidence', content: Buffer.from(JSON.stringify(evidence, null, 2)) });
    } catch (err) {
      log('kubernetes qualification', err, { run: this.run, what: 'evidence' });
    }
    try {
      await this.rt.engine('qualify.end', { run: this.run, cases, qualified: qualified && rec !== null, evidence: rec, interrupted });
    } catch (err) {
      log('kubernetes qualification', err, { run: this.run, what: 'end' });
      await this.rt.engine('qualify.end', { run: this.run, cases, qualified: false, evidence: null, interrupted });
    }
    return this.run;
  }

  // ---- the run's own object in the owner's namespace ------------------------------------------

  private loc() {
    return located(this.content!, null);
  }

  // An object of the run's own, not the engine's (no managed-by label, no
  // environment label): what teardown must leave. Labelled with the run so
  // that only this run deletes it at its end.
  private async makeForeign(): Promise<void> {
    const foreign = `apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: ${this.foreign}\n  namespace: ${this.namespace}\n  labels:\n    app: not-the-engines\n    ${JSON.stringify(L_QUAL)}: ${JSON.stringify(this.run)}\ndata:\n  note: left by teardown, removed by the qualification at its end\n`;
    const f = await this.k.kubectl(this.loc(), ['apply', '--server-side', '--field-manager=surety', '-f', '-', '-o', 'name'], { input: foreign });
    if (!f.ok) throw new NotExercised(`the run's own object could not be made in ${this.namespace}: ${f.detail}`);
    this.foreignMade = true;
  }

  // The run's own object deleted by name, only while it carries this run's
  // label, the delete's precondition its UID. Nothing else of the namespace.
  private async removeForeign(): Promise<{ deleted: boolean; detail: string }> {
    if (!this.foreignMade) return { deleted: false, detail: 'never made' };
    const r = await this.k.kubectl(this.loc(), ['get', 'configmaps', this.foreign, '-o', 'json']);
    if (!r.ok) return { deleted: false, detail: r.detail };
    const cm = JSON.parse(r.stdout) as { metadata?: { uid?: string; labels?: Record<string, string> } };
    if (cm.metadata?.labels?.[L_QUAL] !== this.run) return { deleted: false, detail: `${this.foreign} does not carry ${L_QUAL}=${this.run}: left alone` };
    const body = JSON.stringify({ apiVersion: 'v1', kind: 'DeleteOptions', preconditions: { uid: cm.metadata.uid }, propagationPolicy: 'Background' });
    const d = await this.k.kubectl(this.loc(), ['delete', '--raw', apiPath('configmap', this.namespace, this.foreign), '-f', '-'], { input: body, namespaced: false });
    return d.ok ? { deleted: true, detail: `configmap/${this.foreign} deleted (uid ${cm.metadata.uid})` } : { deleted: false, detail: d.detail };
  }

  // ---- the fixture artifacts: two static sites ------------------------------------------------

  private async seal(): Promise<void> {
    const repo = join(this.rt.home, 'qualification', 'kubernetes');
    mkdirSync(repo, { recursive: true, mode: 0o700 });
    const ctx = repoContext(realpathSync(repo));
    const step = async (args: string[]) => {
      const r = await git(ctx, args, { env: { ...IDENTITY, GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z' } });
      if (r.code !== 0) throw new Error(`git ${args[0]} in the qualification repository failed: ${r.stderr.trim().slice(0, 200)}`);
      return r.stdout.trim();
    };
    if (!existsSync(join(repo, '.git'))) await step(['init', '-q', '-b', 'main']);
    const revs: Record<'A' | 'B', string> = { A: '', B: '' };
    for (const v of ['A', 'B'] as const) {
      writeFileSync(join(repo, 'index.html'), `<!doctype html><title>qualification ${this.run} ${v}</title><p>${v}</p>\n`);
      await step(['add', 'index.html']);
      await step(['commit', '-q', '--allow-empty', '-m', `surety: kubernetes adapter qualification ${this.run} ${v}`]);
      revs[v] = await step(['rev-parse', 'HEAD']);
    }
    const v = this.rt.config.values as unknown as Record<string, number>;
    const out: Record<string, { digest: string; path: string; manifest: unknown[] }> = {};
    for (const variant of ['A', 'B'] as const) {
      const sealed = await sealArtifact({
        home: this.rt.home,
        project: this.project,
        repo: realpathSync(repo),
        revision: revs[variant],
        exclude: [],
        bounds: {
          maxEntries: v.artifact_max_entries!,
          maxBytes: v.artifact_max_bytes!,
          totalMax: v.artifacts_max_bytes!,
          reserveDisk: v.host_reserve_disk!,
          deadlineSeconds: v.artifact_prepare_deadline!,
          startedMs: nowMs(),
          freeBytes: () => homeFreeBytes(this.rt.home),
          admission: (digest) => this.rt.read('deploy.artifact_admission', { project: this.project, digest }),
          inspect: (paths) => checkStaticEntry({ root: '.', entry: 'index.html' }, paths),
        },
      });
      const { spec: _spec, created: _created, ...artifact } = sealed;
      out[variant] = await this.rt.engine<{ digest: string; path: string; manifest: unknown[] }>('qualify.artifact', { run: this.run, sealed: artifact });
    }
    this.artifacts = { A: out.A!, B: out.B! };
  }

  // ---- the machinery's steps -----------------------------------------------------------------

  private detail(operation: string): Promise<DeployDetail | null> {
    return this.rt.read<DeployDetail | null>('deploy.detail', { operation });
  }
  private async intend(kind: 'deploy' | 'teardown', digest?: string): Promise<string> {
    const s = staticServer();
    return (await this.rt.engine<{ operation: string }>('qualify.intend', { run: this.run, kind, ...(digest ? { digest } : {}), incarnation: this.rt.incarnation, staticServer: { path: s.path, digest: s.digest } })).operation;
  }
  private async attempt(operation: string): Promise<{ attempt: string; capability: Capability }> {
    for (let i = 0; i < 20; i++) {
      if (this.signal.aborted) throw new NotExercised('the engine stopped');
      const d = await this.detail(operation);
      if (!d) throw new Error(`no operation ${operation}`);
      const facts = await this.ro.facts(d);
      const v = await this.rt.engine<Verdict>('deploy.preconditions', { operation, facts });
      if (v.verdict === 'fail') throw new Error(`the precondition ${v.fact} does not hold`);
      if (v.verdict === 'none') throw new Error(`nothing to attempt: ${v.why}`);
      if (v.verdict === 'hold') {
        const manifest = await this.ro.manifest(d, v.facts);
        const made = await this.rt.engine<{ attempt?: string; capability?: Capability }>('deploy.attempt', { operation, incarnation: this.rt.incarnation, facts: facts as unknown as PreconditionFacts, manifest, service: { home: this.rt.home, checkCapacity: 0 } });
        if (made.attempt && made.capability) return { attempt: made.attempt, capability: made.capability };
      }
      await sleep(500);
    }
    throw new NotExercised('the attempt could not be made');
  }
  private guard = async (presented: Capability): Promise<string | null> => (await this.rt.read<{ field: string } | null>('deploy.capability_check', { capability: presented, incarnation: this.rt.incarnation }))?.field ?? null;
  private async effect(cap: Capability) {
    const r = await effectCall(this.k, cap, noLaunch, this.ro.bounds(), { guard: this.guard, cancel: this.signal });
    await r.settled;
    return r;
  }
  private async reconcile(operation: string, attempt: string): Promise<{ outcome: string; read: unknown }> {
    const d = await this.detail(operation);
    const j = d ? await this.ro.judge(d, attempt) : null;
    const r = j ?? { outcome: 'unknown', read: null };
    await this.rt.engine('qualify.reconciled', { attempt, outcome: r.outcome, read: r.read });
    return r;
  }
  private end(operation: string, detail: Record<string, unknown> = {}): Promise<unknown> {
    return this.rt.engine('qualify.end_op', { operation, detail });
  }
  private async deploy(variant: 'A' | 'B', opts: { loseReceipt?: boolean } = {}) {
    const operation = await this.intend('deploy', this.artifacts![variant].digest);
    try {
      const { attempt, capability } = await this.attempt(operation);
      const r = await this.effect(capability);
      if (r.refused !== null) {
        await this.rt.engine('deploy.capability_refused', { attempt, field: r.refused });
        throw new Error(`the capability was refused at ${r.refused}`);
      }
      this.acceptedCapability = true;
      const receipt = opts.loseReceipt ? { result: 'uncertain', steps: [{ at: new Date().toISOString(), step: 'receipt_lost', detail: 'the receipt was discarded by the qualification' }] } : r.receipt;
      await this.rt.engine('deploy.receipt', { attempt, receipt, bound: opts.loseReceipt ? 'receipt_lost' : r.bound });
      const rec = await this.reconcile(operation, attempt);
      const generation = (capability as DeployCapability).generation;
      if (rec.outcome === 'applied') this.lastApplied = { operation, attempt, generation };
      return { operation, attempt, generation, receipt: r.receipt.result, outcome: rec.outcome, capability: capability as DeployCapability };
    } finally {
      await this.end(operation, { variant }).catch((err) => log('kubernetes qualification', err));
    }
  }
  private async verify(caseName: string, expect: TargetExpectation[]): Promise<IdentityRead[] | { failure: string }> {
    const t0 = mono();
    const v = await readCall((s) => this.k.verify({ environment: this.env, prefix: this.prefix }, expect, s), this.ro.bounds(), this.signal);
    const ms = Math.round(mono() - t0);
    if ('failure' in v) {
      this.identityReads.push({ case: caseName, duration_ms: ms, match: 'unread', generation: null });
      return { failure: v.failure };
    }
    for (const r of v.ok) this.identityReads.push({ case: caseName, duration_ms: ms, match: r.match, generation: r.generation });
    return v.ok;
  }
  private async expectOf(operation: string, attempt: string, variant?: 'A' | 'B'): Promise<TargetExpectation[]> {
    const a = (await this.detail(operation))?.attempts.find((x) => x.id === attempt);
    const expect = a?.expect ?? [];
    if (!variant) return expect;
    return expect.map((e) => ({ ...e, digest: this.artifacts![variant].digest }));
  }
  private async status(): Promise<TargetInventory | { failure: string }> {
    const r = await readCall((s) => this.k.status({ environment: this.env, prefix: this.prefix }, [], s), this.ro.bounds(), this.signal);
    return 'failure' in r ? { failure: r.failure } : r.ok;
  }
  private names(s: TargetInventory | { failure: string }): string[] | null {
    return 'failure' in s ? null : s.inventory.map((e) => e.resource);
  }
  private judged(c: AdapterQualificationCase, assertions: Assertion[], control: Assertion[], detail: Record<string, unknown> = {}): Entry {
    const result: CaseResult = assertions.length > 0 && assertions.every((a) => a.held) ? 'passed' : 'failed';
    const ctl: CaseResult = control.length > 0 && control.every((a) => a.held) ? 'passed' : 'failed';
    return { case: c, result: ctl === 'passed' ? result : 'failed', control: ctl, detail: { ...detail, assertions, control } };
  }

  // ---- the cases ------------------------------------------------------------------------------

  private async cases(record: (e: Entry) => void): Promise<void> {
    const order: [AdapterQualificationCase, () => Promise<Entry>][] = [
      ['deploy_read_back', () => this.deployReadBack()],
      ['late_launcher', () => this.lateEffect()],
      ['unreadable', () => this.unreadable()],
      ['replace', () => this.replace()],
      ['receipt_lost', () => this.receiptLost()],
      ['not_issued', () => this.notIssued()],
      ['refused', () => this.refusedCase()],
      ['out_of_band', () => this.outOfBand()],
    ];
    for (const [c, run] of order) {
      if (this.signal.aborted) {
        record({ case: c, result: 'not_exercised', control: 'not_exercised', detail: { reason: 'the engine stopped during the qualification' } });
        continue;
      }
      try {
        record(await run());
      } catch (err) {
        record({ case: c, result: err instanceof NotExercised || this.signal.aborted ? 'not_exercised' : 'failed', control: 'not_exercised', detail: { reason: (err as Error).message } });
      } finally {
        this.k.unreachable.delete(this.env);
      }
    }
  }

  private async deployReadBack(): Promise<Entry> {
    const d = await this.deploy('A');
    const reads = await this.verify('deploy_read_back', await this.expectOf(d.operation, d.attempt));
    const read = Array.isArray(reads) ? reads[0] : null;
    const app = (await this.detail(d.operation))?.attempts.find((x) => x.id === d.attempt)?.app_instance ?? null;
    const ctl = await this.verify('deploy_read_back', await this.expectOf(d.operation, d.attempt, 'B'));
    return this.judged(
      'deploy_read_back',
      [
        { what: 'the receipt is issued and the reconcile read answers applied', held: d.receipt === 'issued' && d.outcome === 'applied', read: { receipt: d.receipt, outcome: d.outcome } },
        { what: "the workload's instance is recorded", held: app !== null, read: app },
        { what: "verify reads A's digest at its generation", held: read?.match === 'match' && read.read === this.artifacts!.A.digest && read.generation === d.generation, read: reads },
      ],
      [{ what: "the same read, expecting B's digest, differs", held: Array.isArray(ctl) && ctl[0]?.match === 'differs', read: ctl }],
      { operation: d.operation, generation: d.generation },
    );
  }

  private async lateEffect(): Promise<Entry> {
    const operation = await this.intend('deploy', this.artifacts!.B.digest);
    const { capability } = await this.attempt(operation);
    await this.end(operation, { late: true });
    const r = await effectCall(this.k, capability, noLaunch, this.ro.bounds(), { guard: this.guard, cancel: this.signal });
    const s = await this.status();
    const gen = (capability as DeployCapability).generation;
    const names = this.names(s);
    return this.judged(
      'late_launcher',
      [
        { what: "a capability whose operation ended is refused before any call (the kubernetes reading of a late launcher: a late effect)", held: r.refused !== null, read: { refused: r.refused, receipt: r.receipt } },
        { what: `nothing of generation ${gen} is in the namespace`, held: names !== null && !names.some((n) => objectsOf(this.env, gen).includes(n)), read: names },
      ],
      [{ what: 'a current capability of the run was accepted (deploy_read_back)', held: this.acceptedCapability, read: this.acceptedCapability }],
      { operation, generation: gen },
    );
  }

  private async unreadable(): Promise<Entry> {
    const last = this.lastApplied;
    if (!last) throw new NotExercised('no deployment of the run is running to read');
    this.k.unreachable.add(this.env);
    const s = await this.status();
    const rec = await this.ro.judge((await this.detail(last.operation))!, last.attempt);
    this.k.unreachable.delete(this.env);
    const ok = await this.status();
    return this.judged(
      'unreadable',
      [
        { what: 'the status read fails (unknown), never an empty inventory', held: 'failure' in s, read: s },
        { what: 'the reconcile read answers unknown', held: rec?.outcome === 'unknown', read: rec?.outcome ?? null },
      ],
      [{ what: "the same read with the cluster reachable is complete and finds the running generation's objects", held: !('failure' in ok) && ok.complete && objectsOf(this.env, last.generation).every((u) => ok.inventory.some((e) => e.resource === u)), read: this.names(ok) }],
    );
  }

  private async replace(): Promise<Entry> {
    const before = this.lastApplied;
    if (!before) throw new NotExercised('no deployment to replace');
    const d = await this.deploy('B');
    const s = await this.status();
    const names = this.names(s);
    const reads = await this.verify('replace', await this.expectOf(d.operation, d.attempt));
    const ctl = await this.verify('replace', await this.expectOf(d.operation, d.attempt, 'A'));
    return this.judged(
      'replace',
      [
        { what: 'the reconcile read answers applied', held: d.outcome === 'applied', read: d.outcome },
        { what: "A's objects are gone, B's present", held: names !== null && objectsOf(this.env, before.generation).every((u) => !names.includes(u)) && objectsOf(this.env, d.generation).every((u) => names.includes(u)), read: names },
        { what: "verify reads B's digest", held: Array.isArray(reads) && reads[0]?.match === 'match', read: reads },
      ],
      [{ what: "the same read, expecting A's digest, differs", held: Array.isArray(ctl) && ctl[0]?.match === 'differs', read: ctl }],
    );
  }

  private async receiptLost(): Promise<Entry> {
    const d = await this.deploy('A', { loseReceipt: true });
    const a = (await this.detail(d.operation))?.attempts.find((x) => x.id === d.attempt);
    this.k.unreachable.add(this.env);
    const ctl = await this.ro.judge((await this.detail(d.operation))!, d.attempt);
    this.k.unreachable.delete(this.env);
    return this.judged(
      'receipt_lost',
      [{ what: 'with its receipt discarded, the reconcile read confirms the effect (reconciled_succeeded)', held: d.outcome === 'applied' && a?.status === 'reconciled_succeeded', read: { outcome: d.outcome, status: a?.status ?? null } }],
      [{ what: 'the same read with the cluster unreachable answers unknown', held: ctl?.outcome === 'unknown', read: ctl?.outcome ?? null }],
    );
  }

  private async notIssued(): Promise<Entry> {
    const running = this.lastApplied;
    if (!running) throw new NotExercised('no deployment of the run is running');
    // The attempt is recorded while the cluster is read (its preconditions
    // read the environment's ownership, which an unreachable cluster leaves
    // unknown); then the cluster becomes unreachable before the effect.
    const operation = await this.intend('deploy', this.artifacts!.B.digest);
    let receipt = 'unread';
    let gen = 0;
    try {
      const { attempt, capability } = await this.attempt(operation).catch((err) => {
        throw new NotExercised(`no attempt was recorded: ${(err as Error).message}`);
      });
      gen = (capability as DeployCapability).generation;
      this.k.unreachable.add(this.env);
      const r = await this.effect(capability);
      receipt = r.receipt.result;
      await this.rt.engine('deploy.receipt', { attempt, receipt: r.receipt, bound: r.bound });
    } finally {
      this.k.unreachable.delete(this.env);
      await this.end(operation, { not_issued: true }).catch(() => undefined);
    }
    const s = await this.status();
    const names = this.names(s);
    return this.judged(
      'not_issued',
      [
        { what: 'the effect against an unreachable cluster is not issued', held: receipt === 'not_issued', read: receipt },
        { what: `nothing of generation ${gen} is in the namespace`, held: names !== null && !names.some((n) => objectsOf(this.env, gen).includes(n)), read: names },
      ],
      [{ what: "the same read finds the running generation's objects", held: names !== null && objectsOf(this.env, running.generation).every((u) => names.includes(u)), read: names }],
    );
  }

  private async refusedCase(): Promise<Entry> {
    const running = this.lastApplied;
    if (!running) throw new NotExercised('no deployment of the run is running');
    const other = `env_${'0'.repeat(26)}`;
    const forged: DeployCapability = {
      kind: 'deploy',
      environment: this.env,
      operation: running.operation,
      attempt: running.attempt,
      generation: running.generation + 100,
      incarnation: this.rt.incarnation,
      lease_generation: 0,
      artifact_digest: this.artifacts!.A.digest,
      sealed_path: this.artifacts!.A.path,
      config_identity: '',
      config_version: '',
      targets: ['app'],
      create_units: objectsOf(other, running.generation + 100),
      prior: [],
      cleanup: [],
    };
    const r = await this.k.deploy(forged, this.signal);
    const t = await this.k.teardown({ kind: 'teardown', environment: this.env, operation: running.operation, attempt: running.attempt, generation: running.generation, incarnation: this.rt.incarnation, lease_generation: 0, stop_units: [`deployment/${objectBase(other, 1)}`] }, this.signal);
    const s = await this.status();
    const names = this.names(s);
    return this.judged(
      'refused',
      [
        { what: "an effect naming another environment's objects is refused by the adapter", held: r.result === 'refused' && t.result === 'refused', read: { deploy: r, teardown: t } },
        { what: 'nothing of the forged generation is in the namespace', held: names !== null && !names.some((n) => n.includes(`-g${running.generation + 100}`)), read: names },
      ],
      [{ what: "the same read finds the running generation's objects", held: names !== null && objectsOf(this.env, running.generation).every((u) => names.includes(u)), read: names }],
    );
  }

  private async outOfBand(): Promise<Entry> {
    // A deployment of its own first (as local_service's case does): an earlier
    // case's attempt (not_issued's) may have made another generation current,
    // and the observation expects only the current generation's workload.
    const fresh = await this.deploy('A');
    if (fresh.outcome !== 'applied') throw new NotExercised(`the deployment to act on was ${fresh.outcome}`);
    const running = { operation: fresh.operation, attempt: fresh.attempt, generation: fresh.generation };
    const facts = () => this.rt.read<{ changes: { change: string; resource: string; seq: number }[] }>('qualify.facts', { environment: this.env });
    await this.ro.observer.observeNow(this.env);
    const unit = objectsOf(this.env, running.generation)[0]!;
    const before = (await facts()).changes;
    const mark = before.reduce((n, c) => Math.max(n, c.seq), 0);
    const quiet = before.filter((c) => c.resource === unit && (c.change === 'restarted' || c.change === 'stopped'));
    // The running pod replaced by hand, with the everyday credential's own
    // verbs (no pod deletion is granted): a restart annotation patched onto
    // the generation's Deployment's pod template, so its ReplicaSet makes a
    // new pod and the old one ends. Ours by its labels, read first.
    const l = this.loc();
    const pods = await this.k.kubectl(l, ['get', 'pods', '-l', `surety.dev/environment=${this.env},surety.dev/generation=${running.generation}`, '-o', 'json']);
    if (!pods.ok) throw new NotExercised(pods.detail);
    const pod = (JSON.parse(pods.stdout) as { items: { metadata: { name: string; uid: string; labels: Record<string, string> } }[] }).items[0];
    if (!pod || pod.metadata.labels[MANAGED_BY] !== 'surety') throw new NotExercised('no pod of the running generation');
    const patch = JSON.stringify({ spec: { template: { metadata: { annotations: { 'surety.dev/qualification-restart': this.run } } } } });
    const restart = await this.k.kubectl(l, ['patch', 'deployments.apps', objectBase(this.env, running.generation), '--type=merge', '--field-manager=surety-qualification', '-p', patch, '-o', 'name']);
    if (!restart.ok) throw new NotExercised(`the pod could not be replaced: ${restart.detail}`);
    // The replacement ready, then an observation with its identity read.
    const until = mono() + 120_000;
    let changes: { change: string; resource: string; seq: number }[] = [];
    while (mono() < until && !this.signal.aborted) {
      await sleep(3000);
      await this.ro.observer.observeNow(this.env);
      changes = (await facts()).changes.filter((c) => c.seq > mark);
      if (changes.some((c) => c.change === 'restarted' || c.change === 'stopped')) break;
    }
    return this.judged(
      'out_of_band',
      [{ what: "the observation records the running pod replaced out of band (restarted or stopped) on the generation's Deployment", held: changes.some((c) => (c.change === 'restarted' || c.change === 'stopped') && c.resource === unit), read: changes }],
      [{ what: 'before the act, the same observation recorded no such change', held: quiet.length === 0, read: quiet }],
      { pod: pod.metadata.name },
    );
  }

  private async teardownCase(): Promise<Entry> {
    if (this.env === '' || !this.foreignMade) throw new NotExercised('no environment or run object was made');
    const operation = await this.intend('teardown');
    let outcome = 'unknown';
    try {
      const { attempt, capability } = await this.attempt(operation);
      const r = await this.effect(capability);
      await this.rt.engine('deploy.receipt', { attempt, receipt: r.receipt, bound: r.bound });
      outcome = (await this.reconcile(operation, attempt)).outcome;
    } finally {
      await this.end(operation, { teardown: true }).catch(() => undefined);
    }
    const s = await this.status();
    const all = await this.k.kubectl(this.loc(), ['get', 'configmaps', this.foreign, '-o', 'jsonpath={.metadata.name}']);
    return this.judged(
      'teardown',
      [
        { what: 'the reconcile read answers applied', held: outcome === 'applied', read: outcome },
        { what: "nothing of the environment's is left", held: !('failure' in s) && s.complete && s.inventory.length === 0, read: this.names(s) },
      ],
      [{ what: "the run's own object, not the engine's, is left and read present", held: all.ok && all.stdout.trim() === this.foreign, read: all.ok ? all.stdout : all.detail }],
    );
  }
}
