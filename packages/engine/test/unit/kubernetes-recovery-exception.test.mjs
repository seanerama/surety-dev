// Developer tests for DECISIONS item 74 (Sean 2026-12-09; rows M660 (b), (e)):
// the one narrow exception to CANDIDATE_SUPERSEDED. The owner's (a human's)
// request to deploy an environment's `last_verified` candidate to that
// environment, while a newer release of it failed after the serving
// generation, is authorized though the candidate is superseded, deploys
// exactly the image record `last_verified` names (even with a newer record
// of that candidate present), and records `recovery` with its
// `recovery_exception`. Refused, each with CANDIDATE_SUPERSEDED: an
// unrelated older candidate, another environment's verified candidate, the
// verified candidate while no newer release failed, and (the function the
// gate and the preconditions share) a request that is not a human's.
// Kernel: the engine on the Verifier's service fake kubectl and fake registry
// (test/acceptance/harness/deploy/kubernetes-service.mjs).

import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { tick, tickUntil } from '../acceptance/harness/runs.mjs';
import { withStore } from '../acceptance/harness/store.mjs';
import { operationsOf, postDeployExecutions, putConfig, requestDeployment } from '../acceptance/harness/deploy/kernel.mjs';
import { deployService, envRead, nextServiceCandidate, operatorImage, serviceContent, serviceFixture, verificationOf } from '../acceptance/harness/deploy/kubernetes-service.mjs';
import { recordExit } from '../acceptance/harness/checks/selection.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const { recoveryException } = await import(join(root, 'dist', 'store', 'transitions', 'deploy.js'));

const superseded = (res) => (res.body?.subject?.reasons ?? []).some((r) => r.code === 'CANDIDATE_SUPERSEDED');
const ended = (home, op) => withStore(home, (db) => db.prepare('SELECT "orchestration_stage" FROM "operations" WHERE "id" = ?').get(op)?.orchestration_stage) === 'ended';

// A deployment to `env` carried to its end: each new post-deploy execution
// still live recorded passing, until the operation ends.
async function deployTo(ctx, candidate, env) {
  const { fx, project } = ctx;
  const before = operationsOf(fx.home, project, 'deploy').map((o) => o.id);
  const seen = new Set(postDeployExecutions(fx.home, candidate).map((x) => x.id));
  const res = await requestDeployment(fx.engine, project, candidate, env);
  assert.ok([200, 201].includes(res.status), res.text);
  const op = await tickUntil(fx.engine, project, () => operationsOf(fx.home, project, 'deploy').find((o) => !before.includes(o.id)), { max: 24, what: `the deploy to ${env}` });
  for (let i = 0; i < 40 && !ended(fx.home, op.id); i++) {
    for (const x of postDeployExecutions(fx.home, candidate)) {
      if (seen.has(x.id) || ['cancelled', 'recorded'].includes(x.status)) continue;
      seen.add(x.id);
      await recordExit(fx.engine, x.id, 0).catch(() => null);
    }
    await tick(fx.engine, project);
  }
  assert.ok(ended(fx.home, op.id), `the deploy to ${env} ended (${JSON.stringify(withStore(fx.home, (db) => db.prepare('SELECT "status", "orchestration_stage", "outcome_detail" FROM "operations" WHERE "id" = ?').get(op.id)))})`);
  return { op, verification: verificationOf(fx.home, op.id) };
}

