// M659, upgrade to v2: make-before-break, one migration (slice 53; kernel
// lane). The M7 plan §3n M659 (DRAFT 1, the driver, 2026-12-05); D4 §5.2;
// the director brief's step "Upgrade to v2".
//
// (a) deploying v2 (the next candidate, a distinct image digest) makes the
//     new generation available before the old one is removed: over the
//     fake kubectl's ready timeline (one sample before and after every
//     call) no interval after v1 was ready has zero ready pods, and the
//     delete of v1's Deployment comes after v2's pods are ready; the
//     Deployment's strategy maxUnavailable 0; the running version read
//     through /__surety/identity is v2's;
// (b) v2's additive migration applied once: the schema the app reports
//     (its migration probe) names 0002 once; the v1 ticket read with its
//     ordered history, the new field written, both history entries kept;
// (c) a repeat reconciliation leaves one effective rollout: no apply or
//     patch after it, one v2 Deployment with the same pods, the schema
//     unchanged;
// (d) a v1 pod still running beside v2's schema reads the ticket (kernel:
//     the scripted v1 answers through the relay while v2 rolls out).
//
// Kernel: the Verifier's service fake kubectl (its ready timeline), the
// scripted builder and the fake registry; the scripted service's answers
// stand for the ticket service (the real migration is M663's).

import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, test } from 'node:test';

import { sharedFixture } from './harness/gates.mjs';
import { recordExit } from './harness/checks/selection.mjs';
import { advanceClock, requestTick, tick, tickUntil } from './harness/runs.mjs';
import { withStore } from './harness/store.mjs';
import { operationsOf, postDeployExecutions, requestDeployment } from './harness/deploy/kernel.mjs';
import { argsOf, deployService, envRead, nextServiceCandidate, operatorImage, serviceFixture, setPodsReady, verbOf, verificationOf } from './harness/deploy/kubernetes-service.mjs';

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

const H1 = [{ seq: 1, status: 'open', by: 'v1' }, { seq: 2, status: 'in_progress', by: 'v1' }];
const T1 = { id: 1, title: 'the printer is jammed', status: 'in_progress', history: H1 };
const T2 = { ...T1, priority: null };
const T2P = { ...T1, priority: 'high', history: [...H1, { seq: 3, field: 'priority', value: 'high', by: 'v2' }] };
const SCHEMA1 = { version: 1, applied: ['0001_tickets'] };
const SCHEMA2 = { version: 2, applied: ['0001_tickets', '0002_priority'] };

