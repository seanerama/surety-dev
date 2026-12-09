// Fixtures and reads for the §3n service-mode rows M656 to M662 (the M7
// plan §3n; D4 §§2, 5, 6, 7; SEAM.md §§592, 593 as the Builder proposed
// them). Kernel lane: a harness engine, the scripted roles and check
// boundary, the REAL kubernetes adapter of the engine calling the
// Verifier's service-mode fake kubectl (`fake-kubectl-service.mjs` beside
// this file), and a FAKE registry (an HTTP server of the test answering
// /v2/<name>/manifests|blobs/<digest>, the config blob carrying the
// `io.surety.artifact_digest` label), as the Builder's developer test
// test/unit/kubernetes-service-journey.test.mjs at 3785bc71 does (its
// registry copied here). No registry, image build or cluster is reached.
//
// The location's kubeconfig, the terminal's decoy ~/.kube/config and the
// engine start are the §3c harness's (kubernetes.mjs, the first Verifier's
// port): every kubeconfig is synthetic.

import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { recordExit } from '../checks/selection.mjs';
import { registrationsBy } from '../checks/repair.mjs';
import { addItem, roleThat, step, waitForCandidates } from '../gitruns.mjs';
import { changePolicy } from '../journal.mjs';
import { runsOf, tickUntil } from '../runs.mjs';
import { withStore } from '../store.mjs';
import { candidateRow, deployable, operationsOf, postDeployExecutions, qualifyByFixture, requestDeployment } from './kernel.mjs';
import { CONTEXT, KS_UID, NS, SERVER, TOKEN, defaultScenario, freePort, kubeconfigJson, sha, startKubeEngine } from './kubernetes.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const FAKE_KUBECTL_SERVICE = join(HERE, 'fake-kubectl-service.mjs');
export const REGISTRY_HOST = 'registry.k8sv.test:5000';
export const LABEL = 'io.surety.artifact_digest';
// The database password of the fixture's Secret: distinctive, so its
// absence from every argv, manifest and read can be asserted (M658 (a)).
export const DB_PASSWORD = 'k8sv2-db-password-5e1f0c3a9b7d4e2f';
export const DB_PASSWORD_B64 = Buffer.from(DB_PASSWORD).toString('base64');
// The scoped ServiceAccount's RBAC as QUALIFICATION-BOOTSTRAP.md grants it:
// no verb on Secrets, PVCs or StatefulSets (the fake answers `no` to these).
export const DATA_DENIED = ['create', 'patch', 'delete'].flatMap((v) => ['secrets', 'persistentvolumeclaims', 'statefulsets.apps'].map((r) => `${v} ${r}`));

// ---- the fake registry -----------------------------------------------------------------------

export async function fakeRegistry(t) {
  const blobs = new Map();
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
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
    requests,
    // An image put by the operator (the scripted builder): its manifest digest.
    put(repository, labels, salt) {
      const config = Buffer.from(JSON.stringify({ architecture: 'amd64', os: 'linux', config: { Labels: labels }, salt }));
      const manifest = Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: 'application/vnd.oci.image.manifest.v1+json', config: { mediaType: 'application/vnd.oci.image.config.v1+json', digest: `sha256:${sha(config)}`, size: config.length }, layers: [] }));
      blobs.set(`${repository}:sha256:${sha(config)}`, config);
      blobs.set(`${repository}:sha256:${sha(manifest)}`, manifest);
      return `sha256:${sha(manifest)}`;
    },
  };
}

// ---- the fake kubectl (service mode) ----------------------------------------------------------

// The fixture's own objects, made outside Surety (with the sandbox's admin
// kubeconfig on a cluster): the database StatefulSet, its PVC and Secret,
// and a foreign ConfigMap. None carries a managed-by=surety label.
export function fixtureObjects(namespace = NS) {
  return [
    { namespace, kind: 'Secret', name: 'ticket-db', uid: '5ec7e700-0000-4000-8000-000000000001', labels: { app: 'ticket-db' }, annotations: {}, data: { password: DB_PASSWORD_B64, user: Buffer.from('ticket').toString('base64') } },
    { namespace, kind: 'PersistentVolumeClaim', name: 'data-ticket-db-0', uid: '5ec7e700-0000-4000-8000-000000000002', labels: { app: 'ticket-db' }, annotations: {} },
    { namespace, kind: 'StatefulSet', name: 'ticket-db', uid: '5ec7e700-0000-4000-8000-000000000003', labels: { app: 'ticket-db' }, annotations: {} },
    { namespace, kind: 'Service', name: 'ticket-db', uid: '5ec7e700-0000-4000-8000-000000000004', labels: { app: 'ticket-db' }, annotations: {} },
    { namespace, kind: 'ConfigMap', name: 'someone-elses', uid: '77777777-7777-7777-7777-777777777777', labels: { app: 'theirs' }, annotations: {} },
  ];
}
export const FIXTURE_UIDS = fixtureObjects().map((o) => o.uid);

