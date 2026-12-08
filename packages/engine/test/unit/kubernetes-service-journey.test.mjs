// Developer test for the kubernetes service mode through the engine's API on
// the kernel lane (the M7 plan §3n M656, M657, M660, M661): a disposable
// harness engine, the FAKE kubectl (fixtures/kubernetes/fake-kubectl.mjs) as
// the pinned kubectl and a FAKE registry (an HTTP server of this test
// answering /v2/<name>/manifests|blobs/<digest>), never a registry, image
// build or cluster. The operator's image of a Node service candidate is
// recorded by digest (a tag refused, another candidate's label refused);
// readiness and the deployment request name image_not_recorded before it;
// the Release Operator deploys the Deployment and the Service of the
// image; the round's identity read checks the pods' image IDs and the app's
// identity; the environment read serves the image, what serves and the
// preview verdict. Then a second image of the candidate whose rollout
// never becomes ready: the deployment fails rollout_timeout, generation 1
// keeps serving, the verdict stays openable, the read names the failure and
// the owner's redeploy; the owner's redeploy records its recovery. Reads
// alone make no deployment request.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { assertRefused } from '../acceptance/harness/fixtures.mjs';
import { scriptedEngine, tickUntil } from '../acceptance/harness/runs.mjs';
import { withStore } from '../acceptance/harness/store.mjs';
import { completeRound, deployable, operationsOf, postDeployExecutions, qualifyByFixture, requestDeployment } from '../acceptance/harness/deploy/kernel.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const sha = (b) => createHash('sha256').update(b).digest('hex');
const SERVER = 'https://10.20.30.40:6443';
const KS_UID = '1b4e28ba-2fa1-11d2-883f-0016d3cca427';
const CA = Buffer.from('-----BEGIN CERTIFICATE-----\nZmFrZSBjYQ==\n-----END CERTIFICATE-----\n');
const REGISTRY_HOST = 'registry.k8sb.test:5000';

const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

// A fake registry: images put by the test, served by digest only.
async function fakeRegistry(t) {
  const blobs = new Map();
  const server = http.createServer((req, res) => {
    const m = /^\/v2\/(.+)\/(manifests|blobs)\/(sha256:[0-9a-f]{64})$/.exec(req.url ?? '');
    const b = m && req.method === 'GET' ? blobs.get(`${m[1]}:${m[3]}`) : undefined;
    if (!b) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(b);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    put(repository, labels, salt) {
      const config = Buffer.from(JSON.stringify({ architecture: 'amd64', os: 'linux', config: { Labels: labels }, salt }));
      const manifest = Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: 'application/vnd.oci.image.manifest.v1+json', config: { mediaType: 'application/vnd.oci.image.config.v1+json', digest: `sha256:${sha(config)}`, size: config.length }, layers: [] }));
      blobs.set(`${repository}:sha256:${sha(config)}`, config);
      blobs.set(`${repository}:sha256:${sha(manifest)}`, manifest);
      return `sha256:${sha(manifest)}`;
    },
  };
}

test('M656, M657, M660, M661 on the fake kubectl and a fake registry: an operator\'s image recorded by digest, deployed and verified; a release that never becomes ready fails while generation 1 serves; the owner\'s redeploy recorded as its recovery', (t) => serviceJourney(t));

test('M657 (c), driver ruling R-K5: an app answering another identity fails its verification definitely: not_verified, no question raised, generation 1 kept serving and named', (t) => serviceJourney(t, { identityRelease: true }));

