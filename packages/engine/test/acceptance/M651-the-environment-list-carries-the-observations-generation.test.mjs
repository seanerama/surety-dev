// M651, the environment list carries the observation's generation (the M7
// plan §3k, row M651; DECISIONS item 71.4; D4 §§5.2, 6.2; M630 (b)). Found
// on Daily Five (2026-11-30): after generation 3 deployed and verified
// (20:33:52–54Z) the Overview, which reads the environment list, led with
// generation 2's ended observation until the first observation of
// generation 3 at 20:34:24Z, because the list form omitted the
// observation's generation.
//
// The list form (GET …/environments, and the project read's
// `environments[]`) serves on each row `current_generation`,
// `verified_generation` (`last_verified.generation` or null),
// `operation_in_flight` ({kind, stage} or null) and, inside `observed`,
// `deployment_generation` and `ended_by` as the environment read serves
// them.
//   (a) M630 (b)'s replacement: between the replacing finalization (its
//       verification passed) and the first observation of the new
//       generation, the row reads current n+1, verified n+1, observed n,
//       `ended_by.kind 'deployment'`, `freshness 'expired'`;
//   (b) after the first observation of n+1: observed n+1, no `ended_by`,
//       `freshness 'fresh'`;
//   (c) while the replacing deployment's verification is under way:
//       `operation_in_flight {kind: 'deploy', stage}`;
//   (d) the environment read and the list row (both list forms) agree on
//       every field they share, by store order (`order_basis 'seq'`);
//   (e) the reads request no observation: across repeated reads the
//       observation history, the adapter's observation calls and the row
//       stay as they were; the row changes only when the observation job
//       writes.
//
// Kernel lane, the scripted deployment adapter (M630's fixture). Generation
// 1's round fails (the candidate stays developing, so the replacement is an
// ordinary request, as M630 (b)); the engine's clock is stepped back 20 s
// after generation 1's observation so that the observation job does not
// fall due before the case's reads (M630's step; SEAM.md §425); the first
// observation of generation 2 is then made by advancing the clock past the
// cadence (SEAM.md §291).
//
// SAFETY: no unit, no systemctl, no host process; the only engine stopped
// is the test's own.

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { sharedFixture } from './harness/gates.mjs';
import { advanceClock, scriptedEngine, tick, tickUntil } from './harness/runs.mjs';
import { adapterState, completeRound, deploy, deployable, deployToRound, environmentRead, operationsOf, postDeployExecutions, scriptCall } from './harness/deploy/kernel.mjs';
import { recordExit, roundsOf, rowWhen } from './harness/deploy/rounds.mjs';
import { STEP_MARGIN, callsBy, historyOf, observe } from './harness/deploy/observe.mjs';

const STEP = 20;

async function listRow(ctx) {
  const res = await ctx.fx.engine.get(`/v1/projects/${ctx.project}/environments`);
  assert.equal(res.status, 200, `GET …/environments (→ ${res.status} ${res.text})`);
  return res.body.environments.find((e) => e.name === ctx.env.name);
}
async function projectRow(ctx) {
  const res = await ctx.fx.engine.get(`/v1/projects/${ctx.project}`);
  assert.equal(res.status, 200, `GET /v1/projects/:p (→ ${res.status} ${res.text})`);
  assert.ok(Array.isArray(res.body.project?.environments), 'the project read serves environments[]');
  return res.body.project.environments.find((e) => e.name === ctx.env.name);
}

// The three reads at one moment: the environment read, the list row, the project read's row.
async function moment(ctx) {
  const env = await environmentRead(ctx.fx.engine, ctx.project, ctx.env.name);
  const row = await listRow(ctx);
  const proj = await projectRow(ctx);
  const history = historyOf(ctx.fx.home, ctx.env.id).length;
  const observationCalls = callsBy(await adapterState(ctx.fx.engine, ctx.env.id), 'status', 'observation').length;
  return { env, row, proj, history, observationCalls };
}

const flight = (o) => (o === null || o === undefined ? null : { kind: o.kind, stage: o.stage });

