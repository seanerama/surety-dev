// M660, a failed release keeps the previous one serving; recovery by the
// documented route (slice 53; kernel lane). The M7 plan §3n M660 (DRAFT 1,
// the driver, 2026-12-05); D4 §5.2, §6; M653 (b); M622 (f); the director
// brief's step "Fail and recover".
//
// (a) v3-bad (the next candidate; its rollout past the deadline on the
//     fake) ends failed with the engine's reason; generation n (v1)
//     keeps serving, its pods never scaled down; the environment read
//     names the serving generation and digest, the failed release and the
//     next action in the engine's words; the verdict is openable and Open
//     opens n;
// (b) the owner's redeploy of the verified candidate: when the failed
//     release is an image of the same candidate, the redeploy is accepted,
//     verified, observed healthy, runs the verified image, and the ticket is
//     read and written afterwards; when v3-bad is a newer candidate the
//     redeploy of the environment's last_verified candidate is accepted
//     though superseded (Sean 2026-12-09, DECISIONS item 74; D4 §5.5 as
//     amended): requested_by human, recovery recorded, exactly the image
//     record last_verified names deployed though a newer record of it is
//     present, the policy's rows unchanged; the read's next_action before it
//     redeploy_verified_candidate with image_record and a text naming the
//     serving generation and version and saying leaving it running is valid;
// (e) the exception refuses, with CANDIDATE_SUPERSEDED (or the deploy
//     preconditions' candidate_superseded) and next_action unchanged: an
//     older candidate verified earlier in the environment that is not its
//     last_verified; environment B's last_verified requested for A; the
//     last_verified candidate while no newer release of A failed. The
//     policy's own request of the superseded candidate cannot be provoked on
//     the kernel lane (objection 248); the policy's rows are asserted
//     unchanged instead;
// (c) the record names recovery {initiated_by 'owner', from_generation,
//     to_generation, at}; after the failure the engine starts nothing the
//     owner did not ask for;
// (d) an image that cannot be pulled and a rollout past its deadline on a
//     first release, as M622 (f).
//
// Kernel: the Verifier's service fake kubectl, the scripted builder and the
// fake registry; the serving check on a real cluster is M663's.

import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, test } from 'node:test';

import { sharedFixture } from './harness/gates.mjs';
import { recordExit } from './harness/checks/selection.mjs';
import { advanceClock, tick, tickUntil } from './harness/runs.mjs';
import { withStore } from './harness/store.mjs';
import { attemptsOf, candidateRow, configContent, configure, operationsOf, postDeployExecutions, requestDeployment } from './harness/deploy/kernel.mjs';
import { QNS, freePort } from './harness/deploy/kubernetes.mjs';
import { argsOf, deployService, envRead, nextServiceCandidate, operatorImage, outcomeDetail, serviceContent, serviceFixture, storeCounts, verbOf, verificationOf } from './harness/deploy/kubernetes-service.mjs';

const show = (v) => JSON.stringify(v)?.slice(0, 2500);
const call = (url, method = 'GET', body) =>
  new Promise((resolve) => {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = http.request(url, { method, agent: false, timeout: 5000, headers: data ? { 'content-type': 'application/json', 'content-length': data.length } : {} }, (res) => {
      const c = [];
      res.on('data', (x) => c.push(x));
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(c).toString()) });
        } catch {
          resolve({ status: res.statusCode, body: null });
        }
      });
    });
    req.on('error', (e) => resolve({ status: null, error: e.message }));
    if (data) req.write(data);
    req.end();
  });
const ended = (home, op) => withStore(home, (db) => db.prepare('SELECT "orchestration_stage" FROM "operations" WHERE "id" = ?').get(op)?.orchestration_stage) === 'ended';
const requestsOf = (home, project) => withStore(home, (db) => db.prepare('SELECT * FROM "deployment_requests" WHERE "project" = ? ORDER BY rowid').all(project));
const g1Pods = (kube) => kube.state().pods.filter((p) => p.labels?.['surety.dev/generation'] === '1').map((p) => p.uid).sort();

const H1 = [{ seq: 1, status: 'open', by: 'v1' }, { seq: 2, status: 'in_progress', by: 'v1' }];
const TICKET = { id: 1, title: 'the printer is jammed', status: 'in_progress', history: H1 };
const RESOLVED = { ...TICKET, status: 'resolved', history: [...H1, { seq: 3, status: 'resolved', by: 'v1' }] };
const RESPONSES = { 'GET /tickets/1': { status: 200, body: TICKET }, 'POST /tickets/1/status': { status: 200, body: RESOLVED } };

