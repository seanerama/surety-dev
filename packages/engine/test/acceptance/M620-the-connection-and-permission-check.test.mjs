// M620, the connection and permission check (slice 51; kernel lane). The M7
// plan §3c M620 (DRAFT 1); D4 §2.3; SHAPES.md (kubernetes) §§4, 6; the
// owner's rulings of 2026-10-29 (the scoped ServiceAccount as the everyday
// credential; namespace listing disabled); RECORD-k8s-followup.md (the
// least-privilege list, 3a473868's subresources, 5f67a8b5);
// contract/kubernetes.json; SEAM.md §§583, 586, 592.
//
// (a) POST …/connection-check {} against a reachable cluster with the
//     scoped credential: reachable, server and client versions, the skew,
//     identity (no secret), contexts, namespace_exists,
//     qualification_namespace_exists, permissions [{verb, resource,
//     namespace, allowed, why}] = exactly the everyday verbs (the by-name
//     namespace reads and the deployment-namespace verbs, pods/portforward
//     asked as a subresource), cluster {server, id, ca_sha256}, at;
//     namespaces null; data_verbs [{verb, resource, namespace, allowed}]:
//     create, patch and delete on secrets, persistentvolumeclaims and
//     statefulsets.apps, each allowed false for the scoped credential and
//     kept out of permissions (the M7 plan §3n M658 (b); objection 245, the
//     driver's ruling R-K1; SEAM.md §592);
// (b) with a location body before the write: the same, writing nothing;
// (c) a verb the credential lacks: forbidden naming the verb, resource and
//     namespace;
// (d) the API unreachable: cluster_unreachable within the read deadline;
//     the environment unknown, never healthy;
// (e) the qualification namespace absent: qualification_namespace_exists
//     false, and the qualification refused qualification_namespace_missing
//     with the owner's procedure.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';

import { CONTRACT, assertRefused } from './harness/fixtures.mjs';
import { sharedFixture } from './harness/gates.mjs';
import { tick } from './harness/runs.mjs';
import { withStore } from './harness/store.mjs';
import { CA, CONTEXT, IMAGES, KS_UID, KUBERNETES, NS, QNS, SERVER, TOKEN, deployedToAlpha, envRead, foreignConfigMap, kubeFixture, kubeProject, namespaceListings, namespaceWrites, sha, verbOf } from './harness/deploy/kubernetes.mjs';

const WRITES = ['apply', 'delete', 'patch', 'create', 'replace'];
// The everyday verbs of a location naming `ns` and `qns` (contract/kubernetes.json).
const everyday = (ns, qns) => [
  ...KUBERNETES.everyday_cluster_verbs.map((v) => `${v.replace('<namespace>', ns)} @cluster`),
  ...KUBERNETES.everyday_namespaced_verbs.map((v) => `${v} @${ns}`),
  ...(qns ? [...KUBERNETES.everyday_qualification_verbs.map((v) => `${v.replace('<qualification_namespace>', qns)} @cluster`), ...KUBERNETES.everyday_namespaced_verbs.map((v) => `${v} @${qns}`)] : []),
].sort();
const asked = (permissions) => permissions.map((p) => `${p.verb} ${p.resource} @${p.namespace ?? 'cluster'}`).sort();
const eventCounts = (home) => withStore(home, (db) => db.prepare(`SELECT "type", COUNT(*) AS n FROM "events" WHERE "type" NOT LIKE 'api.%' AND "type" <> 'engine.tick' GROUP BY "type" ORDER BY "type"`).all());

