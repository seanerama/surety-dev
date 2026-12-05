// M657, the running workload verified against the expected digest and the
// location's identity (slice 53; kernel lane). The M7 plan §3n M657 (DRAFT
// 1, the driver, 2026-12-05); D4 §5; M618 (e); M622 (b).
//
// (a) a service-mode deploy creates exactly one Deployment (the image by
//     digest, `secretKeyRef` for the database credential, non-root,
//     read-only root, no ServiceAccount token, node selector and resources
//     as configured) and one Service, asserted over the fake kubectl's
//     recorded apply; the rollout observed progressing, then available, as
//     M622 (b);
// (b) verification: every running pod's imageID digest equals the image
//     record's image_digest; GET /__surety/identity through the relay
//     answers {artifact_digest, version} equal to the candidate's and the
//     record's; the location's cluster id is the binding's; the deployment
//     generation recorded; the post_deploy_behavior check runs through the
//     scripted check boundary;
// (c) a running digest that differs → not_verified, image_digest_mismatch
//     with both digests; an identity that differs → identity_differs; in
//     each the previous verified generation keeps serving.
//
// Kernel: the Verifier's service fake kubectl, the scripted builder and the
// fake registry (harness/deploy/kubernetes-service.mjs).

import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, test } from 'node:test';

import { sharedFixture } from './harness/gates.mjs';
import { recordExit } from './harness/checks/selection.mjs';
import { requestTick, tick, tickUntil } from './harness/runs.mjs';
import { withStore } from './harness/store.mjs';
import { configsOf, operationsOf, postDeployExecutions, requestDeployment } from './harness/deploy/kernel.mjs';
import { KS_UID, NS } from './harness/deploy/kubernetes.mjs';
import { argsOf, deployService, envRead, operatorImage, outcomeDetail, serviceFixture, setPodsReady, verbOf, verificationOf } from './harness/deploy/kubernetes-service.mjs';

const show = (v) => JSON.stringify(v)?.slice(0, 2500);
const getJson = (url) =>
  new Promise((resolve) => {
    http
      .get(url, { agent: false, timeout: 5000 }, (res) => {
        const c = [];
        res.on('data', (x) => c.push(x));
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(c).toString()) });
          } catch {
            resolve({ status: res.statusCode, body: null });
          }
        });
      })
      .on('error', (e) => resolve({ status: null, error: e.message }));
  });
// The manifests of every recorded apply, parsed by the test (JSON-quoted YAML of the adapter's own shape is read by the fake; here the documents' kinds and the
// raw text are enough with the fake's state, which keeps each applied object's spec).
const appliedObjects = (kube) => kube.state().objects.filter((o) => ['Deployment', 'Service', 'ConfigMap'].includes(o.kind) && o.labels?.['app.kubernetes.io/managed-by'] === 'surety');
const verificationsOfOp = (home, op) => withStore(home, (db) => db.prepare('SELECT * FROM "deployment_verifications" WHERE "operation" = ? ORDER BY rowid').all(op));

