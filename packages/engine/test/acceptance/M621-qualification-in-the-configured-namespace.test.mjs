// M621, qualification in the configured namespace (slice 51; kernel lane).
// The M7 plan §3c M621 (DRAFT 1); D4 §2.6; the owner's ruling of 2026-10-29
// ("Prepare a separate qualification bootstrap procedure without broadening
// the everyday deployment credential"); QUALIFICATION-BOOTSTRAP.md;
// RECORD-k8s-followup.md (78d99dfb, 3e5f8d80, K3); CREDENTIAL-LIFETIME-AND-
// ROTATION.md §7; contract/kubernetes.json; SEAM.md §§583, 587.
//
// (a) POST /v1/adapters/kubernetes/qualify {location} with
//     allow_qualification absent: 409 naming the owner's word;
// (b) with it true and the qualification namespace present: D4 §2.6's nine
//     cases with their controls run inside qualification_namespace with the
//     everyday credential; no namespace created or deleted; out_of_band
//     restarts the pod through its Deployment, never a pod delete; the
//     answer in local_service's shape (qualified, cases);
// (c) only labelled objects created; every one removed at the end; a
//     foreign ConfigMap placed beforehand untouched;
// (d) the adapter_qualifications row current, bound to the adapter version,
//     the location's cluster id and the kubectl sha256; re-registering the
//     credential does not invalidate it (D4 §2.6 binds the engine build, the
//     adapter and its version, the host qualification and the profile).
//
// The run's adapter is the real kubernetes adapter of the engine calling the
// fake kubectl; every case is judged by the engine from what the fake
// answered (no case is not_exercised). The kubeconfig is registered by its
// protected file and re-registered from another file for (d).

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';

import { assertRefused } from './harness/fixtures.mjs';
import { sharedFixture } from './harness/gates.mjs';
import { withStore } from './harness/store.mjs';
import { ADAPTER_CASES } from './harness/deploy/qualify.mjs';
import { requestLong } from './harness/deploy/host.mjs';
import {
  CONTEXT,
  FOREIGN_UID,
  IMAGES,
  KS_UID,
  KUBERNETES,
  NS,
  QNS,
  filesIn,
  foreignConfigMap,
  kubeFixture,
  kubeconfigYaml,
  namespaceWrites,
  registerKubeconfig,
  verbOf,
  writeKubeconfig,
} from './harness/deploy/kubernetes.mjs';

const LOCATION = Object.freeze({ name: 'mini', kubeconfig: 'deploy/kube_alpha', context: CONTEXT, namespace: NS, qualification_namespace: QNS });
const aqRows = (home) => withStore(home, (db) => db.prepare('SELECT * FROM "adapter_qualifications" ORDER BY rowid').all());