export function installServiceKubectl(dir, { scenario = {}, objects = fixtureObjects() } = {}) {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'kubectl');
  writeFileSync(path, `#!${process.execPath}\n${readFileSync(FAKE_KUBECTL_SERVICE, 'utf8')}`);
  chmodSync(path, 0o755);
  const base = defaultScenario({ started_at: '2026-12-05T06:00:00Z', app_version: 'v1', ...scenario });
  base.clusters[SERVER].denied = [...DATA_DENIED, ...(scenario.denied ?? [])];
  writeFileSync(join(dir, 'scenario.json'), JSON.stringify(base));
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ objects, pods: [], seq: 0 }));
  const lines = (name) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  const k = {
    dir,
    path,
    pinned: { path, sha256: sha(readFileSync(path)) },
    calls: () => lines('calls.jsonl'),
    ready: () => lines('ready.jsonl'),
    app: () => lines('app.jsonl'),
    state: () => JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')),
    setState: (st) => writeFileSync(join(dir, 'state.json'), JSON.stringify(st)),
    scenario: () => JSON.parse(readFileSync(join(dir, 'scenario.json'), 'utf8')),
    setScenario: (patch) => writeFileSync(join(dir, 'scenario.json'), JSON.stringify({ ...k.scenario(), ...patch })),
    deployments: () => k.state().objects.filter((o) => o.kind === 'Deployment'),
    objects: () => k.state().objects.map((o) => `${o.kind}/${o.name}`).sort(),
  };
  return k;
}

// Every pod of generation `g` made Running and ready (the cluster finished
// a rollout the scenario held progressing), or not ready.
export function setPodsReady(kube, g, ready = true) {
  const st = kube.state();
  for (const p of st.pods) {
    if (String(p.labels?.['surety.dev/generation']) !== String(g)) continue;
    for (const c of p.status.containerStatuses ?? []) {
      c.ready = ready;
      if (ready) c.imageID = c.imageID || `${c.image.slice(0, c.image.indexOf('@'))}@${/sha256:[0-9a-f]{64}/.exec(c.image)[0]}`;
    }
    p.status.phase = 'Running';
  }
  kube.setState(st);
}

// The verb of a recorded call (its first argument that is not a flag).
export const verbOf = (c) => c.argv.find((a) => !a.startsWith('--'));
export const argsOf = (c) => c.argv.filter((a) => !a.startsWith('--'));

// ---- the service-mode location ---------------------------------------------------------------------

export function serviceContent(kube, registry, over = {}) {
  const { location, ...rest } = over;
  return {
    adapter: 'kubernetes',
    runtime: undefined,
    start: undefined,
    mode: 'service',
    location: { name: 'mini', kubeconfig: 'deploy/kube_alpha', context: CONTEXT, namespace: NS, ...location },
    kubectl: kube.pinned,
    registry: { host: REGISTRY_HOST, url: registry.url },
    env: { DATABASE_HOST: 'ticket-db', DATABASE_USER: 'ticket', DATABASE_NAME: 'ticket' },
    secret_refs: [{ env: 'DATABASE_PASSWORD', secret: 'ticket-db', key: 'password' }],
    readiness_path: '/healthz',
    migration_probe: '/__surety/schema',
    node_selector: { 'kubernetes.io/os': 'linux' },
    resources: { cpu: '200m', memory: '192Mi' },
    ...rest,
  };
}

