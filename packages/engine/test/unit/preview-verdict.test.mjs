// Developer tests for row M654 (DECISIONS item 73): one answer to "can this
// preview be opened now?". The verdict (store/transitions/deploy.ts
// previewVerdict) from the relay route's own checks in their order and never
// from an observation; the same object on the environment read, its list
// rows (GET …/environments, the project read) and the iteration reads; the
// relay route's target refusing with exactly the verdict's code; the Alpha's
// state from the verdict and the environment read's own observation (one
// source, one freshness). A scratch store with the engine's migrations; the
// scripted backend of the harness; no engine, process or host resource is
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
const { setEngineSettings, setServiceHost, serviceHostRunning, projectPolicy } = await import(join(dist, 'store', 'transitions', 'settings.js'));
const { configureHarness } = await import(join(dist, 'testing', 'seam.js'));
const { configureGit } = await import(join(dist, 'git', 'exec.js'));
const { prepareNewProject } = await import(join(dist, 'setup', 'projects.js'));
const { bootstrapProject } = await import(join(dist, 'store', 'transitions', 'project.js'));
const { readProject, readEnvironments, readOneEnvironment } = await import(join(dist, 'store', 'projections.js'));
const { listIterations, readIteration } = await import(join(dist, 'prototype', 'iterations.js'));
const { recordIterationAlpha } = await import(join(dist, 'store', 'transitions', 'prototype.js'));
const { previewVerdict, relayTarget, relayOpened, relayClosed, PREVIEW_STATES, PREVIEW_REASONS } = await import(join(dist, 'store', 'transitions', 'deploy.js'));
const { exportContract } = await import(join(dist, 'contract', 'document.js'));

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
// naming the configuration (port 8123) and the attempt.
async function fixture(t, { running = true } = {}) {
  assert.equal(configureHarness(true, []), null);
  t.after(() => configureHarness(false, []));
  settings();
  setServiceHost(false);
  t.after(() => setServiceHost(false));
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
    `INSERT INTO environments (id, created_at, project, name, adapter, adapter_config_ref, verify_spec, prefix, current_config, current_generation, deployment_generation) VALUES ('env_1', ?, ?, 'local', 'local_service', 'x', '{}', 'pfx1', 'cfg_1', 3, 3)`,
  ).run(AT, p.id);
  db.prepare(
    `INSERT INTO environment_configs (id, created_at, project, environment, version, content, config_identity, secret_digests, status, written_by, written_at) VALUES ('cfg_1', ?, ?, 'env_1', 1, ?, 'ci_1', '[]', 'current', 'human', ?)`,
  ).run(AT, p.id, JSON.stringify({ adapter: 'local_service', adapter_version: '1', targets: ['web'], start: ['./run'], port: 8123 }), AT);
  db.prepare(`INSERT INTO spec_revisions (id, created_at, project, version, git_path, git_blob, semantic_digest, approved_by, approved_at) VALUES ('sr_1', ?, ?, 1, '.surety/spec/spec.md', 'blob', 'digest', 'human', ?)`).run(AT, p.id, AT);
  db.prepare(`INSERT INTO candidates (id, created_at, project, seq, revision, lineage, nominated_at, nominated_by, progress, spec_revision) VALUES ('cand_1', ?, ?, 1, 'rev', 'lin', ?, 'engine_cadence', 'alpha_deployed', 'sr_1')`).run(AT, p.id, AT);
  db.prepare(`INSERT INTO deployment_requests (id, created_at, project, request_key, requested_by, candidate, environment, authorization, outcome) VALUES ('dreq_1', ?, ?, 'k1', 'policy', 'cand_1', 'env_1', 'auth_1', 'deployed')`).run(AT, p.id);
  db.prepare(
    `INSERT INTO operations (id, created_at, project, seq, kind, target, subject, idempotency_key, semantic_generation, status, deadline_at, orchestration_stage, authorization, finalized_at)
     VALUES ('op_1', ?, ?, 101, 'deploy', ?, '{}', 'key_1', 1, 'succeeded', ?, 'ended', 'auth_1', ?)`,
  ).run(AT, p.id, JSON.stringify({ environment: 'env_1' }), AT, AT);
  db.prepare(
    `INSERT INTO operation_attempts (id, created_at, project, operation, attempt_number, status, started_at, deployment_generation, reconciliation_reads, incarnation, launch_state, init_instance)
     VALUES ('att_1', ?, ?, 'op_1', 1, 'succeeded', ?, 3, '[]', 'inc_1', 'authorized', ?)`,
  ).run(AT, p.id, AT, JSON.stringify({ pid: 4242, start_time: 99 }));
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
  return { db, p, bound, observe };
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
const NO_HOST = notOpenable('relay_unavailable', 'This engine runs no service host (no real deployment adapter), so it has no relay to open.');
const LOST = notOpenable('redaction_unavailable', 'The service of local survived an engine restart or lost its control channel: the engine cannot screen it, so no relay opens.');
const NOTHING = notOpenable('no_running_service', 'No service of local runs: there is nothing to relay to.');
const BUSY = notOpenable('environment_busy', 'A teardown of local is asked for or under way: no relay opens.');

