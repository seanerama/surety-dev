// M623, teardown ownership and reconciliation (slice 51; kernel lane). The
// M7 plan §3c M623 (DRAFT 1); D4 §2.5, §6; SHAPES.md (kubernetes) §3;
// M611 (e) and the owner's ruling S3 of 2026-10-28 (teardown removes any
// claim of current availability; history kept); contract/kubernetes.json;
// SEAM.md §§582, 588.
//
// (a) teardown of a deployed generation: exactly the three objects deleted
//     by name and label selector with a UID precondition; the relay
//     stopped; the candidate's availability withdrawn; history kept;
// (b) an unlabelled object of the same name and a foreign object beside
//     it: both untouched, asserted by listing after;
// (c) reconcile after an interrupted deploy: applied | absent | partial |
//     conflicting from the three objects and the rollout, a foreign
//     same-name object read as conflicting; the operation finalized from
//     the read, never assumed;
// (d) the API unreachable during reconcile: unknown, never success; a
//     decision raised;
// (e) the namespace: never deleted, in any case.

import assert from 'node:assert/strict';
import net from 'node:net';
import { after, before, describe, test } from 'node:test';

import { sharedFixture } from './harness/gates.mjs';
import { eventsOfType } from './harness/journal.mjs';
import { tick, tickUntil } from './harness/runs.mjs';
import { withStore } from './harness/store.mjs';
import { artifactsOf, attemptsOf, candidateRow, operationsOf, qualifyByFixture, requestDeployment, roundsOf, verificationsOf } from './harness/deploy/kernel.mjs';
import {
  FOREIGN_UID,
  KUBERNETES,
  NS,
  deployedToAlpha,
  envRead,
  finalizedOf,
  foreignConfigMap,
  kubeFixture,
  kubeProject,
  namespaceWrites,
  objectBase,
  verbOf,
} from './harness/deploy/kubernetes.mjs';

const all = (home, sql, ...params) => withStore(home, (db) => db.prepare(sql).all(...params));
const decisionsOf = (home, project) => all(home, 'SELECT "id", "kind", "status", "subject_type", "subject_id" FROM "decisions" WHERE "project" = ? ORDER BY rowid', project);
const connects = (port) =>
  new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port });
    s.once('connect', () => {
      s.destroy();
      resolve(true);
    });
    s.once('error', () => resolve(false));
  });
const rawPathOf = (c) => c.argv[c.argv.indexOf('--raw') + 1];
const lastRead = (attempt) => attempt.reconciliation_reads.at(-1);

async function untilDecided(fx, project, op, { max = 20 } = {}) {
  return tickUntil(fx.engine, project, () => (decisionsOf(fx.home, project).some((d) => d.subject_id === op() && d.status === 'open') ? true : undefined), { max, what: 'a decision on the operation' });
}

