// M662, scoped teardown leaves the data and foreign objects (slice 53;
// kernel lane). The M7 plan §3n M662 (DRAFT 1, the driver, 2026-12-05);
// D4 §2.5, §6; M611 (e); M623; (d) the driver's ruling R-K2 (2026-12-05).
//
// (a) teardown of the deployed generation deletes exactly the app's
//     labelled objects (here the Deployment and the Service; service mode
//     has no ConfigMap) each by name with its UID as the precondition,
//     after a read by label selector; the relay stops; the candidate's
//     availability is withdrawn (M611 (e)); its history kept;
// (b) the fixture's ticket-db StatefulSet, PVC, Secret and Service and a
//     foreign ConfigMap beside them survive, unchanged, in the fake's
//     object store; no call names them but `auth can-i`;
// (c) the disposal of the fixture's own data is a separate step outside
//     Surety (the test, as the operator), recorded after the evidence:
//     no kubectl call of the engine's makes it;
// (d) (R-K2; amended 14841014) the environment read serves `teardown {removes: [{kind,
//     name}], survives: [{kind, name, reason}], text}` from the store's
//     recorded objects and the configuration only: removes the labelled
//     Deployment and Service the scoped teardown deletes, survives the
//     Secret the secretKeyRef names; serving it reads nothing of the
//     cluster.
//
// Kernel: the Verifier's service fake kubectl, the scripted builder and the
// fake registry. The ticket rows read through the database after the
// teardown are M663's (a real PostgreSQL on the disposable cluster).

import assert from 'node:assert/strict';
import net from 'node:net';
import { after, before, describe, test } from 'node:test';

import { sharedFixture } from './harness/gates.mjs';
import { eventsOfType } from './harness/journal.mjs';
import { tickUntil } from './harness/runs.mjs';
import { withStore } from './harness/store.mjs';
import { candidateRow, operationsOf } from './harness/deploy/kernel.mjs';
import { NS } from './harness/deploy/kubernetes.mjs';
import { FIXTURE_UIDS, argsOf, deployService, envRead, operatorImage, serviceFixture, verbOf, verificationOf } from './harness/deploy/kubernetes-service.mjs';

const show = (v) => JSON.stringify(v)?.slice(0, 2500);
const rawPathOf = (c) => {
  const a = argsOf(c);
  return a[0] === 'delete' && c.argv.includes('--raw') ? c.argv[c.argv.indexOf('--raw') + 1] : null;
};
const connects = (port) =>
  new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port }, () => {
      s.destroy();
      resolve(true);
    });
    s.on('error', () => resolve(false));
  });
const finalized = (home, op) => withStore(home, (db) => db.prepare('SELECT "state" FROM "deploy_journal_state" WHERE "operation" = ?').get(op)?.state) === 'finalized';
const DATA = /^(secrets?|persistentvolumeclaims?|pvc|statefulsets?(\.apps)?)(\/|$)/;

