// M661, restart: the reported release is the cluster's; reads deploy
// nothing (slice 53; kernel lane). The M7 plan §3n M661 (DRAFT 1, the
// driver, 2026-12-05); M324, M653, M654; the director brief's step
// "Restart and clean up".
//
// (a) the engine stopped and started with the Deployment of generation 2
//     running on the fake kubectl: after the first reconcile the
//     environment read reports the generation and digest the cluster
//     serves, `preview` openable, and the available actions are Open and
//     (if the readiness read says so) a redeploy, never a deployment the
//     owner did not ask for (no request, no operation from the restart);
// (b) every read the console issues (project with its deploy readiness,
//     environment, environments list, iterations, images) issued twice:
//     zero new deployment_requests rows and zero operations, counted over
//     the engine's store (read-only) before and after.
//
// Kernel: the Verifier's service fake kubectl, the scripted builder and the
// fake registry. alpha.current_state (M654 (c)) is served on an iteration
// read; this project is not a rapid prototype, so it has no iteration and
// the iteration list is read only for (b) (see the report's limits).

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { sharedFixture } from './harness/gates.mjs';
import { advanceClock, tick, tickUntil } from './harness/runs.mjs';
import { withStore } from './harness/store.mjs';
import { startKubeEngine } from './harness/deploy/kubernetes.mjs';
import { deployService, envRead, nextServiceCandidate, operatorImage, serviceFixture, storeCounts, verbOf } from './harness/deploy/kubernetes-service.mjs';

const show = (v) => JSON.stringify(v)?.slice(0, 2500);

describe('M661 restart: the reported release is the cluster\'s; reads deploy nothing', () => {
  const shared = sharedFixture();
  const J = {};
  before(async () => {
    const ctx = await serviceFixture(shared.context, { scenario: { version_by_generation: { 1: 'v1', 2: 'v2' } }, policy: { observation_cadence: 10, identity_observation_every: 1 } });
    J.ctx = ctx;
    const { fx, project, kube } = ctx;
    J.img1 = await operatorImage(ctx, ctx.candidate.id, 'v1');
    J.d1 = await deployService(ctx, ctx.candidate.id);
    const v2 = await nextServiceCandidate(ctx, 'src/server.mjs', '// ticket v2\n');
    J.img2 = await operatorImage(ctx, v2.id, 'v2');
    J.d2 = await deployService(ctx, v2.id);
    J.before = (await envRead(ctx)).env;
    J.countsBefore = storeCounts(ctx);
    // The engine stopped (gracefully) and started on the same home; the Deployment keeps running on the fake.
    await fx.engine.stop();
    J.clusterDuring = kube.deployments().map((d) => d.name);
    J.callsAtStart = kube.calls().length;
    await startKubeEngine(fx);
    J.startedSeq = withStore(fx.home, (db) => db.prepare(`SELECT MAX("seq") AS s FROM "events" WHERE "type" = 'engine.started'`).get().s);
    // The first reconcile: ticks (the clock past the cadence) until an observation of this incarnation.
    J.first = await tickUntil(fx.engine, project, async () => {
      await advanceClock(fx.engine, 12);
      const e = (await envRead(ctx)).env;
      return e.observed && Date.parse(e.observed.observed_at) > 0 && withStore(fx.home, (db) => db.prepare(`SELECT 1 FROM "events" WHERE "type" = 'environment.observed' AND "seq" > ? LIMIT 1`).get(J.startedSeq)) ? e : undefined;
    }, { max: 20, what: 'the first observation after the restart' });
    J.after = (await envRead(ctx)).env;
    J.countsAfterStart = storeCounts(ctx);
    J.callsSinceStart = kube.calls().slice(J.callsAtStart);
    J.project = (await fx.engine.get(`/v1/projects/${project}`)).body?.project;
    // (b) every console read, twice.
    const paths = [`/v1/projects/${project}`, `/v1/projects/${project}/environments/alpha`, `/v1/projects/${project}/environments`, `/v1/projects/${project}/iterations`, `/v1/projects/${project}/environments/alpha/images`, '/v1/projects'];
    J.c0 = storeCounts(ctx);
    J.callsBeforeReads = kube.calls().length;
    J.statuses = [];
    for (let i = 0; i < 2; i++) for (const p of paths) J.statuses.push([p, (await fx.engine.get(p)).status]);
    J.c1 = storeCounts(ctx);
    J.readWrites = kube.calls().slice(J.callsBeforeReads).filter((c) => ['apply', 'patch', 'delete', 'create', 'scale', 'replace'].includes(verbOf(c)));
  });
  after(() => shared.cleanup());

  test('(a) before the restart generation 2 (v2) served and verified', () => {
    assert.equal(J.d2.verification?.outcome, 'verified');
    assert.deepEqual([J.before.serving?.generation, J.before.serving?.image_digest], [2, J.img2.digest]);
    assert.ok(J.clusterDuring.some((d) => /-g2$/.test(d)), 'the Deployment runs while the engine is stopped');
  });

  test('(a) after the first reconcile the read reports the generation and digest the cluster serves', (t) => {
    t.diagnostic(`serving ${show(J.after.serving)}; observed ${show(J.after.observed && { condition: J.after.observed.condition, freshness: J.after.observed.freshness })}`);
    assert.deepEqual([J.after.serving?.generation, J.after.serving?.image_digest, J.after.serving?.version], [2, J.img2.digest, 'v2'], show(J.after.serving));
  });

  test('(a) preview openable after the first reconcile', (t) => {
    t.diagnostic(`preview ${show(J.after.preview)}; supervision ${J.after.supervision}`);
    assert.equal(J.after.preview?.state, 'openable', show(J.after.preview));
  });

  test('(a) the restart deploys nothing: no request, no operation, no write to the cluster; no action but Open and the readiness read\'s', (t) => {
    t.diagnostic(`readiness ${show(J.project?.build?.deploy_readiness)}; next_action ${show(J.after.next_action)}`);
    assert.deepEqual(J.countsAfterStart, J.countsBefore);
    assert.deepEqual(J.callsSinceStart.filter((c) => ['apply', 'patch', 'delete', 'create', 'scale', 'replace'].includes(verbOf(c))).map((c) => c.argv.join(' ')), []);
    assert.ok(J.after.next_action === null || J.after.next_action === undefined || J.after.next_action.action === 'redeploy_verified_candidate', show(J.after.next_action));
    assert.equal(J.project?.build?.deploy_readiness?.automatic?.request ?? null, null, 'no automatic request');
  });

  test('(b) every read the console issues, twice: zero new deployment_requests rows, zero operations, nothing written to the cluster', (t) => {
    t.diagnostic(`reads ${show(J.statuses)}; counts ${show([J.c0, J.c1])}`);
    for (const [p, st] of J.statuses) assert.ok([200, 404].includes(st), `${p} answered ${st}`);
    assert.ok(J.statuses.filter(([, s]) => s === 200).length >= 10, show(J.statuses));
    assert.deepEqual(J.c1, J.c0);
    assert.deepEqual(J.readWrites.map((c) => c.argv.join(' ')), []);
  });
});