describe('M657 (a), (b) one Deployment and one Service, verified against the digest and the identity', () => {
  const shared = sharedFixture();
  const J = {};
  before(async () => {
    const ctx = await serviceFixture(shared.context, { scenario: { rollout_by_generation: { 1: 'progressing' } }, over: { node_selector: { 'kubernetes.io/arch': 'amd64', 'surety.dev/pool': 'preview' }, resources: { cpu: '150m', memory: '96Mi' }, port: 8090 } });
    J.ctx = ctx;
    const { fx, project, kube } = ctx;
    J.img = await operatorImage(ctx, ctx.candidate.id, 'v1');
    J.erBefore = (await envRead(ctx)).env;
    J.request = await requestDeployment(fx.engine, project, ctx.candidate.id, 'alpha');
    // (a) the rollout held progressing while the deploy effect reads it.
    await requestTick(fx.engine, project);
    for (let i = 0; i < 60 && J.progressing?.phase !== 'progressing'; i++) {
      await new Promise((r) => setTimeout(r, 250));
      J.progressing = (await envRead(ctx)).env.status;
    }
    setPodsReady(kube, 1);
    kube.setScenario({ rollout_by_generation: {} });
    J.execution = await tickUntil(fx.engine, project, () => postDeployExecutions(fx.home, ctx.candidate.id)[0], { max: 30, what: 'the round to register its behaviour check' });
    J.available = (await envRead(ctx)).env.status;
    await recordExit(fx.engine, J.execution.id, 0);
    J.op = operationsOf(fx.home, project, 'deploy').at(-1);
    await tickUntil(fx.engine, project, () => (verificationOf(fx.home, J.op.id)?.outcome === 'verified' ? true : undefined), { max: 16, what: 'the verification' });
    J.verification = verificationOf(fx.home, J.op.id);
    J.facts = withStore(fx.home, (db) => db.prepare('SELECT "workload_facts" FROM "operation_attempts" WHERE "operation" = ? ORDER BY "attempt_number" DESC LIMIT 1').get(J.op.id)?.workload_facts);
    J.result = withStore(fx.home, (db) => db.prepare('SELECT * FROM "check_results" WHERE "execution" = ?').get(J.execution.id));
    J.check = withStore(fx.home, (db) => db.prepare('SELECT * FROM "checks" WHERE "id" = ?').get(J.execution.check));
    J.er = (await envRead(ctx)).env;
    J.config = configsOf(fx.home, ctx.env.id).at(-1).content;
    J.applies = kube.calls().filter((c) => verbOf(c) === 'apply');
    J.objects = appliedObjects(kube);
    J.pods = kube.state().pods;
    // (b) the identity through the relay.
    J.relay = await fx.engine.post(`/v1/projects/${project}/environments/alpha/relay`, {});
    J.identity = J.relay.body?.relay?.url ? await getJson(`${J.relay.body.relay.url.replace(/\/$/, '')}/__surety/identity`) : null;
    await fx.engine.request('DELETE', `/v1/projects/${project}/environments/alpha/relay`);
  });
  after(() => shared.cleanup());

  test('(a) exactly one Deployment and one Service applied, server-side, named for the generation and labelled', (t) => {
    t.diagnostic(`objects: ${show(J.objects.map((o) => [o.kind, o.name]))}`);
    assert.equal(J.applies.length, 1, `one apply (${J.applies.length})`);
    assert.deepEqual(J.objects.map((o) => o.kind).sort(), ['Deployment', 'Service']);
    const docs = J.applies[0].stdin;
    assert.equal((docs.match(/^kind: /gm) ?? []).length, 2, 'the apply carried two documents');
    for (const o of J.objects) assert.match(o.name, /-g1$/, o.name);
  });

  test('(a) the Deployment: the image by digest, the credential by secretKeyRef, non-root, read-only root, no ServiceAccount token, the node selector and resources as configured; maxUnavailable 0', (t) => {
    const dep = J.objects.find((o) => o.kind === 'Deployment');
    const pod = dep.spec.template.spec;
    t.diagnostic(`pod spec: ${show(pod)}`);
    assert.equal(pod.containers.length, 1);
    const app = pod.containers[0];
    assert.equal(app.image, J.img.image_ref, 'the recorded image, by digest');
    assert.match(app.image, /@sha256:[0-9a-f]{64}$/);
    const pw = (app.env ?? []).find((e) => e.name === 'DATABASE_PASSWORD');
    assert.deepEqual(pw, { name: 'DATABASE_PASSWORD', valueFrom: { secretKeyRef: { name: 'ticket-db', key: 'password' } } }, 'by reference only');
    assert.ok((app.env ?? []).every((e) => e.name !== 'DATABASE_PASSWORD' || e.value === undefined));
    assert.equal(pod.securityContext.runAsNonRoot, true);
    assert.equal(app.securityContext.runAsNonRoot, true);
    assert.equal(app.securityContext.readOnlyRootFilesystem, true);
    assert.equal(app.securityContext.allowPrivilegeEscalation, false);
    assert.equal(pod.automountServiceAccountToken, false);
    assert.deepEqual(pod.nodeSelector, { 'kubernetes.io/arch': 'amd64', 'surety.dev/pool': 'preview' });
    assert.deepEqual(app.resources, { requests: { cpu: '150m', memory: '96Mi' }, limits: { cpu: '150m', memory: '96Mi' } });
    assert.equal(dep.spec.strategy?.rollingUpdate?.maxUnavailable, 0);
  });

  test('(a) the rollout read progressing, then available, with the observed generation and replicas (as M622 (b))', (t) => {
    t.diagnostic(`progressing ${show(J.progressing)}; available ${show(J.available)}`);
    assert.equal(J.progressing?.phase, 'progressing', show(J.progressing));
    assert.equal(J.progressing.available_replicas, null, 'none available yet: unknown, not zero');
    assert.equal(J.available?.phase, 'available', show(J.available));
    assert.deepEqual([J.available.observed_generation, J.available.updated_replicas, J.available.available_replicas], [1, 1, 1]);
  });

  test('(b) every running pod\'s imageID digest equals the record\'s image_digest; the facts recorded say so', (t) => {
    t.diagnostic(`facts: ${J.facts}`);
    const running = J.pods.filter((p) => p.labels?.['surety.dev/generation'] === '1');
    assert.ok(running.length >= 1);
    for (const p of running) assert.equal(/sha256:[0-9a-f]{64}/.exec(p.status.containerStatuses[0].imageID)?.[0], J.img.digest);
    const facts = JSON.parse(J.facts);
    assert.equal(facts.image_digest, J.img.digest);
    assert.deepEqual([J.er.serving.image_digest, J.er.serving.expected_digest], [J.img.digest, J.img.digest], show(J.er.serving));
  });

  test('(b) GET /__surety/identity through the relay answers {artifact_digest, version} equal to the candidate\'s and the record\'s', (t) => {
    t.diagnostic(`relay ${J.relay.status}; identity ${show(J.identity)}`);
    assert.equal(J.relay.status, 201, J.relay.text);
    assert.equal(J.identity?.status, 200, show(J.identity));
    assert.deepEqual(J.identity.body, { artifact_digest: J.img.artifact, version: 'v1' });
    assert.equal(J.img.record.artifact_digest, J.img.artifact);
    assert.equal(J.er.serving.artifact_digest, J.img.artifact);
    assert.equal(J.er.serving.version, 'v1');
  });

  test('(b) the location\'s cluster id is the binding\'s; the deployment generation recorded', (t) => {
    t.diagnostic(`location: ${show(J.config.location)}; verification ${show(J.verification)}`);
    assert.equal(J.config.location.cluster?.id, KS_UID, 'the binding names the cluster read at the write');
    assert.equal(J.config.location.namespace, NS);
    assert.equal(J.verification.outcome, 'verified');
    const reads = JSON.parse(J.verification.identity_reads ?? '[]');
    assert.ok(reads.length >= 1 && reads.every((r) => r.match === 'match' && r.generation === 1), show(reads));
    assert.equal(J.er.serving.generation, 1);
  });

  test('(b) the application-level post_deploy_behavior check ran through the scripted check boundary and passed', () => {
    assert.equal(J.check.kind, 'post_deploy_behavior');
    assert.equal(J.result?.exit_status, 0, show(J.result));
  });

  test('(d) R-K4: the environment read serves verification {generation, outcome, identity {expected_digest, running_digest, artifact_digest, version, result}, behaviour [[check, result]], at} for the current generation; null before any verification', (t) => {
    t.diagnostic(`before ${show(J.erBefore.verification)}; after ${show(J.er.verification)}`);
    assert.ok('verification' in J.erBefore, '(d) the read serves verification (absent: not yet served)');
    assert.equal(J.erBefore.verification, null, 'null before any verification');
    const v = J.er.verification;
    assert.ok(v && typeof v === 'object', `(d) served after the verification (${show(v)})`);
    assert.deepEqual([v.generation, v.outcome], [1, 'verified']);
    assert.deepEqual([v.identity?.expected_digest, v.identity?.running_digest, v.identity?.artifact_digest, v.identity?.version], [J.img.digest, J.img.digest, J.img.artifact, 'v1'], show(v.identity));
    assert.ok(typeof v.identity.result === 'string' && v.identity.result.length > 0, show(v.identity));
    assert.ok(Array.isArray(v.behaviour) && v.behaviour.length >= 1 && v.behaviour.every((x) => Array.isArray(x) && x.length === 2), show(v.behaviour));
    assert.ok(!Number.isNaN(Date.parse(v.at)), show(v));
  });
});