// (d): the row and the environment read agree on every field they share.
function assertAgree(m, what) {
  for (const [form, row] of [['GET …/environments', m.row], ['the project read', m.proj]]) {
    assert.ok(row, `${what}: ${form} lists the environment`);
    for (const k of ['current_generation', 'verified_generation', 'operation_in_flight']) assert.ok(k in row, `${what}: ${form}'s row serves ${k} (${JSON.stringify(row)})`);
    assert.equal(row.current_generation, m.env.current_generation, `${what}: ${form}: current_generation`);
    assert.equal(row.verified_generation, m.env.last_verified?.generation ?? null, `${what}: ${form}: verified_generation is last_verified.generation`);
    assert.deepEqual(flight(row.operation_in_flight), flight(m.env.operation_in_flight), `${what}: ${form}: operation_in_flight {kind, stage}`);
    assert.ok(row.observed && 'deployment_generation' in row.observed, `${what}: ${form}: observed.deployment_generation is served (${JSON.stringify(row.observed)})`);
    const shared = Object.keys(row.observed).filter((k) => k in m.env.observed);
    for (const k of ['condition', 'observed_at', 'freshness', 'deployment_generation', 'order_basis']) assert.ok(shared.includes(k), `${what}: ${form}: observed.${k} on both`);
    for (const k of shared) assert.deepEqual(row.observed[k], m.env.observed[k], `${what}: ${form}: observed.${k} as the environment read serves it`);
    assert.deepEqual(row.observed.ended_by ?? null, m.env.observed.ended_by ?? null, `${what}: ${form}: ended_by as the environment read serves it`);
    assert.equal(row.observed.order_basis, 'seq', `${what}: ${form}: by store order`);
  }
  assert.deepEqual(m.proj, m.row, `${what}: the project read's row is the list's`);
}