test('M654 (a)(b): the verdict from the relay route\'s checks in order, the same object on every read, the route refusing with exactly its reason; open and closed', async (t) => {
  const fx = await fixture(t);
  const { db } = fx;
  // No service host in this engine (a scripted harness engine): relay_unavailable.
  assert.equal(serviceHostRunning(), false);
  sameVerdict(fx, NO_HOST, 'no service host');
  // With one: openable, with no observation at all.
  setServiceHost(true);
  let r = sameVerdict(fx, OPENABLE, 'attached, closed, unobserved');
  assert.equal(r.env.relay, null);
  assert.equal(r.env.teardown, null, 'a local_service environment has no kubernetes teardown statement (R-K2)');
  // Opened: open with its url; closed again: openable.
  transact(db, ENGINE_ACTOR, (tx) => relayOpened(tx, { environment: 'env_1', attempt: 'att_1', generation: 3, port: 8123 }));
  r = sameVerdict(fx, { state: 'open', reason: null, reason_text: null, url: 'http://127.0.0.1:8123/' }, 'opened');
  t.diagnostic(`served with the relay open: ${JSON.stringify({ preview: r.env.preview, relay: r.env.relay })}`);
  assert.equal(r.env.relay.url, r.env.preview.url, 'the url is the relay\'s');
  transact(db, ENGINE_ACTOR, (tx) => relayClosed(tx, { environment: 'env_1', reason: 'command' }));
  sameVerdict(fx, OPENABLE, 'closed by command');
  // The configuration it was launched with unreadable (no such version): no_running_service, the route's sentence.
  db.prepare(`UPDATE environment_records SET running = ? WHERE environment = 'env_1'`).run(JSON.stringify({ config: 'cfg_gone', generation: 3, secret_digests: [] }));
  sameVerdict(fx, notOpenable('no_running_service', "The configuration local's service was launched with could not be read."), 'port unreadable');
  db.prepare(`UPDATE environment_records SET running = ? WHERE environment = 'env_1'`).run(JSON.stringify({ config: 'cfg_1', generation: 3, secret_digests: [] }));
  // Supervision lost (the engine restarted: another incarnation runs): redaction_unavailable, before the host's absence.
  settings('inc_2');
  sameVerdict(fx, LOST, 'after a restart');
  setServiceHost(false);
  sameVerdict(fx, LOST, 'after a restart, no host: the earlier check first');
  setServiceHost(true);
  settings('inc_1');
  // A teardown asked for: environment_busy, before everything else.
  db.prepare(`UPDATE environments SET teardown_requested_at = ? WHERE id = 'env_1'`).run(AT);
  settings('inc_2');
  sameVerdict(fx, BUSY, 'teardown asked for');
  settings('inc_1');
  db.prepare(`UPDATE environments SET teardown_requested_at = NULL WHERE id = 'env_1'`).run();
  // A relay recorded open to a service no longer supervised is not open.
  transact(db, ENGINE_ACTOR, (tx) => relayOpened(tx, { environment: 'env_1', attempt: 'att_1', generation: 3, port: 8123 }));
  settings('inc_2');
  sameVerdict(fx, LOST, 'a recorded relay to an unsupervised service');
  settings('inc_1');
  transact(db, ENGINE_ACTOR, (tx) => relayClosed(tx, { environment: 'env_1', reason: 'command' }));
  // No running record: no_running_service.
  db.prepare(`UPDATE environment_records SET running = NULL WHERE environment = 'env_1'`).run();
  sameVerdict(fx, NOTHING, 'nothing runs');
  assert.deepEqual(previewVerdict(db, 'env_1'), NOTHING, 'by id');
});

test('M654 (a): an observation never makes a preview openable or unopenable: the verdict is the same beside none, fresh healthy, stale, expired, degraded or down', async (t) => {
  const fx = await fixture(t);
  setServiceHost(true);
  const cases = [
    () => {},
    () => fx.observe('healthy'),
    () => fx.observe('healthy', { ageSeconds: fx.bound * 0.75 }),
    () => fx.observe('healthy', { ageSeconds: fx.bound * 2 }),
    () => fx.observe('degraded', { detail: { code: 'supervision_unknown' } }),
    () => fx.observe('down'),
  ];
  for (const [i, write] of cases.entries()) {
    write();
    sameVerdict(fx, OPENABLE, `attached, observation case ${i}`);
  }
  settings('inc_2');
  for (const [i, write] of cases.entries()) {
    write();
    sameVerdict(fx, LOST, `supervision lost, observation case ${i}`);
  }
  settings('inc_1');
});

