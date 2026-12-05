// M653, preview recovery after an engine restart, on a real unit (the M7
// plan §3l, row M653; DECISIONS item 72; Sean 2026-12-03; slice 50,
// sandbox lane). Found on Daily Five (MAIN, 2026-12-03 17:1xZ): after an
// engine restart the service unit ran on (M324 (a)), its supervision
// `unknown`, the observation `degraded` `supervision_unknown`, every relay
// closed and a new one refused; the project read's environment rows named
// no verified candidate; the iteration read said `alpha.current_state
// 'available'` beside the degraded observation; `deploy_readiness.automatic`
// said the engine would request the deployment at the first tick after the
// adapter was qualified though the policy had already requested it under
// the key.
//
// The fixture is M611 (e)'s: a rapid prototype (`alpha_deploy
// on_phase_complete`) built by the scripted roles in real domains, its
// checks run by the real runner, its candidate deployed by the policy on a
// real transient user unit (`--harness-deploy-adapter real`, the adapter
// and runner qualified by their fixtures), the post-deploy check held and
// released; the engine killed as M324 kills it (`killOwnEngine`) and
// started again with the clock offset it had advanced (SEAM.md §274).
//   (a) the rows (GET …/environments, the project read's `environments[]`)
//       carry `verified_candidate` and `verified_at` beside
//       `verified_generation`: null before any verification; the
//       environment read's `last_verified.candidate`/`.at` at the Alpha,
//       after the restart and after generation n+1 is verified;
//   (d) after the restart, before the qualifications are recorded again
//       (MAIN's state: a start records a new host qualification, so the
//       adapter's is no longer current), `automatic.state 'requested'` naming
//       the policy's request under the key;
//   (b) after the restart, the qualifications recorded again: the unit
//       survives (host-read), supervision `unknown`, POST …/relay 409
//       `redaction_unavailable`; then the owner's POST …/deployments
//       {candidate: last_verified.candidate, environment} under the key the
//       policy requested is accepted as a row of its own (`requested_by
//       human`, the policy's key), generation n+1 is verified, the
//       surviving unit replaced (host-read), supervision attached; the
//       policy's rows unchanged at every read before and after (M407 (f),
//       M652 (b));
//   (c) in that state (a fresh installed observation of generation n,
//       `degraded` `supervision_unknown`) the iteration read's
//       `alpha.current_state` is `unknown` naming `redaction_unavailable`
//       (amended for M654 (c), objection 244 R4), not
//       `available`, `current_reason` naming the detail code too, and
//       `alpha.current.healthy` false; once n+1 is verified and observed
//       healthy, `available` with `current.healthy` true.
// The kernel half ((a) and (d) with and without a request, the adapter
// lapsed or never qualified) is M653-preview-recovery-on-the-scripted-target.
//
// SAFETY (BS4 §4.1; E64; SEAM.md §§257, 274; M6 build spec §4.1 rules 23,
// 24). The only process signalled is this test's own engine child, by
// `killOwnEngine` (SIGKILL through the ChildProcess handle the harness
// spawned, after reading from /proc that it is this home's engine). The
// only units are the engine's own, under this test's home's prefix; the
// test acts on no unit (the engine replaces and tears them down). The relay
// is only asked for and refused: nothing is opened. The file ends with the
// operator's guard, which reports any leftover by exact name.

import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { acceptance, defPath, definitionText, governedText, qualifyRunnerByFixture, smoke } from './harness/checks/fixtures.mjs';
import { environmentRead, lapseByFixture, qualifyByFixture, unitPrefix } from './harness/deploy/kernel.mjs';
import {
  FIXTURE_SERVICE,
  RELEASE,
  endCase,
  heldCheck,
  hostDeployable,
  hostEnvironment,
  hostUntil,
  newestOperation,
  operatorGuard,
  procInstance,
  releaseCheck,
  serviceOf,
  ticksUntil,
  unitShow,
  unitsOfHome,
  verificationOf,
} from './harness/deploy/host.mjs';
import { adapterRead } from './harness/deploy/host-runtimes.mjs';
import { observeOnHost } from './harness/deploy/observe.mjs';
import { CLOCK_OFFSET, killOwnEngine } from './harness/deploy/recover.mjs';
import { sharedFixture } from './harness/gates.mjs';
import { tick } from './harness/runs.mjs';
import {
  CHECK_KINDS,
  PROTO,
  answer,
  authoringScript,
  currentIt,
  deploymentRequestsOf,
  firstPlanScript,
  iterationRead,
  kindNext,
  newApp,
  openDecisionsRead,
  prepScript,
  projectRead,
  result,
  usage,
  write,
} from './harness/prototype.mjs';