// v1 verified; then a failing release (`failing`: the next candidate, or a
// second image of the same candidate) whose generation 2 never becomes ready.
async function failedRelease(context, { newer }) {
  const ctx = await serviceFixture(context, { scenario: { responses: RESPONSES }, policy: { observation_cadence: 10, identity_observation_every: 1 } });
  const J = { ctx };
  const { fx, project, kube } = ctx;
  J.img1 = await operatorImage(ctx, ctx.candidate.id, 'v1');
  J.d1 = await deployService(ctx, ctx.candidate.id);
  J.g1PodsBefore = g1Pods(kube);
  J.bad = newer ? await nextServiceCandidate(ctx, 'src/server.mjs', '// ticket v3-bad: readiness 500\n') : ctx.candidate;
  J.img3 = await operatorImage(ctx, J.bad.id, 'v3-bad');
  kube.setScenario({ rollout_by_generation: { 2: 'deadline' } });
  const before = operationsOf(fx.home, project, 'deploy').map((o) => o.id);
  J.request3 = await requestDeployment(fx.engine, project, J.bad.id, 'alpha');
  J.op3 = await tickUntil(fx.engine, project, () => operationsOf(fx.home, project, 'deploy').find((o) => !before.includes(o.id) && ended(fx.home, o.id)), { max: 30, what: 'the failed release ended' });
  for (let i = 0; i < 3; i++) await tick(fx.engine, project);
  J.detail = outcomeDetail(fx.home, J.op3.id);
  J.attempts3 = attemptsOf(fx.home, J.op3.id);
  J.er = (await envRead(ctx)).env;
  J.callsAtFailure = kube.calls().length;
  J.countsAtFailure = storeCounts(ctx);
  J.requestsAtFailure = requestsOf(fx.home, project);
  J.g1PodsAfter = g1Pods(kube);
  J.deployments = kube.deployments().map((d) => d.name);
  J.decisions = withStore(fx.home, (db) => db.prepare('SELECT "kind", "status", "subject_id" FROM "decisions" WHERE "project" = ? ORDER BY rowid').all(project));
  // Open opens n.
  J.relay = await fx.engine.post(`/v1/projects/${project}/environments/alpha/relay`, {});
  const u = J.relay.body?.relay?.url?.replace(/\/$/, '');
  J.identity = u ? await call(`${u}/__surety/identity`) : null;
  J.ticketThroughN = u ? await call(`${u}/tickets/1`) : null;
  await fx.engine.request('DELETE', `/v1/projects/${project}/environments/alpha/relay`);
  // (c) time passes, observations run: the engine starts nothing of its own.
  kube.setScenario({ rollout_by_generation: {} });
  for (let i = 0; i < 2; i++) {
    await advanceClock(fx.engine, 12);
    for (let k = 0; k < 3; k++) await tick(fx.engine, project);
  }
  J.afterIdle = { counts: storeCounts(ctx), writes: kube.calls().slice(J.callsAtFailure).filter((c) => ['apply', 'patch', 'create', 'replace', 'scale'].includes(verbOf(c)) || (verbOf(c) === 'delete')), requests: requestsOf(fx.home, project) };
  return J;
}