// A first generation verified, then a second release of the same candidate
// whose pods run another digest (`image_id`) or whose app answers another
// identity. Returns J.
async function secondRelease(context, mutate) {
  const ctx = await serviceFixture(context);
  const J = { ctx };
  const { fx, project, kube } = ctx;
  J.img1 = await operatorImage(ctx, ctx.candidate.id, 'v1');
  J.d1 = await deployService(ctx, ctx.candidate.id);
  J.img2 = await operatorImage(ctx, ctx.candidate.id, 'v1');
  mutate(kube, J);
  const before = operationsOf(fx.home, project, 'deploy').map((o) => o.id);
  J.request2 = await requestDeployment(fx.engine, project, ctx.candidate.id, 'alpha');
  J.op2 = await tickUntil(fx.engine, project, () => operationsOf(fx.home, project, 'deploy').find((o) => !before.includes(o.id)), { max: 16, what: 'the second operation' });
  // Ticks until the second operation's round has read and judged (an
  // execution registered is recorded passing: the behaviour is not what differs).
  const seen = new Set(postDeployExecutions(fx.home, ctx.candidate.id).map((x) => x.id));
  for (let i = 0; i < 40; i++) {
    for (const x of postDeployExecutions(fx.home, ctx.candidate.id)) {
      if (seen.has(x.id)) continue;
      seen.add(x.id);
      await recordExit(fx.engine, x.id, 0).catch(() => null);
    }
    const vs = verificationsOfOp(fx.home, J.op2.id);
    const stage = withStore(fx.home, (db) => db.prepare('SELECT "orchestration_stage" FROM "operations" WHERE "id" = ?').get(J.op2.id).orchestration_stage);
    if (vs.some((v) => v.outcome !== null && v.outcome !== 'verified') || stage === 'ended') break;
    await tick(fx.engine, project);
  }
  // A few ticks more: the request settles.
  for (let i = 0; i < 6 && requestOf(fx.home, J.op2.id)?.outcome === 'pending'; i++) await tick(fx.engine, project);
  J.verifications = verificationsOfOp(fx.home, J.op2.id);
  // The image the second operation deployed, as frozen at its start (R-K3: a redeploy of the
  // environment's verified candidate deploys the record verified for it, not the newest record).
  J.deployed2 = withStore(fx.home, (db) => JSON.parse(db.prepare('SELECT "finalizer_inputs" FROM "operations" WHERE "id" = ?').get(J.op2.id).finalizer_inputs ?? 'null'))?.image ?? null;
  J.detail = outcomeDetail(fx.home, J.op2.id);
  J.requestRow = requestOf(fx.home, J.op2.id);
  J.opRow = withStore(fx.home, (db) => db.prepare('SELECT "orchestration_stage", "outcome_detail" FROM "operations" WHERE "id" = ?').get(J.op2.id));
  J.receipts = withStore(fx.home, (db) => db.prepare('SELECT "receipt", "workload_facts" FROM "operation_attempts" WHERE "operation" = ? ORDER BY "attempt_number"').all(J.op2.id));
  J.er = (await envRead(ctx)).env;
  J.deployments = kube.deployments().map((d) => d.name);
  J.decisions = withStore(fx.home, (db) => db.prepare('SELECT "kind", "status", "subject_id" FROM "decisions" WHERE "project" = ? ORDER BY rowid').all(project));
  J.attempts = withStore(fx.home, (db) => db.prepare('SELECT * FROM "operation_attempts" WHERE "operation" = ?').all(J.op2.id)).map(({ receipt, workload_facts, ...a }) => a);
  J.work = withStore(fx.home, (db) => db.prepare(`SELECT "id", "status", "blocker" FROM "work_items" WHERE "project" = ? AND "kind" = 'deploy' ORDER BY "seq"`).all(project));
  return J;
}