const show = (v) => JSON.stringify(v)?.slice(0, 3000);
const policyRows = (home, p) => deploymentRequestsOf(home, p).filter((r) => r.requested_by === 'policy');
const gone = (instance) => instance && (procInstance(instance.pid) === null || procInstance(instance.pid).start_time !== instance.start_time);
const PROMISE = /requests? the deployment[^.]*at the (first|next) tick/i;

// The prototype's checks, run by the real runner (M611 (e)'s).
function protoFiles(prog) {
  const target = join(prog.dir, 'target-check.mjs');
  return {
    '.surety/checks/protected-policy.json': governedText({ protected_paths: ['.surety/checks/'], check_commands: { probe: { path: prog.program }, target: { path: target } }, runner_config: { direct: { read_paths: prog.readPaths } } }),
    [defPath('accept-r1')]: acceptance('accept-r1', ['R1.1'], { command: ['probe', 'exit', '0'], timeout: 120 }),
    [defPath('accept-r2')]: acceptance('accept-r2', ['R2.1'], { command: ['probe', 'exit', '0'], timeout: 120 }),
    [defPath('accept-r3')]: acceptance('accept-r3', ['R3.1'], { command: ['probe', 'exit', '0'], timeout: 120 }),
    [defPath('smoke')]: smoke('smoke', { command: ['probe', 'exit', '0'], timeout: 120 }),
    [defPath('behaves')]: definitionText('behaves', { kind: 'post_deploy_behavior', command: ['target', '--hold', RELEASE, '--release-dir', prog.releaseDir], timeout_s: 300, gate_kinds: ['alpha_complete'], requires: ['environment', 'artifact_digest'] }),
  };
}

// Ticks in real time, answering as the owner only the check corrections (M611's).
async function drive(fx, project, done, { timeoutMs = 900_000, what } = {}) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const v = await done();
    if (v !== undefined && v !== null && v !== false) return v;
    if (Date.now() > until) throw new Error(`${what}: not reached within ${timeoutMs} ms (open: ${JSON.stringify((await openDecisionsRead(fx, project)).map((d) => d.kind))}; stderr: ${fx.engine.proc.out.stderr.slice(-2000)})`);
    for (const d of await openDecisionsRead(fx, project)) if (CHECK_KINDS.includes(d.kind)) await answer(fx, project, d);
    await tick(fx.engine, project, { rounds: 1, timeoutMs: 180_000 });
    await sleep(300);
  }
}

// The iteration read once the engine's clock has reached the observation's
// stamp: this host's wall clock steps back by seconds (objection 054), and an
// observation stamped ahead of the engine's now is not fresh (alphaNow's age
// < 0), so a read in that window says not_observed whatever the engine
// serves after it. Polled for at most 20 s; the last read is kept either way.
async function iterationAfter(fx, p, it, obs) {
  const until = Date.now() + 20_000;
  for (;;) {
    const r = await iterationRead(fx, p, it);
    if (Date.parse(r.served_at) >= Date.parse(obs.observed_at) || Date.now() > until) return r;
    await sleep(500);
  }
}

// The reads at one moment: the environment read, GET …/environments' row, the project read and its row.
async function reads(fx, p, name) {
  const env = await environmentRead(fx.engine, p, name);
  const list = await fx.engine.get(`/v1/projects/${p}/environments`);
  assert.equal(list.status, 200, `GET …/environments (→ ${list.status} ${list.text})`);
  const project = await projectRead(fx, p);
  return { env, row: list.body.environments.find((e) => e.name === name), proj: (project.environments ?? []).find((e) => e.name === name), project };
}

