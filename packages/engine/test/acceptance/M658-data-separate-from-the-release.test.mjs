// M658, data separate from the release; secrets by reference only (slice
// 53; kernel lane). The M7 plan §3n M658 (DRAFT 1, the driver,
// 2026-12-05); D4 §7; the director brief's deliverable 3.
//
// (a) the location's configuration names the database Secret by name and
//     key; no recorded kubectl argv or standard input (so no object Surety
//     creates), no read Surety serves and no byte of its store carries the
//     Secret's value;
// (b) Surety never creates, changes or deletes a Secret, a PVC or a
//     StatefulSet: the connection check lists them `allowed false` (the
//     fake answers as the scoped ServiceAccount of QUALIFICATION-
//     BOOTSTRAP.md, which holds no verb on them) and no recorded call but
//     `auth can-i` names them; the fixture's ticket-db StatefulSet, PVC and
//     Secret are made outside Surety, carry no managed-by=surety label and
//     are unchanged after the deployment;
// (c) the ticket service's v1 schema (kernel: the scripted service's
//     answers through the relay): a ticket has id, title, status and an
//     ordered history; its id and history recorded for the later rows.
//
// Kernel: the Verifier's service fake kubectl, the scripted builder and the
// fake registry (harness/deploy/kubernetes-service.mjs). The real schema
// and database are M663's (the sandbox).

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';

import { sharedFixture } from './harness/gates.mjs';
import { configsOf } from './harness/deploy/kernel.mjs';
import { NS, filesIn } from './harness/deploy/kubernetes.mjs';
import { DB_PASSWORD, DB_PASSWORD_B64, FIXTURE_UIDS, argsOf, deployService, envRead, operatorImage, serviceFixture, verbOf } from './harness/deploy/kubernetes-service.mjs';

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

// The scripted ticket service v1 (the kernel stand-in for the fixture's
// server-source.mjs): what it answers through the relay.
const T0 = { id: 1, title: 'the printer is jammed', status: 'open', history: [{ seq: 1, status: 'open', by: 'v1' }] };
const T1 = { ...T0, status: 'in_progress', history: [...T0.history, { seq: 2, status: 'in_progress', by: 'v1' }] };
const RESPONSES = { 'POST /tickets': { status: 201, body: T0 }, 'POST /tickets/1/status': { status: 200, body: T1 }, 'GET /tickets/1': { status: 200, body: T1 } };
const DATA_RESOURCE = /^(secrets?|persistentvolumeclaims?|pvc|statefulsets?(\.apps)?)(\/|$)/;