test('M654 (c): alpha.current_state from the verdict and the environment read\'s own observation; alpha.current.freshness the environment read\'s', async (t) => {
  const fx = await fixture(t);
  setServiceHost(true);
  const alpha = () => {
    const r = reads(fx);
    if (r.it.alpha.current !== null) assert.equal(r.it.alpha.current.freshness, r.env.observed.freshness, 'one freshness on both reads');
    assert.equal(r.listed.alpha.current_state, r.it.alpha.current_state);
    return r.it.alpha;
  };
  // Openable, none observed: not_observed.
  assert.deepEqual([alpha().current, alpha().current_state], [null, 'not_observed']);
  // Openable and healthy, fresh: available.
  let at = fx.observe('healthy');
  assert.deepEqual([alpha().current, alpha().current_state, alpha().current_reason], [{ observed_at: at, healthy: true, condition: 'healthy', freshness: 'fresh' }, 'available', null]);
  // Stale (past half the bound) and openable: still available, freshness stale on both reads.
  at = fx.observe('healthy', { ageSeconds: fx.bound * 0.75 });
  assert.deepEqual([alpha().current, alpha().current_state], [{ observed_at: at, healthy: true, condition: 'healthy', freshness: 'stale' }, 'available']);
  // Expired: not_observed (the environment read: expired, condition unknown).
  fx.observe('healthy', { ageSeconds: fx.bound * 2 });
  assert.deepEqual([alpha().current, alpha().current_state], [null, 'not_observed']);
  assert.equal(reads(fx).env.observed.freshness, 'expired');
  // Open: available on a healthy observation.
  fx.observe('healthy');
  transact(fx.db, ENGINE_ACTOR, (tx) => relayOpened(tx, { environment: 'env_1', attempt: 'att_1', generation: 3, port: 8123 }));
  assert.deepEqual([alpha().preview.state, alpha().current_state], ['open', 'available']);
  transact(fx.db, ENGINE_ACTOR, (tx) => relayClosed(tx, { environment: 'env_1', reason: 'command' }));
  // Degraded beside an openable verdict: degraded, the code named.
  fx.observe('degraded', { detail: { code: 'out_of_band' } });
  assert.equal(alpha().current_state, 'degraded');
  assert.match(alpha().current_reason, /^out_of_band: a change the engine did not make/);
  // Supervision lost beside a fresh healthy observation: unknown, naming redaction_unavailable.
  at = fx.observe('healthy');
  settings('inc_2');
  let a = alpha();
  t.diagnostic(`served after a restart, beside a fresh healthy observation: ${JSON.stringify({ preview: a.preview, current: a.current, current_state: a.current_state, current_reason: a.current_reason })}`);
  assert.deepEqual([a.preview.reason, a.current_state, a.current?.healthy, a.current?.freshness], ['redaction_unavailable', 'unknown', true, 'fresh']);
  assert.match(a.current_reason, /^redaction_unavailable: The service of local survived an engine restart/);
  assert.match(a.current_reason, new RegExp(`the last observation of its current generation 3 \\(observed ${at.replace(/[.]/g, '\\.')}, fresh\\) reports healthy; an observation cannot establish`));
  assert.equal(listIterations(fx.db, { project: fx.p.id }).iterations[0].next_step, 'open_alpha', 'not gone: the stored next step stands');
  // Then the observation job's degraded {supervision_unknown}: the verdict still rules, unknown.
  fx.observe('degraded', { detail: { code: 'supervision_unknown' } });
  a = alpha();
  assert.deepEqual([a.current_state, a.current?.condition], ['unknown', 'degraded']);
  assert.match(a.current_reason, /^redaction_unavailable: /);
  settings('inc_1');
  // No service host (a scripted engine): the verdict relay_unavailable, the state as observed.
  setServiceHost(false);
  fx.observe('healthy');
  a = alpha();
  assert.deepEqual([a.preview.reason, a.current_state], ['relay_unavailable', 'available']);
  setServiceHost(true);
  // No running service: down, naming no_running_service, whatever the observation.
  fx.db.prepare(`UPDATE environment_records SET running = NULL WHERE environment = 'env_1'`).run();
  fx.observe('healthy');
  a = alpha();
  assert.deepEqual([a.preview.reason, a.current_state], ['no_running_service', 'down']);
  assert.match(a.current_reason, /^no_running_service: No service of local runs/);
});

test('M654 (c): an observation of an older generation, or ended, is not the Alpha\'s; the state reads not_observed', async (t) => {
  const fx = await fixture(t);
  setServiceHost(true);
  fx.observe('healthy', { generation: 2 });
  const a = readIteration(fx.db, { project: fx.p.id, iteration: fx.p.iteration }).alpha;
  assert.deepEqual([a.current, a.current_state, a.preview.state], [null, 'not_observed', 'openable']);
});

test('M654 (e): PreviewState and PreviewReason are declared code enums of the contract', () => {
  const doc = exportContract();
  assert.deepEqual(doc.enums.PreviewState, ['open', 'openable', 'not_openable']);
  assert.deepEqual(doc.enums.PreviewReason, ['environment_busy', 'no_running_service', 'redaction_unavailable', 'relay_unavailable']);
});