test('item 74: the owner\'s recovery of the superseded verified candidate is authorized, deploys exactly its verified record (a newer record present), records recovery_exception; an unrelated older candidate, no failed release and a non-human request are refused', async (t) => {
  const ctx = await serviceFixture(t);
  const { fx, project } = ctx;
  const c1 = ctx.candidate.id;
  const img1 = await operatorImage(ctx, c1, 'v1');
  const d1 = await deployService(ctx, c1);
  assert.equal(d1.verification.outcome, 'verified');
  // c2 nominated, never deployed: it supersedes c1.
  const c2 = (await nextServiceCandidate(ctx, 'src/server.mjs', '// ticket v2\n')).id;
  await operatorImage(ctx, c2, 'v2');
  // Refusal: the verified candidate while no newer release failed.
  const noFailure = await requestDeployment(fx.engine, project, c1, 'alpha');
  assert.ok(noFailure.status >= 400 && superseded(noFailure), `no failed release: refused CANDIDATE_SUPERSEDED (${noFailure.status} ${noFailure.text.slice(0, 300)})`);
  // c3 nominated and its release fails (rollout past its deadline).
  const c3 = (await nextServiceCandidate(ctx, 'src/server.mjs', '// ticket v3-bad\n')).id;
  await operatorImage(ctx, c3, 'v3-bad');
  ctx.kube.setScenario({ rollout_by_generation: { 2: 'deadline' } });
  const d3 = await deployService(ctx, c3, { expectExecution: false });
  assert.equal(d3.detail?.code, 'rollout_timeout', JSON.stringify(d3.detail));
  ctx.kube.setScenario({ rollout_by_generation: {} });
  // A newer record of c1 than the verified one, never deployed.
  const newerDigest = ctx.registry.put('ticket', { 'io.surety.artifact_digest': img1.artifact, 'io.surety.version': 'v1-rebuilt' }, 'v1-rebuilt');
  const newerRes = await fx.engine.post(`/v1/projects/${project}/environments/alpha/images`, { candidate: c1, image_ref: `registry.k8sv.test:5000/ticket@${newerDigest}`, built_by: 'operator', published_by: 'operator' });
  assert.equal(newerRes.status, 201, newerRes.text);
  const newer = { record: newerRes.body.image };
  // The read offers the recovery, naming the verified record.
  let er = (await envRead(ctx)).env;
  t.diagnostic(`next_action: ${JSON.stringify(er.next_action)}`);
  assert.equal(er.next_action.action, 'redeploy_verified_candidate');
  assert.deepEqual([er.next_action.candidate, er.next_action.superseded_verified_candidate, er.next_action.superseded_by], [c1, c1, c2]);
  assert.deepEqual([er.next_action.image_record.id, er.next_action.image_record.image_digest, er.next_action.image_record.version], [img1.record.id, img1.digest, 'v1']);
  assert.match(er.next_action.text, /generation 1 \(v1\) still serves, and leaving it running is a valid choice/);
  // Refusal: an unrelated older candidate (c2: superseded, never this environment's verified).
  const unrelated = await requestDeployment(fx.engine, project, c2, 'alpha');
  assert.ok(unrelated.status >= 400 && superseded(unrelated), `an unrelated older candidate: refused CANDIDATE_SUPERSEDED (${unrelated.status} ${unrelated.text.slice(0, 400)})`);
  // Refusal: not a human's request (the function the gate and the preconditions share).
  const env = ctx.env.id;
  withStore(fx.home, (db) => {
    assert.equal(recoveryException(db, { environment: env, candidate: c1, requestedBy: 'policy' }), null, "the policy's request is never the exception");
    assert.equal(recoveryException(db, { environment: env, candidate: c2, requestedBy: 'human' }), null);
    assert.equal(recoveryException(db, { environment: env, candidate: c1, requestedBy: 'human' })?.verified_candidate, c1);
  });
  // The acceptance: the owner's redeploy of c1, authorized though superseded, deploys the verified record.
  const rec = await deployTo(ctx, c1, 'alpha');
  const frozen = withStore(fx.home, (db) => JSON.parse(db.prepare('SELECT "finalizer_inputs" FROM "operations" WHERE "id" = ?').get(rec.op.id).finalizer_inputs));
  assert.equal(frozen.image.record, img1.record.id, `the verified record, not the newer ${newer.record.id}`);
  assert.equal(frozen.image.image_digest, img1.digest);
  assert.equal(rec.verification.outcome, 'verified', `${rec.verification.missing} ${rec.verification.identity_reads}`);
  const req = withStore(fx.home, (db) => db.prepare('SELECT "outcome", "recovery" FROM "deployment_requests" WHERE "authorization" = ? ORDER BY rowid DESC LIMIT 1').get(rec.op.authorization ?? JSON.parse(db.prepare('SELECT "finalizer_inputs" FROM "operations" WHERE "id" = ?').get(rec.op.id).finalizer_inputs).authorization));
  const recovery = JSON.parse(req.recovery);
  t.diagnostic(`recovery: ${req.recovery}; request outcome ${req.outcome}`);
  assert.equal(req.outcome, 'deployed');
  assert.deepEqual([recovery.initiated_by, recovery.from_generation, recovery.to_generation], ['owner', 2, 3]);
  assert.deepEqual([recovery.recovery_exception.verified_candidate, recovery.recovery_exception.superseded_by, recovery.recovery_exception.failed_release.code], [c1, c2, 'rollout_timeout']);
  assert.equal(withStore(fx.home, (db) => db.prepare('SELECT "progress" FROM "candidates" WHERE "id" = ?').get(c1).progress), 'alpha_deployed', 'progress as it was (never advanced again)');
  const questions = withStore(fx.home, (db) => db.prepare(`SELECT d."kind", d."subject_id", w."kind" AS "work_kind", w."blocker" FROM "decisions" d LEFT JOIN "work_items" w ON w."id" = d."subject_id" WHERE d."status" = 'open' AND d."kind" = 'blocker'`).all());
  const opWork = withStore(fx.home, (db) => JSON.parse(db.prepare('SELECT "finalizer_inputs" FROM "operations" WHERE "id" = ?').get(rec.op.id).finalizer_inputs).work_item);
  assert.deepEqual(questions.filter((q) => q.subject_id === opWork), [], `no question about the recovery (${JSON.stringify(questions)})`);
  er = (await envRead(ctx)).env;
  assert.equal(er.serving.generation, 3);
  assert.equal(er.last_failure, null);
});

