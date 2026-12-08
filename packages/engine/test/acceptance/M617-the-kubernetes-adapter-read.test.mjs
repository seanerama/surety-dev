// M617, the adapter read (slice 51; kernel lane). The M7 plan §3c M617
// (DRAFT 1); D4 §2.1, §13.1; the owner's rulings of 2026-10-29 (the label;
// namespace listing disabled; pin a compatible kubectl); SHAPES.md
// (kubernetes) §§1, 6 and RECORD-k8s-followup.md (K2, the 5f67a8b5
// addendum); contract/kubernetes.json; SEAM.md §§583, 584, 592.
//
// (a) GET /v1/adapters/kubernetes: label, description, deferred, credential
//     naming the scoped ServiceAccount the bootstrap creates (surety-deployer)
//     and the register route (amended for objection 227), image_path, access_methods,
//     artifact_max_bytes, modes static and service, outputs node_service
//     hosted and static_site hosted and downloadable (objection 245, the
//     driver's ruling R-K1; SEAM.md §592), qualification;
//     namespaces never listed (the adapter read; the connection check:
//     null with the sentence; no call lists them or asks to);
// (b) kubectl_candidates [{path, sha256, version, source}], each version
//     read by the engine, the pinned ones first newest first, then the
//     system path's; `kubectl` the first; the skew rule stated;
// (c) images {init, runtime} from the engine keys, digest-pinned, or null;
//     the engine never resolves a tag;
// (d) another adapter: 404 not_found.
//
// The engine's HOME is the fixture's: `<HOME>/surety-tools/kubectl/<dir>/kubectl`
// are this test's fake kubectls, each printing a client version of the
// test's choosing (v1.35.2's prints v1.35.9, so a version the engine
// reports was read from the binary, not from its directory's name). The
// system path's candidate is whatever this host has; it is asked only
// `version --client` by the engine, in the engine's own empty HOME, and is
// asserted by shape only (SEAM.md §584).

import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';

import { sharedFixture } from './harness/gates.mjs';
import { startRefused } from './harness/engine.mjs';
import { KUBERNETES, IMAGES, kubeFixture, kubeProject, namespaceListings, sha } from './harness/deploy/kubernetes.mjs';

const TOOLS = { 'v1.36.6': 'v1.36.6', 'v1.35.2': 'v1.35.9', 'v1.34.0': 'v1.34.0', 'not-a-version': 'v1.99.0' };
const PINNED_ORDER = ['v1.36.6', 'v1.35.2', 'v1.34.0'];