describe('M621 qualification in the configured namespace', () => {
  const shared = sharedFixture();
  const J = {};
  before(async () => {
    const { fx, kube } = await kubeFixture(shared.context, { secretFile: false, objects: [foreignConfigMap(QNS), foreignConfigMap(NS)] });
    Object.assign(J, { fx, kube });
    J.file = writeKubeconfig(join(fx.root, 'secrets', 'alpha.kubeconfig'), kubeconfigYaml());
    await registerKubeconfig(fx, 'deploy/kube_alpha', J.file);
    J.absent = await fx.engine.post('/v1/adapters/kubernetes/qualify', { location: LOCATION, kubectl: kube.pinned, images: IMAGES });
    J.falsy = await fx.engine.post('/v1/adapters/kubernetes/qualify', { location: { ...LOCATION, allow_qualification: false }, kubectl: kube.pinned, images: IMAGES });
    J.mark = kube.calls().length;
    J.res = await requestLong(fx.engine, 'POST', '/v1/adapters/kubernetes/qualify', { location: { ...LOCATION, allow_qualification: true }, kubectl: kube.pinned, images: IMAGES }, 840_000);
    J.calls = kube.calls().slice(J.mark);
    J.applied = kube.applied();
    J.after = kube.state();
    J.rows = aqRows(fx.home);
    // The evidence record, read from the engine's records directory by its row's path.
    const rec = J.res.body?.evidence ? withStore(fx.home, (db) => db.prepare('SELECT * FROM "records" WHERE "id" = ?').get(J.res.body.evidence)) : null;
    J.evidenceRow = rec;
    J.evidence = rec ? filesIn(fx.home).find(([p]) => p.endsWith(`/${rec.path}`))?.[1]?.toString('utf8') ?? null : null;
    J.read = (await fx.engine.get('/v1/adapters/kubernetes')).body.qualification;
    // (d) the credential registered again from another file.
    J.file2 = writeKubeconfig(join(fx.root, 'secrets', 'rotated.kubeconfig'), kubeconfigYaml({ token: 'rotated-synthetic-token-1111111111111111' }));
    await registerKubeconfig(fx, 'deploy/kube_alpha', J.file2);
    J.rowsAfter = aqRows(fx.home);
    J.readAfter = (await fx.engine.get('/v1/adapters/kubernetes')).body.qualification;
  });
  after(() => shared.cleanup());

  test('(a) allow_qualification absent (or false): 409 naming the owner\'s word; nothing called', () => {
    for (const r of [J.absent, J.falsy]) {
      assertRefused(r, 409, 'qualification_not_allowed', 'a location that does not allow the qualification');
      assert.match(r.body.what_to_do, /allow_qualification/);
      assert.match(r.body.what_to_do, /owner/);
    }
  });

  test('(b) the answer in local_service\'s shape: qualified, the nine cases in D4\'s order, each with its result and control, all passed', () => {
    assert.equal(J.res.status, 200, J.res.text);
    const b = J.res.body;
    assert.deepEqual(Object.keys(b).sort(), KUBERNETES.qualification_answer_keys);
    assert.equal(b.adapter, 'kubernetes');
    assert.equal(b.adapter_version, KUBERNETES.adapter_version);
    assert.deepEqual(b.cases.map((c) => c.case), [...ADAPTER_CASES]);
    for (const c of b.cases) {
      assert.deepEqual(Object.keys(c).sort(), ['case', 'control', 'detail', 'result'], c.case);
      assert.deepEqual([c.case, c.result, c.control], [c.case, 'passed', 'passed'], `${c.case}: ${JSON.stringify(c.detail).slice(0, 400)}`);
    }
    assert.equal(b.qualified, true);
    assert.match(b.adapter_qualification ?? '', /^aq_/);
  });

  test('(b) run inside the qualification namespace with the everyday credential: every namespaced call there, none in the deployment namespace; the same reference and context throughout', () => {
    assert.ok(J.calls.length > 20, `the run called the cluster (${J.calls.length} calls)`);
    for (const c of J.calls) {
      if (c.argv[0] === 'version' && c.argv.includes('--client')) continue;
      assert.ok(c.argv.includes(`--context=${CONTEXT}`) || c.argv.includes('get-contexts'), `the location's context (${c.argv.join(' ')})`);
      assert.notEqual(c.namespace, NS, `nothing in the deployment namespace (${c.argv.join(' ')})`);
    }
    const raw = J.calls.filter((c) => verbOf(c) === 'delete' && c.argv.includes('--raw'));
    for (const c of raw) assert.match(c.argv[c.argv.indexOf('--raw') + 1], new RegExp(`/namespaces/${QNS}/`), `deleted in the qualification namespace (${c.argv.join(' ')})`);
    const namespaced = J.calls.filter((c) => ['apply', 'patch', 'port-forward', 'logs'].includes(verbOf(c)));
    assert.ok(namespaced.length > 0);
    for (const c of namespaced) assert.equal(c.namespace, QNS, c.argv.join(' '));
  });

  test('(b) no namespace created or deleted; out_of_band replaced the pod by patching its Deployment, never a pod delete', () => {
    assert.deepEqual(namespaceWrites(J.calls).map((c) => c.argv.join(' ')), []);
    const patches = J.calls.filter((c) => verbOf(c) === 'patch');
    assert.ok(patches.length >= 1, 'the Deployment was patched');
    for (const c of patches) assert.equal(c.argv[c.argv.indexOf('patch') + 1], 'deployments.apps', c.argv.join(' '));
    assert.ok(!J.calls.some((c) => c.argv.some((a) => /\/pods\//.test(a)) && verbOf(c) === 'delete'), 'no pod deleted');
    assert.ok(!J.calls.some((c) => verbOf(c) === 'delete' && c.argv.some((a) => /^pods?(\/|$)/.test(a))), 'no pod deleted by name');
    const oob = J.res.body.cases.find((c) => c.case === 'out_of_band');
    assert.equal(oob.result, 'passed');
  });

  test('(c) only labelled objects created; every one removed at the end; the foreign ConfigMaps untouched', () => {
    const applied = J.applied;
    assert.ok(applied.length >= 3, `the run created objects (${applied.length})`);
    // Labelled: the engine's generations managed-by surety; the run's own
    // stand-in for a foreign object (teardown's control) with the run's
    // label, surety.dev/qualification=<the run> (SEAM.md §587).
    const run = J.res.body.qualification_run;
    for (const o of applied) {
      assert.equal(o.namespace, QNS, `${o.kind}/${o.name} in the qualification namespace`);
      const managed = o.labels?.['app.kubernetes.io/managed-by'] === 'surety';
      const ofRun = o.labels?.['surety.dev/qualification'] === run;
      assert.ok(managed || ofRun, `${o.kind}/${o.name} is labelled managed-by surety or with the run (${JSON.stringify(o.labels)})`);
    }
    assert.equal(applied.filter((o) => o.labels?.['app.kubernetes.io/managed-by'] !== 'surety').length, 1, 'one object of the run\'s own beside the generations');
    assert.deepEqual(J.after.objects.map((o) => `${o.namespace}/${o.kind}/${o.name}/${o.uid}`).sort(), [`${NS}/ConfigMap/someone-elses/${FOREIGN_UID}`, `${QNS}/ConfigMap/someone-elses/${FOREIGN_UID}`].sort(), 'only the foreign objects remain, as they were');
    assert.deepEqual(J.after.objects.map((o) => o.labels), [{ app: 'theirs' }, { app: 'theirs' }]);
    assert.deepEqual(J.after.pods, [], 'no pod of the run remains');
  });

  test('(d) the adapter_qualifications row: current, bound to the adapter version; its evidence names the location\'s cluster id and the kubectl SHA-256', () => {
    const row = J.rows.find((r) => r.id === J.res.body.adapter_qualification);
    assert.ok(row, JSON.stringify(J.rows.map((r) => r.id)));
    assert.deepEqual([row.adapter, row.adapter_version, row.status], ['kubernetes', '1', 'current']);
    assert.deepEqual(J.read, { status: 'current', id: row.id, at: row.created_at });
    assert.ok(J.evidence, `the evidence record is on disk (${JSON.stringify(J.evidenceRow)})`);
    assert.ok(J.evidence.includes(KS_UID), 'the evidence names the cluster id (the kube-system UID)');
    assert.ok(J.evidence.includes(J.kube.pinned.sha256), 'the evidence names the pinned kubectl\'s SHA-256');
  });

  test('(d) re-registering the credential does not invalidate it: the same row current, the adapter read the same', () => {
    const before = J.rows.map((r) => [r.id, r.status]);
    const after = J.rowsAfter.map((r) => [r.id, r.status]);
    assert.deepEqual(after, before);
    assert.deepEqual(J.readAfter, J.read);
    assert.ok(!readFileSync(J.file2, 'utf8').includes('aq_'), 'a fresh file');
  });
});