const requestOf = (home, op) =>
  withStore(home, (db) => {
    const cols = db.prepare('PRAGMA table_info("deployment_requests")').all().map((c) => c.name);
    const col = cols.includes('operation') ? 'operation' : null;
    return col ? db.prepare(`SELECT * FROM "deployment_requests" WHERE "${col}" = ? ORDER BY rowid DESC LIMIT 1`).get(op) : db.prepare('SELECT * FROM "deployment_requests" ORDER BY rowid DESC LIMIT 1').get();
  });
const differing = (J) => J.verifications.flatMap((v) => JSON.parse(v.identity_reads ?? '[]').map((r) => ({ outcome: v.outcome, ...r })));

describe('M657 (c) a running digest that differs: not_verified image_digest_mismatch with both digests; generation 1 keeps serving', () => {
  const shared = sharedFixture();
  let J;
  before(async () => {
    J = await secondRelease(shared.context, (kube) => kube.setScenario({ image_id: `sha256:${'9'.repeat(64)}` }));
  });
  after(() => shared.cleanup());

  test('(c) not_verified (the request\'s outcome), the identity read image_digest_mismatch naming the expected and the running digests', (t) => {
    t.diagnostic(`verifications: ${show(J.verifications.map((v) => ({ outcome: v.outcome, identity_reads: v.identity_reads, missing: v.missing })))}; detail ${show(J.detail)}`);
    t.diagnostic(`request ${show(J.requestRow)}; op ${show(J.opRow)}`);
    assert.equal(J.d1.verification.outcome, 'verified', 'the fixture is live: generation 1 verified');
    assert.equal(J.requestRow?.outcome, 'not_verified', `the deployment request settled not_verified (${show(J.requestRow)})`);
    assert.equal(J.verifications.at(-1)?.outcome, 'failed', `the verification row failed (${show(J.verifications.at(-1))})`);
    const m = differing(J).find((r) => r.detail?.code === 'image_digest_mismatch');
    assert.ok(m, show(differing(J)));
    assert.ok(J.deployed2 && [J.img1.digest, J.img2.digest].includes(J.deployed2.image_digest), `the operation deployed a recorded image of the candidate (${show(J.deployed2)})`);
    assert.deepEqual([m.detail.expected, m.detail.read], [J.deployed2.image_digest, `sha256:${'9'.repeat(64)}`], 'both digests: the deployed record\'s and the running one');
  });

  test('(c) the previous verified generation keeps serving: its Deployment kept, the read names generation 1 and its digest', (t) => {
    t.diagnostic(`deployments ${show(J.deployments)}; serving ${show(J.er.serving)}; last_failure ${show(J.er.last_failure)}`);
    assert.ok(J.deployments.some((d) => /-g1$/.test(d)), `generation 1's Deployment is kept (${show(J.deployments)})`);
    assert.deepEqual([J.er.serving?.generation, J.er.serving?.image_digest], [1, J.img1.digest], show(J.er.serving));
  });
});

