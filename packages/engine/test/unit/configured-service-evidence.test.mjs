// Developer tests for DECISIONS item 71.5 (row M652): with a candidate's
// tree that does not say what it is (no index.html, no package.json start
// script: a Python service), the owner's service configuration stands as
// the evidence for its environment when its runtime is served with the
// pinned digest, its start file's language is the runtime's and its start
// entry is a file of the candidate's tree (the artifact's exclusions
// applied); and `deploy_readiness.automatic`, the alpha_deploy policy's own
// judgement (policyRequestDue's), read without acting.
//
// A scratch store on the engine's migrations (foreign keys off), built as
// deploy-ask-fixtures.mjs builds its Node service, with a real git
// repository holding server.py. The host facts (the served runtime, the
// entry's presence) are given as the main thread would read them.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import Database from 'better-sqlite3';

import { AT, BEHAVES, CHECKS, ENGINE_ACTOR, env, item, migrate, post, readProject, recordAdapterQualification, transact, version } from './deploy-ask-fixtures.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const dist = join(root, 'dist');
const { recordCompatibility, evaluateCompatibility, contentNeeds, serviceEvidenceNeeds } = await import(join(dist, 'deploy', 'compatibility.js'));
const { readTreeKind } = await import(join(dist, 'deploy', 'output-kind.js'));
const { policyRequestDue, policyRequestRefused, policyAutomatic } = await import(join(dist, 'store', 'transitions', 'deploy.js'));

const HEX = 'a'.repeat(64);
const PY = '/usr/bin/python3';
const SERVICE = { adapter: 'local_service', adapter_version: '1', targets: ['web'], runtime: { path: PY, sha256: HEX }, start: [PY, 'server.py'], port: 8080, identity_method: 'http_identity', env: { DATA_DIR: '/surety/state' } };
const SERVED = { id: 'python3.12', language: 'python', path: '/usr/bin/python3.12', sha256: HEX, version: '3.12.3' };
const MAP = { version: 1, modules: [{ name: 'api', paths: ['server.py'], sensitive_areas: [], interfaces: [{ name: 'notes', kind: 'http', path: '/notes', description: 'the notes' }], surface: 'api' }], mapping_from_spec: [] };
const SPEC = {
  header: { spec_version: 1, status: 'approved', tier: 'T2', owner: 'o' },
  requirements: [],
  index: [],
  questions: [],
  modules: [],
  claims: [],
  environments: [{ name: 'alpha', fields: { Purpose: 'Alpha', 'Runtime and start command': 'Python 3 standard library; `python3 server.py`' } }],
  targets: ['web'],
};
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).trim();

