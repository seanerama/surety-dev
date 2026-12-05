// M654, one verdict "can this preview be opened now?", on the scripted
// target (the M7 plan §3m, row M654; DECISIONS item 73; Sean 2026-12-04;
// slice 50, kernel lane). Found on Daily Five (MAIN, engine e8090657; the
// console's item 72 walkthrough, findings 1, 2 and 4): after an engine
// restart the environment read served the pre-restart observation fresh and
// healthy beside supervision unknown and relay null, the iteration read
// served `alpha.current_state 'available'`, and POST …/relay refused
// `redaction_unavailable`; later the environment read said `stale` while the
// iteration read still said `available`.
//
// The fixture is M611 (e)'s rapid prototype on the kernel lane: the scripted
// roles and the scripted deployment adapter (supervision `attached` through
// the launch stand-in, SEAM.md §247). This engine runs no service host, so
// POST …/relay can never open here (`relay_unavailable`, commands.ts): the
// row's `openable` and `open`, POST …/relay 201, and the stale case beside
// an openable verdict are on a real unit, in
// M654-preview-verdict-after-an-engine-restart (objection 244). At every
// step below, the environment read, GET …/environments' row, the project
// read's `environments[]` row, the iteration read's `alpha.preview` and the
// iteration list read's `alpha.preview` are read, then POST …/relay:
//   (a) the same `preview {state, reason, reason_text, url}` on every form;
//   (b) POST …/relay refuses 409 with exactly the code the reads served;
//   (c) `alpha.current_state` beside it, and `alpha.current.freshness` the
//       environment read's own;
//   (e) every served state and reason is one of the contract's
//       `PreviewState`/`PreviewReason` (`surety contract export`), declared
//       in the committed api/schema.json, `contract check` clean.
// The steps: (0) configured, nothing deployed: `no_running_service`;
// (1) at the Alpha, a fresh healthy observation, supervision attached:
// `relay_unavailable` (this engine's only refusal left); (2) the observation
// stale and (3) expired, no new observation made: the verdict unchanged,
// both reads' freshness one value, `not_observed` once expired; (4) observed
// again, fresh and healthy; (5) the engine restarted (the incarnation that
// supervised the service gone: the engine's own path to lost supervision,
// no store write), before any new observation: `redaction_unavailable` beside
// the fresh healthy observation, `current_state 'unknown'` naming
// `redaction_unavailable`; (6) a teardown asked for: `environment_busy`;
// (7) the teardown finalized: `no_running_service`.
//
// Rulings on objection 244 (the driver, 2026-12-04; row M654 (c) amended):
// under `relay_unavailable` and `environment_busy` the service's state is
// known, so `current_state` follows the observation as M653 (c) says
// (`available` beside a fresh or stale healthy one, R2); after a finalized
// teardown `torn_down` (M611 (e), R3).
//
// SAFETY: kernel lane; the scripted roles and deployment adapter in the
// test's own home; no unit, no systemctl, no relay listener (none can open
// here). The only process signalled is this test's own engine child, by
// `killOwnEngine` (SIGKILL through the ChildProcess handle the harness
// spawned, after reading from /proc that it is this home's engine).

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { CLI, REPO_ROOT, engineEnv, makeTempDir, removeDir } from './harness/engine.mjs';
import { environmentRead, teardown } from './harness/deploy/kernel.mjs';
import { historyOf, observe } from './harness/deploy/observe.mjs';
import { CLOCK_OFFSET, killOwnEngine } from './harness/deploy/recover.mjs';
import { sharedFixture } from './harness/gates.mjs';
import { eventsOfType } from './harness/journal.mjs';
import { advanceClock } from './harness/runs.mjs';
import { CHECK_KINDS, alphaReady, answerOpen, iterationRead, iterationsRead, projectRead, protoEngine, pump, scriptTeardown, statusIs, toBrief } from './harness/prototype.mjs';