describe('M660 (a), (b) superseded, (c) v3-bad a newer candidate: v1 keeps serving; the redeploy of the superseded verified candidate as item 74 rules', () => {
  const shared = sharedFixture();
  let J;
  before(async () => {
    J = await failedRelease(shared.context, { newer: true });
    const { fx, project } = J.ctx;
    // (b) item 74: the owner's redeploy of the verified (now superseded) candidate.
    J.owner = await requestDeployment(fx.engine, project, J.ctx.candidate.id, 'alpha');
    // The request's row is the one whose work item the answer names (a key seen before keeps its row).
    J.ownerRow = requestsOf(fx.home, project).find((r) => r.work_item === J.owner.body?.work_item?.id) ?? null;
    for (let k = 0; k < 3; k++) await tick(fx.engine, project);
    J.erAfterOwner = (await envRead(J.ctx)).env;
    J.requestsAfterOwner = requestsOf(fx.home, project);
  });
  after(() => shared.cleanup());

  test('(a) v3-bad ended failed with the engine\'s reason (rollout_timeout)', (t) => {
    t.diagnostic(`detail ${show(J.detail)}; steps ${show(J.attempts3.at(-1)?.receipt?.steps?.slice(-3))}`);
    assert.equal(J.d1.verification.outcome, 'verified', 'the fixture is live: v1 verified');
    assert.ok([200, 201].includes(J.request3.status), J.request3.text);
    assert.equal(J.detail?.code, 'rollout_timeout', show(J.detail));
    assert.ok(typeof J.detail.reason === 'string' && J.detail.reason.length > 0, 'the engine\'s reason');
    const req = J.requestsAtFailure.find((r) => r.candidate === J.bad.id);
    assert.equal(req?.outcome, 'failed', show(req));
  });

  test('(a) generation 1 keeps serving: its Deployment and pods never scaled down', () => {
    assert.ok(J.deployments.some((d) => /-g1$/.test(d)), show(J.deployments));
    assert.deepEqual(J.g1PodsAfter, J.g1PodsBefore, 'the same pods of generation 1');
  });

  test('(a) the environment read names the serving generation and digest, the failed check and the next action in the engine\'s words', (t) => {
    t.diagnostic(`serving ${show(J.er.serving)}; last_failure ${show(J.er.last_failure)}; next_action ${show(J.er.next_action)}`);
    assert.deepEqual([J.er.serving?.generation, J.er.serving?.image_digest], [1, J.img1.digest]);
    assert.equal(J.er.last_failure?.generation, 2);
    assert.equal(J.er.last_failure?.code, 'rollout_timeout');
    assert.ok(J.er.next_action && typeof J.er.next_action.text === 'string' && J.er.next_action.text.length > 0, show(J.er.next_action));
  });

  test('(a) the verdict is openable (n serves) and Open opens n', (t) => {
    t.diagnostic(`preview ${show(J.er.preview)}; relay ${J.relay.status}; identity ${show(J.identity)}`);
    assert.equal(J.er.preview?.state, 'openable', show(J.er.preview));
    assert.equal(J.relay.status, 201, J.relay.text);
    assert.deepEqual(J.identity?.body, { artifact_digest: J.img1.artifact, version: 'v1' });
    assert.equal(J.ticketThroughN?.body?.id, 1, 'the ticket read through n');
  });

  test('(b) item 74 (Sean 2026-12-09): the read offers the owner\'s redeploy of the superseded verified candidate with its verified image record; the redeploy is accepted, requested_by human', (t) => {
    t.diagnostic(`next_action ${show(J.er.next_action)}; owner ${J.owner.status} ${J.owner.text?.slice(0, 600)}; row ${show(J.ownerRow)}`);
    assert.equal(J.er.next_action?.action, 'redeploy_verified_candidate', show(J.er.next_action));
    assert.equal(J.er.next_action.image_record?.image_digest, J.img1.digest, 'the verified record');
    assert.ok([200, 201].includes(J.owner.status), `accepted though superseded (${J.owner.text})`);
    assert.equal(J.owner.body?.authorization?.status, 'issued', J.owner.text);
    assert.equal(J.ownerRow?.requested_by, 'human');
    assert.equal(J.ownerRow?.candidate, J.ctx.candidate.id);
  });

  test('(c) after the failure the engine starts nothing the owner did not ask for: no request, no operation, no write to the cluster', (t) => {
    t.diagnostic(`writes ${show(J.afterIdle.writes.map((c) => argsOf(c).join(' ')))}`);
    assert.deepEqual(J.afterIdle.counts, J.countsAtFailure);
    assert.deepEqual(J.afterIdle.writes.map((c) => c.argv.join(' ')), []);
    assert.equal(J.afterIdle.requests.length, J.requestsAtFailure.length);
    assert.deepEqual(J.decisions.filter((d) => d.status === 'open' && d.subject_id === J.op3.id), [], 'no question: the release failed');
  });
});