// (a): both rows serve verified_candidate and verified_at, equal to the environment read's last_verified (null when none).
function assertVerifiedOnRows(m, what) {
  const lv = m.env.last_verified ?? null;
  for (const [form, row] of [['GET …/environments', m.row], ['the project read', m.proj]]) {
    assert.ok(row, `${what}: ${form} lists the environment`);
    for (const k of ['verified_candidate', 'verified_at', 'verified_generation']) assert.ok(Object.hasOwn(row, k), `${what}: ${form}'s row serves ${k} (served keys: ${JSON.stringify(Object.keys(row))})`);
    assert.equal(row.verified_candidate, lv?.candidate ?? null, `${what}: ${form}: verified_candidate is last_verified.candidate (${show(lv)})`);
    assert.equal(row.verified_at, lv?.at ?? null, `${what}: ${form}: verified_at is last_verified.at`);
    assert.equal(row.verified_generation, lv?.generation ?? null, `${what}: ${form}: verified_generation beside them`);
  }
}

describe('M653 preview recovery after an engine restart, on a real unit', () => {
  const shared = sharedFixture();
  let guard;
  const J = { policy: {} };
  before(async () => {
    guard = operatorGuard();
    const ctx = await hostDeployable(shared.context, guard);
    const { fx, prog } = ctx;
    J.fx = fx;
    const files = protoFiles(prog);
    const builder = (path, content) => ({ steps: [usage(1500, 500, 700), write(path, content), result()] });
    kindNext(fx, 'brief_preparation', [], prepScript());
    kindNext(fx, 'replan', [], firstPlanScript());
    kindNext(fx, 'check_authoring', [], authoringScript({ files }));
    kindNext(fx, 'stage_build', [builder('server.js', FIXTURE_SERVICE)], builder('src/s2.mjs', 'export const s2 = 2;\n'));
    kindNext(fx, 'verification', [], { steps: [usage(300, 0, 100), result()] });
    kindNext(fx, 'phase_verification', [], { steps: [usage(300, 0, 100), result({ signoffs: [{ scope: 'phase' }] })] });
    kindNext(fx, 'fix', [], { steps: [usage(300, 0, 100), result()] });

    const { id: p } = await newApp(fx, { name: 'Recovered on a unit' });
    const pctx = { ...ctx, project: p, envs: {} };
    Object.assign(J, { p, pctx });
    const env = await hostEnvironment(pctx, 'alpha');
    J.env = env;
    J.unverified = await reads(fx, p, env.name);
    const it = (await currentIt(fx, p)).id;
    J.it = it;
    const prep = (await openDecisionsRead(fx, p)).find((d) => d.kind === PROTO.preparation.decision);
    assert.equal((await answer(fx, p, prep)).status, 200, 'the preparation approved');
    await drive(fx, p, async () => ((await iterationRead(fx, p, it)).iteration.status === 'awaiting_brief_approval' ? true : undefined), { what: 'the brief' });
    assert.equal((await answer(fx, p, (await openDecisionsRead(fx, p)).find((d) => d.kind === 'spec_approval'))).status, 200, 'the brief approved');

    // Generation n: the policy's deployment, its check held then released; the Alpha; a healthy observation.
    await drive(fx, p, () => heldCheck(pctx, env), { what: "the policy deployment's post-deploy check to hold" });
    J.op1 = newestOperation(pctx, env);
    J.svc1 = serviceOf(pctx, env, J.op1);
    releaseCheck(pctx, J.svc1, { get: ['/hello'], exit: 0 });
    J.v1 = await verificationOf(pctx, J.op1);
    await drive(fx, p, async () => ((await iterationRead(fx, p, it)).iteration.status === 'alpha_ready' ? true : undefined), { what: 'alpha_ready' });
    J.obs1 = await observeOnHost(pctx, env, ticksUntil);
    J.atAlphaIt = await iterationAfter(fx, p, it, J.obs1);
    J.atAlpha = { ...(await reads(fx, p, env.name)), it: J.atAlphaIt };
    await tick(fx.engine, p, { rounds: 2 });
    J.policy.atAlpha = policyRows(fx.home, p);
    J.allAtAlpha = deploymentRequestsOf(fx.home, p);

    // The engine killed as M324 kills it and started again with its clock
    // offset; the adapter's qualification then lapsed (the fixture's own row,
    // SEAM.md §248): MAIN's state on 2026-12-03, whose restart left the
    // adapter unqualified (on this harness a restart alone keeps the
    // fixture's row current).
    await killOwnEngine(fx);
    await fx.start({ args: [CLOCK_OFFSET, String(fx.clockAdvanced ?? 0)] });
    J.qualificationAtStart = (await adapterRead(fx.engine)).qualification;
    assert.equal(J.qualificationAtStart?.id, ctx.qualification, `the current row is the fixture's own (${show(J.qualificationAtStart)})`);
    if (J.qualificationAtStart?.status === 'current') await lapseByFixture(fx.engine, ctx.qualification);
    J.unqualified = { adapter: await adapterRead(fx.engine), ...(await reads(fx, p, env.name)) };
    await tick(fx.engine, p, { rounds: 2 });
    J.policy.unqualified = policyRows(fx.home, p);

    // The qualifications recorded again (startAgain's two fixtures), and a fresh observation of the survivor.
    await qualifyRunnerByFixture(fx.engine);
    await qualifyByFixture(fx.engine);
    J.unit1 = { show: unitShow(J.svc1.unit, ['LoadState', 'ActiveState']), app: procInstance(J.svc1.app.pid) };
    J.obs2 = await observeOnHost(pctx, env, ticksUntil);
    J.restartedIt = await iterationAfter(fx, p, it, J.obs2);
    J.restarted = { ...(await reads(fx, p, env.name)), it: J.restartedIt };
    J.relay = await fx.engine.post(`/v1/projects/${p}/environments/${env.name}/relay`, {});
    await tick(fx.engine, p, { rounds: 2 });
    J.policy.restarted = policyRows(fx.home, p);
    J.allRestarted = deploymentRequestsOf(fx.home, p);

    // The owner's redeploy of the verified candidate on the same configuration.
    J.candidate = J.restarted.env.last_verified?.candidate;
    J.owner = await fx.engine.post(`/v1/projects/${p}/deployments`, { candidate: J.candidate, environment: env.name });
    J.allAfterOwner = deploymentRequestsOf(fx.home, p);
    J.held2 = await drive(fx, p, () => {
      const op = newestOperation(pctx, env);
      return op && op.id !== J.op1.id ? heldCheck(pctx, env) : undefined;
    }, { what: "the owner's redeploy's post-deploy check to hold", timeoutMs: 600_000 });
    J.op2 = newestOperation(pctx, env);
    J.svc2 = serviceOf(pctx, env, J.op2);
    releaseCheck(pctx, J.svc2, { get: ['/hello'], exit: 0 });
    J.v2 = await verificationOf(pctx, J.op2);
    J.unit1After = await hostUntil(() => {
      const s = unitShow(J.svc1.unit, ['LoadState', 'ActiveState']);
      return s?.ActiveState !== 'active' && gone(J.svc1.app) ? { show: s } : undefined;
    }, { timeoutMs: 60_000, intervalMs: 500, what: 'the surviving unit replaced' }).catch((err) => ({ error: err.message, show: unitShow(J.svc1.unit, ['LoadState', 'ActiveState']) }));
    J.obs3 = await observeOnHost(pctx, env, ticksUntil);
    J.redeployedIt = await iterationAfter(fx, p, it, J.obs3);
    J.redeployed = { ...(await reads(fx, p, env.name)), it: J.redeployedIt, units: unitsOfHome(fx.home).filter((u) => u.unit.startsWith(unitPrefix(fx.home, env.id))).map((u) => u.unit) };
    await tick(fx.engine, p, { rounds: 3 });
    J.policy.end = policyRows(fx.home, p);
    J.allEnd = deploymentRequestsOf(fx.home, p);
  });
  after(async () => {
    try {
      if (J.pctx && J.env && J.fx?.engine?.isRunning()) await endCase(J.pctx, J.env);
    } finally {
      try {
        guard?.assertClean();
      } finally {
        await shared.cleanup();
      }
    }
  });

  test('(a) before any verification: verified_candidate and verified_at served null; at the Alpha, the environment read\'s last_verified candidate and time', () => {
    assert.equal(J.unverified.env.last_verified ?? null, null, 'the fixture is live: nothing verified yet');
    assertVerifiedOnRows(J.unverified, '(a) before');
    assert.equal(J.v1.row.outcome, 'verified', show(J.v1.row));
    assert.equal(J.atAlpha.env.last_verified?.candidate, J.op1.subject?.candidate, 'last_verified is the policy deployment\'s candidate');
    assertVerifiedOnRows(J.atAlpha, '(a) at the Alpha');
  });

  test('(c) the control at the Alpha: healthy observation of generation n, current_state available', () => {
    assert.equal(J.obs1.condition, 'healthy', show(J.obs1));
    const o = J.obs1;
    assert.equal(J.atAlpha.it.alpha.current_state, 'available', show({ alpha: J.atAlpha.it.alpha, served_at: J.atAlpha.it.served_at, obs1: { installed: o.installed, observed_at: o.observed_at, deployment_generation: o.deployment_generation, condition: o.condition }, current_generation: J.atAlpha.env.current_generation, observed: J.atAlpha.env.observed, clock: J.fx.clockAdvanced }));
    assert.equal(J.atAlpha.it.alpha.current?.healthy, true);
  });

  test('(d) after the restart, the adapter\'s qualification not current and a request under the key: automatic requested naming the policy\'s request', (t) => {
    t.diagnostic(`automatic: ${show(J.unqualified.project.build?.deploy_readiness?.automatic)}`);
    assert.notEqual(J.unqualified.adapter.qualification?.status, 'current', `the fixture is live: no qualification current after the start (${show(J.unqualified.adapter.qualification)})`);
    assert.equal(J.policy.atAlpha.length, 1, show(J.policy.atAlpha));
    const a = J.unqualified.project.build?.deploy_readiness?.automatic;
    assert.equal(a?.state, 'requested', `the key check would refuse another policy request (${show(a)})`);
    assert.equal(a.request?.id, J.policy.atAlpha[0].id, show(a.request));
    assert.doesNotMatch(a.reason ?? '', PROMISE, `no claim of a request the key check would refuse (${a.reason})`);
    assertVerifiedOnRows(J.unqualified, '(a) after the restart, unqualified');
  });

  test('(b) after the restart the unit survives, supervision unknown, the observation degraded supervision_unknown; the relay refused redaction_unavailable', () => {
    assert.equal(J.unit1.show?.ActiveState, 'active', `host-read: the unit runs (${show(J.unit1.show)})`);
    assert.equal(J.unit1.app?.start_time, J.svc1.app.start_time, 'host-read: its original application runs');
    assert.equal(J.restarted.env.supervision, 'unknown', show(J.restarted.env.supervision));
    assert.equal(J.obs2.condition, 'degraded', show(J.obs2));
    assert.equal(J.obs2.detail?.code, 'supervision_unknown', show(J.obs2.detail));
    assert.equal(J.obs2.deployment_generation, J.restarted.env.current_generation, 'an observation of the current generation');
    assert.deepEqual([J.relay.status, J.relay.body?.code], [409, 'redaction_unavailable'], `the relay is refused (${J.relay.text})`);
    assertVerifiedOnRows(J.restarted, '(a) after the restart');
  });

  // Amended 2026-12-04 (objection 244, driver ruling R4; row M654 (c), (d)):
  // with supervision lost the verdict rules, so current_state is unknown
  // naming redaction_unavailable, no longer the observation's condition.
  test('(c) in that state current_state is unknown naming redaction_unavailable (M654 (c)), not available; current_reason names the detail code; current.healthy false', (t) => {
    const a = J.restarted.it.alpha;
    t.diagnostic(`alpha: ${show({ current_state: a.current_state, current_reason: a.current_reason, current: a.current })}`);
    assert.notEqual(a.current_state, 'available', `not available beside a degraded observation (${show({ current_state: a.current_state, current_reason: a.current_reason, current: a.current, served_at: J.restarted.it.served_at, observed_at: J.obs2.observed_at })})`);
    assert.equal(J.restarted.env.observed?.condition, 'degraded', `the fixture is live: the environment read's observation is degraded (${show(J.restarted.env.observed)})`);
    assert.equal(a.current_state, 'unknown', 'M654 (c): the verdict not_openable for lost supervision rules: unknown');
    assert.ok(typeof a.current_reason === 'string' && a.current_reason.includes('redaction_unavailable'), `current_reason names redaction_unavailable (${a.current_reason})`);
    assert.ok(typeof a.current_reason === 'string' && a.current_reason.includes(J.obs2.detail.code), `current_reason names ${J.obs2.detail.code} (${a.current_reason})`);
    assert.ok(a.current && typeof a.current === 'object', `alpha.current is served (${show(a.current)})`);
    assert.equal(a.current.healthy, false, show(a.current));
  });

  test('(b) the owner\'s redeploy of the verified candidate under the key the policy requested: accepted as a row of its own', () => {
    assert.match(J.candidate ?? '', /^cand_/, `last_verified names the candidate (${show(J.restarted.env.last_verified)})`);
    assert.equal(J.owner.status, 201, J.owner.text);
    assert.equal(J.owner.body?.authorization?.status, 'issued', J.owner.text);
    const fresh = J.allAfterOwner.filter((r) => !J.allRestarted.some((x) => x.id === r.id));
    assert.equal(fresh.length, 1, `one new row (${show(J.allAfterOwner)})`);
    const [mine] = fresh;
    assert.equal(mine.requested_by, 'human', show(mine));
    assert.equal(mine.candidate, J.candidate);
    assert.equal(mine.request_key, J.policy.atAlpha[0].request_key, 'under the key the policy requested');
  });

  test('(b) generation n+1 verified, the surviving unit replaced, supervision attached', (t) => {
    t.diagnostic(`row: ${show(J.redeployed.row)}`);
    t.diagnostic(`owner's row: ${show(J.allEnd.at(-1))}`);
    const n = J.restarted.env.current_generation;
    assert.ok(Number.isInteger(n), show(J.restarted.env));
    assert.equal(J.v2.row.outcome, 'verified', show(J.v2.row));
    assert.equal(J.redeployed.env.current_generation, n + 1, 'generation n+1 current');
    assert.equal(J.redeployed.env.last_verified?.generation, n + 1, 'and verified');
    assert.equal(J.redeployed.env.last_verified?.candidate, J.candidate);
    assert.equal(J.redeployed.env.supervision, 'attached');
    assert.notEqual(J.svc2.unit, J.svc1.unit, 'a new unit');
    assert.ok(!J.unit1After.error, `host-read: the surviving unit is no longer active and its application gone (${show(J.unit1After)})`);
    assert.deepEqual(J.redeployed.units, [J.svc2.unit], `host-read: only generation n+1's unit of the environment (${show(J.redeployed.units)})`);
    assertVerifiedOnRows(J.redeployed, '(a) after n+1');
  });

  test('(b) the policy makes no request of its own before or after: its rows unchanged at every read', () => {
    for (const [when, rows] of Object.entries(J.policy)) assert.deepEqual(rows, J.policy.atAlpha, `${when}: the policy's rows as at the Alpha`);
    assert.equal(J.allEnd.length, J.allAtAlpha.length + 1, `the owner's row is the only one added (${show(J.allEnd)})`);
  });

  test('(c) once n+1 is verified and observed healthy: available, current.healthy true', () => {
    assert.equal(J.obs3.condition, 'healthy', show(J.obs3));
    assert.equal(J.obs3.deployment_generation, J.redeployed.env.current_generation);
    const a = J.redeployed.it.alpha;
    assert.equal(a.current_state, 'available', show({ current_state: a.current_state, current_reason: a.current_reason, current: a.current, served_at: J.redeployed.it.served_at, obs3: { observed_at: J.obs3.observed_at, installed: J.obs3.installed, deployment_generation: J.obs3.deployment_generation } }));
    assert.equal(a.current?.healthy, true);
  });
});
