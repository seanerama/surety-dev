// M654, one verdict "can this preview be opened now?", after an engine
// restart on a real unit (the M7 plan §3m, row M654 (a) to (e); DECISIONS
// item 73; Sean 2026-12-04; slice 50, sandbox lane). Found on Daily Five
// (MAIN, engine e8090657; the console's item 72 walkthrough): after the
// restart the environment read served the pre-restart observation fresh and
// healthy beside supervision unknown and relay null, the iteration read
// served `alpha.current_state 'available'`, and POST …/relay refused
// `redaction_unavailable`.
//
// The fixture is M653-preview-recovery-after-an-engine-restart's: a rapid
// prototype (`alpha_deploy on_phase_complete`) built by the scripted roles in
// real domains, its checks run by the real runner, its candidate deployed by
// the policy on a real transient user unit (`--harness-deploy-adapter real`:
// this engine runs a service host, so the relay can open), the post-deploy
// check held and released; the engine killed as M324 kills it
// (`killOwnEngine`) and started again with the clock offset it had advanced
// (SEAM.md §274). At each step the environment read, GET …/environments'
// row, the project read's row, the iteration read's `alpha.preview` and the
// iteration list read's `alpha.preview` are read, then (where the step says)
// POST …/relay:
//   (A) at the Alpha, generation n observed healthy, supervision attached,
//       the relay closed: `openable` on every form, `current_state
//       'available'`; POST 201; then `open` with the relay's url on every
//       form; after DELETE …/relay `openable` again;
//   (d) after the restart, before any new observation (no tick asked for;
//       zero `environment.observed` after `engine.started`): `not_openable
//       redaction_unavailable` on every form, `current_state 'unknown'`
//       naming `redaction_unavailable`; POST 409 `redaction_unavailable`;
//   (d) the qualifications recorded again and one observation (`degraded`
//       `supervision_unknown`): the verdict unchanged; `current_state`
//       `unknown` naming `redaction_unavailable` (the verdict rules over the
//       observation's condition: M654 (c), "unknown … when the verdict is
//       not_openable for lost supervision"); POST 409 `redaction_unavailable`;
//   (d) the owner's redeploy (M653 (b)) verified and observed healthy:
//       `openable`/`available`; POST 201, `open` with the url; DELETE,
//       `openable`;
//   (c) that observation stale, then expired, no new observation made (the
//       clock advanced, no tick asked for): the verdict `openable` throughout
//       (an observation never makes or unmakes it); `available` with
//       `alpha.current.freshness 'stale'`, the environment read's; then
//       `not_observed`, the environment read `expired`;
//   (e) every served state and reason is one of the committed contract's
//       `PreviewState`/`PreviewReason`.
// The scripted-target half (environment_busy, no_running_service,
// relay_unavailable, the kernel restart) is
// M654-preview-verdict-on-the-scripted-target.
//
// SAFETY (BS4 §4.1; E64; SEAM.md §§257, 274; M6 build spec §4.1 rules 23,
// 24). The only process signalled is this test's own engine child, by
// `killOwnEngine` (SIGKILL through the ChildProcess handle the harness
// spawned, after reading from /proc that it is this home's engine). The
// only units are the engine's own, under this test's home's prefix; the
// test acts on no unit. The relay is opened only by this test's own
// engine, on 127.0.0.1, and closed by the case that opened it (DELETE
// …/relay) before the next step. The file ends with the operator's guard,
// which reports any leftover by exact name.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { acceptance, defPath, definitionText, governedText, qualifyRunnerByFixture, smoke } from './harness/checks/fixtures.mjs';
import { REPO_ROOT } from './harness/engine.mjs';
import { environmentRead, qualifyByFixture } from './harness/deploy/kernel.mjs';
import { FIXTURE_SERVICE, RELEASE, endCase, heldCheck, hostDeployable, hostEnvironment, newestOperation, operatorGuard, releaseCheck, serviceOf, ticksUntil, verificationOf } from './harness/deploy/host.mjs';
import { historyOf, observeOnHost } from './harness/deploy/observe.mjs';
import { CLOCK_OFFSET, killOwnEngine } from './harness/deploy/recover.mjs';
import { sharedFixture } from './harness/gates.mjs';
import { eventsOfType } from './harness/journal.mjs';
import { advanceClock, tick } from './harness/runs.mjs';
import {
  CHECK_KINDS,
  PROTO,
  answer,
  authoringScript,
  currentIt,
  firstPlanScript,
  iterationRead,
  iterationsRead,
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
const SCHEMA = JSON.parse(readFileSync(join(REPO_ROOT, 'packages', 'engine', 'api', 'schema.json'), 'utf8'));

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

// The iteration read once the engine's clock has passed `at` (objection 054:
// this host's wall clock steps back by seconds). Polled for at most 20 s.
async function iterationAfter(fx, p, it, at) {
  const until = Date.now() + 20_000;
  for (;;) {
    const r = await iterationRead(fx, p, it);
    if (at === null || Date.parse(r.served_at) >= Date.parse(at) || Date.now() > until) return r;
    await sleep(500);
  }
}

// Every form at one moment; then POST …/relay when `post`.
async function moment(fx, p, it, name, { post = false } = {}) {
  const env = await environmentRead(fx.engine, p, name);
  const list = await fx.engine.get(`/v1/projects/${p}/environments`);
  assert.equal(list.status, 200, `GET …/environments (→ ${list.status} ${list.text})`);
  const project = await projectRead(fx, p);
  const m = {
    env,
    row: list.body.environments.find((e) => e.name === name),
    proj: (project.environments ?? []).find((e) => e.name === name),
    it: await iterationAfter(fx, p, it, env.observed?.observed_at ?? null),
  };
  m.item = (await iterationsRead(fx, p)).iterations.find((i) => i.id === it);
  m.relay = post ? await fx.engine.post(`/v1/projects/${p}/environments/${name}/relay`, {}) : null;
  return m;
}
const closeRelay = (fx, p, name) => fx.engine.request('DELETE', `/v1/projects/${p}/environments/${name}/relay`);

const forms = (m) => [
  ['the environment read', m.env?.preview],
  ['GET …/environments\' row', m.row?.preview],
  ['the project read\'s row', m.proj?.preview],
  ['the iteration read\'s alpha', m.it?.alpha?.preview],
  ['the iteration list read\'s alpha', m.item?.alpha?.preview],
];

// (a): every form serves the same preview of `state` (and `reason` when not_openable).
function assertVerdict(m, state, reason, what) {
  const [, first] = forms(m)[0];
  for (const [form, v] of forms(m)) {
    assert.ok(v && typeof v === 'object', `${what}: ${form} serves preview (${show(v)})`);
    assert.equal(v.state, state, `${what}: ${form}: ${state} (${show(v)})`);
    if (state === 'not_openable') {
      assert.equal(v.reason, reason, `${what}: ${form}: reason ${reason} (${show(v)})`);
      assert.ok(typeof v.reason_text === 'string' && v.reason_text.length > 0, `${what}: ${form}: reason_text (${show(v)})`);
    } else assert.equal(v.reason ?? null, null, `${what}: ${form}: no reason while ${state} (${show(v)})`);
    if (state === 'open') {
      assert.equal(typeof v.url, 'string', `${what}: ${form}: the url (${show(v)})`);
      assert.equal(v.url, m.env.relay?.url, `${what}: ${form}: the open relay's url (${show(m.env.relay)})`);
    } else assert.equal(v.url ?? null, null, `${what}: ${form}: no url while ${state}`);
    assert.deepEqual(v, first, `${what}: ${form} serves the environment read's preview, the same object`);
  }
}

// (c): alpha.current.freshness is the environment read's freshness (when a current is served).
function assertSameFreshness(m, what) {
  const a = m.it.alpha;
  if (a.current !== null && a.current !== undefined) assert.equal(a.current.freshness, m.env.observed?.freshness, `${what} (c): alpha.current.freshness is the environment read's (${show({ current: a.current, observed: m.env.observed })})`);
}

const alphaOf = (m) => ({ current_state: m.it.alpha.current_state, current_reason: m.it.alpha.current_reason, current: m.it.alpha.current, served_at: m.it.served_at });
const diag = (t, m, label) => t.diagnostic(`${label}: ${show({ preview: m.env?.preview, relay: m.relay ? [m.relay.status, m.relay.body?.code] : null, ...alphaOf(m), observed: m.env?.observed && { condition: m.env.observed.condition, freshness: m.env.observed.freshness, detail: m.env.observed.detail }, supervision: m.env?.supervision })}`);

describe('M654 one verdict after an engine restart, on a real unit', () => {
  const shared = sharedFixture();
  let guard;
  const J = { moments: [] };
  const keep = (m) => {
    J.moments.push(m);
    return m;
  };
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

    const { id: p } = await newApp(fx, { name: 'One verdict on a unit' });
    const pctx = { ...ctx, project: p, envs: {} };
    Object.assign(J, { p, pctx });
    const env = await hostEnvironment(pctx, 'alpha');
    J.env = env;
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

    // (A) openable, opened, closed.
    J.A = keep(await moment(fx, p, it, env.name, { post: true }));
    J.Aopen = keep(await moment(fx, p, it, env.name));
    J.Aclose = await closeRelay(fx, p, env.name);
    J.Aclosed = keep(await moment(fx, p, it, env.name));

    // (d) the engine killed and started again with its clock offset; no tick asked for.
    await killOwnEngine(fx);
    await fx.start({ args: [CLOCK_OFFSET, String(fx.clockAdvanced ?? 0)] });
    J.started = eventsOfType(fx.home, 'engine.started').at(-1);
    J.R = keep(await moment(fx, p, it, env.name, { post: true }));
    J.observedSince = eventsOfType(fx.home, 'environment.observed', J.started?.seq ?? 0).filter((e) => e.subject?.environment === env.id);

    // The qualifications recorded again, and one observation of the survivor.
    await qualifyRunnerByFixture(fx.engine);
    await qualifyByFixture(fx.engine);
    J.obs2 = await observeOnHost(pctx, env, ticksUntil);
    J.R2 = keep(await moment(fx, p, it, env.name, { post: true }));

    // The owner's redeploy of the verified candidate (M653 (b)).
    J.candidate = J.R2.env.last_verified?.candidate;
    J.owner = await fx.engine.post(`/v1/projects/${p}/deployments`, { candidate: J.candidate, environment: env.name });
    await drive(fx, p, () => {
      const op = newestOperation(pctx, env);
      return op && op.id !== J.op1.id ? heldCheck(pctx, env) : undefined;
    }, { what: "the owner's redeploy's post-deploy check to hold", timeoutMs: 600_000 });
    J.op2 = newestOperation(pctx, env);
    J.svc2 = serviceOf(pctx, env, J.op2);
    releaseCheck(pctx, J.svc2, { get: ['/hello'], exit: 0 });
    J.v2 = await verificationOf(pctx, J.op2);
    J.obs3 = await observeOnHost(pctx, env, ticksUntil);
    J.N = keep(await moment(fx, p, it, env.name, { post: true }));
    J.Nopen = keep(await moment(fx, p, it, env.name));
    J.Nclose = await closeRelay(fx, p, env.name);
    J.Nclosed = keep(await moment(fx, p, it, env.name));

    // (c) stale, then expired: the clock advanced, no tick asked for, no observation.
    const bound = 90;
    J.hist3 = historyOf(fx.home, env.id).length;
    await advanceClock(fx.engine, bound / 2 + 5);
    fx.clockAdvanced = (fx.clockAdvanced ?? 0) + bound / 2 + 5;
    J.S = keep(await moment(fx, p, it, env.name));
    await advanceClock(fx.engine, bound / 2);
    fx.clockAdvanced += bound / 2;
    J.X = keep(await moment(fx, p, it, env.name));
    J.histX = historyOf(fx.home, env.id).length;
  });
  after(async () => {
    try {
      if (J.pctx && J.env && J.fx?.engine?.isRunning()) {
        await closeRelay(J.fx, J.p, J.env.name).catch(() => {});
        await endCase(J.pctx, J.env);
      }
    } finally {
      try {
        guard?.assertClean();
      } finally {
        await shared.cleanup();
      }
    }
  });

  test('(A) at the Alpha, observed healthy, supervision attached, the relay closed: openable on every form, available; POST 201; open with the url; after DELETE openable', (t) => {
    diag(t, J.A, '(A)');
    assert.equal(J.v1.row.outcome, 'verified', show(J.v1.row));
    assert.equal(J.obs1.condition, 'healthy', show(J.obs1));
    assert.deepEqual([J.A.env.supervision, J.A.env.relay], ['attached', null], 'the fixture is live: supervised, no relay');
    assertVerdict(J.A, 'openable', null, '(A)');
    assert.equal(J.A.it.alpha.current_state, 'available', `(c) openable and observed healthy: available (${show(alphaOf(J.A))})`);
    assertSameFreshness(J.A, '(A)');
    assert.equal(J.A.relay.status, 201, `(b) POST …/relay opens when the reads said openable (${J.A.relay.text})`);
    assertVerdict(J.Aopen, 'open', null, '(A) after the open');
    assert.equal(J.Aopen.env.preview.url, J.A.relay.body?.relay?.url, 'the url POST …/relay answered');
    assert.equal(J.Aopen.it.alpha.current_state, 'available', '(c) open and observed healthy: available');
    assert.ok(J.Aclose.status >= 200 && J.Aclose.status < 300, `DELETE …/relay (${J.Aclose.text})`);
    assertVerdict(J.Aclosed, 'openable', null, '(A) after DELETE');
  });

  test('(d) after the restart, before any new observation: not_openable redaction_unavailable on every form; current_state unknown naming redaction_unavailable; POST 409 redaction_unavailable', (t) => {
    const { R } = J;
    diag(t, R, '(d) restart');
    assert.ok(J.started, 'engine.started of the new incarnation');
    assert.deepEqual(J.observedSince, [], `no environment.observed after engine.started (${show(J.observedSince.map((e) => e.payload))})`);
    assert.deepEqual([R.env.supervision, R.env.relay], ['unknown', null], `the fixture is live: supervision unknown, no relay (${show({ supervision: R.env.supervision, conditions: R.env.conditions })})`);
    assert.equal(R.env.observed?.id, J.obs1.id, `the last observation is generation n's from before the restart (${show(R.env.observed)})`);
    assert.equal(R.env.observed?.condition, 'healthy', `beside it, healthy (${show(R.env.observed)})`);
    t.diagnostic(`(d) its freshness at the read: ${R.env.observed?.freshness}`);
    assertVerdict(R, 'not_openable', 'redaction_unavailable', '(d)');
    assert.equal(R.it.alpha.current_state, 'unknown', `(c) an earlier healthy observation cannot establish availability (${show(alphaOf(R))})`);
    assert.ok(typeof R.it.alpha.current_reason === 'string' && R.it.alpha.current_reason.includes('redaction_unavailable'), `current_reason names redaction_unavailable (${R.it.alpha.current_reason})`);
    assertSameFreshness(R, '(d)');
    assert.deepEqual([R.relay.status, R.relay.body?.code], [409, 'redaction_unavailable'], `(b) POST …/relay refuses with the code the reads served (${R.relay.text})`);
  });

  test('(d) the qualifications recorded again, one observation degraded supervision_unknown: the verdict unchanged; current_state unknown naming redaction_unavailable; POST 409 redaction_unavailable', (t) => {
    const { R2 } = J;
    diag(t, R2, '(d) observed');
    assert.deepEqual([J.obs2.condition, J.obs2.detail?.code], ['degraded', 'supervision_unknown'], `the fixture is live (${show(J.obs2)})`);
    assert.equal(R2.env.observed?.id, J.obs2.id, 'the environment read serves that observation');
    assertVerdict(R2, 'not_openable', 'redaction_unavailable', '(d) observed');
    assert.equal(R2.it.alpha.current_state, 'unknown', `(c) the verdict rules: unknown (${show(alphaOf(R2))})`);
    assert.ok(typeof R2.it.alpha.current_reason === 'string' && R2.it.alpha.current_reason.includes('redaction_unavailable'), `current_reason names redaction_unavailable (${R2.it.alpha.current_reason})`);
    assertSameFreshness(R2, '(d) observed');
    assert.deepEqual([R2.relay.status, R2.relay.body?.code], [409, 'redaction_unavailable'], `(b) POST …/relay (${R2.relay.text})`);
  });

  test('(d) the owner\'s redeploy verified and observed healthy: openable, available; POST 201; open with the url; after DELETE openable', (t) => {
    const { N } = J;
    diag(t, N, '(d) redeployed');
    assert.equal(J.owner.status, 201, J.owner.text);
    assert.equal(J.v2.row.outcome, 'verified', show(J.v2.row));
    assert.equal(J.obs3.condition, 'healthy', show(J.obs3));
    assert.deepEqual([N.env.supervision, N.env.relay, N.env.current_generation], ['attached', null, J.R2.env.current_generation + 1], 'the fixture is live: generation n+1, supervised, no relay');
    assertVerdict(N, 'openable', null, '(d) redeployed');
    assert.equal(N.it.alpha.current_state, 'available', `(c) (${show(alphaOf(N))})`);
    assertSameFreshness(N, '(d) redeployed');
    assert.equal(N.relay.status, 201, `(b) POST …/relay opens (${N.relay.text})`);
    assertVerdict(J.Nopen, 'open', null, '(d) after the open');
    assert.equal(J.Nopen.env.preview.url, N.relay.body?.relay?.url, 'the url POST …/relay answered');
    assert.equal(J.Nopen.it.alpha.current_state, 'available');
    assert.ok(J.Nclose.status >= 200 && J.Nclose.status < 300, `DELETE …/relay (${J.Nclose.text})`);
    assertVerdict(J.Nclosed, 'openable', null, '(d) after DELETE');
    assert.equal(J.Nclosed.it.alpha.current_state, 'available');
  });

  test('(c) the observation stale, no new observation: openable; available with alpha.current.freshness stale, the environment read\'s', (t) => {
    const { S } = J;
    diag(t, S, '(c) stale');
    assert.equal(J.histX, J.hist3, 'no observation was made while the clock was advanced');
    assert.equal(S.env.observed?.freshness, 'stale', `the fixture is live (${show(S.env.observed)})`);
    assertVerdict(S, 'openable', null, '(c) stale');
    assert.equal(S.it.alpha.current_state, 'available', `(c) openable, healthy and stale: available (${show(alphaOf(S))})`);
    assert.equal(S.it.alpha.current?.freshness, 'stale', `(c) alpha.current.freshness stale, the environment read's (${show(S.it.alpha.current)})`);
  });

  test('(c) expired, no new observation: still openable (an observation never decides the verdict); not_observed, the environment read expired', (t) => {
    const { X } = J;
    diag(t, X, '(c) expired');
    assert.equal(X.env.observed?.freshness, 'expired', `the fixture is live (${show(X.env.observed)})`);
    assertVerdict(X, 'openable', null, '(c) expired');
    assert.equal(X.it.alpha.current_state, 'not_observed', `(c) (${show(alphaOf(X))})`);
    assertSameFreshness(X, '(c) expired');
  });

  test('(e) every served state and reason is one of the committed contract\'s PreviewState and PreviewReason', () => {
    const states = SCHEMA.enums?.PreviewState;
    const reasons = SCHEMA.enums?.PreviewReason;
    assert.ok(Array.isArray(states) && Array.isArray(reasons), `api/schema.json declares PreviewState and PreviewReason (${show([states, reasons])})`);
    let n = 0;
    for (const m of J.moments) {
      for (const [form, v] of forms(m)) {
        if (!v || typeof v !== 'object') continue;
        n += 1;
        assert.ok(states.includes(v.state), `${form}: state ${v.state} is a PreviewState`);
        if ((v.reason ?? null) !== null) assert.ok(reasons.includes(v.reason), `${form}: reason ${v.reason} is a PreviewReason`);
      }
    }
    assert.ok(n > 0, 'verdicts were served');
  });
});
