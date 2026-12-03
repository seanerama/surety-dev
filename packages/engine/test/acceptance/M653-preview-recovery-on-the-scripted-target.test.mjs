// M653 (a), (d) on the scripted target (the M7 plan §3l, row M653;
// DECISIONS item 72; Sean 2026-12-03). Found on Daily Five (MAIN,
// 2026-12-03 17:1xZ): after an engine restart the project read's
// environment rows named no verified candidate (only the environment read's
// `last_verified` did), and `deploy_readiness.automatic` said "requests the
// deployment itself at the first tick after the adapter … is qualified"
// for three projects each holding a deployed request under its key, which
// the policy's key check would never make again.
//
// The fixture is M652's Daily Five shape (harness/deploy/configured-service.mjs:
// a rapid prototype under `alpha_deploy on_phase_complete`, its Builder
// writing `src/server.py` only, the owner's Python configuration with
// DATA_DIR=/surety/state) on the kernel lane: the scripted roles and the
// scripted deployment adapter stand in for the unit.
//   (a) the project read's `environments[]` row and GET …/environments carry
//       `verified_candidate` and `verified_at` beside `verified_generation`:
//       null (served, not absent) before any verification; once the policy's
//       deployment is verified, the environment read's `last_verified.candidate`
//       and `.at`, its `last_verified` unchanged in shape;
//   (d) with a request under the environment's key (the policy's, deployed)
//       and the adapter's qualification lapsed (the fixture's own row, as an
//       engine restart lapses it on a real host): `automatic.state
//       'requested'` naming that request; across ticks no request is added.
//       With no request under the key and the adapter never qualified, the
//       reason names qualification, the state is neither `requested` nor
//       `will_request`, nothing is requested across ticks, and the served
//       words claim no request the key check would refuse (the brief's
//       assertion): (d1) the key due once qualified: a claimed request "at
//       the first tick after" qualification must be borne out by the
//       control (qualified, exactly one policy request at the next tick,
//       `requested`); (d2) the key check would ask first (the owner's
//       configuration outside the brief's bound target): no claim of a
//       request at a tick; the control: once qualified, the engine asks
//       `deployment_target_approval` and requests nothing.
// The real-unit half ((a) after a restart, (b), (c), (d) after a restart)
// is M653-preview-recovery-after-an-engine-restart.
//
// Readings (the report says them): "names qualification" is a
// case-insensitive match of `qualif` in the reason; "claims a request" is a
// match of /requests? the deployment[^.]*at the (first|next) tick/i.
//
// SAFETY: kernel lane; the scripted roles and deployment adapter in the
// test's own home; no unit, no systemctl; nothing is run but the test's own
// engine.

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { configContent, environmentRead, lapseByFixture, qualifyByFixture, scriptCall } from './harness/deploy/kernel.mjs';
import { pythonBuilt, pythonConfig, save } from './harness/deploy/configured-service.mjs';
import { adapterRead } from './harness/deploy/host-runtimes.mjs';
import { sharedFixture } from './harness/gates.mjs';
import { CHECK_KINDS, deploymentRequestsOf, iterationRead, openDecisionsRead, projectRead, protoEngine, pump } from './harness/prototype.mjs';
import { tick } from './harness/runs.mjs';

const ENGINE = () => ({ config: { lease_ttl: 600 } });
const show = (v) => JSON.stringify(v)?.slice(0, 3000);
const policyRows = (home, p) => deploymentRequestsOf(home, p).filter((r) => r.requested_by === 'policy');
const DATA_DIR = Object.freeze({ DATA_DIR: '/surety/state' });
const PROMISE = /requests? the deployment[^.]*at the (first|next) tick/i;