describe('M651 the environment list carries the observation\'s generation', () => {
  const shared = sharedFixture();
  const J = {};
  before(async () => {
    const fx = await scriptedEngine(shared.context);
    const ctx = await deployable(fx);
    J.ctx = ctx;
    // Generation 1, its round failed (M630's `running`).
    const { operation, execution } = await deployToRound(ctx);
    const [round] = roundsOf(fx.home, operation.id);
    await recordExit(fx.engine, execution.id, 1);
    await rowWhen(ctx, round.id);
    await tick(fx.engine, ctx.project, { rounds: 2 });
    J.op1 = operation;
    J.seen = await observe(ctx);
    J.g1 = await moment(ctx);
    // The step back (M630): the job not due during the replacement's reads.
    await advanceClock(fx.engine, -STEP);
    fx.clockAdvanced = (fx.clockAdvanced ?? 0) - STEP;
    await scriptCall(fx.engine, ctx.env.id, 'deploy', [{ result: 'issued', apply: true }]);
    await deploy(fx.engine, ctx.project, ctx.candidate.id, ctx.env.name);
    J.op2 = await tickUntil(fx.engine, ctx.project, () => operationsOf(fx.home, ctx.project, 'deploy').find((o) => o.id !== operation.id && o.finalized_at !== null), { max: 16, what: 'the replacing deployment to be finalized' });
    J.x2 = await tickUntil(fx.engine, ctx.project, () => postDeployExecutions(fx.home, ctx.candidate.id).find((x) => x.deployment?.operation === J.op2.id), { max: 12, what: "the replacement's round" });
    J.verifying = await moment(ctx);
    await completeRound(ctx, J.x2);
    await tick(fx.engine, ctx.project, { rounds: 2 });
    J.verified = await moment(ctx);
    // (e): repeated reads, nothing else.
    J.reread = [];
    for (let i = 0; i < 4; i++) J.reread.push(await moment(ctx));
    J.later = await observe(ctx, ctx.env, { seconds: STEP + 31 + STEP_MARGIN });
    J.observed2 = await moment(ctx);
  });
  after(() => shared.cleanup());

  test('fixture: generation 1 observed healthy; generation 2 deployed by the replacing operation and verified; no observation between', () => {
    assert.equal(J.seen.deployment_generation, 1, 'the first observation is of generation 1');
    assert.equal(J.seen.condition, 'healthy');
    assert.equal(J.verified.env.current_generation, 2, 'generation 2 is current');
    assert.equal(J.verified.env.last_verified?.generation, 2, 'generation 2 verified');
    assert.equal(J.verified.env.last_verified?.operation, J.op2.id);
    assert.equal(J.verified.history, J.g1.history, 'no observation was made between generation 1\'s and the case\'s reads');
    assert.equal(J.later.deployment_generation, 2, 'the next observation is of generation 2');
  });

  test('(a) between the replacing finalization and the first observation of n+1: current 2, verified 2, observed 1 ended by the deployment, expired', () => {
    const row = J.verified.row;
    assert.deepEqual(
      [row.current_generation, row.verified_generation, row.observed?.deployment_generation, row.observed?.ended_by?.kind, row.observed?.ended_by?.operation, row.observed?.freshness],
      [2, 2, 1, 'deployment', J.op2.id, 'expired'],
      `the row (${JSON.stringify(row)})`,
    );
    assert.equal(row.observed.condition, 'unknown', 'the ended observation says nothing about now');
    assert.equal(row.observed.observed_at, J.seen.observed_at, 'it is generation 1\'s observation');
    assert.equal(row.operation_in_flight, null, 'nothing in flight once the replacement completed');
  });

  test('(b) after the first observation of n+1: observed 2, no ended_by, fresh', () => {
    const row = J.observed2.row;
    assert.deepEqual(
      [row.current_generation, row.verified_generation, row.observed?.deployment_generation, row.observed?.ended_by ?? null, row.observed?.freshness, row.observed?.observed_at],
      [2, 2, 2, null, 'fresh', J.later.observed_at],
      `the row (${JSON.stringify(row)})`,
    );
    assert.equal(row.observed.condition, J.later.condition, 'its condition as recorded');
  });

  test('(c) while the replacing deployment\'s verification is under way: operation_in_flight {kind: deploy, stage}', () => {
    const m = J.verifying;
    assert.equal(m.env.operation_in_flight?.id, J.op2.id, `the fixture is live: the environment read names the replacing operation in flight (${JSON.stringify(m.env.operation_in_flight)})`);
    assert.equal(m.row.operation_in_flight?.kind, 'deploy', `the row (${JSON.stringify(m.row)})`);
    assert.equal(typeof m.row.operation_in_flight?.stage, 'string', 'with its stage');
    assert.notEqual(m.row.operation_in_flight.stage, 'ended');
    assert.equal(m.row.operation_in_flight.stage, m.env.operation_in_flight.stage, 'the stage the environment read serves');
    assert.deepEqual([m.row.current_generation, m.row.verified_generation, m.row.observed?.deployment_generation, m.row.observed?.ended_by?.kind], [2, null, 1, 'deployment'], 'generation 2 current, not yet verified; generation 1\'s observation ended by the deployment');
  });

  test('(d) the environment read and the list rows agree on every field they share, by store order', () => {
    assertAgree(J.g1, 'generation 1 observed');
    assertAgree(J.verifying, 'verification under way');
    assertAgree(J.verified, 'verified, before the first observation of generation 2');
    assertAgree(J.observed2, 'generation 2 observed');
  });

  test('(e) the reads request no observation: the row changes only when the observation job writes', () => {
    for (const [i, m] of J.reread.entries()) {
      assert.equal(m.history, J.verified.history, `read ${i + 1}: no observation recorded`);
      assert.equal(m.observationCalls, J.verified.observationCalls, `read ${i + 1}: no observation call to the adapter`);
      assert.deepEqual(m.row, J.verified.row, `read ${i + 1}: the row as it was`);
    }
    assert.equal(J.observed2.history, J.verified.history + 1, 'the observation job wrote one observation');
    assert.notDeepEqual(J.observed2.row.observed, J.verified.row.observed, 'and the row changed with it');
  });
});
