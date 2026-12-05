// M656, from a sealed candidate to a runnable image digest (slice 53;
// kernel lane). The M7 plan §3n M656 (DRAFT 1, the driver, 2026-12-05); the
// director brief's deliverable 2; D4 §§2, 5.
//
// (a) PUT …/config of a Kubernetes location in service mode is accepted
//     (registry, Secret references); POST …/images {candidate, image_ref,
//     built_by, published_by} records {id, candidate, artifact_digest,
//     image_ref, image_digest, built_by, published_by, recorded_at} after
//     the engine reads the registry's manifest digest; a tag is refused
//     mutable_image_reference; an image whose label names another
//     candidate's artifact is refused image_not_of_candidate;
// (b) the deploy record names the image record; the adapter read's
//     `deferred` still names image build and publishing; the environment
//     read reports the image {expected_digest, built_by, published_by}
//     beside the deployment, the operator's work, never Surety's;
// (c) before any record: the readiness read names image_not_recorded as
//     the operator's next step and POST …/deployments is refused the same.
//
// Kernel: the Verifier's service fake kubectl, the scripted builder (the
// test puts the operator's image in a fake registry) and the fake registry
// (harness/deploy/kubernetes-service.mjs).

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { assertRefused } from './harness/fixtures.mjs';
import { sharedFixture } from './harness/gates.mjs';
import { withStore } from './harness/store.mjs';
import { configsOf, configure, operationsOf, requestDeployment } from './harness/deploy/kernel.mjs';
import { LABEL, REGISTRY_HOST, deployService, envRead, recordImageRef, serviceContent, serviceFixture } from './harness/deploy/kubernetes-service.mjs';
import { freePort } from './harness/deploy/kubernetes.mjs';
import { pageBuilt, pagePublished } from './harness/deploy/static-journey.mjs';
import { projectRead } from './harness/prototype.mjs';

const show = (v) => JSON.stringify(v)?.slice(0, 2500);

