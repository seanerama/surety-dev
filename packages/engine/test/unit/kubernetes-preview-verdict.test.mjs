// Developer tests for row M655 (the M7 plan §3n): the Kubernetes preview
// verdict is M654's verdict. previewVerdict (store/transitions/deploy.ts)
// answers for a kubernetes environment from the facts the store holds about
// the cluster as last reconciled (the running generation's workload recorded
// started, the location bound, no stored connection failure, no teardown)
// and from the kubernetes adapter's report in the worker's memory
// (settings.ts KubernetesHost: the adapter present, the pinned kubectl
// checked usable since this start, the deploy credential), never from an
// observation; the same object on the environment read, its list rows and
// the iteration reads; the relay route's target refusing with exactly its
// reason. Modelled on preview-verdict.test.mjs (M654): a scratch store with
// the engine's migrations; no engine, kubectl, cluster or host resource is
// started.

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import Database from 'better-sqlite3';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const dist = join(root, 'dist');
const { migrate } = await import(join(dist, 'store', 'migrate.js'));
const { transact, ENGINE_ACTOR } = await import(join(dist, 'store', 'transitions', 'tx.js'));
const { setEngineSettings, setServiceHost, setKubernetesHost, kubernetesHostFacts, kubectlKey, projectPolicy } = await import(join(dist, 'store', 'transitions', 'settings.js'));
const { configureHarness } = await import(join(dist, 'testing', 'seam.js'));
const { configureGit } = await import(join(dist, 'git', 'exec.js'));
const { prepareNewProject } = await import(join(dist, 'setup', 'projects.js'));
const { bootstrapProject } = await import(join(dist, 'store', 'transitions', 'project.js'));
const { readProject, readEnvironments, readOneEnvironment } = await import(join(dist, 'store', 'projections.js'));
const { listIterations, readIteration } = await import(join(dist, 'prototype', 'iterations.js'));
const { recordIterationAlpha } = await import(join(dist, 'store', 'transitions', 'prototype.js'));
const { relayTarget, relayOpened, relayClosed, PREVIEW_STATES, PREVIEW_REASONS } = await import(join(dist, 'store', 'transitions', 'deploy.js'));
const { missingCredential } = await import(join(dist, 'deploy', 'credential-state.js'));

const HEX = 'c'.repeat(64);
const KUBECTL = { path: '/home/o/surety-tools/kubectl/v1.36.6/kubectl', sha256: HEX, version: 'v1.36.6' };
const REF = 'deploy/kube_alpha';
const CLUSTER = { server: 'https://10.20.30.40:6443', ca_sha256: 'd'.repeat(64), id: '1b4e28ba-2fa1-11d2-883f-0016d3cca427' };
// A kubernetes location's configuration as PUT …/config writes it (bound).
const KUBE_CONTENT = {
  adapter: 'kubernetes',
  adapter_version: '1',
  targets: ['app'],
  mode: 'static',
  location: { name: 'mini', kubeconfig: REF, context: 'alpha-ctx', namespace: 'surety-alpha', cluster: CLUSTER },
  kubectl: KUBECTL,
  port: 8080,
  access: { method: 'port_forward', local_port: 18080 },
};
const OK = { ...missingCredential(REF), state: 'ok', path: '/home/o/kc', source: 'registered_file', reason: null, action: null };
// The adapter's report as the release operator makes it at start.
const HOST = { present: true, credentials: { [REF]: OK }, kubectl: { [kubectlKey(KUBECTL)]: null } };

const HUMAN = { actor_kind: 'human', actor_id: null, request_id: 'req-1' };
// The engine's first record of an environment: never observed (deploy.ts envRecord).
const NEVER_OBSERVED = JSON.stringify({ condition: 'unknown', detail: null, observed_at: null, source: null });
const AT = '2026-12-04T00:00:00.000Z';

function settings(incarnation = 'inc_1') {
  setEngineSettings({ lease_ttl: 600, git_deadline: 30, decision_targets: {}, incarnation });
}