// A scripted engine (kernel lane) with the service fake kubectl in
// `<root>/kb`, a fake registry, a project built and nominated (candidate
// 1, the ticket service's files) and its environment `alpha` configured in
// service mode; the adapter qualified by the labelled fixture. Returns ctx
// {fx, kube, registry, project, candidate, env, ...} with helpers.
export async function serviceFixture(t, { scenario = {}, objects, over = {}, policy } = {}) {
  const registry = await fakeRegistry(t);
  const { scriptedEngine } = await import('../runs.mjs');
  const fx = await scriptedEngine(t, { start: false });
  const kube = installServiceKubectl(join(fx.root, 'kb'), { scenario, objects });
  await startKubeEngine(fx);
  const port = await freePort();
  const config = { ...serviceContent(kube, registry, over), access: { method: 'port_forward', local_port: port } };
  const ctx = await deployable(fx, { config, name: 'alpha', qualify: false, files: { 'package.json': '{"name":"ticket","type":"module","scripts":{"start":"node src/server.mjs"}}\n', 'src/server.mjs': '// ticket v1\n' } });
  if (policy) await changePolicy(fx.engine, ctx.project, policy);
  ctx.qualification = await qualifyByFixture(fx.engine, { adapter: 'kubernetes' });
  Object.assign(ctx, { kube, registry, port, candidates: [ctx.candidate] });
  return ctx;
}

// The candidate's artifact digest, as the images read names it.
export async function artifactOf(ctx, candidate = ctx.candidate.id) {
  const res = await ctx.fx.engine.get(`/v1/projects/${ctx.project}/environments/alpha/images`);
  assert.equal(res.status, 200, `GET …/images (→ ${res.status} ${res.text})`);
  const c = candidateRow(ctx.fx.home, candidate);
  return { listed: res.body, artifact: c.artifact_digest ?? res.body.candidate?.artifact_digest };
}

// POST …/images of an image ref.
// `extra.environment` names another environment than alpha (not sent).
export const recordImageRef = (ctx, candidate, image_ref, { environment = 'alpha', ...extra } = {}) =>
  ctx.fx.engine.post(`/v1/projects/${ctx.project}/environments/${environment}/images`, { candidate, image_ref, built_by: 'operator: docker buildx (scripted)', published_by: 'operator: docker push (scripted)', ...extra });

// The operator's image of `candidate` (the scripted builder): built with the
// label naming its artifact, put in the fake registry and recorded. Returns
// {digest, image_ref, record}.
let salt = 0;
export async function operatorImage(ctx, candidate, version, { environment = 'alpha' } = {}) {
  const res = await ctx.fx.engine.get(`/v1/projects/${ctx.project}/environments/${environment}/images`);
  assert.equal(res.status, 200, res.text);
  const artifact = res.body.candidate?.id === candidate ? res.body.candidate.artifact_digest : candidateArtifact(ctx, candidate);
  assert.match(artifact ?? '', /^sha256:[0-9a-f]{64}$/, `the candidate's artifact digest is known (${JSON.stringify(res.body.candidate)})`);
  const digest = ctx.registry.put('ticket', { [LABEL]: artifact, 'io.surety.version': version }, `${version}-${++salt}`);
  const image_ref = `${REGISTRY_HOST}/ticket@${digest}`;
  const rec = await recordImageRef(ctx, candidate, image_ref, { environment });
  assert.equal(rec.status, 201, `the operator's image of ${candidate} (${version}) is recorded (→ ${rec.status} ${rec.text})`);
  return { digest, image_ref, record: rec.body.image, artifact };
}

// A candidate's artifact digest from the store (the sealed artifact's).
export function candidateArtifact(ctx, candidate) {
  // A candidate no longer current: the artifact digest an earlier image
  // record of it names, else its deploy operation's sealed artifact.
  return withStore(ctx.fx.home, (db) => {
    const rec = db.prepare('SELECT "artifact_digest" FROM "kubernetes_image_records" WHERE "candidate" = ? ORDER BY rowid DESC LIMIT 1').get(candidate)?.artifact_digest;
    if (rec) return rec;
    const op = db.prepare(`SELECT "subject" FROM "operations" WHERE "kind" = 'deploy' AND json_extract("subject", '$.candidate') = ? ORDER BY "seq" DESC LIMIT 1`).get(candidate);
    return op ? (JSON.parse(op.subject).artifact_digest ?? null) : null;
  });
}