// A T2 Python service, its build complete on candidate 1, every check of
// protected version 1 passed; alpha configured by the owner as a Python
// service, its adapter qualified. `behaves`: the required behavioural check
// in the effective version.
async function store(t, { policy = 'manual', behaves = true, facts = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'surety-cse-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, 'repo');
  execFileSync('mkdir', ['-p', repo]);
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'server.py'), 'print("hi")\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'c');
  const A = git(repo, 'rev-parse', 'HEAD');
  const db = new Database(join(dir, 'store.db'));
  t.after(() => db.close());
  migrate(db, join(root, 'migrations'));
  db.pragma('foreign_keys = OFF');
  const run = (sql, ...a) => db.prepare(sql).run(...a);
  run(`INSERT INTO projects (id, created_at, name, tier, dev_repo_path, integration_branch, baseline_state, registration_state, management) VALUES ('prj_1', ?, 'p', 'T2', ?, 'main', 'spec_ready', 'registered', '{}')`, AT, repo);
  run(
    `INSERT INTO policy_revisions (id, created_at, project, revision, git_path, git_blob, changed_by, changed_at, diff_summary, widens_authority, committed, effective) VALUES ('pol_1', ?, 'prj_1', 1, '.surety/policy.json', 'blob', 'human', ?, '', 0, 1, ?)`,
    AT,
    AT,
    JSON.stringify({ alpha_deploy: policy }),
  );
  run(`UPDATE projects SET policy_revision = 'pol_1' WHERE id = 'prj_1'`);
  run(`INSERT INTO spec_semantics (id, created_at, project, git_blob, representation, readable) VALUES ('ss_1', ?, 'prj_1', 'b', ?, 1)`, AT, JSON.stringify(SPEC));
  run(`INSERT INTO spec_revisions (id, created_at, project, version, git_path, git_blob, semantic_digest, semantics, approved_by, approved_at) VALUES ('spec_1', ?, 'prj_1', 1, 'spec.md', 'b', 'd', 'ss_1', 'human', ?)`, AT, AT);
  run(`INSERT INTO architecture_revisions (id, created_at, project, version, blobs, module_map, mapping_from_spec, approved_by, approved_at) VALUES ('ar_1', ?, 'prj_1', 1, '{}', ?, '[]', 'human', ?)`, AT, JSON.stringify(MAP), AT);
  run(`INSERT INTO roadmap_revisions (id, created_at, project, version, git_path, git_blob, phases, approved_by, approved_at) VALUES ('rm_1', ?, 'prj_1', 1, 'r', 'b', ?, 'human', ?)`, AT, JSON.stringify([{ number: 1 }]), AT);
  run(`INSERT INTO requirements (id, created_at, project, key, text_ref, status, criteria, sensitive_areas, assigned_phase) VALUES ('req_1', ?, 'prj_1', 'R1', 'r1', 'approved', '["R1.1"]', '[]', 1)`, AT);
  run(`INSERT INTO lineages (id, created_at, project, branch, started_from_candidate, open) VALUES ('lin_1', ?, 'prj_1', 'main', NULL, 0)`, AT);
  item(db, 'wi_1', 'stage_build', { stage: 'stage_1' }, 'complete', { source: 'plan', id: 'stage_1' });
  run(`INSERT INTO stages (id, created_at, project, phase_plan, number, goal, modules, requirement_ids, implements, status, work_item, integrated_revision) VALUES ('stage_1', ?, 'prj_1', 'plan_1', 1, 'g', '[]', '["req_1"]', '["req_1"]', 'verified', 'wi_1', ?)`, AT, A);
  run(`INSERT INTO candidates (id, created_at, project, seq, revision, lineage, nominated_at, nominated_by, nominated_protected_version, progress, held_work) VALUES ('cand_1', ?, 'prj_1', 1, ?, 'lin_1', ?, 'engine_cadence', 'pv_1', 'developing', '[]')`, AT, A, AT);
  item(db, 'wi_v', 'verification', { candidate: 'cand_1' }, 'complete', { source: 'nomination', id: 'cand_1' });
  for (const [id, ref, kind] of [['ref_main', 'refs/heads/main', 'integration'], ['ref_c1', 'refs/surety/cand/1', 'nomination']]) {
    run('INSERT INTO ref_registry (id, created_at, project, ref, kind, expected_oid, immutable) VALUES (?, ?, ?, ?, ?, ?, ?)', id, AT, 'prj_1', ref, kind, A, kind === 'nomination' ? 1 : 0);
  }
  version(db, 'pv_1', 1, 'fp1', behaves ? [...CHECKS, BEHAVES] : CHECKS);
  for (const [key] of CHECKS) post(db, `chk_${key}_pv_1`);
  run(
    `INSERT INTO phase_plans (id, created_at, project, phase_number, prepared_against_revision, git_path, generation, active, status, completed_at, completion_binding) VALUES ('plan_1', ?, 'prj_1', 1, ?, 'plan.json', 1, 1, 'completed', ?, ?)`,
    AT,
    A,
    AT,
    JSON.stringify({ candidate: 'cand_1', acceptance_hash: 'h1', protected_version: 'pv_1', spec_revision: 'spec_1', generation: 1, evaluation: 'gate_phase' }),
  );
  env(db, 'env_1', 'alpha', 'cfg_1', SERVICE);
  run(
    `INSERT INTO host_qualifications (id, created_at, host_id, kernel, tool_versions, mechanism_fingerprint, checks, probes, bootstrap_exception, evidence, status, incarnation, qualified_at) VALUES ('hq_1', ?, 'host', '6.6', '{"git":"2.43"}', 'mech', '[]', '[]', 0, 'rec_hq', 'active', 'inc_1', ?)`,
    AT,
    AT,
  );
  transact(db, ENGINE_ACTOR, (tx) => recordAdapterQualification(tx, { adapter: 'local_service', adapterVersion: '1', cases: [], label: { fixture: 'unit' } }));
  const bare = await readTreeKind(repo, A);
  const tree = { ...bare, entries: { 'server.py': { present: true } }, runtimes: { [PY]: SERVED } };
  transact(db, ENGINE_ACTOR, (tx) => recordCompatibility(tx, { project: 'prj_1', trigger: 'candidate_nominated', tree: facts ? tree : bare }));
  return { db, A, bare, tree };
}