describe('M657 (c) an identity that differs: identity_differs; generation 1 keeps serving', () => {
  const shared = sharedFixture();
  let J;
  before(async () => {
    J = await secondRelease(shared.context, (kube) => kube.setScenario({ identity: `sha256:${'8'.repeat(64)}` }));
  });
  after(() => shared.cleanup());

  test('(c) not_verified (the request\'s outcome), the identity read identity_differs naming the expected and the read identity', (t) => {
    t.diagnostic(`verifications: ${show(J.verifications.map((v) => ({ outcome: v.outcome, identity_reads: v.identity_reads })))}; detail ${show(J.detail)}`);
    t.diagnostic(`request ${show(J.requestRow)}; op ${show(J.opRow)}; receipts ${show(J.receipts)}`);
    assert.equal(J.requestRow?.outcome, 'not_verified', `the deployment request settled not_verified (${show(J.requestRow)})`);
    assert.equal(J.verifications.at(-1)?.outcome, 'failed', `the verification row failed (${show(J.verifications.at(-1))})`);
    assert.deepEqual(J.decisions.filter((d) => d.status === 'open' && (d.subject_id === J.op2.id || d.subject_id === J.requestRow?.work_item)), [], 'never an open question about the release');
    const m = differing(J).find((r) => r.detail?.code === 'identity_differs');
    assert.ok(m, show(differing(J)));
    assert.equal(m.detail.read, `sha256:${'8'.repeat(64)}`);
  });

  test('(c) the previous verified generation keeps serving: its Deployment kept, the read names generation 1 and its digest', (t) => {
    t.diagnostic(`deployments ${show(J.deployments)}; serving ${show(J.er.serving)}`);
    t.diagnostic(`decisions ${show(J.decisions)}; attempts ${show(J.attempts)}; work ${show(J.work)}; observed ${show(J.er.observed)}; conditions ${show(J.er.conditions)}`);
    assert.ok(J.deployments.some((d) => /-g1$/.test(d)), `generation 1's Deployment is kept (${show(J.deployments)})`);
    assert.deepEqual([J.er.serving?.generation, J.er.serving?.image_digest], [1, J.img1.digest], show(J.er.serving));
  });
});