describe('M659 upgrade to v2: make-before-break, one migration', () => {
  const shared = sharedFixture();
  const J = {};
  before(async () => {
    const ctx = await serviceFixture(shared.context, {
      scenario: {
        version_by_generation: { 1: 'v1', 2: 'v2' },
        schema_by_generation: { 1: SCHEMA1, 2: SCHEMA2 },
        responses_by_generation: { 1: { 'GET /tickets/1': { status: 200, body: T1 } }, 2: { 'GET /tickets/1': { status: 200, body: T2 }, 'POST /tickets/1/priority': { status: 200, body: T2P } } },
      },
      policy: { observation_cadence: 10, identity_observation_every: 1 },
    });
    J.ctx = ctx;
    const { fx, project, kube } = ctx;
    J.img1 = await operatorImage(ctx, ctx.candidate.id, 'v1');
    J.d1 = await deployService(ctx, ctx.candidate.id);
    J.er1 = (await envRead(ctx)).env;
    // v2: the next candidate (its code changed), its own image.
    const v2 = await nextServiceCandidate(ctx, 'src/server.mjs', '// ticket v2: 0002_priority\n');
    J.v2 = v2;
    J.img2 = await operatorImage(ctx, v2.id, 'v2');
    // The relay to what serves (v1), open before the rollout.
    J.relay1 = await fx.engine.post(`/v1/projects/${project}/environments/alpha/relay`, {});
    J.relay1Url = J.relay1.body?.relay?.url?.replace(/\/$/, '');
    // (a) v2 held progressing while the effect reads it; v1 serves meanwhile.
    kube.setScenario({ rollout_by_generation: { 2: 'progressing' } });
    J.callsBefore2 = kube.calls().length;
    const before2 = operationsOf(fx.home, project, 'deploy').map((o) => o.id);
    J.request2 = await requestDeployment(fx.engine, project, v2.id, 'alpha');
    await requestTick(fx.engine, project);
    for (let i = 0; i < 60 && !kube.deployments().some((d) => /-g2$/.test(d.name)); i++) await new Promise((r) => setTimeout(r, 250));
    await new Promise((r) => setTimeout(r, 1500));
    J.during = { deployments: kube.deployments().map((d) => d.name), env: (await envRead(ctx)).env };
    // (d) v1 still running beside v2's (applied) schema reads the ticket.
    J.v1Read = J.relay1Url ? await call(`${J.relay1Url}/tickets/1`) : null;
    J.appDuring = kube.app().filter((r) => r.url === '/tickets/1');
    await fx.engine.request('DELETE', `/v1/projects/${project}/environments/alpha/relay`);
    setPodsReady(kube, 2);
    kube.setScenario({ rollout_by_generation: {} });
    J.op2 = await tickUntil(fx.engine, project, () => operationsOf(fx.home, project, 'deploy').find((o) => !before2.includes(o.id)), { max: 16, what: 'the v2 operation' });
    const ex = await tickUntil(fx.engine, project, () => postDeployExecutions(fx.home, v2.id)[0], { max: 30, what: 'v2\'s behaviour check' });
    await recordExit(fx.engine, ex.id, 0);
    await tickUntil(fx.engine, project, () => (verificationOf(fx.home, J.op2.id)?.outcome === 'verified' ? true : undefined), { max: 20, what: 'v2 verified' });
    // (a) complete: v1 removed once v2 is verified (since d231acaa the removal may come at a later tick than the verification).
    await tickUntil(fx.engine, project, () => (kube.deployments().some((d) => /-g1$/.test(d.name)) ? undefined : true), { max: 16, what: 'v1 removed after v2 verified' });
    J.er2 = (await envRead(ctx)).env;
    J.calls2 = kube.calls().slice(J.callsBefore2);
    J.timeline = kube.ready();
    J.deps2 = kube.deployments();
    J.pods2 = kube.state().pods.filter((p) => p.labels?.['surety.dev/generation'] === '2').map((p) => p.uid).sort();
    // (a), (b) the identity and the ticket through the relay to v2.
    J.relay2 = await fx.engine.post(`/v1/projects/${project}/environments/alpha/relay`, {});
    const u2 = J.relay2.body?.relay?.url?.replace(/\/$/, '');
    J.identity2 = u2 ? await call(`${u2}/__surety/identity`) : null;
    J.read2 = u2 ? await call(`${u2}/tickets/1`) : null;
    J.prio = u2 ? await call(`${u2}/tickets/1/priority`, 'POST', { priority: 'high' }) : null;
    await fx.engine.request('DELETE', `/v1/projects/${project}/environments/alpha/relay`);
    // (c) a repeat reconciliation: ticks with the observation's cadence.
    J.callsBeforeRepeat = kube.calls().length;
    // The engine's clock past the observation cadence (10 s) twice, a tick each time.
    for (let i = 0; i < 2; i++) {
      await advanceClock(fx.engine, 12);
      for (let k = 0; k < 3; k++) await tick(fx.engine, project);
    }
    J.repeatCalls = kube.calls().slice(J.callsBeforeRepeat);
    J.depsAfter = kube.deployments();
    J.pods2After = kube.state().pods.filter((p) => p.labels?.['surety.dev/generation'] === '2').map((p) => p.uid).sort();
    J.er3 = (await envRead(ctx)).env;
    J.ops = operationsOf(fx.home, project, 'deploy').length;
  });
  after(() => shared.cleanup());

  test('(a) v2 is a distinct candidate and a distinct image digest', () => {
    assert.equal(J.d1.verification.outcome, 'verified', 'the fixture is live: v1 verified');
    assert.notEqual(J.v2.id, J.ctx.candidate.id);
    assert.notEqual(J.img2.digest, J.img1.digest);
    assert.ok([200, 201].includes(J.request2.status), J.request2.text);
  });

  test('(a) while v2 rolls out v1 keeps serving: both Deployments present', (t) => {
    t.diagnostic(`during: ${show(J.during.deployments)}; serving ${show(J.during.env.serving)}`);
    assert.ok(J.during.deployments.some((d) => /-g1$/.test(d)) && J.during.deployments.some((d) => /-g2$/.test(d)), show(J.during.deployments));
  });

  test('(a) make before break: no sample after v1 was ready has zero ready pods; v1\'s Deployment deleted only after v2\'s pods were ready', (t) => {
    const tl = J.timeline;
    const first = tl.findIndex((s) => (s.ready['1'] ?? 0) > 0);
    assert.ok(first >= 0, 'v1 was ready');
    const zero = tl.slice(first).filter((s) => Object.values(s.ready).reduce((a, b) => a + b, 0) === 0);
    t.diagnostic(`samples ${tl.length - first}; zero-ready ${show(zero)}`);
    assert.deepEqual(zero, [], 'no interval with zero ready pods of either version');
    const del = J.calls2.findIndex((c) => argsOf(c)[0] === 'delete' && c.argv.some((a) => /\/deployments\/[^/]*-g1$/.test(a)));
    assert.ok(del >= 0, `v1's Deployment was deleted (${show(J.calls2.map((c) => argsOf(c).slice(0, 3).join(' ')))})`);
    const delN = J.callsBefore2 + del + 1;
    const v2Ready = tl.find((s) => (s.ready['2'] ?? 0) > 0);
    assert.ok(v2Ready && v2Ready.n <= delN, `v2 ready (call ${v2Ready?.n}) before v1 deleted (call ${delN})`);
    const atDelete = tl.filter((s) => s.n === delN);
    for (const s of atDelete) assert.ok((s.ready['2'] ?? 0) > 0, `at the delete v2 is ready (${show(s)})`);
  });

  test('(a) the Deployment\'s rolling update keeps every pod: maxUnavailable 0', () => {
    const d2 = J.deps2.find((d) => /-g2$/.test(d.name));
    assert.equal(d2.spec.strategy.rollingUpdate.maxUnavailable, 0);
  });

  test('(a) the running version read through /__surety/identity is v2\'s; the read serves generation 2, v2, its digest', (t) => {
    t.diagnostic(`identity ${show(J.identity2)}; serving ${show(J.er2.serving)}`);
    assert.equal(J.relay2.status, 201, J.relay2.text);
    assert.equal(J.identity2?.body?.version, 'v2');
    assert.equal(J.identity2.body.artifact_digest, J.img2.artifact);
    assert.deepEqual([J.er2.serving.generation, J.er2.serving.version, J.er2.serving.image_digest], [2, 'v2', J.img2.digest]);
  });

  test('(b) v2\'s additive migration applied once: the schema read names 0002 once', (t) => {
    t.diagnostic(`schema ${show(J.er2.serving.schema)}`);
    const applied = J.er2.serving.schema?.applied ?? [];
    assert.equal(applied.filter((m) => m === '0002_priority').length, 1, show(applied));
    assert.deepEqual(applied, ['0001_tickets', '0002_priority']);
  });

  test('(b) the v1 ticket read through v2 with its ordered history; the new field written; the original and new history entries present', () => {
    assert.deepEqual(J.read2?.body?.history, H1);
    assert.equal(J.prio?.body?.priority, 'high');
    assert.deepEqual(J.prio.body.history.map((h) => h.seq), [1, 2, 3]);
    assert.deepEqual(J.prio.body.history.slice(0, 2), H1);
  });

  test('(c) a repeat reconciliation: no apply or patch, one v2 Deployment, the same pods, no new operation, the schema unchanged', (t) => {
    t.diagnostic(`repeat calls: ${show(J.repeatCalls.map((c) => argsOf(c).slice(0, 3).join(' ')))}`);
    assert.ok(J.repeatCalls.length > 0, 'the reconciliation read the cluster');
    assert.deepEqual(J.repeatCalls.filter((c) => ['apply', 'patch', 'create', 'replace', 'delete', 'scale'].includes(verbOf(c))).map((c) => c.argv.join(' ')), []);
    assert.deepEqual(J.depsAfter.map((d) => d.name), J.deps2.map((d) => d.name));
    assert.equal(J.depsAfter.filter((d) => /-g2$/.test(d.name)).length, 1);
    assert.deepEqual(J.pods2After, J.pods2, 'no second ReplicaSet of v2: the same pods');
    assert.equal(J.ops, 2, 'two deploy operations: v1 and v2');
    assert.deepEqual(J.er3.serving.schema?.applied, ['0001_tickets', '0002_priority']);
  });

  test('(d) a v1 pod still running beside v2\'s schema reads the ticket', (t) => {
    t.diagnostic(`relay1 ${J.relay1.status}; v1 read ${show(J.v1Read)}; app ${show(J.appDuring)}`);
    assert.equal(J.relay1.status, 201, J.relay1.text);
    assert.equal(J.v1Read?.status, 200);
    assert.deepEqual(J.v1Read.body.history, H1);
    assert.equal(J.appDuring.at(-1)?.generation, '1', 'answered by v1 while v2 rolled out');
  });
});