// The next candidate of the project (a fix item whose Builder writes `file`
// and asks for the nomination), its workspace checks recorded passing.
export async function nextServiceCandidate(ctx, file = 'src/server.mjs', text = '// next\n') {
  const { fx, project } = ctx;
  const n = ctx.candidates.length + 1;
  const item = await addItem(fx, project, 'fix');
  fx.scripted.script(item, [roleThat([step.write(file, text)], { nominate: true })]);
  await tickUntil(fx.engine, project, () => (runsOf(fx.home, item)[0]?.state === 'ended' ? true : undefined), { max: 16, what: `candidate ${n}'s build run to end` });
  const c = (await waitForCandidates(fx, project, n)).at(-1);
  const reg = await tickUntil(fx.engine, project, () => {
    const r = registrationsBy(fx.home, c.id);
    return r.acc && r.smoke ? r : undefined;
  }, { max: 8, what: `candidate ${n}'s nomination registrations` });
  for (const k of ['acc', 'smoke']) await recordExit(fx.engine, reg[k].id, 0);
  ctx.candidates.push(c);
  return c;
}

const ended = (home, op) => withStore(home, (db) => db.prepare('SELECT "orchestration_stage" FROM "operations" WHERE "id" = ?').get(op)?.orchestration_stage) === 'ended';
export const outcomeDetail = (home, op) => withStore(home, (db) => JSON.parse(db.prepare('SELECT "outcome_detail" FROM "operations" WHERE "id" = ?').get(op)?.outcome_detail ?? 'null'));
export const verificationOf = (home, op) => withStore(home, (db) => db.prepare('SELECT * FROM "deployment_verifications" WHERE "operation" = ? ORDER BY rowid DESC LIMIT 1').get(op));

// The owner's deployment of `candidate`, carried through its verification
// round (the post-deploy check recorded with `exit`) to the operation's end.
// Returns {request, operation, execution, verification, detail}.
export async function deployService(ctx, candidate, { exit = 0, expectExecution = true, max = 24, environment = 'alpha' } = {}) {
  const { fx, project } = ctx;
  const before = operationsOf(fx.home, project, 'deploy').map((o) => o.id);
  const execsBefore = postDeployExecutions(fx.home, candidate).map((x) => x.id);
  const request = await requestDeployment(fx.engine, project, candidate, environment);
  assert.ok([200, 201].includes(request.status), `the owner's deployment of ${candidate} is accepted (→ ${request.status} ${request.text})`);
  const operation = await tickUntil(fx.engine, project, () => operationsOf(fx.home, project, 'deploy').find((o) => !before.includes(o.id)), { max, what: 'the deploy operation' });
  let execution = null;
  if (expectExecution) {
    // (null is never a tickUntil answer: the operation's end without a new execution is {none: true}.)
    const found = await tickUntil(fx.engine, project, () => postDeployExecutions(fx.home, candidate).find((x) => !execsBefore.includes(x.id)) ?? (ended(fx.home, operation.id) ? { none: true } : undefined), { max, what: 'the round\'s post-deploy check or the operation\'s end' });
    execution = found.none ? null : found;
    if (execution) await recordExit(fx.engine, execution.id, exit);
  }
  await tickUntil(fx.engine, project, () => (ended(fx.home, operation.id) ? true : undefined), { max, what: 'the deploy operation to end' });
  return { request, operation, execution, verification: verificationOf(fx.home, operation.id), detail: outcomeDetail(fx.home, operation.id) };
}

export async function envRead(ctx, environment = 'alpha') {
  const res = await ctx.fx.engine.get(`/v1/projects/${ctx.project}/environments/${environment}`);
  assert.equal(res.status, 200, `the environment read (→ ${res.status} ${res.text})`);
  return { env: res.body.environment, text: res.text };
}

// Counts over the store (read-only): deployment requests and operations of the project.
export const storeCounts = (ctx) =>
  withStore(ctx.fx.home, (db) => ({
    deployment_requests: db.prepare('SELECT COUNT(*) AS n FROM "deployment_requests" WHERE "project" = ?').get(ctx.project).n,
    operations: db.prepare('SELECT COUNT(*) AS n FROM "operations" WHERE "project" = ?').get(ctx.project).n,
    authorizations: db.prepare('SELECT COUNT(*) AS n FROM "deployment_authorizations"').get().n,
  }));

export { TOKEN, kubeconfigJson };