describe('M617 the kubernetes adapter read', () => {
  const shared = sharedFixture();
  const J = {};
  before(async () => {
    const { fx, kube } = await kubeFixture(shared.context, { tools: TOOLS });
    Object.assign(J, { fx, kube });
    J.read = await fx.engine.get('/v1/adapters/kubernetes');
    J.again = await fx.engine.get('/v1/adapters/kubernetes');
    J.ctx = await kubeProject(fx, kube, { qualify: false });
    J.check = await fx.engine.post(`/v1/projects/${J.ctx.project}/environments/alpha/connection-check`, {});
    J.unknown = await fx.engine.get('/v1/adapters/no_such_adapter');
    J.scripted = await fx.engine.get('/v1/adapters/scripted');
  });
  after(() => shared.cleanup());

  test('(a) the label, description and what is deferred: a static-site Kubernetes preview, image build and publish deferred', () => {
    assert.equal(J.read.status, 200, J.read.text);
    const r = J.read.body;
    assert.equal(r.adapter, KUBERNETES.adapter);
    assert.equal(r.adapter_version, KUBERNETES.adapter_version);
    assert.equal(r.label, KUBERNETES.label);
    assert.equal(typeof r.description, 'string');
    assert.ok(r.description.startsWith(KUBERNETES.label), r.description);
    assert.match(r.description, /image build and publish are deferred/);
    assert.ok(Array.isArray(r.deferred), JSON.stringify(r.deferred));
    for (const d of KUBERNETES.deferred_contains) assert.ok(r.deferred.some((x) => x.startsWith(d)), `deferred names ${d} (${JSON.stringify(r.deferred)})`);
  });

  test('(a) credential names the scoped ServiceAccount, the kubeconfig reference, its registration and its states', () => {
    const c = J.read.body.credential;
    assert.ok(c && typeof c === 'object', JSON.stringify(c));
    assert.equal(c.kubeconfig, 'deploy/<name>');
    assert.match(c.register, /^POST \/v1\/setup\/deploy-secrets /);
    assert.deepEqual(c.states, KUBERNETES.credential_states);
    assert.equal(c.rotate_warning_days, KUBERNETES.rotate_warning_days);
    // The row as amended for objection 227: "`credential` naming the scoped
    // ServiceAccount the bootstrap creates (`surety-deployer`) and the register route".
    const sa = c.service_account;
    assert.ok(sa && typeof sa === 'object', `credential.service_account (${JSON.stringify(c)})`);
    assert.equal(sa.name, 'surety-deployer');
    assert.equal(sa.namespace, 'surety-preview', "the bootstrap's namespace (QUALIFICATION-BOOTSTRAP.md step 1)");
    assert.deepEqual([...sa.bound_in].sort(), ['surety-preview', 'surety-qualification']);
    assert.match(sa.statement, /scoped ServiceAccount surety-deployer/);
    assert.match(sa.statement, /never the admin kubeconfig/);
    assert.match(sa.statement, /POST \/v1\/setup\/deploy-secrets/, 'the statement names the register route');
  });

  test('(a) the image path, access, the artifact bound, modes static and service, the outputs (node_service hosted; static_site hosted and downloadable) and the qualification state', () => {
    const r = J.read.body;
    assert.equal(r.image_path, KUBERNETES.image_path);
    assert.deepEqual(r.access_methods, KUBERNETES.access_methods);
    assert.equal(r.artifact_max_bytes, KUBERNETES.artifact_max_bytes_default);
    assert.deepEqual(r.modes, KUBERNETES.modes);
    assert.deepEqual(r.outputs, KUBERNETES.outputs);
    assert.deepEqual(Object.keys(r.qualification).sort(), ['at', 'id', 'status']);
    assert.equal(r.qualification.status, 'none', 'nothing qualified on a fresh engine');
    assert.equal(r.qualification.id, null);
  });

  test('(a) namespaces never listed: the adapter read says they are configured explicitly; the connection check serves null with that sentence; no call lists them or asks to', () => {
    assert.equal(typeof J.read.body.namespaces, 'string', 'the adapter read serves a sentence, never a list');
    assert.match(J.read.body.namespaces, /^Namespaces are configured explicitly/);
    assert.equal(J.check.status, 200, J.check.text);
    assert.equal(J.check.body.namespaces, null);
    assert.equal(J.check.body.namespaces_refused, J.read.body.namespaces, 'the same sentence');
    assert.deepEqual(namespaceListings(J.kube.calls()).map((c) => c.argv.join(' ')), [], 'no kubectl call listed namespaces or asked whether it may');
    const fakes = Object.values(J.fx.tools).flatMap((t) => t.calls());
    assert.deepEqual(namespaceListings(fakes).map((c) => c.argv.join(' ')), []);
  });

  test('(b) kubectl_candidates: each by path, SHA-256, the version the engine read from it, and source; pinned first, newest first, then the system path\'s', () => {
    const c = J.read.body.kubectl_candidates;
    assert.ok(Array.isArray(c), JSON.stringify(c));
    for (const x of c) assert.deepEqual(Object.keys(x).sort(), KUBERNETES.kubectl_candidate_keys, JSON.stringify(x));
    const pinned = c.filter((x) => x.source === 'surety_tools');
    assert.deepEqual(pinned.map((x) => x.path), PINNED_ORDER.map((d) => J.fx.tools[d].path), 'the pinned ones, newest first; a directory not named as a version is not offered');
    assert.deepEqual(pinned.map((x) => x.version), PINNED_ORDER.map((d) => TOOLS[d]), 'each version as the binary printed it (v1.35.2\'s prints v1.35.9)');
    for (const x of pinned) assert.equal(x.sha256, sha(readFileSync(x.path)), `${x.path}: its SHA-256`);
    assert.deepEqual(c.slice(0, pinned.length), pinned, 'the pinned ones come first');
    const rest = c.slice(pinned.length);
    assert.ok(rest.length <= 1, `at most the system path's first kubectl after them (${JSON.stringify(rest)})`);
    for (const x of rest) {
      assert.equal(x.source, 'system_path');
      assert.match(x.path, /^\/(usr\/)?(local\/)?s?bin\/kubectl$/);
      assert.match(x.sha256 ?? '', /^[0-9a-f]{64}$/);
    }
    for (const t of Object.values(J.fx.tools)) for (const call of t.calls()) assert.ok(call.argv[0] === 'version' && call.argv.includes('--client') && !call.argv.some((a) => a.startsWith('--kubeconfig') || a.startsWith('--context')), `a candidate is only asked its client version, of no kubeconfig or context (${call.argv.join(' ')})`);
    for (const d of PINNED_ORDER) assert.ok(J.fx.tools[d].calls().some((x) => x.argv.includes('--client')), `${d} was asked its client version`);
    assert.equal(J.fx.tools['not-a-version'].calls().length, 0, 'a directory not named as a version is never run');
  });

  test('(b) kubectl is the first candidate; the skew rule is stated', () => {
    const r = J.read.body;
    const first = r.kubectl_candidates[0];
    assert.deepEqual({ path: r.kubectl.path, sha256: r.kubectl.sha256, version: r.kubectl.version, source: r.kubectl.source }, first);
    assert.equal(r.kubectl.supported_skew_minor_versions, KUBERNETES.kubectl_skew_minor_versions);
    assert.match(r.kubectl_skew_rule, /within 1 minor version of its cluster's server version/);
    assert.match(r.kubectl_skew_rule, /kubectl_version_skew/);
  });

  test('(c) images: null while the engine keys are unset; the engine never resolves a tag', () => {
    assert.equal(J.read.body.images, null);
    assert.deepEqual(J.again.body.images, null, 'the same on a second read: nothing was resolved meanwhile');
  });

  test('(d) another adapter: 404 not_found', () => {
    assert.equal(J.unknown.status, 404, J.unknown.text);
    assert.equal(J.unknown.body.code, 'not_found');
    assert.equal(J.scripted.status, 404, J.scripted.text);
    assert.equal(J.scripted.body.code, 'not_found');
  });
});

describe('M617 (c) the images from the engine keys', () => {
  const shared = sharedFixture();
  const J = {};
  before(async () => {
    const both = await kubeFixture(shared.context, { config: { kubernetes_image_init: IMAGES.init, kubernetes_image_runtime: IMAGES.runtime } });
    J.both = (await both.fx.engine.get('/v1/adapters/kubernetes')).body.images;
    const one = await kubeFixture(shared.context, { config: { kubernetes_image_init: IMAGES.init } });
    J.one = (await one.fx.engine.get('/v1/adapters/kubernetes')).body.images;
    // A tag without a digest in the engine's configuration: the engine does
    // not start on it, and so serves no tag (SEAM.md §580: invalid_value naming the key).
    const tagged = await kubeFixture(shared.context, { config: {} });
    await tagged.fx.engine.stop();
    const file = join(tagged.fx.home, 'config.json');
    const cfg = JSON.parse(readFileSync(file, 'utf8'));
    writeFileSync(file, `${JSON.stringify({ ...cfg, kubernetes_image_init: 'docker.io/library/busybox:1.37', kubernetes_image_runtime: IMAGES.runtime }, null, 2)}\n`);
    J.tagged = await startRefused({ home: tagged.fx.home });
  });
  after(() => shared.cleanup());

  test('(c) both keys set: images {init, runtime} exactly as the owner pinned them by digest', () => {
    assert.deepEqual(J.both, { init: IMAGES.init, runtime: IMAGES.runtime });
    for (const v of Object.values(J.both)) assert.match(v, /@sha256:[0-9a-f]{64}$/);
  });

  test('(c) one key set: null, never half a pair', () => {
    assert.equal(J.one, null);
  });

  test('(c) a tag without a digest: the engine refuses the configuration naming the key, so no tag is ever served or resolved', () => {
    assert.notEqual(J.tagged.code, 0, `the engine did not start (exit ${J.tagged.code})`);
    assert.equal(J.tagged.refusal?.code, 'invalid_value', J.tagged.stderr.slice(-800));
    assert.match(JSON.stringify(J.tagged.refusal), /kubernetes_image_init/, 'it names the key');
  });
});