describe('M660 (b), (c) the failed release an image of the same candidate: the owner\'s redeploy of the verified candidate is the recovery', () => {
  const shared = sharedFixture();
  let J;
  before(async () => {
    J = await failedRelease(shared.context, { newer: false });
    const { fx, project, kube } = J.ctx;
    J.callsBeforeOwner = kube.calls().length;
    // The owner's redeploy, carried as far as it goes (each new post-deploy execution recorded passing).
    const before = operationsOf(fx.home, project, 'deploy').map((o) => o.id);
    const seen = new Set(postDeployExecutions(fx.home, J.ctx.candidate.id).map((x) => x.id));
    J.rec = { request: await requestDeployment(fx.engine, project, J.ctx.candidate.id, 'alpha') };
    for (let i = 0; i < 30; i++) {
      for (const x of postDeployExecutions(fx.home, J.ctx.candidate.id)) {
        if (seen.has(x.id)) continue;
        seen.add(x.id);
        await recordExit(fx.engine, x.id, 0).catch(() => null);
      }
      J.rec.operation = operationsOf(fx.home, project, 'deploy').find((o) => !before.includes(o.id)) ?? null;
      if (J.rec.operation && (ended(fx.home, J.rec.operation.id) || verificationOf(fx.home, J.rec.operation.id)?.outcome === 'verified')) break;
      await tick(fx.engine, project);
    }
    J.rec.verification = J.rec.operation ? verificationOf(fx.home, J.rec.operation.id) : null;
    J.rec.stage = J.rec.operation ? withStore(fx.home, (db) => db.prepare('SELECT "orchestration_stage", "outcome_detail" FROM "operations" WHERE "id" = ?').get(J.rec.operation.id)) : null;
    J.rec.attempts = J.rec.operation ? attemptsOf(fx.home, J.rec.operation.id).map((a) => ({ status: a.status, steps: a.receipt?.steps?.map((x) => `${x.step}: ${x.detail}`.slice(0, 160)) })) : null;
    J.rec.decisions = withStore(fx.home, (db) => db.prepare('SELECT "kind", "status", "subject_id" FROM "decisions" WHERE "project" = ? ORDER BY rowid').all(project));
    J.requests = requestsOf(fx.home, project);
    J.healthy = null;
    for (let i = 0; i < 12 && J.healthy?.condition !== 'healthy'; i++) {
      await advanceClock(fx.engine, 12);
      await tick(fx.engine, project);
      J.healthy = (await envRead(J.ctx)).env.observed;
    }
    J.erAfter = (await envRead(J.ctx)).env;
    const appMark = kube.app().length;
    J.relay = await fx.engine.post(`/v1/projects/${project}/environments/alpha/relay`, {});
    const u = J.relay.body?.relay?.url?.replace(/\/$/, '');
    J.read = u ? await call(`${u}/tickets/1`) : null;
    J.write = u ? await call(`${u}/tickets/1/status`, 'POST', { status: 'resolved' }) : null;
    J.appAfter = kube.app().slice(appMark).filter((r) => r.url.startsWith('/tickets/1'));
    await fx.engine.request('DELETE', `/v1/projects/${project}/environments/alpha/relay`);
  });
  after(() => shared.cleanup());

  test('(a) the failure read offers the owner\'s redeploy of the verified candidate in the engine\'s words', (t) => {
    t.diagnostic(`next_action ${show(J.er.next_action)}`);
    assert.equal(J.detail?.code, 'rollout_timeout', show(J.detail));
    assert.equal(J.er.next_action?.action, 'redeploy_verified_candidate', show(J.er.next_action));
    assert.deepEqual(J.er.next_action.body, { candidate: J.ctx.candidate.id, environment: 'alpha' });
    assert.equal(J.er.preview?.state, 'openable');
  });

  test('(b) the owner\'s POST …/deployments of the verified candidate is accepted, verified and observed healthy; it runs the verified image', (t) => {
    t.diagnostic(`request ${J.rec.request.status}; verification ${J.rec.verification?.outcome}; serving ${show(J.erAfter.serving)}; observed ${show(J.healthy)}`);
    t.diagnostic(`operation ${show(J.rec.stage)}; attempts ${show(J.rec.attempts)}; decisions ${show(J.rec.decisions)}; deployments ${show(J.ctx.kube.deployments().map((d) => [d.name, d.spec.template.spec.containers[0].image.slice(-12)]))}`);
    assert.ok([200, 201].includes(J.rec.request.status), J.rec.request.text);
    assert.equal(J.rec.verification?.outcome, 'verified', show(J.rec.verification));
    assert.equal(J.healthy?.condition, 'healthy', show(J.healthy));
    assert.equal(J.erAfter.serving?.image_digest, J.img1.digest, `the recovery runs the verified image ${J.img1.digest}, not the failed one ${J.img3.digest}`);
    assert.equal(J.erAfter.last_failure, null);
  });

  test('(b) the same ticket read and written afterwards', () => {
    assert.equal(J.relay.status, 201, J.relay.text);
    assert.deepEqual(J.read?.body?.history, H1);
    assert.equal(J.write?.body?.status, 'resolved');
    assert.ok(J.appAfter.length >= 2 && J.appAfter.every((r) => r.generation === String(J.erAfter.serving.generation)), show(J.appAfter));
  });

  test('(c) the record names recovery {initiated_by owner, from_generation, to_generation, at}; served on the environment read', (t) => {
    const r = J.requests.filter((x) => x.recovery !== null).map((x) => JSON.parse(x.recovery)).at(-1);
    t.diagnostic(`recovery ${show(r)}; read ${show(J.erAfter.recovery)}`);
    assert.ok(r, 'a recovery is recorded');
    assert.equal(r.initiated_by, 'owner');
    assert.equal(r.from_generation, 2);
    assert.equal(r.to_generation, J.erAfter.serving.generation);
    assert.ok(!Number.isNaN(Date.parse(r.at)), show(r));
    assert.equal(J.erAfter.recovery?.initiated_by, 'owner');
  });

  test('(c) between the failure and the owner\'s request the engine started nothing', () => {
    assert.deepEqual(J.afterIdle.counts, J.countsAtFailure);
    assert.deepEqual(J.afterIdle.writes.map((c) => c.argv.join(' ')), []);
  });
});