// The three list forms at one moment: the environment read, GET …/environments' row, the project read's row.
async function reads(fx, p, name = 'alpha') {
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

describe('M653 (a), (d) the verified candidate on the rows; automatic requested under an existing key while the adapter is unqualified', () => {
  const shared = sharedFixture();
  const J = {};
  before(async () => {
    const fx = await protoEngine(shared.context, ENGINE());
    J.fx = fx;
    const { p, it } = await pythonBuilt(fx, { name: 'M653 a d' });
    Object.assign(J, { p, it });
    J.q = await qualifyByFixture(fx.engine);
    J.content = await pythonConfig(fx, { env: { ...DATA_DIR } });
    J.saved = await save(fx, p, 'alpha', J.content);
    await scriptCall(fx.engine, J.saved.environment.id, 'deploy', [{ result: 'issued', apply: true }, { result: 'issued', apply: true }]);
    // Before any verification (the configuration saved, no tick since).
    J.unverified = await reads(fx, p);
    await tick(fx.engine, p, { rounds: 1 });
    J.requested = policyRows(fx.home, p);
    await pump(fx, p, async () => ((await iterationRead(fx, p, it)).iteration.status === 'alpha_ready' ? true : undefined), { answer: CHECK_KINDS, max: 60, what: 'alpha_ready' });
    await tick(fx.engine, p, { rounds: 2 });
    J.verified = await reads(fx, p);
    J.rowsAtAlpha = deploymentRequestsOf(fx.home, p);
    // The adapter's qualification lapsed (the fixture's own row): MAIN's state after its restart.
    await lapseByFixture(fx.engine, J.q);
    J.adapter = await adapterRead(fx.engine);
    J.lapsed = await reads(fx, p);
    await tick(fx.engine, p, { rounds: 3 });
    J.afterTicks = { rows: deploymentRequestsOf(fx.home, p), read: await reads(fx, p) };
  });
  after(() => shared.cleanup());

  test('(a) before any verification: verified_candidate and verified_at served null on both rows', () => {
    assert.equal(J.unverified.env.last_verified ?? null, null, `the fixture is live: nothing verified yet (${show(J.unverified.env.last_verified)})`);
    assertVerifiedOnRows(J.unverified, '(a) before');
  });

  test('(a) once the policy\'s deployment is verified: the rows name the environment read\'s last_verified candidate and time; last_verified unchanged in shape', () => {
    const lv = J.verified.env.last_verified;
    assert.ok(lv && typeof lv.candidate === 'string' && typeof lv.at === 'string' && Number.isInteger(lv.generation), `the environment read's last_verified {candidate, generation, at, …} (${show(lv)})`);
    assert.equal(lv.candidate, J.requested[0]?.candidate, 'the candidate the policy requested');
    assertVerifiedOnRows(J.verified, '(a) verified');
    assert.match(J.verified.row.verified_candidate, /^cand_/);
    assert.ok(Number.isFinite(Date.parse(J.verified.row.verified_at)), `verified_at is a time (${J.verified.row.verified_at})`);
  });

  test('(d) the fixture is live: one policy request under the key, deployed; the adapter\'s qualification no longer current', () => {
    assert.equal(J.requested.length, 1, show(J.requested));
    assert.deepEqual(J.rowsAtAlpha.map((r) => [r.requested_by, r.outcome]), [['policy', 'deployed']], show(J.rowsAtAlpha));
    assert.notEqual(J.adapter.qualification?.status, 'current', `the adapter read: ${show(J.adapter.qualification)}`);
    assert.equal(J.lapsed.project.build?.deploy_readiness?.automatic?.policy, 'on_phase_complete', show(J.lapsed.project.build?.deploy_readiness?.automatic));
  });

  test('(d) unqualified with a request under the key: automatic requested, naming that request, with no promise of another', () => {
    const a = J.lapsed.project.build?.deploy_readiness?.automatic;
    assert.equal(a?.state, 'requested', `the key check would refuse any further policy request (${show(a)})`);
    assert.equal(a.request?.id, J.rowsAtAlpha[0].id, `the request under the key is named (${show(a.request)})`);
    assert.equal(a.request?.requested_by, 'policy');
    assert.doesNotMatch(a.reason ?? '', PROMISE, `no claim of a request the key check would refuse (${a.reason})`);
  });

  test('(d) three ticks while unqualified add no request; the read still says requested', () => {
    assert.deepEqual(J.afterTicks.rows, J.rowsAtAlpha, 'the deployment_requests rows unchanged');
    assert.equal(J.afterTicks.read.project.build?.deploy_readiness?.automatic?.state, 'requested', show(J.afterTicks.read.project.build?.deploy_readiness?.automatic));
    assertVerifiedOnRows(J.afterTicks.read, '(a) after the ticks');
  });
});

describe('M653 (d1) no request under the key while the adapter was never qualified, the key due once qualified', () => {
  const shared = sharedFixture();
  const J = {};
  before(async () => {
    const fx = await protoEngine(shared.context, ENGINE());
    J.fx = fx;
    const { p } = await pythonBuilt(fx, {
      name: 'M653 d none',
      before: async (id) => {
        J.saved = await save(fx, id, 'alpha', await pythonConfig(fx, { env: { ...DATA_DIR } }), 'the configuration the brief binds');
        await scriptCall(fx.engine, J.saved.environment.id, 'deploy', [{ result: 'issued', apply: true }, { result: 'issued', apply: true }]);
      },
    });
    J.p = p;
    await tick(fx.engine, p, { rounds: 3 });
    J.adapter = await adapterRead(fx.engine);
    J.waiting = { read: await projectRead(fx, p), rows: deploymentRequestsOf(fx.home, p) };
    // The control: qualified, the policy requests once.
    await qualifyByFixture(fx.engine);
    await tick(fx.engine, p, { rounds: 1 });
    J.qualified = { read: await projectRead(fx, p), rows: policyRows(fx.home, p) };
    await tick(fx.engine, p, { rounds: 3 });
    J.later = { rows: deploymentRequestsOf(fx.home, p) };
  });
  after(() => shared.cleanup());

  test('(d) the fixture is live: the build complete, the configuration saved, the adapter never qualified, no request', () => {
    assert.equal(J.waiting.read.build?.complete, true, 'the build is complete (a phase completed on the candidate)');
    assert.equal(J.adapter.qualification?.status, 'none', `the adapter read: ${show(J.adapter.qualification)}`);
    assert.deepEqual(J.waiting.rows, [], `no deployment_requests row across three ticks (${show(J.waiting.rows)})`);
  });

  test('(d1) automatic: names qualification; not requested, not will_request; a claimed request is the one the control makes', (t) => {
    const a = J.waiting.read.build?.deploy_readiness?.automatic;
    t.diagnostic(`automatic: ${show(a)}`);
    assert.ok(a && typeof a.reason === 'string' && a.reason.length > 0, show(a));
    assert.equal(a.policy, 'on_phase_complete');
    assert.ok(!['requested', 'will_request'].includes(a.state), `no request is made or due while unqualified (${show(a)})`);
    assert.equal(a.request ?? null, null, 'no request named');
    assert.match(a.reason, /qualif/i, `the reason names qualification (${a.reason})`);
    if (PROMISE.test(a.reason)) assert.equal(J.qualified.rows.length, 1, `the claimed request is borne out: one policy request at the first tick after qualification (${a.reason}; ${show(J.qualified.rows)})`);
  });

  test('(d) the control: once qualified, exactly one policy request at the next tick, automatic requested with it; none added after', () => {
    assert.equal(J.qualified.rows.length, 1, show(J.qualified.rows));
    const a = J.qualified.read.build?.deploy_readiness?.automatic;
    assert.equal(a?.state, 'requested', show(a));
    assert.equal(a.request?.id, J.qualified.rows[0].id);
    assert.equal(J.later.rows.length, 1, `three further ticks add none (${show(J.later.rows)})`);
  });
});

describe('M653 (d2) no request under the key while the adapter was never qualified, the key check asking first', () => {
  const shared = sharedFixture();
  const J = {};
  before(async () => {
    const fx = await protoEngine(shared.context, ENGINE());
    J.fx = fx;
    const node = (await adapterRead(fx.engine)).runtime;
    J.bound = configContent({ runtime: { path: node.path, sha256: node.sha256 }, start: [node.path, 'server.mjs'], port: 18653 });
    const { p } = await pythonBuilt(fx, {
      name: 'M653 d ask',
      before: async (id) => {
        J.boundSaved = await save(fx, id, 'alpha', J.bound, 'the configuration the brief binds');
      },
    });
    J.p = p;
    // The owner's configuration, another identity than the brief's bound one: outside the approved target.
    J.saved = await save(fx, p, 'alpha', await pythonConfig(fx, { env: { ...DATA_DIR } }), 'the owner\'s Python configuration');
    await scriptCall(fx.engine, J.saved.environment.id, 'deploy', [{ result: 'issued', apply: true }]);
    await tick(fx.engine, p, { rounds: 3 });
    J.adapter = await adapterRead(fx.engine);
    J.waiting = { read: await projectRead(fx, p), rows: deploymentRequestsOf(fx.home, p) };
    // The control: qualified, the engine asks first and requests nothing.
    await qualifyByFixture(fx.engine);
    await tick(fx.engine, p, { rounds: 2 });
    J.qualified = { read: await projectRead(fx, p), rows: deploymentRequestsOf(fx.home, p), open: (await openDecisionsRead(fx, p)).filter((d) => d.kind === 'deployment_target_approval') };
  });
  after(() => shared.cleanup());

  test('(d2) the fixture is live: build complete, another identity than the bound one, the adapter never qualified, no request', () => {
    assert.equal(J.waiting.read.build?.complete, true);
    assert.notEqual(J.saved.config.config_identity, J.boundSaved.config.config_identity, 'another identity');
    assert.equal(J.adapter.qualification?.status, 'none', show(J.adapter.qualification));
    assert.deepEqual(J.waiting.rows, [], show(J.waiting.rows));
  });

  test('(d2) automatic while unqualified: names qualification, claims no request at a tick; not requested, not will_request', (t) => {
    const a = J.waiting.read.build?.deploy_readiness?.automatic;
    t.diagnostic(`automatic: ${show(a)}`);
    assert.ok(a && typeof a.reason === 'string' && a.reason.length > 0, show(a));
    assert.ok(!['requested', 'will_request'].includes(a.state), show(a));
    assert.equal(a.request ?? null, null);
    assert.match(a.reason, /qualif/i, `the reason names qualification (${a.reason})`);
    assert.doesNotMatch(a.reason, PROMISE, `no claim of a request: the key check would ask the owner first (${a.reason})`);
  });

  test('(d2) the control: once qualified the engine asks deployment_target_approval and requests nothing', () => {
    assert.equal(J.qualified.open.length, 1, show(J.qualified.open));
    assert.deepEqual(J.qualified.rows, [], show(J.qualified.rows));
    assert.equal(J.qualified.read.build?.deploy_readiness?.automatic?.state, 'held', show(J.qualified.read.build?.deploy_readiness?.automatic));
  });
});