// A rapid-prototype project whose iteration reached its Alpha in
// environment `local` (generation 3): the deploy operation, its attempt
// launched under `inc_1` with its init instance recorded, the running record
// naming the kubernetes configuration (access.local_port 18080) and the attempt.
async function fixture(t, { running = true, content = KUBE_CONTENT, app = true } = {}) {
  assert.equal(configureHarness(true, []), null);
  t.after(() => configureHarness(false, []));
  settings();
  setServiceHost(false);
  t.after(() => setServiceHost(false));
  setKubernetesHost({ present: false, credentials: {}, kubectl: {} });
  t.after(() => setKubernetesHost({ present: false, credentials: {}, kubectl: {} }));
  const dir = mkdtempSync(join(tmpdir(), 'surety-pv-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'home');
  mkdirSync(join(home, 'scratch'), { recursive: true });
  configureGit({ home, incarnation: 'test', deadlineSeconds: 30, outputCap: 1048576 });
  const db = new Database(join(dir, 'store.db'));
  t.after(() => db.close());
  db.pragma('foreign_keys = ON');
  migrate(db, join(root, 'migrations'));
  db.prepare(`INSERT INTO engine_incarnations (id, created_at, pid, started_at, host_boot_id) VALUES ('inc_1', ?, 1, ?, 'boot')`).run(AT, AT);
  const rt = { home, scratch: join(home, 'scratch'), setting: () => 30 };
  const prepared = await prepareNewProject(rt, { name: 'Proto', idea: 'A small app.', dev_repo_path: join(dir, 'app'), mode: 'rapid_prototype' });
  const p = transact(db, HUMAN, (tx) => bootstrapProject(tx, prepared)).project;
  db.prepare(`UPDATE projects SET registration_state = 'registered', paused = 0 WHERE id = ?`).run(p.id);
  const bound = projectPolicy(db, p.id).observation_freshness_bound;
  db.pragma('foreign_keys = OFF');
  db.prepare(
    `INSERT INTO environments (id, created_at, project, name, adapter, adapter_config_ref, verify_spec, prefix, current_config, current_generation, deployment_generation) VALUES ('env_1', ?, ?, 'local', 'kubernetes', 'x', '{}', 'pfx1', 'cfg_1', 3, 3)`,
  ).run(AT, p.id);
  db.prepare(
    `INSERT INTO environment_configs (id, created_at, project, environment, version, content, config_identity, secret_digests, status, written_by, written_at) VALUES ('cfg_1', ?, ?, 'env_1', 1, ?, 'ci_1', '[]', 'current', 'human', ?)`,
  ).run(AT, p.id, JSON.stringify(content), AT);
  db.prepare(`INSERT INTO spec_revisions (id, created_at, project, version, git_path, git_blob, semantic_digest, approved_by, approved_at) VALUES ('sr_1', ?, ?, 1, '.surety/spec/spec.md', 'blob', 'digest', 'human', ?)`).run(AT, p.id, AT);
  db.prepare(`INSERT INTO candidates (id, created_at, project, seq, revision, lineage, nominated_at, nominated_by, progress, spec_revision) VALUES ('cand_1', ?, ?, 1, 'rev', 'lin', ?, 'engine_cadence', 'alpha_deployed', 'sr_1')`).run(AT, p.id, AT);
  db.prepare(`INSERT INTO deployment_requests (id, created_at, project, request_key, requested_by, candidate, environment, authorization, outcome) VALUES ('dreq_1', ?, ?, 'k1', 'policy', 'cand_1', 'env_1', 'auth_1', 'deployed')`).run(AT, p.id);
  db.prepare(
    `INSERT INTO operations (id, created_at, project, seq, kind, target, subject, idempotency_key, semantic_generation, status, deadline_at, orchestration_stage, authorization, finalized_at, finalizer_inputs)
     VALUES ('op_1', ?, ?, 101, 'deploy', ?, '{}', 'key_1', 1, 'succeeded', ?, 'ended', 'auth_1', ?, ?)`,
  ).run(AT, p.id, JSON.stringify({ environment: 'env_1' }), AT, AT, JSON.stringify({ adapter: 'kubernetes', environment: 'env_1', config_version: 'cfg_1' }));
  db.prepare(
    `INSERT INTO operation_attempts (id, created_at, project, operation, attempt_number, status, started_at, deployment_generation, reconciliation_reads, incarnation, launch_state, init_instance)
     VALUES ('att_1', ?, ?, 'op_1', 1, 'succeeded', ?, 3, '[]', 'inc_1', 'authorized', ?)`,
  ).run(AT, p.id, AT, JSON.stringify({ pid: 4242, start_time: 99 }));
  // Its workload recorded started once its rollout was read available
  // (deploy.workload_started), unless `app` is false.
  if (app) db.prepare(`UPDATE operation_attempts SET app_instance = ? WHERE id = 'att_1'`).run(JSON.stringify({ pid: 1, start_time: 1764806400, exe: 'node', exe_sha256: null, argv: [] }));
  db.prepare(`INSERT INTO environment_records (id, created_at, project, environment, observed, running, attempted) VALUES ('er_1', ?, ?, 'env_1', ?, ?, ?)`).run(
    AT,
    p.id,
    NEVER_OBSERVED,
    running ? JSON.stringify({ config: 'cfg_1', generation: 3, secret_digests: [] }) : null,
    JSON.stringify({ attempt: 'att_1', outcome: 'succeeded' }),
  );
  db.pragma('foreign_keys = ON');
  db.prepare(`UPDATE prototype_iterations SET brief_spec_revision = 'sr_1', approved_at = ?, status = 'building' WHERE id = ?`).run(AT, p.iteration);
  transact(db, ENGINE_ACTOR, (tx) => recordIterationAlpha(tx, { project: p.id, candidate: 'cand_1', request: 'dreq_1', operation: 'op_1' }));
  let n = 0;
  // The environment's observation as the observation job writes it: a
  // history row and the installed copy the environment read serves.
  const observe = (condition, { detail = null, generation = 3, ageSeconds = 0 } = {}) => {
    n += 1;
    const at = new Date(Date.now() - ageSeconds * 1000).toISOString();
    const id = `obs_${n}`;
    db.prepare(
      `INSERT INTO observation_history (id, created_at, project, environment, observed_at, source, condition, detail, read_interval, expected_revision, deployment_generation, facts, installed) VALUES (?, ?, ?, 'env_1', ?, 'observation_job', ?, ?, '{}', 0, ?, '{}', 1)`,
    ).run(id, at, p.id, at, condition, detail === null ? null : JSON.stringify(detail), generation);
    const observed = { id, environment: 'env_1', condition, detail, observed_at: at, source: 'observation_job', read_interval: {}, expected_revision: 0, deployment_generation: generation, facts: {} };
    db.prepare(`UPDATE environment_records SET observed = ? WHERE environment = 'env_1'`).run(JSON.stringify(observed));
    return at;
  };
  // The cluster as last read (deploy.cluster_read): its failure class, or none.
  const clusterRead = (failure) => db.prepare(`UPDATE environments SET cluster_read = ? WHERE id = 'env_1'`).run(JSON.stringify({ at: AT, status: null, failure: failure ? { at: AT, ...failure } : null }));
  return { db, p, bound, observe, clusterRead };
}

// Every read that serves the verdict, read now.
function reads(fx) {
  const { db, p } = fx;
  const env = readOneEnvironment(db, { project: p.id, environment: 'local' }).environment;
  const row = readEnvironments(db, { project: p.id }).environments.find((e) => e.id === 'env_1');
  const projectRow = readProject(db, { project: p.id }).project.environments.find((e) => e.id === 'env_1');
  const it = readIteration(db, { project: p.id, iteration: p.iteration });
  const listed = listIterations(db, { project: p.id }).iterations.find((i) => i.id === p.iteration);
  return { env, row, projectRow, it, listed };
}

// The verdict every read served, asserted identical, and the relay route's
// target answering with exactly its reason.
function sameVerdict(fx, expected, message) {
  const r = reads(fx);
  assert.deepEqual(r.env.preview, expected, `${message}: the environment read`);
  assert.deepEqual(r.row.preview, expected, `${message}: GET …/environments`);
  assert.deepEqual(r.projectRow.preview, expected, `${message}: the project read's environments[]`);
  assert.deepEqual(r.it.alpha.preview, expected, `${message}: the iteration read`);
  assert.deepEqual(r.listed.alpha.preview, expected, `${message}: the iteration list read`);
  assert.equal(r.listed.alpha.current_state, r.it.alpha.current_state, `${message}: the list read's state is the single read's`);
  let refused = null;
  try {
    relayTarget(fx.db, { project: fx.p.id, environment: 'local' });
  } catch (err) {
    refused = err;
  }
  if (expected.state === 'not_openable') {
    assert.ok(refused, `${message}: the relay route refuses`);
    assert.deepEqual([refused.status, refused.code, refused.reason], [409, expected.reason, expected.reason_text], `${message}: with the verdict's reason`);
  } else assert.equal(refused, null, `${message}: the relay route refuses nothing (${refused?.code})`);
  assert.ok(PREVIEW_STATES.includes(expected.state));
  if (expected.reason !== null) assert.ok(PREVIEW_REASONS.includes(expected.reason));
  return r;
}

const OPENABLE = { state: 'openable', reason: null, reason_text: null, url: null };
const notOpenable = (reason, text) => ({ state: 'not_openable', reason, reason_text: text, url: null });
const UNAVAILABLE = (why) => notOpenable('relay_unavailable', `The relay to local cannot be opened now: ${why}.`);

test('M655 (a)(b): the kubernetes verdict, fact by fact, the same object on every read, the relay route refusing with exactly its reason', async (t) => {
  const fx = await fixture(t);
  const { db } = fx;
  // Nothing reported: this engine runs no kubernetes adapter.
  sameVerdict(fx, UNAVAILABLE('this engine runs no kubernetes adapter, so it has no port-forward to open'), 'no adapter reported');
  // The adapter present, the kubectl not checked since this start: not known usable.
  setKubernetesHost({ present: true, credentials: { [REF]: OK }, kubectl: {} });
  sameVerdict(fx, UNAVAILABLE(`the pinned kubectl ${KUBECTL.path} has not been checked on this host since the engine started`), 'kubectl unchecked');
  // Checked and not usable.
  setKubernetesHost({ kubectl: { [kubectlKey(KUBECTL)]: `kubectl ${KUBECTL.path} is not a file on this host` } });
  sameVerdict(fx, UNAVAILABLE(`the pinned kubectl cannot be used (kubectl ${KUBECTL.path} is not a file on this host)`), 'kubectl gone');
  // Usable, and each credential fact: openable only with it ok.
  setKubernetesHost({ kubectl: { [kubectlKey(KUBECTL)]: null } });
  let r = sameVerdict(fx, OPENABLE, 'bound, kubectl usable, credential ok, nothing stored failing');
  t.diagnostic(`openable: ${JSON.stringify(r.env.preview)}`);
  setKubernetesHost({ credentials: {} });
  const missing = missingCredential(REF);
  sameVerdict(fx, UNAVAILABLE(`its deployment credential ${REF} is missing (${missing.reason})`), 'credential not described: missing');
  const expired = { ...OK, state: 'expired', reason: 'the token in the kubeconfig deploy/kube_alpha expired at 2026-10-01T00:00:00.000Z', action: 'Create a new token.' };
  setKubernetesHost({ credentials: { [REF]: expired } });
  r = sameVerdict(fx, UNAVAILABLE(`its deployment credential ${REF} is expired (${expired.reason})`), 'credential expired');
  t.diagnostic(`relay_unavailable: ${JSON.stringify(r.env.preview)}`);
  setKubernetesHost({ credentials: { [REF]: { ...OK, state: 'rejected', reason: 'the API server answered 401 Unauthorized', action: 'Create a new token.' } } });
  sameVerdict(fx, UNAVAILABLE(`its deployment credential ${REF} is rejected (the API server answered 401 Unauthorized)`), 'credential rejected');
  // Reported ok, its token past its exp since: expired now, by the clock.
  setKubernetesHost({ credentials: { [REF]: { ...OK, expires_at: '2026-01-01T00:00:00.000Z', expires_in_days: 3 } } });
  sameVerdict(fx, UNAVAILABLE(`its deployment credential ${REF} is expired (its token expired at 2026-01-01T00:00:00.000Z)`), 'credential past its exp');
  setKubernetesHost(HOST);
  sameVerdict(fx, OPENABLE, 'ok again');
  // A stored connection failure: relay_unavailable naming its class.
  for (const code of ['cluster_unreachable', 'location_mismatch', 'forbidden', 'context_not_found', 'kubectl_version_skew']) {
    fx.clusterRead({ code, reason: `the ${code} reason.` });
    sameVerdict(fx, UNAVAILABLE(`the cluster's last read failed ${code} (the ${code} reason, at ${AT})`), `stored ${code}`);
  }
  // A rollout's failure (another generation's), the relay's own port-forward
  // failure and a stored credential failure since re-registered gate nothing.
  for (const code of ['rollout_timeout', 'image_pull_failed', 'port_forward_failed', 'credential_rejected']) {
    fx.clusterRead({ code, reason: 'x' });
    sameVerdict(fx, OPENABLE, `stored ${code}`);
  }
  // Item 75: the owner's connection check stored as the failure: the same verdict on every read (the
  // iteration read's alpha.preview included), the relay route refusing with it, its sentence naming the check.
  fx.clusterRead({ code: 'forbidden', reason: 'the identity may not create pods/portforward in surety-alpha, which the relay needs', source: 'connection_check' });
  sameVerdict(fx, UNAVAILABLE(`the owner's connection check failed forbidden (the identity may not create pods/portforward in surety-alpha, which the relay needs, at ${AT})`), 'a stored check failure');
  fx.clusterRead(null);
  // Open: open with its url on 127.0.0.1:<access.local_port>; closed: openable.
  transact(db, ENGINE_ACTOR, (tx) => relayOpened(tx, { environment: 'env_1', attempt: 'att_1', generation: 3, port: 18080 }));
  r = sameVerdict(fx, { state: 'open', reason: null, reason_text: null, url: 'http://127.0.0.1:18080/' }, 'opened');
  t.diagnostic(`open: ${JSON.stringify(r.env.preview)}`);
  transact(db, ENGINE_ACTOR, (tx) => relayClosed(tx, { environment: 'env_1', reason: 'command' }));
  sameVerdict(fx, OPENABLE, 'closed by command');
  // A teardown asked for: environment_busy, before everything else.
  setKubernetesHost({ present: false });
  db.prepare(`UPDATE environments SET teardown_requested_at = ? WHERE id = 'env_1'`).run(AT);
  r = sameVerdict(fx, notOpenable('environment_busy', 'A teardown of local is asked for or under way: no relay opens.'), 'teardown asked for');
  t.diagnostic(`environment_busy: ${JSON.stringify(r.env.preview)}`);
  db.prepare(`UPDATE environments SET teardown_requested_at = NULL WHERE id = 'env_1'`).run();
  setKubernetesHost(HOST);
  // No running record: no_running_service.
  db.prepare(`UPDATE environment_records SET running = NULL WHERE environment = 'env_1'`).run();
  r = sameVerdict(fx, notOpenable('no_running_service', 'No service of local runs: there is nothing to relay to.'), 'nothing runs');
  t.diagnostic(`no_running_service: ${JSON.stringify(r.env.preview)}`);
});

test('M655 (a): a generation whose rollout was not read complete is no_running_service, never redaction_unavailable', async (t) => {
  const fx = await fixture(t, { app: false });
  setKubernetesHost(HOST);
  const r = sameVerdict(
    fx,
    notOpenable('no_running_service', 'No generation of local is rolled out on its cluster as last reconciled: its rollout was not read complete, so there is nothing to relay to.'),
    'workload never recorded started',
  );
  t.diagnostic(`no_running_service (rollout not complete): ${JSON.stringify(r.env.preview)}`);
  fx.db.prepare(`UPDATE operation_attempts SET app_instance = ? WHERE id = 'att_1'`).run(JSON.stringify({ pid: 1, start_time: 1764806400, exe: 'node', exe_sha256: null, argv: [] }));
  sameVerdict(fx, OPENABLE, 'recorded started');
});

test('M655 (a): a location its running generation was deployed with that is not bound to a cluster is relay_unavailable', async (t) => {
  const { cluster: _bound, ...unboundLocation } = KUBE_CONTENT.location;
  const fx = await fixture(t, { content: { ...KUBE_CONTENT, location: unboundLocation } });
  setKubernetesHost(HOST);
  sameVerdict(fx, UNAVAILABLE('the configuration its running generation was deployed with names no location bound to a cluster'), 'not bound');
});

test('M655 (c): after an engine restart (another incarnation) with the Deployment rolled out, the verdict is openable once the adapter reports at start; no observation decides it', async (t) => {
  const fx = await fixture(t);
  setKubernetesHost(HOST);
  sameVerdict(fx, OPENABLE, 'before the restart');
  // The restart: a new incarnation; the worker's memory empty until the release operator reports.
  settings('inc_2');
  t.after(() => settings('inc_1'));
  setKubernetesHost({ present: false, credentials: {}, kubectl: {} });
  sameVerdict(fx, UNAVAILABLE('this engine runs no kubernetes adapter, so it has no port-forward to open'), 'restarted, before the start report');
  setKubernetesHost(HOST);
  sameVerdict(fx, OPENABLE, 'restarted, after the start report: the cluster supervises the workload');
  for (const [i, write] of [() => fx.observe('healthy'), () => fx.observe('healthy', { ageSeconds: fx.bound * 2 }), () => fx.observe('down'), () => fx.observe('degraded', { detail: { code: 'out_of_band' } })].entries()) {
    write();
    sameVerdict(fx, OPENABLE, `observation case ${i}`);
  }
});

test("M655: the adapter's report is patched field by field; a shape it does not know changes nothing", (t) => {
  t.after(() => setKubernetesHost({ present: false, credentials: {}, kubectl: {} }));
  setKubernetesHost({ present: false, credentials: {}, kubectl: {} });
  setKubernetesHost({ present: true });
  setKubernetesHost({ kubectl: { [kubectlKey(KUBECTL)]: null } });
  setKubernetesHost(null);
  setKubernetesHost({ credentials: 'not a map' });
  assert.deepEqual(kubernetesHostFacts(), { present: true, credentials: {}, kubectl: { [kubectlKey(KUBECTL)]: null } });
});