const policyRows = (home, project) => withStore(home, (db) => db.prepare(`SELECT * FROM "deployment_requests" WHERE "project" = ? AND "requested_by" = 'policy' ORDER BY rowid`).all(project));
const refusalCode = (res) => (/CANDIDATE_SUPERSEDED/.test(res.text ?? '') ? 'CANDIDATE_SUPERSEDED' : /candidate_superseded/.test(res.text ?? '') ? 'candidate_superseded' : null);

describe('M660 (b), (e) item 74 (Sean 2026-12-09): the owner\'s redeploy of the environment\'s last_verified candidate though superseded; the exception\'s four bounds', () => {
  const shared = sharedFixture();
  const J = {};
  before(async () => {
    const ctx = await serviceFixture(shared.context, { scenario: { responses: RESPONSES, version_by_generation: { 1: 'v2', 2: 'v3', 3: 'v4-bad', 4: 'v3' } }, policy: { observation_cadence: 10, identity_observation_every: 1 } });
    J.ctx = ctx;
    const { fx, project, kube, registry } = ctx;
    // Environment B (beta): another namespace of the same fake cluster.
    const content = configContent({ ...serviceContent(kube, registry, { location: { name: 'mini-b', namespace: QNS } }), access: { method: 'port_forward', local_port: await freePort() } });
    J.beta = await configure(fx.engine, project, 'beta', content);
    const [c1] = ctx.candidates;
    // c1: verified only in beta.
    // (The fake's app answers its version by generation alone, in any namespace: beta's generation 1
    // answers alpha's generation-1 version, so c1's image carries that label.)
    J.imgB = await operatorImage(ctx, c1.id, 'v2', { environment: 'beta' });
    J.dB = await deployService(ctx, c1.id, { environment: 'beta' }).catch((e) => {
      e.message = `beta's deployment of c1: ${e.message} (${show(withStore(fx.home, (db) => ({ ops: db.prepare('SELECT "id", "kind", "orchestration_stage", "outcome_detail" FROM "operations" WHERE "project" = ? AND "kind" = \'deploy\' ORDER BY "seq"').all(project), work: db.prepare('SELECT "id", "kind", "status", "blocker" FROM "work_items" WHERE "project" = ? AND "status" NOT IN (\'complete\', \'cancelled\')').all(project), dec: db.prepare("SELECT \"kind\", \"status\", \"subject_id\" FROM \"decisions\" WHERE \"status\" = 'open'").all() })))})`;
      throw e;
    });
    // c1's image recorded for alpha too (the operator's), never deployed there: a refusal of c1 in
    // alpha is then the exception's bound, not image_not_recorded.
    J.imgB_alpha = await operatorImage(ctx, c1.id, 'v2', { environment: 'alpha' });
    // c2 then c3 verified in alpha (alpha's last_verified c3, generation 2).
    const c2 = await nextServiceCandidate(ctx, 'src/server.mjs', '// ticket v2\n');
    J.img2 = await operatorImage(ctx, c2.id, 'v2');
    J.d2 = await deployService(ctx, c2.id);
    const c3 = await nextServiceCandidate(ctx, 'src/server.mjs', '// ticket v3\n');
    J.img3 = await operatorImage(ctx, c3.id, 'v3');
    J.d3 = await deployService(ctx, c3.id);
    // c4 nominated: c3 superseded, no newer release of alpha failed yet. (e) third bound.
    const c4 = await nextServiceCandidate(ctx, 'src/server.mjs', '// ticket v4-bad: readiness 500\n');
    Object.assign(J, { c1, c2, c3, c4 });
    J.naNoFailBefore = (await envRead(ctx)).env.next_action ?? null;
    J.noFail = await requestDeployment(fx.engine, project, c3.id, 'alpha');
    J.naNoFailAfter = (await envRead(ctx)).env.next_action ?? null;
    // c4 (v4-bad) fails: generation 3 past its deadline; generation 2 (c3, v3) serves.
    J.img4 = await operatorImage(ctx, c4.id, 'v4-bad');
    kube.setScenario({ rollout_by_generation: { 3: 'deadline' } });
    const before4 = operationsOf(fx.home, project, 'deploy').map((o) => o.id);
    J.request4 = await requestDeployment(fx.engine, project, c4.id, 'alpha');
    J.op4 = await tickUntil(fx.engine, project, () => operationsOf(fx.home, project, 'deploy').find((o) => !before4.includes(o.id) && ended(fx.home, o.id)), { max: 30, what: 'the v4-bad release ended' });
    kube.setScenario({ rollout_by_generation: {} });
    for (let i = 0; i < 2; i++) await tick(fx.engine, project);
    J.erFailed = (await envRead(ctx)).env;
    // (e) an older candidate verified earlier in alpha (c2), not its last_verified.
    J.older = await requestDeployment(fx.engine, project, c2.id, 'alpha');
    J.naAfterOlder = (await envRead(ctx)).env.next_action ?? null;
    // (e) beta's last_verified (c1) requested for alpha.
    J.otherEnv = await requestDeployment(fx.engine, project, c1.id, 'alpha');
    J.naAfterOther = (await envRead(ctx)).env.next_action ?? null;
    // A newer image record of c3 present (the recovery must deploy the verified one).
    J.img3b = await operatorImage(ctx, c3.id, 'v3b');
    J.naAfterNewer = (await envRead(ctx)).env.next_action ?? null;
    // (b) the owner's redeploy of alpha's last_verified (c3).
    J.policyBefore = policyRows(fx.home, project);
    J.callsBefore = kube.calls().length;
    // A refusal (the old behaviour) is recorded for the tests, not thrown here.
    J.rec = await deployService(ctx, c3.id).catch((e) => ({ error: e.message, request: { status: null, text: e.message, body: null }, operation: null, verification: null }));
    J.recRow = requestsOf(fx.home, project).filter((r) => r.candidate === c3.id).at(-1);
    J.frozen = J.rec.operation ? (withStore(fx.home, (db) => JSON.parse(db.prepare('SELECT "finalizer_inputs" FROM "operations" WHERE "id" = ?').get(J.rec.operation.id).finalizer_inputs ?? 'null'))?.image ?? null) : null;
    J.applied = kube.calls().slice(J.callsBefore).filter((c) => verbOf(c) === 'apply').map((c) => c.stdin);
    J.healthy = null;
    for (let i = 0; i < 12 && J.healthy?.condition !== 'healthy'; i++) {
      await advanceClock(fx.engine, 12);
      await tick(fx.engine, project);
      J.healthy = (await envRead(ctx)).env.observed;
    }
    J.erAfter = (await envRead(ctx)).env;
    J.policyAfter = policyRows(fx.home, project);
    J.relay = await fx.engine.post(`/v1/projects/${project}/environments/alpha/relay`, {});
    const u = J.relay.body?.relay?.url?.replace(/\/$/, '');
    const mark = kube.app().length;
    J.read = u ? await call(`${u}/tickets/1`) : null;
    J.write = u ? await call(`${u}/tickets/1/status`, 'POST', { status: 'resolved' }) : null;
    J.appAfter = kube.app().slice(mark).filter((r) => r.url.startsWith('/tickets/1'));
    await fx.engine.request('DELETE', `/v1/projects/${project}/environments/alpha/relay`);
  });
  after(() => shared.cleanup());

  test('the fixture: c1 verified only in beta; c2 then c3 verified in alpha; c4 (v4-bad) failed rollout_timeout with c3\'s generation 2 serving', (t) => {
    t.diagnostic(`serving ${show(J.erFailed.serving)}; last_failure ${show(J.erFailed.last_failure)}`);
    assert.equal(J.dB.verification?.outcome, 'verified');
    assert.equal(J.d2.verification?.outcome, 'verified');
    assert.equal(J.d3.verification?.outcome, 'verified');
    assert.equal(outcomeDetail(J.ctx.fx.home, J.op4.id)?.code, 'rollout_timeout');
    assert.deepEqual([J.erFailed.serving?.generation, J.erFailed.serving?.image_digest], [2, J.img3.digest]);
    assert.equal(J.erFailed.last_failure?.generation, 3);
  });

  test('(b) the read before the redeploy: next_action redeploy_verified_candidate, image_record {id, image_digest, version} the verified record, text naming the serving generation and version and that leaving it running is a valid choice', (t) => {
    const na = J.erFailed.next_action;
    t.diagnostic(`next_action ${show(na)}`);
    assert.equal(na?.action, 'redeploy_verified_candidate', show(na));
    assert.equal(na.image_record?.image_digest, J.img3.digest, 'the record last_verified names');
    assert.equal(na.image_record?.id, J.img3.record.id);
    assert.equal(na.image_record?.version, 'v3');
    assert.match(na.text ?? '', /generation 2\b/, 'names the serving generation');
    assert.match(na.text ?? '', /\bv3\b/, 'names the serving version');
    assert.match(na.text ?? '', /valid/i, 'states that leaving it running is a valid choice (the engine\'s sentence quoted in the report)');
  });

  test('(b) accepted though superseded: authorized, requested_by human, verified, observed healthy', (t) => {
    t.diagnostic(`request ${J.rec.request.status}; ${J.rec.error ?? ''}; row ${show(J.recRow)}; verification ${J.rec.verification?.outcome}; observed ${show(J.healthy)}`);
    assert.ok([200, 201].includes(J.rec.request.status), J.rec.request.text);
    assert.equal(J.rec.request.body?.authorization?.status, 'issued');
    assert.equal(J.recRow?.requested_by, 'human');
    assert.equal(J.rec.verification?.outcome, 'verified', show(J.rec.verification));
    assert.equal(J.healthy?.condition, 'healthy', show(J.healthy));
  });

  test('(b) exactly the image record last_verified names deployed, though a newer record of the candidate is present', (t) => {
    t.diagnostic(`frozen ${show(J.frozen)}; newer ${J.img3b.digest}`);
    assert.notEqual(J.img3b.digest, J.img3.digest);
    assert.equal(J.frozen?.image_digest, J.img3.digest);
    assert.equal(J.frozen?.record, J.img3.record.id);
    assert.ok(J.applied.length === 1 && J.applied[0].includes(J.img3.digest) && !J.applied[0].includes(J.img3b.digest), 'the applied Deployment runs the verified digest');
    assert.equal(J.erAfter.serving?.image_digest, J.img3.digest);
  });

  test('(c) the record names recovery {initiated_by owner, from_generation, to_generation, at}', (t) => {
    const r = JSON.parse(J.recRow?.recovery ?? 'null');
    t.diagnostic(`recovery ${show(r)}`);
    assert.equal(r?.initiated_by, 'owner');
    assert.equal(r.from_generation, 3);
    assert.equal(r.to_generation, J.erAfter.serving.generation);
    assert.ok(!Number.isNaN(Date.parse(r.at)));
  });

  test('(b) the policy\'s rows unchanged by the exception (M652 (d)(e)); the ticket read and written afterwards', () => {
    assert.deepEqual(J.policyAfter, J.policyBefore);
    assert.equal(J.relay.status, 201, J.relay.text);
    assert.equal(J.read?.status, 200);
    assert.equal(J.write?.body?.status, 'resolved');
    assert.ok(J.appAfter.length >= 2 && J.appAfter.every((x) => x.generation === String(J.erAfter.serving.generation)), show(J.appAfter));
  });

  const refused = (what, res, before, after) => (t) => {
    t.diagnostic(`${what}: ${res.status} ${res.text?.slice(0, 500)}; code ${refusalCode(res)}`);
    assert.equal(res.status, 409, res.text);
    assert.ok(refusalCode(res) !== null, `refused CANDIDATE_SUPERSEDED or candidate_superseded (${res.text})`);
    assert.deepEqual(after, before, 'next_action unchanged');
  };
  test('(e) an older candidate verified earlier in alpha, not its last_verified (c2): refused, next_action unchanged', (t) => refused('older', J.older, J.erFailed.next_action ?? null, J.naAfterOlder)(t));
  test('(e) beta\'s last_verified (c1) requested for alpha: refused, next_action unchanged', (t) => refused('other environment', J.otherEnv, J.naAfterOlder, J.naAfterOther)(t));
  test('(e) alpha\'s last_verified (c3) while no newer release of alpha failed: refused, next_action unchanged', (t) => refused('no failure', J.noFail, J.naNoFailBefore, J.naNoFailAfter)(t));
  test('(e) a newer image record of the verified candidate does not change what the redeploy offers (the verified record stays named)', () => {
    assert.deepEqual(J.naAfterNewer, J.erFailed.next_action);
  });
});