const show = (v) => JSON.stringify(v)?.slice(0, 3000);
const STATES = Object.freeze(['open', 'openable', 'not_openable']);
const REASONS = Object.freeze(['environment_busy', 'no_running_service', 'redaction_unavailable', 'relay_unavailable']);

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

// Every form at one moment, then POST …/relay: the environment read, GET
// …/environments' row, the project read's row, the iteration read and the
// iteration list read's item. `iteration` false before the Alpha.
async function moment(fx, p, it, { iteration = true } = {}) {
  const env = await environmentRead(fx.engine, p, 'alpha');
  const list = await fx.engine.get(`/v1/projects/${p}/environments`);
  assert.equal(list.status, 200, `GET …/environments (→ ${list.status} ${list.text})`);
  const project = await projectRead(fx, p);
  const m = {
    env,
    row: list.body.environments.find((e) => e.name === 'alpha'),
    proj: (project.environments ?? []).find((e) => e.name === 'alpha'),
  };
  if (iteration) {
    m.it = await iterationAfter(fx, p, it, env.observed?.observed_at ?? null);
    m.item = (await iterationsRead(fx, p)).iterations.find((i) => i.id === it);
  }
  m.relay = await fx.engine.post(`/v1/projects/${p}/environments/alpha/relay`, {});
  return m;
}

// The forms of one moment that serve the verdict.
function forms(m) {
  const out = [
    ['the environment read', m.env?.preview],
    ['GET …/environments\' row', m.row?.preview],
    ['the project read\'s row', m.proj?.preview],
  ];
  if (m.it) out.push(['the iteration read\'s alpha', m.it.alpha?.preview], ['the iteration list read\'s alpha', m.item?.alpha?.preview]);
  return out;
}

// (a), (b): every form serves {state 'not_openable', reason, reason_text, url null}, one object; POST …/relay 409 with that code.
function assertRefused(m, reason, what) {
  const [, first] = forms(m)[0];
  for (const [form, v] of forms(m)) {
    assert.ok(v && typeof v === 'object', `${what}: ${form} serves preview (${show(v)})`);
    assert.deepEqual([v.state, v.reason], ['not_openable', reason], `${what}: ${form}: not_openable ${reason} (${show(v)})`);
    assert.ok(typeof v.reason_text === 'string' && v.reason_text.length > 0, `${what}: ${form}: reason_text, the engine's sentence (${show(v)})`);
    assert.equal(v.url ?? null, null, `${what}: ${form}: no url`);
    assert.deepEqual(v, first, `${what}: ${form} serves the environment read's preview, the same object`);
  }
  assert.deepEqual([m.relay.status, m.relay.body?.code], [409, reason], `${what} (b): POST …/relay refuses with the code the reads served (${m.relay.text})`);
}

// (c): alpha.current.freshness is the environment read's freshness (when a current is served).
function assertSameFreshness(m, what) {
  const a = m.it.alpha;
  if (a.current !== null && a.current !== undefined) assert.equal(a.current.freshness, m.env.observed?.freshness, `${what} (c): alpha.current.freshness is the environment read's (${show({ current: a.current, observed: m.env.observed })})`);
}

// What a moment served, for the report.
const diag = (t, m, label) => t.diagnostic(`${label}: ${show({ preview: m.env?.preview, relay: [m.relay.status, m.relay.body?.code], current_state: m.it?.alpha?.current_state, current_reason: m.it?.alpha?.current_reason, current: m.it?.alpha?.current, observed: m.env?.observed && { condition: m.env.observed.condition, freshness: m.env.observed.freshness }, supervision: m.env?.supervision })}`);

const served = [];
const keep = (m) => {
  for (const [form, v] of forms(m)) if (v && typeof v === 'object') served.push({ form, state: v.state, reason: v.reason ?? null });
  return m;
};