describe('M620 the connection and permission check', () => {
  const shared = sharedFixture();
  const J = {};
  before(async () => {
    const { fx, kube } = await kubeFixture(shared.context, { objects: [foreignConfigMap()] });
    Object.assign(J, { fx, kube });
    J.ctx = await kubeProject(fx, kube, { policy: { observation_cadence: 10, identity_observation_every: 1 } });
    const path = `/v1/projects/${J.ctx.project}/environments`;
    // (a) the written location.
    J.mark = kube.calls().length;
    J.ok = await fx.engine.post(`${path}/alpha/connection-check`, {});
    J.okCalls = kube.calls().slice(J.mark);
    // (b) a location before it is written, of an environment that does not exist.
    J.configsBefore = withStore(fx.home, (db) => db.prepare('SELECT COUNT(*) AS n FROM "environment_configs"').get().n);
    J.eventsBefore = eventCounts(fx.home);
    J.mark = kube.calls().length;
    J.pre = await fx.engine.post(`${path}/beta/connection-check`, { location: { name: 'other', kubeconfig: 'deploy/kube_alpha', context: CONTEXT, namespace: NS, qualification_namespace: QNS }, kubectl: kube.pinned });
    J.preCalls = kube.calls().slice(J.mark);
    J.betaRead = await fx.engine.get(`${path}/beta`);
    J.configsAfter = withStore(fx.home, (db) => db.prepare('SELECT COUNT(*) AS n FROM "environment_configs"').get().n);
    J.eventsAfter = eventCounts(fx.home);
    // (c) verbs the credential lacks.
    kube.setCluster({ denied: ['create deployments.apps', 'create pods/portforward', 'delete services'] });
    J.denied = await fx.engine.post(`${path}/alpha/connection-check`, {});
    kube.setCluster({ denied: [] });
    // (e) a qualification namespace the owner has not made.
    const missingQ = { name: 'other', kubeconfig: 'deploy/kube_alpha', context: CONTEXT, namespace: NS, qualification_namespace: 'surety-qualification' };
    J.noQ = await fx.engine.post(`${path}/beta/connection-check`, { location: missingQ, kubectl: kube.pinned });
    J.noQQualify = await fx.engine.post('/v1/adapters/kubernetes/qualify', { location: { ...missingQ, allow_qualification: true }, kubectl: kube.pinned, images: IMAGES });
    // (d) the cluster unreachable: the check, then the deployed environment's observation.
    J.deployed = await deployedToAlpha(J.ctx);
    J.healthy = null;
    for (let i = 0; i < 30 && J.healthy?.condition !== 'healthy'; i++) {
      await new Promise((r) => setTimeout(r, 700));
      await tick(fx.engine, J.ctx.project);
      J.healthy = (await envRead(fx.engine, J.ctx.project)).observed;
    }
    kube.setCluster({ reachable: false });
    const started = Date.now();
    J.down = await fx.engine.post(`${path}/alpha/connection-check`, {});
    J.downMs = Date.now() - started;
    J.downRead = null;
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 700));
      await tick(fx.engine, J.ctx.project);
      J.downRead = await envRead(fx.engine, J.ctx.project);
      if (J.downRead.observed?.observed_at && J.downRead.observed.observed_at !== J.healthy?.observed_at) break;
    }
    kube.setCluster({ reachable: true });
    const cfg = JSON.parse(readFileSync(join(fx.home, 'config.json'), 'utf8'));
    J.readDeadlineMs = (cfg.adapter_read_deadline ?? CONTRACT.engine.adapter_read_deadline.default) * 1000;
    J.allCalls = kube.calls();
  });
  after(() => shared.cleanup());

  test('(a) the written location reached with the scoped credential: every field, namespaces null', () => {
    assert.equal(J.ok.status, 200, J.ok.text);
    const a = J.ok.body;
    assert.deepEqual(Object.keys(a).sort(), KUBERNETES.connection_check_keys);
    assert.equal(a.reachable, true);
    assert.equal(a.failure, null, JSON.stringify(a.failure));
    assert.equal(a.server_version, 'v1.36.5+k3s1');
    assert.equal(a.client_version, 'v1.36.6');
    assert.deepEqual(a.version_skew, { client: 'v1.36.6', server: 'v1.36.5+k3s1', minor_versions: 0, supported: true });
    assert.deepEqual(a.identity, { username: 'system:serviceaccount:surety-alpha:surety-deployer' }, 'whoami');
    assert.deepEqual(a.contexts, [CONTEXT, 'somewhere-else']);
    assert.equal(a.namespace_exists, true);
    assert.equal(a.qualification_namespace, QNS);
    assert.equal(a.qualification_namespace_exists, true);
    assert.deepEqual(a.cluster, { server: SERVER, id: KS_UID, ca_sha256: sha(CA) });
    assert.ok(!Number.isNaN(Date.parse(a.at)), a.at);
    assert.equal(a.namespaces, null);
    assert.match(a.namespaces_refused, /^Namespaces are configured explicitly/);
    assert.ok(!J.ok.text.includes(TOKEN), 'no secret in the answer');
  });

  test('(a) permissions: exactly the everyday verbs, each with its namespace and why, all allowed; pods/portforward asked as a subresource', () => {
    const p = J.ok.body.permissions;
    for (const x of p) {
      assert.deepEqual(Object.keys(x).sort(), KUBERNETES.permission_keys, JSON.stringify(x));
      assert.equal(x.allowed, true, JSON.stringify(x));
      assert.ok(typeof x.why === 'string' && x.why.length > 0);
    }
    assert.deepEqual(asked(p), everyday(NS, QNS));
    assert.equal(p.length, 41);
    const canI = J.okCalls.filter((c) => c.argv.includes('can-i'));
    const pf = canI.filter((c) => c.argv.includes('--subresource=portforward'));
    assert.equal(pf.length, 2, 'asked once in each namespace');
    for (const c of pf) assert.deepEqual(c.argv.slice(c.argv.indexOf('can-i')), ['can-i', 'create', 'pods', '--subresource=portforward']);
    assert.ok(!canI.some((c) => c.argv.includes('pods/portforward')), 'never as a pod named portforward');
    assert.deepEqual(namespaceListings(J.allCalls).map((c) => c.argv.join(' ')), [], 'no namespace listed, nor asked whether it may be');
    // R-K1: the data verbs are asked (create, patch, delete only), never a read or a watch of a Secret.
    const dataAsks = canI.filter((c) => /secrets|persistentvolumeclaims|statefulsets/.test(c.argv.join(' ')));
    for (const c of dataAsks) assert.ok(KUBERNETES.data_verbs.includes(c.argv.slice(c.argv.indexOf('can-i') + 1, c.argv.indexOf('can-i') + 3).join(' ')), `only a data verb is asked of a data resource (${c.argv.join(' ')})`);
    assert.ok(!J.okCalls.some((c) => c.argv.includes('can-i') && /watch|events/.test(c.argv.join(' '))), 'no watch or events asked');
  });

  test('(a) data_verbs: create, patch and delete on secrets, persistentvolumeclaims and statefulsets.apps in the namespace, each allowed false, none in permissions; never asked for', () => {
    const d = J.ok.body.data_verbs;
    assert.ok(Array.isArray(d), JSON.stringify(J.ok.body));
    for (const x of d) {
      assert.deepEqual(Object.keys(x).sort(), KUBERNETES.data_verb_keys, JSON.stringify(x));
      assert.equal(x.namespace, NS, JSON.stringify(x));
      assert.equal(x.allowed, false, `the scoped credential holds no ${x.verb} on ${x.resource}`);
    }
    assert.deepEqual(d.map((x) => `${x.verb} ${x.resource}`).sort(), [...KUBERNETES.data_verbs].sort());
    const perms = J.ok.body.permissions.map((p) => `${p.verb} ${p.resource}`);
    for (const v of KUBERNETES.data_verbs) assert.ok(!perms.includes(v), `${v} is not an everyday permission`);
    assert.equal(J.ok.body.failure, null, 'a data verb the credential lacks is not a failure of the check');
    const dataWrite = (c) => WRITES.includes(verbOf(c)) && (c.argv.some((x) => /^(secrets?|persistentvolumeclaims?|pvc|statefulsets?(\.apps)?)(\/|$)/.test(x)) || /"?kind"?:\s*"?(Secret|PersistentVolumeClaim|StatefulSet)\b/.test(c.stdin ?? ''));
    assert.deepEqual(J.allCalls.filter(dataWrite).map((c) => c.argv.join(' ')), [], 'no write of a Secret, PVC or StatefulSet');
  });

  test('(b) a location before it is written: the same answer, nothing written or recorded', () => {
    assert.equal(J.pre.status, 200, J.pre.text);
    assert.deepEqual(Object.keys(J.pre.body).sort(), KUBERNETES.connection_check_keys);
    assert.equal(J.pre.body.reachable, true);
    assert.equal(J.pre.body.failure, null, JSON.stringify(J.pre.body.failure));
    assert.deepEqual(asked(J.pre.body.permissions), everyday(NS, QNS));
    assert.deepEqual(J.pre.body.cluster, { server: SERVER, id: KS_UID, ca_sha256: sha(CA) });
    assert.equal(J.pre.body.namespaces, null);
    assert.equal(J.betaRead.status, 404, 'no environment was made');
    assert.equal(J.configsAfter, J.configsBefore, 'no configuration version written');
    assert.deepEqual(J.eventsAfter, J.eventsBefore, 'nothing recorded but the request\'s own audit');
    assert.deepEqual(J.preCalls.filter((c) => WRITES.includes(verbOf(c))).map((c) => c.argv.join(' ')), [], 'no write verb called');
  });

  test('(c) verbs the credential lacks: forbidden naming each verb, resource and namespace; those permissions not allowed', () => {
    assert.equal(J.denied.status, 200, J.denied.text);
    assert.equal(J.denied.body.failure?.code, 'forbidden', J.denied.text);
    for (const v of ['create deployments.apps in surety-alpha', 'create pods/portforward in surety-alpha', 'delete services in surety-alpha']) assert.ok(J.denied.body.failure.reason.includes(v), `names ${v}: ${J.denied.body.failure.reason}`);
    const refused = J.denied.body.permissions.filter((p) => p.allowed === false).map((p) => `${p.verb} ${p.resource} @${p.namespace}`).sort();
    assert.deepEqual(refused, ['create deployments.apps @surety-alpha', 'create pods/portforward @surety-alpha', 'delete services @surety-alpha', 'create deployments.apps @surety-qual', 'create pods/portforward @surety-qual', 'delete services @surety-qual'].sort());
  });

  test('(d) the API unreachable: cluster_unreachable within the read deadline', () => {
    assert.equal(J.down.status, 200, J.down.text);
    assert.equal(J.down.body.reachable, false);
    assert.equal(J.down.body.failure?.code, 'cluster_unreachable', J.down.text);
    assert.ok(J.downMs <= J.readDeadlineMs, `answered in ${J.downMs} ms, within the read deadline ${J.readDeadlineMs} ms`);
    assert.equal(J.down.body.namespace_exists, null, 'unknown, never false');
  });

  test('(d) the environment unknown, never healthy, while the cluster is unreachable', () => {
    assert.equal(J.healthy?.condition, 'healthy', `observed healthy before (${JSON.stringify(J.healthy)})`);
    const r = J.downRead;
    assert.notEqual(r.observed?.condition, 'healthy', JSON.stringify(r.observed));
    assert.equal(r.observed?.condition, 'unknown', JSON.stringify(r.observed));
    assert.ok(r.conditions.some((c) => c?.code === 'cluster_unreachable'), JSON.stringify(r.conditions));
  });

  test('(e) the qualification namespace absent: qualification_namespace_exists false; the qualification refused qualification_namespace_missing with the owner\'s procedure; no namespace made', () => {
    assert.equal(J.noQ.status, 200, J.noQ.text);
    assert.equal(J.noQ.body.qualification_namespace, 'surety-qualification');
    assert.equal(J.noQ.body.qualification_namespace_exists, false);
    assertRefused(J.noQQualify, 409, 'qualification_namespace_missing', 'a qualification namespace the owner has not made');
    assert.match(J.noQQualify.body.reason, /surety-qualification/);
    assert.match(J.noQQualify.body.what_to_do, /QUALIFICATION-BOOTSTRAP\.md/, 'the owner\'s procedure');
    assert.deepEqual(namespaceWrites(J.allCalls).map((c) => c.argv.join(' ')), [], 'no namespace created or deleted');
  });
});