async function serviceJourney(t, { identityRelease = false } = {}) {
  // The registry listens before the engine's port is chosen (no collision).
  const registry = await fakeRegistry(t);
  const fx = await scriptedEngine(t, { start: false });
  const bin = join(fx.root, 'kb');
  mkdirSync(bin);
  const kubectl = join(bin, 'kubectl');
  writeFileSync(kubectl, `#!${process.execPath}\n${readFileSync(join(root, 'test', 'unit', 'fixtures', 'kubernetes', 'fake-kubectl.mjs'), 'utf8')}`);
  chmodSync(kubectl, 0o755);
  const scenario = {
    clusters: { [SERVER]: { uid: KS_UID, version: 'v1.36.5+k3s1', reachable: true, username: 'surety-deployer' } },
    namespaces: { 'kube-system': KS_UID, 'surety-alpha': 'a1a1a1a1-0000-0000-0000-000000000000' },
    rollout: 'available',
    started_at: '2026-12-05T06:00:00Z',
    app_version: 'v1',
  };
  const setScenario = (patch) => writeFileSync(join(bin, 'scenario.json'), JSON.stringify(Object.assign(scenario, patch)));
  setScenario({});
  const kubeconfig = join(fx.root, 'kubeconfig.json');
  writeFileSync(
    kubeconfig,
    JSON.stringify({
      clusters: [{ name: 'alpha', cluster: { server: SERVER, 'certificate-authority-data': CA.toString('base64') } }],
      contexts: [{ name: 'alpha-ctx', context: { cluster: 'alpha', user: 'deployer' } }],
      users: [{ name: 'deployer', user: { token: 'fake-token' } }],
    }),
    { mode: 0o600 },
  );
  await fx.start({ args: ['--secret-file', `deploy/kube_alpha=${kubeconfig}`] });
  const engine = fx.engine;

  const read = (await engine.get('/v1/adapters/kubernetes')).body;
  assert.deepEqual(read.modes, ['static', 'service']);
  assert.ok(read.deferred.includes('image build') && read.deferred.includes('image publish (registry)'), 'Surety builds and publishes no image');

  const pinned = { path: kubectl, sha256: sha(readFileSync(kubectl)) };
  const config = {
    adapter: 'kubernetes',
    runtime: undefined,
    start: undefined,
    mode: 'service',
    location: { name: 'mini', kubeconfig: 'deploy/kube_alpha', context: 'alpha-ctx', namespace: 'surety-alpha' },
    kubectl: pinned,
    registry: { host: REGISTRY_HOST, url: registry.url },
    secret_refs: [{ env: 'DATABASE_PASSWORD', secret: 'ticket-db', key: 'password' }],
    access: { method: 'port_forward', local_port: await freePort() },
  };
  const ctx = await deployable(fx, { config, name: 'alpha', qualify: false, files: { 'package.json': '{"name":"ticket","scripts":{"start":"node server.js"}}\n' } });
  const project = ctx.project;
  await qualifyByFixture(engine, { adapter: 'kubernetes' });
  const requests = () => withStore(fx.home, (db) => db.prepare('SELECT COUNT(*) AS n FROM "deployment_requests" WHERE "project" = ?').get(project).n);
  const operations = () => withStore(fx.home, (db) => db.prepare('SELECT COUNT(*) AS n FROM "operations" WHERE "project" = ?').get(project).n);

  // M656 (c): before any image, readiness and the request name the operator's step.
  // (The readiness block is deploy-readiness.test.mjs's: this harness build is not a complete planned build.)
  const refused = await requestDeployment(engine, project, ctx.candidate.id, 'alpha');
  assertRefused(refused, 409, 'image_not_recorded', 'no image recorded');
  assert.match(refused.body.what_to_do, /POST \/v1\/projects\/.*\/environments\/alpha\/images/);

  // The candidate's artifact digest, what the operator builds with.
  const listed = await engine.get(`/v1/projects/${project}/environments/alpha/images`);
  assert.equal(listed.status, 200, listed.text);
  assert.deepEqual(listed.body.records, []);
  const artifact = listed.body.candidate.artifact_digest;
  assert.match(artifact, /^sha256:[0-9a-f]{64}$/);
  assert.equal(listed.body.candidate.id, ctx.candidate.id);

  // M656 (a): a tag refused; another candidate's label refused; the image recorded.
  const good = registry.put('ticket', { 'io.surety.artifact_digest': artifact, 'io.surety.version': 'v1' }, 1);
  const other = registry.put('ticket', { 'io.surety.artifact_digest': `sha256:${'0'.repeat(64)}`, 'io.surety.version': 'v1' }, 2);
  const record = (image_ref) => engine.post(`/v1/projects/${project}/environments/alpha/images`, { candidate: ctx.candidate.id, image_ref, built_by: 'operator: docker buildx', published_by: 'operator: docker push' });
  assertRefused(await record(`${REGISTRY_HOST}/ticket:v1`), 400, 'mutable_image_reference', 'a tag');
  assertRefused(await record(`${REGISTRY_HOST}/ticket@${other}`), 409, 'image_not_of_candidate', 'another candidate\'s image');
  assertRefused(await record(`docker.io/library/ticket@${good}`), 422, 'image_not_in_registry', 'outside the location\'s registry');
  const rec = await record(`${REGISTRY_HOST}/ticket@${good}`);
  assert.equal(rec.status, 201, rec.text);
  t.diagnostic(`image record: ${JSON.stringify(rec.body.image)}`);
  assert.deepEqual([rec.body.image.image_digest, rec.body.image.artifact_digest, rec.body.image.identity_source, rec.body.image.version], [good, artifact, 'image_label', 'v1']);

  // Deploy v1: the Deployment and the Service of the image; verified by image ID and identity.
  const v1 = await requestDeployment(engine, project, ctx.candidate.id, 'alpha');
  assert.equal(v1.status, 201, v1.text);
  const execution = await tickUntil(engine, project, () => postDeployExecutions(fx.home, ctx.candidate.id)[0], { max: 16, what: 'the round to register its post-deploy check' });
  await completeRound(ctx, execution);
  const [op1] = operationsOf(fx.home, project, 'deploy');
  if (identityRelease) {
    // A fresh image of the candidate whose app answers another identity (never deployed: R-K3a deploys it).
    const other = registry.put('ticket', { 'io.surety.artifact_digest': artifact, 'io.surety.version': 'v1' }, 9);
    assert.equal((await record(`${REGISTRY_HOST}/ticket@${other}`)).status, 201);
    setScenario({ version_by_generation: { 1: 'v1', 2: 'v1' }, identity: `sha256:${'8'.repeat(64)}` });
    const r2 = await requestDeployment(engine, project, ctx.candidate.id, 'alpha');
    assert.ok([200, 201].includes(r2.status), r2.text);
    const op2 = await tickUntil(engine, project, () => operationsOf(fx.home, project, 'deploy').find((o) => o.id !== op1.id && withStore(fx.home, (db) => db.prepare('SELECT "orchestration_stage" FROM "operations" WHERE "id" = ?').get(o.id).orchestration_stage) === 'ended'), { max: 24, what: 'the second release ended' });
    const v = withStore(fx.home, (db) => db.prepare('SELECT "outcome", "identity_reads" FROM "deployment_verifications" WHERE "operation" = ? ORDER BY rowid DESC LIMIT 1').get(op2.id));
    assert.equal(v.outcome, 'failed', JSON.stringify(v));
    assert.ok(JSON.parse(v.identity_reads).some((x) => x.detail?.code === 'identity_differs'), v.identity_reads);
    const req = withStore(fx.home, (db) => db.prepare('SELECT r."outcome", r."work_item" FROM "deployment_requests" r JOIN "operations" o ON o."authorization" = r."authorization" WHERE o."id" = ?').get(op2.id));
    assert.equal(req.outcome, 'not_verified');
    const open = withStore(fx.home, (db) => db.prepare(`SELECT "kind", "subject_id" FROM "decisions" WHERE "status" = 'open' AND ("subject_id" = ? OR "subject_id" = ?)`).all(op2.id, req.work_item));
    assert.deepEqual(open, [], 'no question about the release');
    const er2 = (await engine.get(`/v1/projects/${project}/environments/alpha`)).body.environment;
    t.diagnostic(`identity failure read: ${JSON.stringify({ serving: er2.serving, last_failure: er2.last_failure, next_action: er2.next_action?.action })}`);
    assert.deepEqual([er2.serving.generation, er2.serving.image_digest], [1, good]);
    assert.equal(er2.last_failure.code, 'identity_differs');
    return;
  }
  const frozen = withStore(fx.home, (db) => JSON.parse(db.prepare('SELECT "finalizer_inputs" FROM "operations" WHERE "id" = ?').get(op1.id).finalizer_inputs));
  assert.deepEqual(frozen.image, { record: rec.body.image.id, image_ref: `${REGISTRY_HOST}/ticket@${good}`, image_digest: good, artifact_digest: artifact, version: 'v1', identity_source: 'image_label' });
  const verification = withStore(fx.home, (db) => db.prepare('SELECT "outcome", "identity_reads" FROM "deployment_verifications" WHERE "operation" = ? ORDER BY rowid DESC LIMIT 1').get(op1.id));
  assert.equal(verification.outcome, 'verified', JSON.stringify(verification));
  const st = JSON.parse(readFileSync(join(bin, 'state.json'), 'utf8'));
  assert.deepEqual(st.objects.filter((o) => o.kind !== 'Pod').map((o) => o.kind).sort(), ['Deployment', 'Service']);
  let er = (await engine.get(`/v1/projects/${project}/environments/alpha`)).body.environment;
  t.diagnostic(`image: ${JSON.stringify(er.image)}`);
  t.diagnostic(`serving: ${JSON.stringify(er.serving)}`);
  assert.equal(er.image.current.expected_digest, good);
  assert.equal(er.image.current.built_by, 'operator: docker buildx');
  assert.deepEqual([er.serving.generation, er.serving.image_digest, er.serving.version], [1, good, 'v1']);
  assert.equal(er.preview.state, 'openable', JSON.stringify(er.preview));
  assert.equal(er.last_failure, null);
  // R-K4: the current generation's verification, as recorded.
  t.diagnostic(`verification: ${JSON.stringify(er.verification)}`);
  assert.deepEqual([er.verification.generation, er.verification.outcome], [1, 'verified']);
  assert.deepEqual(er.verification.identity, { expected_digest: good, running_digest: good, artifact_digest: artifact, version: 'v1', result: 'match', code: null });
  assert.deepEqual(er.verification.behaviour, [['behaves', 'passed']]);
  assert.match(er.verification.at, /^\d{4}-/);
  assert.equal(er.verified_verification, null, 'the verified generation is the current one');

  // A second image of the candidate whose readiness never holds: the rollout times out.
  const bad = registry.put('ticket', { 'io.surety.artifact_digest': artifact, 'io.surety.version': 'v3-bad' }, 3);
  assert.equal((await record(`${REGISTRY_HOST}/ticket@${bad}`)).status, 201);
  setScenario({ rollout_by_generation: { 2: 'deadline' } });
  const v3 = await requestDeployment(engine, project, ctx.candidate.id, 'alpha');
  assert.ok([200, 201].includes(v3.status), v3.text);
  const op2 = await tickUntil(engine, project, () => operationsOf(fx.home, project, 'deploy').find((o) => o.id !== op1.id && withStore(fx.home, (db) => db.prepare('SELECT "orchestration_stage" FROM "operations" WHERE "id" = ?').get(o.id).orchestration_stage) === 'ended'), { max: 20, what: 'the failed release ended' });
  const detail = withStore(fx.home, (db) => JSON.parse(db.prepare('SELECT "outcome_detail" FROM "operations" WHERE "id" = ?').get(op2.id).outcome_detail));
  assert.equal(detail.code, 'rollout_timeout', JSON.stringify(detail));
  assert.equal(withStore(fx.home, (db) => db.prepare(`SELECT COUNT(*) AS n FROM "decisions" WHERE "kind" = 'rollout_partial'`).get().n), 0, 'no question: the release failed');
  er = (await engine.get(`/v1/projects/${project}/environments/alpha`)).body.environment;
  t.diagnostic(`failure read: ${JSON.stringify({ serving: er.serving, last_failure: er.last_failure, next_action: er.next_action, preview: er.preview })}`);
  assert.equal(er.serving.generation, 1, 'generation 1 still serves');
  assert.equal(er.last_failure.code, 'rollout_timeout');
  assert.equal(er.last_failure.generation, 2);
  assert.equal(er.next_action.action, 'redeploy_verified_candidate');
  assert.deepEqual(er.next_action.body, { candidate: ctx.candidate.id, environment: 'alpha' });
  // R-K3a: the route names the image record the redeploy will deploy (the verified one, not the failed newest).
  assert.deepEqual([er.next_action.image_record?.id, er.next_action.image_record?.image_digest], [rec.body.image.id, good]);
  assert.ok(er.next_action.text.includes(rec.body.image.id) && er.next_action.text.includes(good), er.next_action.text);
  assert.equal(er.preview.state, 'openable', 'the serving generation is openable (the failed attempt is not what runs)');
  assert.equal(er.supervision, 'attached');
  const live = JSON.parse(readFileSync(join(bin, 'state.json'), 'utf8')).objects.filter((o) => o.kind === 'Deployment').map((o) => o.name);
  assert.equal(live.length, 2, 'g1 kept beside the failed g2');

  // Driver ruling R-K2: before a teardown, what it removes and what survives it, from the store and
  // the configuration only (no kubectl call made by the read).
  const callsBefore = readFileSync(join(bin, 'calls.jsonl'), 'utf8').split('\n').length;
  const plan = (await engine.get(`/v1/projects/${project}/environments/alpha`)).body.environment.teardown;
  t.diagnostic(`teardown: ${JSON.stringify(plan)}`);
  assert.equal(readFileSync(join(bin, 'calls.jsonl'), 'utf8').split('\n').length, callsBefore, 'the read calls no kubectl');
  const base = (g) => `surety-${ctx.env.id.toLowerCase().replace('_', '-')}-g${g}`;
  assert.deepEqual(plan.removes, [{ kind: 'Deployment', name: base(1) }, { kind: 'Service', name: base(1) }, { kind: 'Deployment', name: base(2) }, { kind: 'Service', name: base(2) }]);
  assert.deepEqual(plan.survives.map((x) => [x.kind, x.name]), [['Secret', 'ticket-db'], ['Namespace', 'surety-alpha']]);
  assert.match(plan.survives[0].reason, /^not managed by Surety/);
  assert.match(plan.text, /^A teardown of alpha deletes Deployment .* \(by name, label and UID\); Secret ticket-db, Namespace surety-alpha and every object in the namespace not labelled app\.kubernetes\.io\/managed-by=surety survive/);

  // M661 (b): every read the console issues makes no request and no operation.
  const [r0, o0] = [requests(), operations()];
  for (const path of [`/v1/projects/${project}`, `/v1/projects/${project}/environments/alpha`, `/v1/projects/${project}/environments`, '/v1/projects', `/v1/projects/${project}/environments/alpha/images`]) assert.equal((await engine.get(path)).status, 200, path);
  assert.deepEqual([requests(), operations()], [r0, o0]);

  // M660 (b), (c): the owner's redeploy of the verified candidate is its recovery, and (driver ruling
  // R-K3) it deploys the image record verified for it, never the candidate's newer, failed record.
  setScenario({ rollout_by_generation: {} });
  const opsBefore = operationsOf(fx.home, project, 'deploy').map((o) => o.id);
  const recover = await requestDeployment(engine, project, ctx.candidate.id, 'alpha');
  assert.ok([200, 201].includes(recover.status), recover.text);
  const recovery = await tickUntil(engine, project, () => {
    const r = withStore(fx.home, (db) => db.prepare('SELECT "recovery" FROM "deployment_requests" WHERE "recovery" IS NOT NULL ORDER BY rowid DESC LIMIT 1').get());
    const v = r ? JSON.parse(r.recovery) : null;
    return v?.to_generation ? v : undefined;
  }, { max: 12, what: 'the recovery recorded with its generation' });
  t.diagnostic(`recovery: ${JSON.stringify(recovery)}`);
  assert.deepEqual([recovery.initiated_by, recovery.from_generation, recovery.serving_generation, recovery.to_generation], ['owner', 2, 1, 3]);
  const op3 = await tickUntil(engine, project, () => operationsOf(fx.home, project, 'deploy').find((o) => !opsBefore.includes(o.id)), { max: 12, what: 'the recovery operation' });
  const frozen3 = withStore(fx.home, (db) => JSON.parse(db.prepare('SELECT "finalizer_inputs" FROM "operations" WHERE "id" = ?').get(op3.id).finalizer_inputs));
  assert.equal(frozen3.image.image_digest, good, 'R-K3: the verified image, not the newest (failed) record');
  const exec3 = await tickUntil(engine, project, () => {
    const v = withStore(fx.home, (db) => db.prepare('SELECT "outcome" FROM "deployment_verifications" WHERE "operation" = ? ORDER BY rowid DESC LIMIT 1').get(op3.id));
    if (v) return { verified: v.outcome };
    return postDeployExecutions(fx.home, ctx.candidate.id).find((x) => x.id !== execution.id && x.status !== 'recorded');
  }, { max: 16, what: 'the recovery round' });
  if (exec3.id) await completeRound(ctx, exec3).catch(() => null);
  await tickUntil(engine, project, () => withStore(fx.home, (db) => db.prepare('SELECT "orchestration_stage" FROM "operations" WHERE "id" = ?').get(op3.id).orchestration_stage) === 'ended' || undefined, { max: 16, what: 'the recovery ended' });
  er = (await engine.get(`/v1/projects/${project}/environments/alpha`)).body.environment;
  t.diagnostic(`after recovery: ${JSON.stringify({ serving: er.serving, last_failure: er.last_failure, recovery: er.recovery })}`);
  assert.equal(er.serving.generation, 3);
  assert.equal(er.last_failure, null);
  const after = JSON.parse(readFileSync(join(bin, 'state.json'), 'utf8')).objects.filter((o) => o.kind === 'Deployment').map((o) => o.name);
  assert.deepEqual(after.length, 1, `only g3 left: the failed g2 and the replaced g1 removed (${after.join(', ')})`);
  assert.equal(er.recovery.initiated_by, 'owner');

  // After the teardown (R-K4 item 2): nothing serves, no recovery is offered, and the statement
  // removes nothing the store no longer records.
  assert.equal((await engine.post(`/v1/projects/${project}/environments/alpha/teardown`, {})).status, 202);
  await tickUntil(engine, project, () => operationsOf(fx.home, project, 'teardown').find((o) => withStore(fx.home, (db) => db.prepare('SELECT "state" FROM "deploy_journal_state" WHERE "operation" = ?').get(o.id)?.state) === 'finalized'), { max: 20, what: 'the teardown finalized' });
  er = (await engine.get(`/v1/projects/${project}/environments/alpha`)).body.environment;
  t.diagnostic(`after teardown: ${JSON.stringify({ serving: er.serving, last_failure: er.last_failure, next_action: er.next_action, teardown: er.teardown })}`);
  assert.equal(er.serving, null);
  assert.equal(er.next_action, null);
  assert.deepEqual(er.teardown.removes, []);
}