describe('M654 one verdict on the scripted target: every form alike, the relay route agreeing, the Alpha\'s state from it', () => {
  const shared = sharedFixture();
  const J = {};
  before(async () => {
    const fx = await protoEngine(shared.context);
    J.fx = fx;
    const { id: p, it } = await toBrief(fx, { name: 'M654 verdict' });
    Object.assign(J, { p, it: it.id });
    await answerOpen(fx, p, 'spec_approval');
    J.env = await alphaReady(fx, p, { port: 18654 });
    // (0) configured, nothing deployed yet.
    J.m0 = keep(await moment(fx, p, it.id, { iteration: false }));
    await pump(fx, p, statusIs(fx, p, it.id, 'alpha_ready'), { answer: CHECK_KINDS, max: 100, what: 'alpha_ready' });
    const ctx = { fx, project: p };
    fx.clockAdvanced = 0;
    // (1) at the Alpha, observed healthy, supervision attached.
    J.obs1 = await observe(ctx, J.env);
    J.m1 = keep(await moment(fx, p, it.id));
    // (2) stale, (3) expired: the clock advanced, no tick asked for, no new observation.
    const bound = 90;
    J.hist1 = historyOf(fx.home, J.env.id).length;
    await advanceClock(fx.engine, bound / 2 + 5);
    fx.clockAdvanced += bound / 2 + 5;
    J.m2 = keep(await moment(fx, p, it.id));
    await advanceClock(fx.engine, bound / 2);
    fx.clockAdvanced += bound / 2;
    J.m3 = keep(await moment(fx, p, it.id));
    J.hist3 = historyOf(fx.home, J.env.id).length;
    // (4) observed again.
    J.obs4 = await observe(ctx, J.env);
    J.m4 = keep(await moment(fx, p, it.id));
    // (5) the engine restarted with its clock offset; no tick asked for.
    await killOwnEngine(fx);
    await fx.start({ args: [CLOCK_OFFSET, String(fx.clockAdvanced)] });
    J.started = eventsOfType(fx.home, 'engine.started').at(-1);
    J.m5 = keep(await moment(fx, p, it.id));
    J.observedSince = eventsOfType(fx.home, 'environment.observed', J.started?.seq ?? 0).filter((e) => e.subject?.environment === J.env.id);
    // (6) a teardown asked for, no tick asked for since.
    await scriptTeardown(fx, J.env);
    J.asked = await teardown(fx.engine, p, 'alpha');
    J.m6 = keep(await moment(fx, p, it.id));
    // (7) the teardown finalized.
    await pump(fx, p, async () => ((await environmentRead(fx.engine, p, 'alpha')).operation_in_flight === null && (await environmentRead(fx.engine, p, 'alpha')).running === null ? true : undefined), { max: 30, what: 'the teardown to finalize' });
    J.m7 = keep(await moment(fx, p, it.id));
  });
  after(() => shared.cleanup());

  test('(0) configured, nothing deployed: not_openable no_running_service on the environment read and both rows; POST …/relay 409 no_running_service', (t) => {
    diag(t, J.m0, '(0)');
    assert.equal(J.m0.env.running ?? null, null, `the fixture is live: nothing runs (${show(J.m0.env.running)})`);
    assertRefused(J.m0, 'no_running_service', '(0)');
  });

  test('(1) at the Alpha, fresh healthy, supervision attached, no service host: not_openable relay_unavailable on every form; POST 409 relay_unavailable; available, the freshness one value', (t) => {
    diag(t, J.m1, '(1)');
    const { m1 } = J;
    assert.equal(J.obs1.condition, 'healthy', show(J.obs1));
    assert.deepEqual([m1.env.supervision, m1.env.observed?.condition, m1.env.observed?.freshness, m1.env.relay], ['attached', 'healthy', 'fresh', null], `the fixture is live (${show({ supervision: m1.env.supervision, observed: m1.env.observed, relay: m1.env.relay })})`);
    assertRefused(m1, 'relay_unavailable', '(1)');
    assertSameFreshness(m1, '(1)');
    assert.equal(m1.it.alpha.current_state, 'available', `(c) R2: under relay_unavailable the observation rules, healthy and fresh: available (${show({ current_state: m1.it.alpha.current_state, current_reason: m1.it.alpha.current_reason, current: m1.it.alpha.current })})`);
  });

  test('(2) stale, no new observation: the verdict unchanged; available, the iteration read\'s alpha.current.freshness stale, the environment read\'s', (t) => {
    diag(t, J.m2, '(2)');
    const { m2 } = J;
    assert.equal(J.hist3, J.hist1, 'no observation was made while the clock was advanced');
    assert.equal(m2.env.observed?.freshness, 'stale', `the fixture is live: the environment read says stale (${show(m2.env.observed)})`);
    assertRefused(m2, 'relay_unavailable', '(2)');
    assert.ok(m2.it.alpha.current && typeof m2.it.alpha.current === 'object', `alpha.current is served beside a stale observation (${show(m2.it.alpha)})`);
    assert.equal(m2.it.alpha.current.freshness, 'stale', `(c) alpha.current.freshness 'stale', equal to the environment read's (${show(m2.it.alpha.current)})`);
    assert.equal(m2.it.alpha.current_state, 'available', `(c) R2: healthy and stale under relay_unavailable: available (${m2.it.alpha.current_state})`);
  });

  test('(3) expired, no new observation: the verdict unchanged; the environment read expired, the iteration read not_observed', (t) => {
    diag(t, J.m3, '(3)');
    const { m3 } = J;
    assert.equal(m3.env.observed?.freshness, 'expired', `the fixture is live (${show(m3.env.observed)})`);
    assertRefused(m3, 'relay_unavailable', '(3)');
    assert.equal(m3.row.observed?.freshness, 'expired', 'GET …/environments\' row: expired');
    assert.equal(m3.it.alpha.current_state, 'not_observed', `(c) not_observed beside an expired observation (${show({ current_state: m3.it.alpha.current_state, current: m3.it.alpha.current, current_reason: m3.it.alpha.current_reason })})`);
    assertSameFreshness(m3, '(3)');
  });

  test('(4) observed again: fresh healthy; the verdict unchanged', (t) => {
    diag(t, J.m4, '(4)');
    assert.equal(J.obs4.condition, 'healthy', show(J.obs4));
    assert.equal(J.m4.env.observed?.freshness, 'fresh');
    assertRefused(J.m4, 'relay_unavailable', '(4)');
    assertSameFreshness(J.m4, '(4)');
  });

  test('(5) after an engine restart, before any new observation, beside the fresh healthy one: not_openable redaction_unavailable on every form; POST 409 redaction_unavailable; current_state unknown naming redaction_unavailable', (t) => {
    diag(t, J.m5, '(5)');
    const { m5 } = J;
    t.diagnostic(`(5) alpha: ${show({ current_state: m5.it.alpha.current_state, current_reason: m5.it.alpha.current_reason, current: m5.it.alpha.current })}`);
    assert.ok(J.started, 'engine.started of the new incarnation');
    assert.deepEqual(J.observedSince, [], `no environment.observed after engine.started (${show(J.observedSince)})`);
    assert.deepEqual([m5.env.supervision, m5.env.relay], ['unknown', null], `the fixture is live: supervision unknown, no relay (${show({ supervision: m5.env.supervision, conditions: m5.env.conditions })})`);
    assert.deepEqual([m5.env.observed?.id, m5.env.observed?.condition, m5.env.observed?.freshness], [J.obs4.id, 'healthy', 'fresh'], `the last observation, from before the restart, still fresh and healthy (${show(m5.env.observed)})`);
    assertRefused(m5, 'redaction_unavailable', '(5)');
    const a = m5.it.alpha;
    assert.equal(a.current_state, 'unknown', '(c) an earlier healthy observation cannot establish availability: unknown');
    assert.ok(typeof a.current_reason === 'string' && a.current_reason.includes('redaction_unavailable'), `(c) current_reason names redaction_unavailable (${a.current_reason})`);
    assertSameFreshness(m5, '(5)');
    assert.equal(m5.item?.next_step, m5.it.outcome?.next_step, `the iteration list read's next_step uses the same state: the iteration read's (${m5.item?.next_step}, ${m5.it.outcome?.next_step})`);
  });

  test('(6) a teardown asked for: not_openable environment_busy on every form; POST 409 environment_busy; current_state as M653 (c), available beside the fresh healthy observation (R2)', (t) => {
    diag(t, J.m6, '(6)');
    const { m6 } = J;
    assert.ok(J.asked.status >= 200 && J.asked.status < 300, `the owner's teardown is asked for (→ ${J.asked.status} ${J.asked.text})`);
    assert.ok(m6.env.teardown_requested_at !== null || m6.env.operation_in_flight?.kind === 'teardown', `the fixture is live: the teardown asked for or under way (${show({ teardown_requested_at: m6.env.teardown_requested_at, op: m6.env.operation_in_flight })})`);
    assertRefused(m6, 'environment_busy', '(6)');
    assert.deepEqual([m6.env.observed?.condition, m6.env.observed?.freshness], ['healthy', 'fresh'], `the observation beside it is fresh and healthy (${show(m6.env.observed)})`);
    assert.equal(m6.it.alpha.current_state, 'available', `(c) R2: under environment_busy the observation rules as M653 (c): available (${show({ current_state: m6.it.alpha.current_state, current_reason: m6.it.alpha.current_reason })})`);
  });

  test('(7) the teardown finalized: not_openable no_running_service on every form; POST 409 no_running_service; torn_down (M611 (e), R3)', (t) => {
    diag(t, J.m7, '(7)');
    const { m7 } = J;
    assert.equal(m7.env.running ?? null, null, `the fixture is live: nothing runs (${show(m7.env.running)})`);
    assertRefused(m7, 'no_running_service', '(7)');
    assert.equal(m7.it.alpha.current_state, 'torn_down', `(c) R3: after a finalized teardown torn_down (${m7.it.alpha.current_reason})`);
  });

  test('(e) PreviewState and PreviewReason are code enums of the contract, committed, contract check clean; every served state and reason is one of them', (t) => {
    const home = makeTempDir('m654c');
    t.after(() => removeDir(home));
    const run = (args) => spawnSync(process.execPath, [CLI, 'contract', ...args], { env: engineEnv(home), cwd: home, encoding: 'utf8', timeout: 120_000, maxBuffer: 64 * 1024 * 1024 });
    const exp = run(['export']);
    assert.equal(exp.status, 0, `surety contract export exits 0 (${exp.stderr?.slice(-600)})`);
    const doc = JSON.parse(exp.stdout);
    const check = run(['check']);
    assert.equal(check.status, 0, `surety contract check exits 0 (${check.stdout?.slice(-600)})`);
    const states = doc.enums?.PreviewState;
    const reasons = doc.enums?.PreviewReason;
    assert.ok(Array.isArray(states), `PreviewState declared (${show(states)})`);
    assert.ok(Array.isArray(reasons), `PreviewReason declared (${show(reasons)})`);
    assert.deepEqual([...states].sort(), [...STATES].sort(), 'PreviewState is open, openable, not_openable');
    for (const r of REASONS) assert.ok(reasons.includes(r), `PreviewReason has ${r} (${show(reasons)})`);
    const committed = JSON.parse(readFileSync(join(REPO_ROOT, 'packages', 'engine', 'api', 'schema.json'), 'utf8'));
    assert.deepEqual([committed.enums?.PreviewState, committed.enums?.PreviewReason], [states, reasons], 'the committed api/schema.json declares them as exported');
    assert.ok(served.length > 0, 'the cases served verdicts');
    for (const s of served) {
      assert.ok(states.includes(s.state), `${s.form}: state ${s.state} is a PreviewState`);
      if (s.reason !== null) assert.ok(reasons.includes(s.reason), `${s.form}: reason ${s.reason} is a PreviewReason`);
    }
  });
});