// A new version of alpha's configuration (a version is never edited).
let versions = 1;
const setContent = (db, over, writtenBy = 'human') => {
  versions += 1;
  const id = `cfg_${versions}`;
  db.prepare(`UPDATE environment_configs SET status = 'superseded' WHERE environment = 'env_1' AND status = 'current'`).run();
  db.prepare(
    `INSERT INTO environment_configs (id, created_at, project, environment, version, content, config_identity, secret_digests, status, written_by, written_at) VALUES (?, ?, 'prj_1', 'env_1', ?, ?, ?, '[]', 'current', ?, ?)`,
  ).run(id, AT, versions, JSON.stringify({ ...SERVICE, ...over }), `ci_${id}`, writtenBy, AT);
  db.prepare(`UPDATE environments SET current_config = ? WHERE id = 'env_1'`).run(id);
};
const alpha = (db, tree) => evaluateCompatibility(db, 'prj_1', tree, AT).evaluation.environments.find((e) => e.name === 'alpha');
const project = (fx, tree = fx.tree) => readProject(fx.db, { project: 'prj_1', trees: [tree] }).project;

test('M652: the tree says unknown; the owner-written Python service stands as evidence: hostable on configured_service, ready with the evidence, Deploy offered (manual)', async (t) => {
  const fx = await store(t);
  assert.equal(fx.bare.kind, 'unknown', 'the fixture is live: the tree alone does not say');
  const e = alpha(fx.db, fx.tree);
  assert.equal(e.state, 'hostable', e.reason);
  assert.equal(e.output_basis, 'configured_service');
  assert.deepEqual(e.checks, { runtime_served: true, start_language_matches: true, start_entry_in_candidate: true });
  assert.deepEqual(e.evidence, { config: 'cfg_1', version: 1, runtime: { path: PY, sha256: HEX, language: 'python', version: '3.12.3' }, start: [PY, 'server.py'] });
  const p = project(fx);
  assert.equal(p.deploy_compatibility?.output_kind ?? evaluateCompatibility(fx.db, 'prj_1', fx.tree, AT).evaluation.output_kind, 'unknown', 'the project-level output kind stays the tree\'s');
  const r = p.build.deploy_readiness;
  assert.equal(r.state, 'ready', r.reason);
  assert.equal(r.basis, 'configured_service');
  assert.deepEqual(r.evidence, e.evidence);
  assert.equal(r.means, 'request_deployment');
  assert.equal(r.automatic.state, 'manual');
  assert.equal(r.automatic.policy, 'manual');
  assert.equal(r.automatic.request, null);
  assert.equal(p.now.primary_action, 'deploy');
  // The recorded evaluation carries the facts it was made with, so the read serves it.
  assert.deepEqual(serviceEvidenceNeeds(fx.db, 'prj_1'), { entries: ['server.py'], runtimes: [PY] });
  assert.deepEqual(contentNeeds({ ...SERVICE, start: [PY, '/surety/app/app/main.py'] }), { entries: ['app/main.py'], runtimes: [PY] });
  assert.deepEqual(contentNeeds({ ...SERVICE, mode: 'static', start: undefined, static: { root: '.', entry: 'index.html' } }), { entries: [], runtimes: [] });
});