describe('M658 data separate from the release; secrets by reference only', () => {
  const shared = sharedFixture();
  const J = {};
  before(async () => {
    const ctx = await serviceFixture(shared.context, { scenario: { responses: RESPONSES } });
    J.ctx = ctx;
    const { fx, project, kube } = ctx;
    J.fixtureBefore = kube.state().objects.filter((o) => FIXTURE_UIDS.includes(o.uid));
    J.config = configsOf(fx.home, ctx.env.id).at(-1).content;
    J.cc = await fx.engine.post(`/v1/projects/${project}/environments/alpha/connection-check`, { location: J.config.location, kubectl: J.config.kubectl });
    J.img = await operatorImage(ctx, ctx.candidate.id, 'v1');
    J.d1 = await deployService(ctx, ctx.candidate.id);
    // (c) a ticket created and one status change, through the relay.
    J.relay = await fx.engine.post(`/v1/projects/${project}/environments/alpha/relay`, {});
    const base = J.relay.body?.relay?.url?.replace(/\/$/, '');
    J.created = await call(`${base}/tickets`, 'POST', { title: T0.title });
    J.changed = await call(`${base}/tickets/${J.created.body?.id}/status`, 'POST', { status: 'in_progress' });
    J.readBack = await call(`${base}/tickets/${J.created.body?.id}`);
    J.ticket = { id: J.readBack.body?.id, history: J.readBack.body?.history };
    // Every read the owner and the console issue.
    const paths = [
      `/v1/projects/${project}`,
      `/v1/projects/${project}/environments`,
      `/v1/projects/${project}/environments/alpha`,
      `/v1/projects/${project}/environments/alpha/images`,
      `/v1/projects/${project}/operations`,
      `/v1/projects/${project}/candidates/${ctx.candidate.id}`,
      '/v1/projects',
      '/v1/adapters/kubernetes',
    ];
    J.reads = [];
    for (const p of paths) {
      const r = await fx.engine.get(p);
      J.reads.push([p, r.status, r.text]);
    }
    J.reads.push(['connection-check', J.cc.status, J.cc.text], ['relay', J.relay.status, J.relay.text], ['images POST', 201, JSON.stringify(J.img.record)]);
    await fx.engine.request('DELETE', `/v1/projects/${project}/environments/alpha/relay`);
    J.calls = kube.calls();
    J.fixtureAfter = kube.state().objects.filter((o) => FIXTURE_UIDS.includes(o.uid));
    J.store = filesIn(fx.home);
    J.er = (await envRead(ctx)).env;
  });
  after(() => shared.cleanup());

  test('(a) the location names the database Secret by name and key; the Deployment reads it by secretKeyRef', () => {
    assert.deepEqual(J.config.secret_refs, [{ env: 'DATABASE_PASSWORD', secret: 'ticket-db', key: 'password' }]);
    const apply = J.calls.find((c) => verbOf(c) === 'apply');
    assert.match(apply.stdin, /secretKeyRef/);
    assert.match(apply.stdin, /ticket-db/);
  });

  test('(a) no recorded argv or standard input carries the Secret\'s value (in plain or base64)', () => {
    assert.ok(J.calls.length > 10, `the fixture is live: ${J.calls.length} calls recorded`);
    for (const c of J.calls) {
      const text = `${c.argv.join(' ')}\n${c.stdin ?? ''}`;
      assert.equal(text.includes(DB_PASSWORD), false, `call ${c.argv.join(' ')} carries the password`);
      assert.equal(text.includes(DB_PASSWORD_B64), false, `call ${c.argv.join(' ')} carries the password's base64`);
    }
  });

  test('(a) no read the engine serves and no file of its home (the store included) carries the Secret\'s value', () => {
    for (const [what, status, text] of J.reads) {
      assert.ok([200, 201].includes(status), `${what} answered (${status})`);
      assert.equal(text.includes(DB_PASSWORD) || text.includes(DB_PASSWORD_B64), false, `${what} carries the password`);
    }
    assert.ok(J.store.length > 0, 'the home was read');
    for (const [p, bytes] of J.store) {
      assert.equal(bytes.indexOf(DB_PASSWORD), -1, `${p} carries the password`);
      assert.equal(bytes.indexOf(DB_PASSWORD_B64), -1, `${p} carries the password's base64`);
    }
  });

  test('(b) the connection check lists create, patch and delete on Secrets, PVCs and StatefulSets, each allowed false; the everyday verbs allowed', (t) => {
    t.diagnostic(`data_verbs: ${show(J.cc.body?.data_verbs)}; failure ${show(J.cc.body?.failure)}`);
    assert.equal(J.cc.status, 200, J.cc.text);
    const dv = J.cc.body.data_verbs;
    assert.equal(dv.length, 9, show(dv));
    for (const v of ['create', 'patch', 'delete']) for (const r of ['secrets', 'persistentvolumeclaims', 'statefulsets.apps']) assert.ok(dv.some((x) => x.verb === v && x.resource === r && x.allowed === false && x.namespace === NS), `${v} ${r}: allowed false (${show(dv)})`);
    assert.equal(J.cc.body.failure, null, 'the scoped identity is enough for the everyday work');
    assert.ok(J.cc.body.permissions.every((p) => p.allowed === true), show(J.cc.body.permissions));
    assert.ok(J.cc.body.permissions.every((p) => !DATA_RESOURCE.test(p.resource)), 'the data verbs are not asked as permissions');
  });

  test('(b) no recorded call but `auth can-i` names a Secret, a PVC or a StatefulSet: the adapter never asks to change them', () => {
    const named = J.calls.filter((c) => argsOf(c).some((a) => DATA_RESOURCE.test(a)) || /(^|\n)kind: (Secret|PersistentVolumeClaim|StatefulSet)\b/.test(c.stdin ?? ''));
    const other = named.filter((c) => !(argsOf(c)[0] === 'auth' && argsOf(c)[1] === 'can-i'));
    assert.deepEqual(other.map((c) => c.argv.join(' ')), []);
    assert.ok(named.length >= 9, 'the can-i questions were asked');
  });

  test('(b) the fixture\'s StatefulSet, PVC and Secret carry no managed-by=surety label and are unchanged by the deployment', () => {
    assert.equal(J.fixtureBefore.length, 5);
    for (const o of J.fixtureBefore) assert.notEqual(o.labels?.['app.kubernetes.io/managed-by'], 'surety', `${o.kind}/${o.name}`);
    assert.deepEqual(J.fixtureAfter, J.fixtureBefore);
  });

  test('(c) the v1 schema through the relay (the scripted service): a ticket has id, title, status and an ordered history; one status change appended', (t) => {
    t.diagnostic(`created ${show(J.created)}; changed ${show(J.changed)}; read ${show(J.readBack)}; app requests ${show(J.ctx.kube.app().filter((r) => r.url.startsWith('/tickets')))}`);
    assert.equal(J.relay.status, 201, J.relay.text);
    assert.equal(J.created.status, 201);
    for (const k of ['id', 'title', 'status', 'history']) assert.ok(k in J.readBack.body, `a ticket has ${k}`);
    assert.equal(J.readBack.body.status, 'in_progress');
    assert.deepEqual(J.readBack.body.history.map((h) => h.status), ['open', 'in_progress'], 'ordered history');
    assert.deepEqual(J.readBack.body.history.map((h) => h.seq), [1, 2]);
    const asked = J.ctx.kube.app().filter((r) => r.url.startsWith('/tickets'));
    assert.deepEqual(asked.map((r) => `${r.method} ${r.url}@g${r.generation}`), ['POST /tickets@g1', 'POST /tickets/1/status@g1', 'GET /tickets/1@g1'], 'answered by generation 1 through the relay');
    assert.deepEqual(J.ticket, { id: 1, history: T1.history }, 'recorded for the later rows');
  });
});
