// Developer test for DECISIONS item 75 (Sean 2026-12-09; row M655 (e)): the
// owner's connection check of an environment's written location is evidence.
// A failure that establishes the relay cannot open is stored as the
// environment's cluster_read failure (`source: 'connection_check'`), so the
// next reads (the environment read, GET …/environments, the project read's
// rows) serve `not_openable relay_unavailable` with the check's reason and
// POST …/relay refuses with it; a check answering `failure: null` clears it;
// a refused verb the relay does not need changes nothing; a check of a
// location sent in the body records nothing. Kernel: the engine on the
// Verifier's service fake kubectl.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { withStore } from '../acceptance/harness/store.mjs';
import { deployService, envRead, operatorImage, serviceFixture } from '../acceptance/harness/deploy/kubernetes-service.mjs';

test('item 75: the owner\'s connection check stores what blocks the relay, the one verdict serves it everywhere and the relay refuses with it; an unrelated refusal changes nothing; a clean check clears it', async (t) => {
  const ctx = await serviceFixture(t);
  const { fx, project, kube } = ctx;
  await operatorImage(ctx, ctx.candidate.id, 'v1');
  assert.equal((await deployService(ctx, ctx.candidate.id)).verification.outcome, 'verified');
  const server = Object.keys(kube.scenario().clusters)[0];
  const deny = (verbs) => {
    const sc = kube.scenario();
    sc.clusters[server].denied = [...sc.clusters[server].denied.filter((v) => !v.startsWith('create pods/') && !v.startsWith('create deployments')), ...verbs];
    kube.setScenario({ clusters: sc.clusters });
  };
  const check = (body = {}) => fx.engine.post(`/v1/projects/${project}/environments/alpha/connection-check`, body);
  const stored = () => withStore(fx.home, (db) => JSON.parse(db.prepare(`SELECT "cluster_read" FROM "environments" WHERE "project" = ? AND "name" = 'alpha'`).get(project).cluster_read ?? 'null'));
  const verdicts = async () => {
    const env = (await envRead(ctx)).env.preview;
    const list = (await fx.engine.get(`/v1/projects/${project}/environments`)).body.environments.find((e) => e.name === 'alpha').preview;
    const row = (await fx.engine.get(`/v1/projects/${project}`)).body.project.environments.find((e) => e.name === 'alpha').preview;
    return { env, list, row };
  };
  const same = (v, expected, what) => {
    for (const [k, p] of Object.entries(v)) assert.deepEqual(p, expected, `${what}: ${k}`);
  };
  let v = await verdicts();
  assert.equal(v.env.state, 'openable', JSON.stringify(v.env));
  const openable = v.env;

  // A refused verb the relay does not need: its own explanation, the verdict unchanged.
  deny(['create deployments.apps']);
  const unrelated = await check();
  assert.equal(unrelated.body.failure?.code, 'forbidden', unrelated.text);
  assert.ok(unrelated.body.permissions.some((p) => p.verb === 'create' && p.resource === 'deployments.apps' && p.allowed === false));
  same(await verdicts(), openable, 'an unrelated refusal');
  assert.equal(stored()?.failure ?? null, null);

  // A refused verb the relay needs: stored, served by every read, the relay refuses with it.
  deny(['create pods/portforward']);
  const blocking = await check();
  assert.equal(blocking.body.failure?.code, 'forbidden', blocking.text);
  const s = stored();
  assert.deepEqual([s.failure.code, s.failure.source], ['forbidden', 'connection_check']);
  v = await verdicts();
  t.diagnostic(`preview after the check: ${JSON.stringify(v.env)}`);
  assert.equal(v.env.state, 'not_openable');
  assert.equal(v.env.reason, 'relay_unavailable');
  assert.match(v.env.reason_text, /the owner's connection check failed forbidden \(the identity may not create pods\/portforward in surety-alpha, which the relay needs, at /);
  same(v, v.env, 'one verdict');
  const relay = await fx.engine.post(`/v1/projects/${project}/environments/alpha/relay`, {});
  assert.deepEqual([relay.status, relay.body.code, relay.body.reason], [409, 'relay_unavailable', v.env.reason_text]);

  // A check of a location sent in the body records nothing.
  deny([]);
  const location = { ...withStore(fx.home, (db) => JSON.parse(db.prepare(`SELECT c."content" FROM "environment_configs" c JOIN "environments" e ON e."current_config" = c."id" WHERE e."project" = ? AND e."name" = 'alpha'`).get(project).content)).location };
  const { cluster: _c, ...unbound } = location;
  const bodyForm = await check({ location: unbound, kubectl: kube.pinned });
  assert.equal(bodyForm.status, 200, bodyForm.text);
  assert.equal(stored().failure?.source, 'connection_check', 'still the stored failure');

  // The owner's clean check clears it: openable again.
  const clean = await check();
  assert.equal(clean.body.failure, null, clean.text);
  assert.equal(stored().failure, null);
  same(await verdicts(), openable, 'cleared');

  // The cluster unreachable: stored as cluster_unreachable; reachable again and checked: cleared.
  const sc = kube.scenario();
  sc.clusters[server].reachable = false;
  kube.setScenario({ clusters: sc.clusters });
  await check();
  assert.equal(stored().failure?.code, 'cluster_unreachable');
  assert.equal((await verdicts()).env.reason, 'relay_unavailable');
  sc.clusters[server].reachable = true;
  kube.setScenario({ clusters: sc.clusters });
  await check();
  same(await verdicts(), openable, 'reachable again');
});