describe('M660 (d) an image that cannot be pulled and a rollout past its deadline, on a first release, as M622 (f)', () => {
  const shared = sharedFixture();
  const R = {};
  before(async () => {
    for (const [rollout, code] of [['image_pull', 'image_pull_failed'], ['deadline', 'rollout_timeout']]) {
      const ctx = await serviceFixture(shared.context, { scenario: { rollout } });
      const { fx, project } = ctx;
      await operatorImage(ctx, ctx.candidate.id, 'v1');
      const request = await requestDeployment(fx.engine, project, ctx.candidate.id, 'alpha');
      const op = await tickUntil(fx.engine, project, () => {
        const o = operationsOf(fx.home, project, 'deploy').at(-1);
        return o && (ended(fx.home, o.id) || withStore(fx.home, (db) => db.prepare('SELECT 1 FROM "decisions" WHERE "subject_id" = ? LIMIT 1').get(o.id))) ? o : undefined;
      }, { max: 30, what: `the ${rollout} release decided` });
      for (let i = 0; i < 3; i++) await tick(fx.engine, project);
      R[code] = { request, op, attempts: attemptsOf(fx.home, op.id), read: (await envRead(ctx)).env, decisions: withStore(fx.home, (db) => db.prepare('SELECT "kind", "status", "subject_id" FROM "decisions" WHERE "project" = ?').all(project)), candidate: candidateRow(fx.home, ctx.candidate.id) };
    }
  });
  after(() => shared.cleanup());

  for (const code of ['image_pull_failed', 'rollout_timeout']) {
    test(`(d) ${code}: recorded as the environment's condition, the engine's decision raised, nothing reads healthy`, (t) => {
      const r = R[code];
      t.diagnostic(`conditions ${show(r.read.conditions)}; status ${show(r.read.status)}; decisions ${show(r.decisions)}; last step ${show(r.attempts[0]?.receipt?.steps?.at(-1))}`);
      assert.equal(r.request.status, 201, r.request.text);
      const c = r.read.conditions.filter((x) => x?.code).at(-1);
      assert.equal(c?.code, code, show(r.read.conditions));
      assert.equal(r.read.status?.phase, 'failed', show(r.read.status));
      assert.ok(r.attempts[0].receipt.steps.some((s) => new RegExp(`^${code}`).test(s.detail)), show(r.attempts[0].receipt.steps));
      const d = r.decisions.filter((x) => x.subject_id === r.op.id && x.status === 'open');
      assert.deepEqual(d.map((x) => x.kind), ['rollout_partial'], show(r.decisions));
      assert.notEqual(r.read.observed?.condition, 'healthy', show(r.read.observed));
      assert.notEqual(r.candidate.progress, 'alpha_deployed');
    });
  }
});