test("item 74: another environment's verified candidate is refused for this environment (CANDIDATE_SUPERSEDED)", async (t) => {
  const ctx = await serviceFixture(t);
  const { fx, project } = ctx;
  const c1 = ctx.candidate.id;
  await operatorImage(ctx, c1, 'v1'); // its image recorded for alpha too (never deployed there)
  // beta: the same location kind, another local port; c1 verified there.
  const beta = await putConfig(fx.engine, project, 'beta', { ...serviceContent(ctx.kube, ctx.registry), adapter_version: '1', targets: ['app'], port: 8080, identity_method: 'tree_digest', access: { method: 'port_forward', local_port: ctx.port + 1 } });
  assert.ok([200, 201].includes(beta.status), beta.text);
  const betaImage = await (async () => {
    const res = await fx.engine.get(`/v1/projects/${project}/environments/beta/images`);
    const artifact = res.body.candidate.artifact_digest;
    const digest = ctx.registry.put('ticket', { 'io.surety.artifact_digest': artifact, 'io.surety.version': 'v1' }, 'beta-v1');
    return fx.engine.post(`/v1/projects/${project}/environments/beta/images`, { candidate: c1, image_ref: `registry.k8sv.test:5000/ticket@${digest}`, built_by: 'operator', published_by: 'operator' });
  })();
  assert.equal(betaImage.status, 201, betaImage.text);
  assert.equal((await deployTo(ctx, c1, 'beta')).verification.outcome, 'verified');
  // alpha: c2 verified, then c3 fails there.
  const c2 = (await nextServiceCandidate(ctx, 'src/server.mjs', '// ticket v2\n')).id;
  await operatorImage(ctx, c2, 'v1'); // the fake app answers version v1
  const d2 = await deployTo(ctx, c2, 'alpha');
  assert.equal(d2.verification?.outcome, 'verified', `${d2.verification?.identity_reads} ${d2.verification?.behavioral_results} ${d2.verification?.missing}`);
  const c3 = (await nextServiceCandidate(ctx, 'src/server.mjs', '// ticket v3-bad\n')).id;
  await operatorImage(ctx, c3, 'v3-bad');
  const g = withStore(fx.home, (db) => db.prepare('SELECT "deployment_generation" AS g FROM "environments" WHERE "id" = ?').get(ctx.env.id).g) + 1;
  ctx.kube.setScenario({ rollout_by_generation: { [g]: 'deadline' } });
  const d3 = await deployService(ctx, c3, { expectExecution: false });
  assert.equal(d3.detail?.code, 'rollout_timeout', JSON.stringify(d3.detail));
  // c1 is beta's verified candidate, not alpha's: refused for alpha.
  const wrongEnv = await requestDeployment(fx.engine, project, c1, 'alpha');
  t.diagnostic(`refused: ${wrongEnv.status} ${wrongEnv.text.slice(0, 300)}`);
  assert.ok(wrongEnv.status >= 400 && superseded(wrongEnv), `environment B's verified candidate for A: refused CANDIDATE_SUPERSEDED (${wrongEnv.status})`);
  // alpha's own verified candidate is what the read offers.
  const er = (await envRead(ctx)).env;
  assert.equal(er.next_action.candidate, c2);
});