test('M652: each check that does not hold: unknown, the check served false, the reason naming it, next configure_environment; not read: null, next null', async (t) => {
  const fx = await store(t);
  const rev = fx.A.slice(0, 7);
  const cases = [
    ['runtime not served', fx.tree, { runtimes: { [PY]: null } }, {}, { runtime_served: false }, /is not a runtime this host serves/],
    ['digest differs', fx.tree, { runtimes: { [PY]: { ...SERVED, sha256: 'b'.repeat(64) } } }, {}, { runtime_served: false }, /does not have the SHA-256 the configuration pins/],
    ['language differs', fx.tree, { runtimes: { [PY]: { ...SERVED, id: 'node', language: 'javascript' } } }, {}, { start_language_matches: false }, /server\.py is python, but node runs javascript/],
    ['entry absent', fx.tree, { entries: { 'server.py': { present: false } } }, {}, { start_entry_in_candidate: false }, new RegExp(`server\\.py is not in the candidate's tree at ${rev}`)],
    ['entry excluded', fx.tree, {}, { artifact: { exclude: ['server.py'] } }, { start_entry_in_candidate: false }, /excluded from the artifact/],
    ['entry outside the app', fx.tree, {}, { start: [PY, '/opt/server.py'] }, { start_entry_in_candidate: false }, /is not a path in the app/],
  ];
  for (const [what, tree, facts, content, expected, reason] of cases) {
    setContent(fx.db, content);
    const e = alpha(fx.db, { ...tree, ...facts });
    assert.equal(e.state, 'unknown', `${what}: ${e.reason}`);
    for (const [k, v] of Object.entries(expected)) assert.equal(e.checks[k], v, `${what}: ${k}`);
    assert.match(e.reason, reason, what);
    assert.equal(e.next, 'configure_environment', what);
    assert.equal(e.output_basis, undefined, what);
  }
  // The readiness with the entry absent: unknown, the file named, Configure offered.
  setContent(fx.db, {});
  const absent = { ...fx.tree, entries: { 'server.py': { present: false } } };
  const p = project(fx, absent);
  // A recorded current evaluation is served; one made with other facts is the newest recorded here.
  transact(fx.db, ENGINE_ACTOR, (tx) => recordCompatibility(tx, { project: 'prj_1', trigger: 'environment_configured', tree: absent }));
  const r = project(fx, absent).build.deploy_readiness;
  assert.equal(r.state, 'unknown', r.reason);
  assert.match(r.reason, /server\.py is not in the candidate's tree/);
  assert.equal(r.next, 'configure_environment');
  assert.equal(r.checks.start_entry_in_candidate, false);
  assert.equal(project(fx, absent).now.primary_action, 'configure_environment');
  assert.ok(p);
  // Facts not read (a store whose evaluations were made from the bare tree): null, and nothing to configure.
  const fresh = await store(t, { facts: false });
  const unread = alpha(fresh.db, fresh.bare);
  assert.equal(unread.state, 'unknown');
  assert.deepEqual(unread.checks, { runtime_served: null, start_language_matches: null, start_entry_in_candidate: null });
  assert.equal(unread.next, null);
  assert.match(unread.reason, /has not been read/);
  // Its recorded evaluation lacks the facts: not served as current; a read with them computes hostable.
  assert.equal(project(fresh, fresh.tree).build.deploy_readiness.state, 'ready');
});

test('M652: not the owner\'s service configuration: the engine\'s, static mode, none: no evidence, as before', async (t) => {
  const fx = await store(t);
  setContent(fx.db, {}, 'engine');
  let e = alpha(fx.db, fx.tree);
  assert.equal(e.state, 'unknown');
  assert.equal(e.checks, undefined);
  assert.match(e.reason, /the output kind is unknown/);
  setContent(fx.db, { mode: 'static', start: undefined, static: { root: '.', entry: 'index.html' } });
  e = alpha(fx.db, fx.tree);
  assert.equal(e.state, 'unknown');
  assert.equal(e.checks, undefined);
  fx.db.prepare(`UPDATE environments SET current_config = NULL WHERE id = 'env_1'`).run();
  e = alpha(fx.db, fx.tree);
  assert.equal(e.state, 'unconfigured');
});

test('M652 automatic: the policy\'s own judgement read without acting, beside policyRequestDue', async (t) => {
  const auto = (fx) => project(fx).build.deploy_readiness.automatic;
  // on_phase_complete, ready: due now; the read requests nothing.
  const fx = await store(t, { policy: 'on_phase_complete' });
  const due = policyRequestDue(fx.db, { project: 'prj_1' });
  assert.deepEqual([due?.candidate, due?.environment, due?.ask], ['cand_1', 'alpha', undefined]);
  let a = auto(fx);
  assert.equal(a.policy, 'on_phase_complete');
  assert.equal(a.state, 'will_request', a.reason);
  assert.match(a.reason, /at the next tick/);
  assert.equal(fx.db.prepare('SELECT COUNT(*) AS n FROM deployment_requests').get().n, 0, 'a read writes no request');
  // A request recorded under the key: requested, with it; the policy owes none.
  fx.db.prepare(`INSERT INTO deployment_requests (id, created_at, project, request_key, requested_by, candidate, environment, authorization, work_item, outcome) VALUES ('dreq_1', ?, 'prj_1', ?, 'policy', 'cand_1', 'env_1', 'dauth_1', NULL, 'pending')`).run(AT, due.key);
  a = auto(fx);
  assert.equal(a.state, 'requested', a.reason);
  assert.deepEqual(a.request, { id: 'dreq_1', requested_by: 'policy', at: AT });
  assert.equal(policyRequestDue(fx.db, { project: 'prj_1' }), null);
  // Refused at its preparation (the engine's path): refused, with its words.
  fx.db.prepare(`DELETE FROM deployment_requests`).run();
  transact(fx.db, ENGINE_ACTOR, (tx) => policyRequestRefused(tx, { project: 'prj_1', candidate: 'cand_1', environment: 'alpha', key: due.key, refusal: { code: 'config_invalid', reason: 'The configuration\'s start.1 names "server.py", which is not a file of the sealed artifact.' } }));
  a = auto(fx);
  assert.equal(a.state, 'refused', a.reason);
  assert.match(a.reason, /config_invalid: The configuration's start\.1/);
  assert.equal(a.request.requested_by, 'policy');
  assert.equal(policyRequestDue(fx.db, { project: 'prj_1' }), null);
  fx.db.prepare(`DELETE FROM deployment_requests`).run();
  // No phase complete yet: held, saying what it waits for.
  fx.db.prepare(`UPDATE phase_plans SET completed_at = NULL`).run();
  a = auto(fx);
  assert.equal(a.state, 'held');
  assert.match(a.reason, /no phase is complete yet/);
  assert.equal(policyRequestDue(fx.db, { project: 'prj_1' }), null);
  fx.db.prepare(`UPDATE phase_plans SET completed_at = ?`).run(AT);
  // Not configured: will request on configuration, before any save.
  fx.db.prepare(`UPDATE environments SET current_config = NULL WHERE id = 'env_1'`).run();
  a = auto(fx);
  assert.equal(a.state, 'will_request_on_configuration', a.reason);
  assert.match(a.reason, /on_phase_complete/);
  assert.match(a.reason, /configuration is saved/);
  assert.equal(policyRequestDue(fx.db, { project: 'prj_1' }), null);
  // Through policyAutomatic directly: no environment at all.
  assert.equal(policyAutomatic(fx.db, { project: 'prj_1', environment: null, block: null, concern: null }).state, 'will_request_on_configuration');
  // A gate block (no behavioural check): held, naming it; the policy still requests (its refusal queues the authoring).
  const blocked = await store(t, { policy: 'on_phase_complete', behaves: false });
  const r = project(blocked).build.deploy_readiness;
  assert.equal(r.state, 'blocked');
  assert.equal(r.blocker.what, 'required_check_missing');
  assert.equal(r.automatic.state, 'held', r.automatic.reason);
  assert.match(r.automatic.reason, /post_deploy_behavior/);
  assert.notEqual(policyRequestDue(blocked.db, { project: 'prj_1' }), null, 'the policy\'s trigger is unchanged: it requests, and the gate refuses');
  // Manual: manual, whatever else holds.
  const manual = await store(t);
  assert.equal(auto(manual).state, 'manual');
  assert.equal(policyRequestDue(manual.db, { project: 'prj_1' }), null);
});

// ---- DECISIONS item 72 (row M653 (d)): automatic claims no request the key check would refuse ----

test('M653 (d) automatic while the adapter is unqualified: a request under the key reads requested (any requester, any outcome but not_issued), refused when not_issued; none: the judgement waits on qualification, no request claimed; the tick requests nothing', async (t) => {
  const auto = (fx) => project(fx).build.deploy_readiness.automatic;
  const fx = await store(t, { policy: 'on_phase_complete' });
  const due = policyRequestDue(fx.db, { project: 'prj_1' });
  assert.ok(due !== null, 'qualified: due');
  const unqualify = () => fx.db.prepare(`UPDATE adapter_qualifications SET status = 'lapsed' WHERE adapter = 'local_service' AND status = 'current'`).run();
  const requalify = () => transact(fx.db, ENGINE_ACTOR, (tx) => recordAdapterQualification(tx, { adapter: 'local_service', adapterVersion: '1', cases: [], label: { fixture: 'unit' } }));
  const insert = (by, outcome) => fx.db.prepare(`INSERT INTO deployment_requests (id, created_at, project, request_key, requested_by, candidate, environment, authorization, work_item, outcome) VALUES (?, ?, 'prj_1', ?, ?, 'cand_1', 'env_1', ?, NULL, ?)`).run(`dreq_${by}`, AT, due.key, by, `dauth_${by}`, outcome);
  unqualify();
  // No request under the key: the judgement waits on qualification; no request claimed.
  const PROMISE = /requests? the deployment[^.]*at the (first|next) tick/i;
  let a = auto(fx);
  assert.equal(a.state, 'will_request_on_configuration', a.reason);
  assert.match(a.reason, /^Whether the policy \(alpha_deploy on_phase_complete\) will request a deployment to alpha is not judged until the adapter local_service \(version 1\) is qualified on this host: it is not yet; nothing is requested by the engine before then\.$/);
  assert.doesNotMatch(a.reason, PROMISE);
  assert.equal(a.request, null);
  assert.equal(policyRequestDue(fx.db, { project: 'prj_1' }), null, 'unqualified: the tick requests nothing');
  // The policy's request deployed under the key (Daily Five, 2026-12-03): requested, with it, unqualified or not.
  insert('policy', 'deployed');
  for (const qualified of [false, true]) {
    if (qualified) requalify();
    a = auto(fx);
    assert.equal(a.state, 'requested', `${qualified ? 'qualified' : 'unqualified'}: ${a.reason}`);
    assert.deepEqual(a.request, { id: 'dreq_policy', requested_by: 'policy', at: AT });
    assert.match(a.reason, /request dreq_policy, by the policy, deployed\); the policy makes no other request for it/);
    assert.doesNotMatch(a.reason, /first tick after/);
    assert.equal(policyRequestDue(fx.db, { project: 'prj_1' }), null, 'the tick makes no second request');
  }
  unqualify();
  // The owner's own request under the key: requested, by you.
  fx.db.prepare(`DELETE FROM deployment_requests`).run();
  insert('human', 'deployed');
  a = auto(fx);
  assert.equal(a.state, 'requested', a.reason);
  assert.equal(a.request.requested_by, 'human');
  // A refused request under the key: refused, as the qualified read says.
  fx.db.prepare(`DELETE FROM deployment_requests`).run();
  transact(fx.db, ENGINE_ACTOR, (tx) => policyRequestRefused(tx, { project: 'prj_1', candidate: 'cand_1', environment: 'alpha', key: due.key, refusal: { code: 'config_invalid', reason: 'not a file of the sealed artifact' } }));
  a = auto(fx);
  assert.equal(a.state, 'refused', a.reason);
  fx.db.prepare(`DELETE FROM deployment_requests`).run();
  // Not due under the key (the policy waits on a phase): the judgement waits on qualification, nothing claimed.
  fx.db.prepare(`UPDATE phase_plans SET completed_at = NULL`).run();
  a = auto(fx);
  assert.equal(a.state, 'will_request_on_configuration', a.reason);
  assert.match(a.reason, /^Whether the policy \(alpha_deploy on_phase_complete\) will request a deployment to alpha is not judged until the adapter local_service \(version 1\) is qualified on this host: it is not yet; nothing is requested by the engine before then; it also waits until no phase is complete yet\.$/);
  assert.doesNotMatch(a.reason, PROMISE);
  assert.equal(fx.db.prepare('SELECT COUNT(*) AS n FROM deployment_requests').get().n, 0, 'a read writes no request');
});