describe('M662 scoped teardown leaves the data and foreign objects', () => {
  const shared = sharedFixture();
  const J = {};
  before(async () => {
    const ctx = await serviceFixture(shared.context);
    J.ctx = ctx;
    const { fx, project, kube } = ctx;
    J.img = await operatorImage(ctx, ctx.candidate.id, 'v1');
    J.d1 = await deployService(ctx, ctx.candidate.id);
    J.ours = Object.fromEntries(kube.state().objects.filter((o) => o.labels?.['app.kubernetes.io/managed-by'] === 'surety').map((o) => [`${o.kind}/${o.name}`, o.uid]));
    J.fixtureBefore = kube.state().objects.filter((o) => FIXTURE_UIDS.includes(o.uid));
    // (d) the teardown preview, read with the cluster's calls counted.
    const c0 = kube.calls().length;
    J.preview = (await envRead(ctx)).env.teardown;
    J.previewCalls = kube.calls().slice(c0);
    J.relay = await fx.engine.post(`/v1/projects/${project}/environments/alpha/relay`, {});
    J.relayPort = J.relay.body?.relay?.port;
    J.relayUp = J.relayPort ? await connects(J.relayPort) : false;
    J.mark = kube.calls().length;
    J.teardown = await fx.engine.post(`/v1/projects/${project}/environments/alpha/teardown`, {});
    J.op = await tickUntil(fx.engine, project, () => operationsOf(fx.home, project, 'teardown').find((o) => finalized(fx.home, o.id)), { max: 16, what: 'the teardown finalized' });
    J.calls = kube.calls().slice(J.mark);
    J.allCalls = kube.calls();
    J.after = kube.state();
    J.read = (await envRead(ctx)).env;
    J.relayAfter = J.relayPort ? await connects(J.relayPort) : null;
    J.candidate = candidateRow(fx.home, ctx.candidate.id);
    J.withdrawn = eventsOfType(fx.home, 'candidate.alpha_withdrawn').filter((e) => e.subject?.candidate === ctx.candidate.id);
    J.deployOp = operationsOf(fx.home, project, 'deploy').at(-1);
    J.verification = verificationOf(fx.home, J.deployOp.id);
    // (c) after the evidence: the operator disposes of the fixture's data, outside Surety.
    J.callsBeforeDisposal = kube.calls().length;
    const st = kube.state();
    st.objects = st.objects.filter((o) => !FIXTURE_UIDS.includes(o.uid));
    kube.setState(st);
    J.disposal = { by: 'the test, as the operator (the fake\'s object store written directly; on a cluster the admin kubeconfig)', removed: J.fixtureBefore.map((o) => `${o.kind}/${o.name}`), at: new Date().toISOString() };
    J.callsAfterDisposal = kube.calls().length;
  });
  after(() => shared.cleanup());

  test('(a) exactly the app\'s labelled objects deleted, each by name with its UID as the precondition, after a read by label selector', (t) => {
    t.diagnostic(`ours ${show(J.ours)}; deletes ${show(J.calls.filter((c) => verbOf(c) === 'delete').map((c) => c.argv.join(' ')))}`);
    assert.equal(J.d1.verification?.outcome, 'verified', 'the fixture is live');
    assert.equal(J.teardown.status, 202, J.teardown.text);
    assert.deepEqual(Object.keys(J.ours).map((k) => k.split('/')[0]).sort(), ['Deployment', 'Service']);
    const deletes = J.calls.filter((c) => verbOf(c) === 'delete');
    const deleted = {};
    for (const c of deletes) {
      const m = /^\/apis?\/(?:apps\/)?v1\/namespaces\/([^/]+)\/(configmaps|deployments|services)\/([^/]+)$/.exec(rawPathOf(c) ?? '');
      assert.ok(m, `a delete of one named object (${c.argv.join(' ')})`);
      assert.equal(m[1], NS);
      deleted[`${{ configmaps: 'ConfigMap', deployments: 'Deployment', services: 'Service' }[m[2]]}/${m[3]}`] = JSON.parse(c.stdin).preconditions?.uid;
    }
    assert.deepEqual(deleted, J.ours, 'each of ours, by name, its UID the precondition');
    const selected = J.calls.filter((c) => verbOf(c) === 'get' && c.argv.includes('-l'));
    assert.ok(selected.some((c) => c.argv[c.argv.indexOf('-l') + 1].includes(`surety.dev/environment=${J.ctx.env.id}`)), 'read by label selector');
  });

  test('(a) the relay stopped; the availability withdrawn; the history kept', () => {
    assert.equal(J.relay.status, 201, J.relay.text);
    assert.equal(J.relayUp, true);
    assert.equal(J.read.relay, null);
    assert.equal(J.relayAfter, false);
    assert.equal(J.candidate.progress, 'developing');
    assert.equal(J.withdrawn.length, 1);
    assert.equal(J.read.running, null);
    assert.equal(J.verification?.outcome, 'verified', 'the verification kept');
    assert.ok(J.read.last_verified, 'last_verified kept');
  });

  test('(b) the ticket-db StatefulSet, PVC, Secret and Service and the foreign ConfigMap survive unchanged; nothing named them but `auth can-i`', () => {
    const left = J.after.objects.filter((o) => FIXTURE_UIDS.includes(o.uid));
    assert.deepEqual(left, J.fixtureBefore);
    assert.deepEqual(J.after.objects.map((o) => `${o.kind}/${o.name}`).sort(), J.fixtureBefore.map((o) => `${o.kind}/${o.name}`).sort(), 'only the fixture\'s objects remain');
    const named = J.allCalls.filter((c) => (argsOf(c).some((a) => DATA.test(a)) || argsOf(c).includes('ticket-db') || c.argv.some((a) => /\/(secrets|persistentvolumeclaims|statefulsets)\//.test(a) || a.includes('someone-elses'))) && !(argsOf(c)[0] === 'auth' && argsOf(c)[1] === 'can-i'));
    assert.deepEqual(named.map((c) => c.argv.join(' ')), []);
  });

  test('(c) the disposal of the fixture\'s data is a separate step outside Surety, recorded after the evidence', (t) => {
    t.diagnostic(`disposal ${show(J.disposal)}`);
    assert.equal(J.callsAfterDisposal, J.callsBeforeDisposal, 'no kubectl call of the engine\'s made it');
    assert.equal(J.disposal.removed.length, 5);
  });

  test('(d) R-K2: the environment read serves teardown {removes, survives, text} from the store and the configuration; reading it calls nothing of the cluster', (t) => {
    t.diagnostic(`teardown ${show(J.preview)}; calls while reading ${show(J.previewCalls.map((c) => c.argv.join(' ')))}`);
    assert.ok(J.preview && typeof J.preview === 'object', `the environment read serves teardown (absent: ${show(J.preview)})`);
    const removes = J.preview.removes.map((x) => `${x.kind}/${x.name}`).sort();
    assert.deepEqual(removes, Object.keys(J.ours).sort(), 'removes: the labelled objects the scoped teardown deletes');
    assert.ok(J.preview.survives.some((x) => x.kind === 'Secret' && x.name === 'ticket-db' && typeof x.reason === 'string' && x.reason.length > 0), show(J.preview.survives));
    for (const x of J.preview.survives) assert.ok(x.kind && x.name && x.reason, show(x));
    assert.ok(!J.preview.survives.some((x) => removes.includes(`${x.kind}/${x.name}`)));
    assert.ok(typeof J.preview.text === 'string' && J.preview.text.length > 0);
    assert.deepEqual(J.previewCalls.map((c) => c.argv.join(' ')), [], 'never a cluster read or mutation');
  });

  test('(d) R-K2: after the teardown `removes` lists only objects the store still records (none), and next_action never says a generation still serves', (t) => {
    t.diagnostic(`after: teardown ${show(J.read.teardown)}; next_action ${show(J.read.next_action)}`);
    assert.ok(J.read.teardown && typeof J.read.teardown === 'object', show(J.read.teardown));
    assert.deepEqual(J.read.teardown.removes, [], 'nothing of the app is recorded after a finalized teardown');
    assert.ok(J.read.next_action === null || !/still serves|keeps serving/i.test(J.read.next_action?.text ?? ''), show(J.read.next_action));
  });
});