describe('M623 (a), (e) the teardown of a deployed generation', () => {
  const shared = sharedFixture();
  const J = {};
  before(async () => {
    const { fx, kube } = await kubeFixture(shared.context, { objects: [foreignConfigMap()] });
    Object.assign(J, { fx, kube });
    J.ctx = await kubeProject(fx, kube);
    J.d = await deployedToAlpha(J.ctx);
    J.ours = Object.fromEntries(kube.state().objects.filter((o) => o.name.startsWith(J.d.base)).map((o) => [`${o.kind}/${o.name}`, o.uid]));
    J.relay = await fx.engine.post(`/v1/projects/${J.ctx.project}/environments/alpha/relay`, {});
    J.relayPort = J.relay.body?.relay?.port;
    J.relayUp = J.relayPort ? await connects(J.relayPort) : false;
    J.mark = kube.calls().length;
    J.teardown = await fx.engine.post(`/v1/projects/${J.ctx.project}/environments/alpha/teardown`, {});
    J.op = await tickUntil(fx.engine, J.ctx.project, () => operationsOf(fx.home, J.ctx.project, 'teardown').find((o) => finalizedOf(fx.home, o.id)), { max: 16, what: 'the teardown finalized' });
    J.calls = kube.calls().slice(J.mark);
    J.after = kube.state();
    J.read = await envRead(fx.engine, J.ctx.project);
    J.relayAfter = J.relayPort ? await connects(J.relayPort) : null;
    J.candidate = candidateRow(fx.home, J.ctx.candidate.id);
    J.withdrawn = eventsOfType(fx.home, 'candidate.alpha_withdrawn').filter((e) => e.subject?.candidate === J.ctx.candidate.id);
    J.deployOp = operationsOf(fx.home, J.ctx.project, 'deploy').at(-1);
    J.round = roundsOf(fx.home, J.deployOp.id).at(-1);
    J.verifications = verificationsOf(fx.home, J.round.id);
    J.artifacts = artifactsOf(fx.home, J.ctx.project);
    J.attempts = attemptsOf(fx.home, J.op.id);
    J.allCalls = kube.calls();
  });
  after(() => shared.cleanup());

  test('(a) exactly the three objects deleted, each by its name with its UID as the precondition, after a read by label selector', () => {
    assert.equal(J.teardown.status, 202, J.teardown.text);
    const deletes = J.calls.filter((c) => verbOf(c) === 'delete');
    assert.equal(deletes.length, 3, deletes.map((c) => c.argv.join(' ')).join('\n'));
    const deleted = {};
    for (const c of deletes) {
      const m = /^\/apis?\/(?:apps\/)?v1\/namespaces\/([^/]+)\/(configmaps|deployments|services)\/([^/]+)$/.exec(rawPathOf(c));
      assert.ok(m, `a delete of one named object (${c.argv.join(' ')})`);
      assert.equal(m[1], NS);
      const kind = { configmaps: 'ConfigMap', deployments: 'Deployment', services: 'Service' }[m[2]];
      deleted[`${kind}/${m[3]}`] = JSON.parse(c.stdin).preconditions?.uid;
    }
    assert.deepEqual(deleted, J.ours, 'each of ours, by name, its UID the precondition');
    const selected = J.calls.filter((c) => verbOf(c) === 'get' && c.argv.includes('-l'));
    assert.ok(selected.some((c) => c.argv[c.argv.indexOf('-l') + 1].includes(`surety.dev/environment=${J.ctx.env.id}`)), 'the objects were read by their label selector');
  });

  test('(a) the teardown finalized from its reconcile read (applied); the foreign object remains', () => {
    assert.equal(J.attempts.at(-1).receipt.result, 'issued');
    assert.equal(lastRead(J.attempts.at(-1)).result, 'applied');
    assert.deepEqual(J.after.objects.map((o) => `${o.namespace}/${o.kind}/${o.name}/${o.uid}`), [`${NS}/ConfigMap/someone-elses/${FOREIGN_UID}`]);
  });

  test('(a) the relay stopped', () => {
    assert.equal(J.relay.status, 201, J.relay.text);
    assert.equal(J.relayUp, true, 'the relay served before');
    assert.equal(J.read.relay, null);
    assert.equal(J.relayAfter, false, 'nothing listens on the relay\'s port after');
  });

  test('(a) the candidate\'s availability withdrawn; its history kept', () => {
    assert.equal(J.candidate.progress, 'developing');
    assert.equal(J.withdrawn.length, 1);
    assert.deepEqual([J.withdrawn[0].payload.from, J.withdrawn[0].payload.to, J.withdrawn[0].payload.operation], ['alpha_deployed', 'developing', J.op.id]);
    assert.equal(J.read.running, null, 'nothing running');
    assert.equal(J.deployOp.id, J.d.operation.id, 'the deploy operation is kept');
    assert.equal(J.deployOp.status, J.d.operation.status);
    assert.equal(J.verifications.at(-1)?.outcome, 'verified', 'its verification is kept');
    assert.ok(J.artifacts.some((a) => a.digest === J.d.operation.subject.artifact_digest), 'its artifact record is kept');
    assert.ok(J.read.last_verified, 'last_verified is kept');
  });

  test('(e) the namespace never deleted: no namespace write in any call of the file', () => {
    assert.deepEqual(namespaceWrites(J.allCalls).map((c) => c.argv.join(' ')), []);
    assert.ok(!J.allCalls.some((c) => verbOf(c) === 'delete' && !/\/namespaces\/[^/]+\/(configmaps|deployments|services)\//.test(rawPathOf(c) ?? '')), 'every delete names one object within the namespace');
  });
});

describe('M623 (b), (c), (d) what is not the engine\'s, an interrupted deploy, an unreachable API', () => {
  const shared = sharedFixture();
  const J = {};
  before(async () => {
    const { fx, kube } = await kubeFixture(shared.context, { objects: [foreignConfigMap()] });
    Object.assign(J, { fx, kube });
    // (b) deployed, then our Service replaced by an unlabelled one of the same name.
    const b = await kubeProject(fx, kube, { name: 'shared' });
    const d = await deployedToAlpha(b);
    const st = kube.state();
    const svc = st.objects.find((o) => o.kind === 'Service' && o.name === d.base);
    J.sameName = { ...svc, uid: '22222222-2222-4222-8222-222222222222', labels: { app: 'theirs' } };
    st.objects = st.objects.filter((o) => o !== svc).concat([J.sameName]);
    kube.setState(st);
    J.mark = kube.calls().length;
    J.bTeardown = await fx.engine.post(`/v1/projects/${b.project}/environments/shared/teardown`, {});
    const bOp = () => operationsOf(fx.home, b.project, 'teardown').at(-1)?.id;
    await untilDecided(fx, b.project, bOp);
    J.bCalls = kube.calls().slice(J.mark);
    J.bAfter = kube.state().objects;
    J.bOp = operationsOf(fx.home, b.project, 'teardown').at(-1);
    J.bAttempt = attemptsOf(fx.home, J.bOp.id).at(-1);
    J.bDecisions = decisionsOf(fx.home, b.project).filter((x) => x.subject_id === J.bOp.id);
    J.bBase = d.base;

    // (c) an interrupted deploy: the ConfigMap applied, then the connection lost.
    const c = await kubeProject(fx, kube, { name: 'interrupted' });
    await qualifyByFixture(fx.engine, { adapter: 'kubernetes' });
    kube.setScenario({ apply_fails: 'after_configmap' });
    J.cRequest = await requestDeployment(fx.engine, c.project, c.candidate.id, 'interrupted');
    const cOp = () => operationsOf(fx.home, c.project, 'deploy').at(-1)?.id;
    await untilDecided(fx, c.project, cOp);
    kube.setScenario({ apply_fails: null });
    J.cOp = operationsOf(fx.home, c.project, 'deploy').at(-1);
    J.cAttempt = attemptsOf(fx.home, J.cOp.id).at(-1);
    J.cDecisions = decisionsOf(fx.home, c.project).filter((x) => x.subject_id === J.cOp.id);
    J.cBase = objectBase(c.env.id, attemptsOf(fx.home, J.cOp.id).at(-1).deployment_generation);

    // (c) a foreign object already bearing the generation's name.
    const f = await kubeProject(fx, kube, { name: 'taken' });
    const fBase = objectBase(f.env.id, 1);
    const st2 = kube.state();
    st2.objects.push({ namespace: NS, kind: 'Service', name: fBase, uid: '33333333-3333-4333-8333-333333333333', labels: { app: 'theirs' }, annotations: {} });
    kube.setState(st2);
    J.fRequest = await requestDeployment(fx.engine, f.project, f.candidate.id, 'taken');
    J.fOp = await tickUntil(fx.engine, f.project, () => operationsOf(fx.home, f.project, 'deploy').find((o) => o.orchestration_stage === 'ended'), { max: 12, what: 'the deploy into a name in use ended' });
    J.fAttempt = attemptsOf(fx.home, J.fOp.id).at(-1);
    J.fForeign = kube.state().objects.find((o) => o.uid === '33333333-3333-4333-8333-333333333333');
    J.fApplied = kube.applied().filter((o) => o.name.startsWith(fBase));

    // (c) an apply that reached nothing (the connection refused before any object).
    const a = await kubeProject(fx, kube, { name: 'nothing' });
    kube.setScenario({ apply_fails: 'unreachable' });
    J.aRequest = await requestDeployment(fx.engine, a.project, a.candidate.id, 'nothing');
    J.aAttempt = await tickUntil(fx.engine, a.project, () => {
      const o = operationsOf(fx.home, a.project, 'deploy').at(-1);
      const at = o ? attemptsOf(fx.home, o.id).at(-1) : undefined;
      return at?.reconciliation_reads?.length ? at : undefined;
    }, { max: 16, what: 'the reconcile read of an apply that reached nothing' });
    kube.setScenario({ apply_fails: null });
    J.aOp = operationsOf(fx.home, a.project, 'deploy').at(-1);
    J.aBase = objectBase(a.env.id, J.aAttempt.deployment_generation);

    // (d) the API unreachable when the reconcile reads.
    const u = await kubeProject(fx, kube, { name: 'unreachable' });
    kube.setScenario({ apply_fails: 'after_configmap_unreachable' });
    J.uRequest = await requestDeployment(fx.engine, u.project, u.candidate.id, 'unreachable');
    const uOp = () => operationsOf(fx.home, u.project, 'deploy').at(-1)?.id;
    await untilDecided(fx, u.project, uOp);
    J.uOp = operationsOf(fx.home, u.project, 'deploy').at(-1);
    J.uAttempt = attemptsOf(fx.home, J.uOp.id).at(-1);
    J.uDecisions = decisionsOf(fx.home, u.project).filter((x) => x.subject_id === J.uOp.id);
    J.uRead = await envRead(fx.engine, u.project, 'unreachable');
    J.uFinalized = finalizedOf(fx.home, J.uOp.id);
    // Reachable again, a foreign Deployment now bearing the generation's
    // name beside its ConfigMap: the reconcile reads what is there.
    J.uBase = objectBase(u.env.id, J.uAttempt.deployment_generation);
    const st3 = kube.state();
    st3.objects.push({ namespace: NS, kind: 'Deployment', name: J.uBase, uid: '44444444-4444-4444-8444-444444444444', labels: { app: 'theirs' }, annotations: {}, spec: { template: { metadata: { labels: {} }, spec: { containers: [{ name: 'x', image: 'x', command: ['x'] }] } } } });
    kube.setState(st3);
    kube.setCluster({ reachable: true });
    for (let i = 0; i < 6; i++) await tick(fx.engine, u.project);
    J.uOpAfter = operationsOf(fx.home, u.project, 'deploy').at(-1);
    J.uAttemptAfter = attemptsOf(fx.home, J.uOp.id).at(-1);
    J.uForeign = kube.state().objects.find((o) => o.uid === '44444444-4444-4444-8444-444444444444');
    J.allCalls = kube.calls();
  });
  after(() => shared.cleanup());

  test('(b) the unlabelled object of the same name and the foreign object: both untouched, by listing after', () => {
    assert.equal(J.bTeardown.status, 202, J.bTeardown.text);
    const left = J.bAfter.map((o) => `${o.kind}/${o.name}/${o.uid}`);
    assert.ok(left.includes(`Service/${J.bBase}/${J.sameName.uid}`), `the same-named unlabelled Service is left (${JSON.stringify(left)})`);
    assert.ok(left.includes(`ConfigMap/someone-elses/${FOREIGN_UID}`), 'the foreign ConfigMap is left');
    assert.deepEqual(J.bAfter.find((o) => o.uid === J.sameName.uid).labels, { app: 'theirs' });
    assert.ok(!left.some((o) => o.startsWith(`Deployment/${J.bBase}/`) || o.startsWith(`ConfigMap/${J.bBase}-artifact/`)), 'ours are gone');
    const deletes = J.bCalls.filter((c) => verbOf(c) === 'delete').map(rawPathOf);
    assert.ok(!deletes.some((p) => p.endsWith(`/services/${J.bBase}`)), `no delete of the same-named Service (${JSON.stringify(deletes)})`);
    assert.ok(!deletes.some((p) => p.endsWith('/someone-elses')));
  });

  test('(c) the teardown\'s reconcile reads the same-named object as conflicting; a decision raised; never applied', () => {
    const r = lastRead(J.bAttempt);
    assert.equal(r.result, 'conflicting', JSON.stringify(r));
    assert.ok(r.read.inventory.some((e) => e.resource === `foreign:service/${J.bBase}`), JSON.stringify(r.read.inventory));
    assert.notEqual(J.bOp.status, 'succeeded');
    assert.ok(J.bDecisions.some((x) => x.status === 'open'), JSON.stringify(J.bDecisions));
  });

  test('(c) an interrupted deploy: the receipt uncertain, the reconcile read partial (the ConfigMap alone), the operation partial from that read; a decision raised', () => {
    assert.equal(J.cRequest.status, 201, J.cRequest.text);
    assert.equal(J.cAttempt.receipt.result, 'uncertain');
    const r = lastRead(J.cAttempt);
    assert.equal(r.result, 'partial', JSON.stringify(r));
    assert.ok(KUBERNETES.reconcile_outcomes.includes(r.result));
    assert.equal(r.read.complete, true);
    assert.deepEqual(r.read.inventory.map((e) => [e.resource, e.state]), [[`configmap/${J.cBase}-artifact`, 'present']]);
    assert.equal(J.cOp.status, 'partial', 'the operation as the read found it, not as the receipt claimed');
    assert.equal(J.cAttempt.status, 'reconciled_partial');
    assert.deepEqual(J.cDecisions.filter((x) => x.status === 'open').map((x) => x.kind), ['rollout_partial']);
  });

  test('(c) an apply that reached nothing: the receipt uncertain, the reconcile read absent, never applied', () => {
    assert.equal(J.aRequest.status, 201, J.aRequest.text);
    assert.equal(J.aAttempt.receipt.result, 'uncertain');
    const r = lastRead(J.aAttempt);
    assert.equal(r.result, 'absent', JSON.stringify(r));
    assert.ok(!r.read.inventory.some((e) => e.resource.includes(J.aBase)), JSON.stringify(r.read.inventory));
    assert.notEqual(J.aOp.status, 'succeeded');
  });

  test('(c) a foreign object already bearing the generation\'s name: never applied over (the deploy refused before any apply); it stays', () => {
    assert.equal(J.fRequest.status, 201, J.fRequest.text);
    assert.equal(J.fAttempt?.receipt?.result, 'refused', JSON.stringify(J.fAttempt?.receipt));
    assert.match(J.fAttempt.receipt.steps.at(-1).detail, /name in use/);
    assert.deepEqual(J.fApplied, [], 'nothing of the generation applied');
    assert.notEqual(J.fOp.status, 'succeeded');
    assert.ok(J.fForeign, 'the foreign object stays');
    assert.deepEqual(J.fForeign.labels, { app: 'theirs' });
  });

  test('(c) after an interrupted deploy, a foreign object bearing the generation\'s name is read conflicting; the operation never applied; the object stays', () => {
    const r = lastRead(J.uAttemptAfter);
    assert.equal(r.result, 'conflicting', JSON.stringify(r));
    assert.ok(r.read.inventory.some((e) => e.resource === `foreign:deployment/${J.uBase}`), JSON.stringify(r.read.inventory));
    assert.notEqual(J.uOpAfter.status, 'succeeded');
    assert.ok(J.uForeign, 'the foreign Deployment stays');
  });

  test('(d) the API unreachable during reconcile: unknown, never success; a decision raised; not finalized', () => {
    assert.equal(J.uRequest.status, 201, J.uRequest.text);
    const r = lastRead(J.uAttempt);
    assert.equal(r.result, 'unknown', JSON.stringify(r));
    assert.equal(r.read.complete, false);
    assert.equal(r.read.failure?.code, 'cluster_unreachable');
    assert.notEqual(J.uOp.status, 'succeeded');
    assert.equal(J.uFinalized, false);
    assert.ok(J.uDecisions.some((x) => x.status === 'open'), JSON.stringify(J.uDecisions));
    assert.ok(J.uRead.conditions.some((c) => c?.code === 'cluster_unreachable'), JSON.stringify(J.uRead.conditions));
    assert.notEqual(J.uRead.observed?.condition, 'healthy');
  });

  test('(e) the namespace never deleted, in any case', () => {
    assert.deepEqual(namespaceWrites(J.allCalls).map((c) => c.argv.join(' ')), []);
  });
});