describe('M656 from a sealed candidate to a runnable image digest', () => {
  const shared = sharedFixture();
  const J = {};
  before(async () => {
    const ctx = await serviceFixture(shared.context);
    J.ctx = ctx;
    const { fx, project } = ctx;
    J.config = configsOf(fx.home, ctx.env.id).at(-1)?.content;
    J.adapter = await fx.engine.get('/v1/adapters/kubernetes');
    // (c) before any image record: the deployment request refused.
    J.refused0 = await requestDeployment(fx.engine, project, ctx.candidate.id, 'alpha');
    // (c) the readiness read is served for a complete planned build only: a
    // second project of the same engine, published and built to its
    // completion on the kernel lane (static-journey.mjs, as M616 (e) and
    // M619 do), its tree a Node service, its alpha in service mode.
    const { p: page } = await pagePublished(fx, { name: 'ticket-k8s-readiness' });
    await pageBuilt(fx, page);
    J.page = page.id;
    const pc = { adapter_version: '1', targets: ['app'], port: 8080, check_secrets: [], egress: [], artifact: { exclude: [] }, identity_method: 'tree_digest', ...serviceContent(ctx.kube, ctx.registry), access: { method: 'port_forward', local_port: await freePort() } };
    delete pc.runtime;
    delete pc.start;
    await configure(fx.engine, page.id, 'alpha', pc);
    J.readiness0 = (await projectRead(fx, page.id)).build.deploy_readiness;
    J.pageCandidate = J.readiness0?.blocker?.subject ?? null;
    J.pageRefused = J.pageCandidate ? await requestDeployment(fx.engine, page.id, J.pageCandidate, 'alpha') : null;
    J.listed = await fx.engine.get(`/v1/projects/${project}/environments/alpha/images`);
    const artifact = J.listed.body?.candidate?.artifact_digest;
    J.artifact = artifact;
    // (a) the operator's images, put in the fake registry by the scripted builder.
    J.good = ctx.registry.put('ticket', { [LABEL]: artifact, 'io.surety.version': 'v1' }, 'good');
    J.other = ctx.registry.put('ticket', { [LABEL]: `sha256:${'0'.repeat(64)}`, 'io.surety.version': 'v1' }, 'other');
    J.tag = await recordImageRef(ctx, ctx.candidate.id, `${REGISTRY_HOST}/ticket:v1`);
    J.tagLatest = await recordImageRef(ctx, ctx.candidate.id, `${REGISTRY_HOST}/ticket`);
    J.notOurs = await recordImageRef(ctx, ctx.candidate.id, `${REGISTRY_HOST}/ticket@${J.other}`);
    J.registryBefore = [...ctx.registry.requests];
    J.recorded = await recordImageRef(ctx, ctx.candidate.id, `${REGISTRY_HOST}/ticket@${J.good}`, { built_by: 'operator: docker buildx build (scripted)', published_by: 'operator: docker push (scripted)' });
    J.registryAfter = [...ctx.registry.requests];
    J.events = withStore(fx.home, (db) => db.prepare(`SELECT "payload" FROM "events" WHERE "type" = 'deploy.image_recorded' ORDER BY "seq"`).all().map((r) => JSON.parse(r.payload)));
    // (c) the page project's candidate's image recorded: the blocker is gone.
    if (J.pageCandidate) {
      const listed = await fx.engine.get(`/v1/projects/${page.id}/environments/alpha/images`);
      const d = ctx.registry.put('ticket', { [LABEL]: listed.body?.candidate?.artifact_digest, 'io.surety.version': 'page' }, 'page');
      J.pageRecorded = await fx.engine.post(`/v1/projects/${page.id}/environments/alpha/images`, { candidate: J.pageCandidate, image_ref: `${REGISTRY_HOST}/ticket@${d}`, built_by: 'operator', published_by: 'operator' });
      J.readiness1 = (await projectRead(fx, page.id)).build.deploy_readiness;
    }
    // (b) deployed.
    J.d1 = await deployService(ctx, ctx.candidate.id);
    J.op = operationsOf(fx.home, project, 'deploy').at(-1);
    J.frozen = withStore(fx.home, (db) => JSON.parse(db.prepare('SELECT "finalizer_inputs" FROM "operations" WHERE "id" = ?').get(J.op.id).finalizer_inputs ?? 'null'));
    J.er = (await envRead(ctx)).env;
  });
  after(() => shared.cleanup());

  test('(a) PUT …/config of a service-mode Kubernetes location is accepted: mode service, the registry and the Secret by reference', () => {
    const c = J.config;
    assert.equal(c.mode, 'service', show(c));
    assert.equal(c.registry.host, REGISTRY_HOST);
    assert.deepEqual(c.secret_refs, [{ env: 'DATABASE_PASSWORD', secret: 'ticket-db', key: 'password' }]);
  });

  test('(a) a tag is refused mutable_image_reference (400), with or without a named tag; nothing recorded', () => {
    assertRefused(J.tag, 400, 'mutable_image_reference', 'a tag');
    assertRefused(J.tagLatest, 400, 'mutable_image_reference', 'no digest at all');
  });

  test("(a) an image whose label names another candidate's artifact is refused image_not_of_candidate (409)", () => {
    assertRefused(J.notOurs, 409, 'image_not_of_candidate', "another candidate's image");
  });

  test('(a) the record {id, candidate, artifact_digest, image_ref, image_digest, built_by, published_by, recorded_at} after the engine read the registry\'s manifest digest', (t) => {
    t.diagnostic(`record: ${show(J.recorded.body)}`);
    assert.equal(J.recorded.status, 201, J.recorded.text);
    const r = J.recorded.body.image;
    for (const k of ['id', 'candidate', 'artifact_digest', 'image_ref', 'image_digest', 'built_by', 'published_by', 'recorded_at']) assert.ok(r[k] !== undefined && r[k] !== null, `the record names ${k} (${show(r)})`);
    assert.equal(r.candidate, J.ctx.candidate.id);
    assert.equal(r.artifact_digest, J.artifact, "the candidate's artifact digest");
    assert.equal(r.image_digest, J.good, "the registry's manifest digest");
    assert.equal(r.image_ref, `${REGISTRY_HOST}/ticket@${J.good}`);
    assert.deepEqual([r.built_by, r.published_by], ['operator: docker buildx build (scripted)', 'operator: docker push (scripted)']);
    assert.ok(!Number.isNaN(Date.parse(r.recorded_at)), r.recorded_at);
    const read = J.registryAfter.slice(J.registryBefore.length);
    assert.ok(read.includes(`GET /v2/ticket/manifests/${J.good}`), `the engine read the manifest by digest (${show(read)})`);
    assert.equal(J.events.length, 1, `one deploy.image_recorded event: the refusals recorded nothing (${show(J.events)})`);
  });

  test('(b) the deploy record names the image record; the operation verified', (t) => {
    t.diagnostic(`frozen image: ${show(J.frozen?.image)}; verification ${J.d1.verification?.outcome}`);
    assert.equal(J.frozen?.image?.record, J.recorded.body.image.id, show(J.frozen));
    assert.equal(J.frozen.image.image_digest, J.good);
    assert.equal(J.d1.verification?.outcome, 'verified', show(J.d1.verification));
  });

  test("(b) the adapter read's deferred still names image build and image publishing as the operator's", () => {
    assert.equal(J.adapter.status, 200, J.adapter.text);
    const d = J.adapter.body.deferred;
    assert.ok(d.includes('image build') && d.some((x) => /^image publish/.test(x)), show(d));
  });

  test('(b) the environment read reports the image {expected_digest, built_by, published_by} beside the deployment: the operator\'s, never Surety\'s', (t) => {
    t.diagnostic(`image: ${show(J.er.image)}`);
    const img = J.er.image?.current ?? J.er.image;
    assert.equal(img.expected_digest, J.good, show(J.er.image));
    assert.equal(img.built_by, 'operator: docker buildx build (scripted)');
    assert.equal(img.published_by, 'operator: docker push (scripted)');
    assert.ok(!/^surety\b/i.test(img.built_by) && !/^surety\b/i.test(img.published_by), 'never as Surety\'s work');
    assert.equal(J.er.serving?.image_digest, J.good, `beside the deployment it names (${show(J.er.serving)})`);
  });

  test('(c) no record: POST …/deployments refused image_not_recorded (409), naming the operator\'s step', (t) => {
    t.diagnostic(`refusal ${show(J.refused0.body)}`);
    assertRefused(J.refused0, 409, 'image_not_recorded', 'no image recorded');
    assert.match(J.refused0.body.what_to_do ?? '', /\/environments\/alpha\/images/, 'the refusal names the operator\'s step');
  });

  test('(c) a complete planned build, service mode, no record: the readiness read blocked image_not_recorded naming the operator\'s step; the request refused the same; recorded, the blocker gone', (t) => {
    t.diagnostic(`readiness before a record: ${show(J.readiness0)}`);
    t.diagnostic(`after: ${show(J.readiness1)}`);
    assert.equal(J.readiness0?.state, 'blocked', show(J.readiness0));
    assert.equal(J.readiness0.blocker?.what, 'image_not_recorded', show(J.readiness0));
    assert.match(J.readiness0.reason ?? '', /POST \/v1\/projects\/[^/]+\/environments\/alpha\/images/, 'the readiness read names the operator\'s step');
    assertRefused(J.pageRefused, 409, 'image_not_recorded', 'the request, as the readiness read said');
    assert.equal(J.pageRecorded?.status, 201, J.pageRecorded?.text);
    assert.notEqual(J.readiness1?.blocker?.what, 'image_not_recorded', `once recorded the blocker is gone (${show(J.readiness1)})`);
  });
});
