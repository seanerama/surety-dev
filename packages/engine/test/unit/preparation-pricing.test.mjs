// Developer tests for DECISIONS item 68 (Sean 2026-11-30: "Use a dated
// official Anthropic price source and a verifiable mapping from the
// qualified claude/opus alias to its priced model. If that mapping or price
// is unknown, keep the explicit approval fallback. Make the preparation
// allowance effective end to end: the Request a change preview, preparation
// manifest, dispatch reservation, and enforced run limit must agree."; M7
// plan §3j M647).
//
// A scratch store with the engine's migrations under the harness (the
// scripted backend every role's default), as requested-model.test.mjs: the
// dispatch transaction (claimDispatch) is called as the main thread calls
// it. The alias's evidence (trust entry, qualification attempt, receipts,
// ledger rows) is written as fixture rows. No engine process, backend
// process or host resource is started.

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
const { setEngineSettings } = await import(join(dist, 'store', 'transitions', 'settings.js'));
const { configureHarness } = await import(join(dist, 'testing', 'seam.js'));
const { configureGit } = await import(join(dist, 'git', 'exec.js'));
const { prepareNewProject } = await import(join(dist, 'setup', 'projects.js'));
const { bootstrapProject } = await import(join(dist, 'store', 'transitions', 'project.js'));
const R = await import(join(dist, 'store', 'transitions', 'runs.js'));
const { answerQueued } = await import(join(dist, 'store', 'transitions', 'queue.js'));
const { registerRef, integrationRef } = await import(join(dist, 'store', 'transitions', 'repo.js'));
const { aliasResolutionOf, observedModelOf } = await import(join(dist, 'store', 'transitions', 'requested-model.js'));
const { priceRunLimit } = await import(join(dist, 'store', 'transitions', 'preparation-price.js'));
const P = await import(join(dist, 'store', 'transitions', 'prototype.js'));
const { budgetCheck, invocationLimit } = await import(join(dist, 'store', 'transitions', 'ledger.js'));
const { listIterations } = await import(join(dist, 'prototype', 'iterations.js'));
const B = await import(join(dist, 'prototype', 'brief.js'));

setEngineSettings({ lease_ttl: 600, git_deadline: 30, decision_targets: {}, incarnation: 'inc_1' });
const HUMAN = { actor_kind: 'human', actor_id: null, request_id: 'req-1' };
const AT = '2026-11-30T00:00:00.000Z';

const decisionsOf = (db, project, kind) => db.prepare('SELECT * FROM decisions WHERE project = ? AND kind = ? ORDER BY seq').all(project, kind);
const setPolicy = (db, project, change) => db.prepare(`UPDATE policy_revisions SET effective = json_patch(effective, ?) WHERE project = ?`).run(JSON.stringify(change), project);

function scratch(t) {
  assert.equal(configureHarness(true, []), null);
  t.after(() => configureHarness(false, []));
  const dir = mkdtempSync(join(tmpdir(), 'surety-i68-'));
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
  let n = 0;
  const create = async () => {
    const prepared = await prepareNewProject(rt, { name: 'Tasks', idea: 'A small task list app.', dev_repo_path: join(dir, `app${++n}`), mode: 'rapid_prototype' });
    const made = transact(db, HUMAN, (tx) => bootstrapProject(tx, prepared));
    db.prepare(`UPDATE projects SET registration_state = 'registered', paused = 0 WHERE id = ?`).run(made.project.id);
    transact(db, ENGINE_ACTOR, (tx) => registerRef(tx, { project: made.project.id, ref: integrationRef('main'), kind: 'integration', expected: 'sha_boot' }));
    return made.project;
  };
  return { db, create };
}

// The evidence of an alias: a qualified entry (and its qualification
// attempt), and invocations of it whose ledger rows name the model observed.
function entry(db, id, attempt) {
  db.pragma('foreign_keys = OFF');
  db.prepare(
    `INSERT INTO qualification_attempts (id, created_at, backend, version, binary_path, binary_sha256, help_sha256, template, template_version, model, auth_mode, profile_fingerprint, candidate_egress, canary_deadlines, spend, status)
     VALUES (?, ?, 'claude', '2.1.288', '/b', 'x', 'y', 't', 'claude-one-shot-2', 'opus', 'subscription_token', 'p', '[]', '{}', '{}', 'succeeded')`,
  ).run(attempt, AT);
  db.prepare(
    `INSERT INTO trust_entries (id, created_at, backend, version, binary_path, binary_sha256, help_sha256, mode, template, template_version, model, auth_mode, capabilities, host_id,
       isolation, boundary, profile_fingerprint, egress_hosts, usage_granularity, cost_reporting, enforceable_boundaries, result_channel, session_qualified, provider_files, qualification_attempt, evidence, evidence_fingerprint, status)
     VALUES (?, ?, 'claude', '2.1.288', '/b', 'x', 'y', 'one_shot_headless', 't', 'claude-one-shot-2', 'opus', 'subscription_token', '{}', 'h', 'linux-namespaces-1', 'cgroup2-delegated-scope-1', 'p', '[]', 'invocation', 'reported', '[]', 'file', 0, '{}', ?, '[]', 'f', 'proposed')`,
  ).run(id, AT, attempt);
  db.pragma('foreign_keys = ON');
}
let seq = 0;
function observed(db, { project, trustEntry = null, attempt = null, requested = 'opus', model }) {
  const n = ++seq;
  db.pragma('foreign_keys = OFF');
  db.prepare(
    `INSERT INTO runs (id, created_at, project, seq, role, kind, state, outcome, reason_class, backend, backend_version, model_requested, base_revision, deadline_at, quarantined, "grant", started_at, finished_at, work_item)
     VALUES (?, ?, ?, ?, 'spec_writer', 'one_shot', 'ended', 'completed', 'none', 'claude', '2.1.288', ?, 'rev', ?, 0, 'g', ?, ?, ?)`,
  ).run(`run_o${n}`, AT, project, 100 + n, requested, AT, AT, AT, `wi_o${n}`);
  db.prepare(`INSERT INTO invocation_receipts (id, created_at, project, run, turn, provider, model_requested, "grant", budget_snapshot, trust_entry, qualification_attempt) VALUES (?, ?, ?, ?, NULL, 'claude', ?, 'g', '{}', ?, ?)`).run(
    `inv_o${n}`,
    AT,
    project,
    `run_o${n}`,
    requested,
    trustEntry,
    attempt,
  );
  db.prepare(
    `INSERT INTO ledger_rows (id, created_at, project, invocation, run, turn, role, provider, model_requested, model_observed, raw_usage, normalization_version, billable_in, cached_in, out, usage_complete, cost_status, cost_usd, day_utc)
     VALUES (?, ?, ?, ?, ?, NULL, 'spec_writer', 'claude', ?, ?, '{}', 'claude-stream-json-1', 10, 0, 5, 1, 'reported', 0.01, '2026-11-30')`,
  ).run(`led_o${n}`, AT, project, `inv_o${n}`, `run_o${n}`, requested, model);
  db.pragma('foreign_keys = ON');
}

test('the alias: one model observed on the entry (its canaries counted) resolves it; none, or observations that disagree, leave it unresolved', async (t) => {
  const { db, create } = scratch(t);
  const p = await create();
  entry(db, 'trust_a', 'qa_a');
  entry(db, 'trust_b', 'qa_b');
  assert.deepEqual(aliasResolutionOf(db, 'trust_a', 'opus'), { status: 'unresolved', trust_entry: 'trust_a', observations: 0, model: null, models_observed: [] }, 'no observation');
  assert.equal(observedModelOf(db, 'trust_a', 'opus'), null);
  // A canary of the entry's qualification attempt, and a run under the entry.
  observed(db, { project: p.id, attempt: 'qa_a', model: 'claude-opus-5-5' });
  observed(db, { project: p.id, trustEntry: 'trust_a', model: 'claude-opus-5-5' });
  // Not evidence of `opus` on trust_a: another requested model, another
  // entry, a row with no model observed.
  observed(db, { project: p.id, trustEntry: 'trust_a', requested: 'sonnet', model: 'claude-sonnet-5-5' });
  observed(db, { project: p.id, trustEntry: 'trust_b', model: 'claude-opus-5' });
  observed(db, { project: p.id, trustEntry: 'trust_a', model: null });
  assert.deepEqual(observedModelOf(db, 'trust_a', 'opus'), { model: 'claude-opus-5-5', basis: { trust_entry: 'trust_a', observations: 2 } }, 'unanimous: the canary and the run');
  assert.deepEqual(observedModelOf(db, 'trust_b', 'opus'), { model: 'claude-opus-5', basis: { trust_entry: 'trust_b', observations: 1 } });
  const r = priceRunLimit(db, { role: 'spec_writer', provider: 'claude', model: 'opus', resolution: 'entry', trust_entry: 'trust_a' }, 100_000);
  assert.deepEqual([r.paid, r.priced_as, r.estimated_usd, r.alias_resolution], [true, 'claude-opus-5-5', 2, { status: 'resolved', trust_entry: 'trust_a', observations: 2, model: 'claude-opus-5-5' }]);
  assert.match(r.estimate_basis, /^priced as claude-opus-5-5, the model the qualified entry trust_a was observed to run under `opus` \(2 observations\): 100000 billable tokens at the output rate of claude-opus-5-5 \(\$20 per million tokens: 100000 × 20 \/ 1000000 = \$2\.00\) in price table anthropic-pricing-page-2026-11-30 \(https:\/\/platform\.claude\.com\/docs\/en\/about-claude\/pricing, read 2026-11-30\)/);
  assert.equal(priceRunLimit(db, { role: 'spec_writer', provider: 'claude', model: 'opus', resolution: 'entry', trust_entry: 'trust_a' }, 1_500_000).estimated_usd, 30);
  // Disagreeing: unresolved, unknown (never a neighbour's price).
  observed(db, { project: p.id, trustEntry: 'trust_a', model: 'claude-opus-5' });
  assert.deepEqual(aliasResolutionOf(db, 'trust_a', 'opus'), { status: 'unresolved', trust_entry: 'trust_a', observations: 3, model: null, models_observed: ['claude-opus-5', 'claude-opus-5-5'] });
  assert.equal(observedModelOf(db, 'trust_a', 'opus'), null);
  const u = priceRunLimit(db, { role: 'spec_writer', provider: 'claude', model: 'opus', resolution: 'entry', trust_entry: 'trust_a' }, 100_000);
  assert.deepEqual([u.priced_as, u.estimated_usd, u.alias_resolution.status], [null, null, 'unresolved']);
  assert.match(u.estimate_basis, /^alias `opus` unresolved on entry trust_a: observations disagree: 3 invocations observed claude-opus-5, claude-opus-5-5; no Claude price for opus/);
  const none = priceRunLimit(db, { role: 'spec_writer', provider: 'claude', model: 'opus', resolution: 'entry', trust_entry: 'trust_none' }, 100_000);
  assert.match(none.estimate_basis, /^alias `opus` unresolved on entry trust_none: no completed observation/);
  const refused = priceRunLimit(db, { role: 'spec_writer', provider: 'claude', model: 'opus', resolution: 'refused', trust_entry: null }, 100_000);
  assert.deepEqual([refused.estimated_usd, refused.alias_resolution.trust_entry], [null, null]);
  // A model the table prices by its name: priced as named, no alias.
  const direct = priceRunLimit(db, { role: 'spec_writer', provider: 'claude', model: 'claude-opus-5', resolution: 'refused', trust_entry: null }, 100_000);
  assert.deepEqual([direct.priced_as, direct.estimated_usd, direct.alias_resolution], ['claude-opus-5', 2.5, null]);
  assert.deepEqual(priceRunLimit(db, { role: 'spec_writer', provider: 'scripted', model: 'opus', resolution: 'scripted', trust_entry: null }, 100_000).estimated_usd, null);
});

test('the forecast: the lower of the per-run limit, the iteration allowance and the preparation run limit; the preview and the manifest agree', async (t) => {
  const { db, create } = scratch(t);
  const p = await create();
  const next = () => B.preparationForecast(db, p.id, null);
  // The per-run limit as the schema's default (the harness raises it).
  setPolicy(db, p.id, { budget_run_billable_tokens: 1_500_000 });
  // Defaults: all three 1,500,000: the per-run limit.
  assert.deepEqual([next().run_token_limit, next().limited_by], [1_500_000, 'run']);
  setPolicy(db, p.id, { prototype_preparation_run_tokens: 100_000 });
  assert.deepEqual([next().run_token_limit, next().limited_by, next().limits], [100_000, 'preparation', { budget_run_billable_tokens: 1_500_000, iteration_tokens: 1_500_000, preparation_run_tokens: 100_000 }]);
  setPolicy(db, p.id, { prototype_budget_tokens: 60_000 });
  assert.deepEqual([next().run_token_limit, next().limited_by], [60_000, 'iteration']);
  setPolicy(db, p.id, { prototype_budget_tokens: 100_000 });
  assert.deepEqual([next().run_token_limit, next().limited_by], [100_000, 'iteration'], 'a tie with the preparation limit: what the iteration has');
  setPolicy(db, p.id, { prototype_budget_tokens: 1_500_000, prototype_preparation_run_tokens: 2_000_000 });
  assert.deepEqual([next().run_token_limit, next().limited_by], [1_500_000, 'run'], 'the preparation limit above the per-run limit does not raise it');
  // The existing iteration's manifest (nothing used): the same figure as the preview.
  setPolicy(db, p.id, { prototype_preparation_run_tokens: 100_000, prototype_preparation_allowance: 'per_iteration', prototype_preparation_model: 'scripted/opus' });
  const m = B.preparationManifest(db, p.iteration);
  const preview = listIterations(db, { project: p.id }).next_iterate.preparation;
  assert.deepEqual([m.run_token_limit, m.limited_by, m.estimated_usd, m.priced_as], [100_000, 'preparation', null, null]);
  assert.deepEqual([preview.by, preview.run_token_limit, preview.limited_by, preview.estimated_usd, preview.limits.preparation_run_tokens], ['allowance', 100_000, 'preparation', null, 100_000]);
  assert.match(preview.discloses, /up to 100000 billable tokens/);
});

test('dispatch: a brief preparation is reserved and enforced at its own run limit, approved by the owner as under the allowance; a build keeps the per-run limit', async (t) => {
  const { db, create } = scratch(t);
  const p = await create();
  setPolicy(db, p.id, { budget_run_billable_tokens: 1_500_000, prototype_preparation_run_tokens: 100_000 });
  // The question raised at creation, asked again against the policy now.
  for (const d of decisionsOf(db, p.id, 'prototype_preparation_approval')) db.prepare(`UPDATE decisions SET status = 'invalidated', invalidated_reason = 'test setup' WHERE id = ?`).run(d.id);
  transact(db, ENGINE_ACTOR, (tx) => B.raisePreparation(tx, { project: p.id, iteration: p.iteration }));
  const [d] = decisionsOf(db, p.id, 'prototype_preparation_approval').filter((x) => x.status === 'open');
  assert.match(d.question, /Its effective token limit is 100000 billable tokens: the per-run limit of 1500000, capped at the preparation run limit of 100000 \(prototype_preparation_run_tokens\)/, 'the approval names the limit');
  assert.equal(JSON.parse(d.dependency_manifest).run_token_limit, 100_000);
  // The ask of each kind: a preparation reserves its own limit, a build the per-run limit.
  assert.equal(P.askOfItem(db, { id: 'w', project: p.id, repair_due: 0, repair_attempts: 0, kind: 'brief_preparation' }).reservation, 100_000);
  assert.equal(P.askOfItem(db, { id: 'w', project: p.id, repair_due: 0, repair_attempts: 0, kind: 'stage_build' }).reservation, 1_500_000);
  assert.deepEqual(P.dispatchAllowance(db, p.id, 1_500_000), { iteration: p.iteration, run_limit_tokens: 1_500_000, available_tokens: 1_500_000, effective_limit_tokens: 1_500_000, limited_by: 'run' }, 'a build run of the iteration');
  assert.deepEqual(P.dispatchAllowance(db, p.id, 1_500_000, { preparation: true }), { iteration: p.iteration, run_limit_tokens: 100_000, available_tokens: 1_500_000, effective_limit_tokens: 100_000, limited_by: 'preparation' });
  transact(db, HUMAN, (tx) => answerQueued(tx, { project: p.id, decision: d.id, option: 'approve', preview_hash: d.preview_hash, note: null }));
  const w = db.prepare(`SELECT * FROM work_items WHERE project = ? AND kind = 'brief_preparation'`).get(p.id);
  const c = transact(db, ENGINE_ACTOR, (tx) => R.claimDispatch(tx, { project: p.id, workItem: w.id, incarnation: 'inc_1', scripted: 'scripted-1' }));
  assert.ok(c, 'dispatched');
  const inv = db.prepare('SELECT id, budget_snapshot FROM invocation_receipts WHERE run = ?').get(c.run);
  const snap = JSON.parse(inv.budget_snapshot);
  assert.equal(snap.budget_run_billable_tokens, 100_000, 'reserved at the preparation limit');
  assert.deepEqual(snap.prototype_allowance, { iteration: p.iteration, run_limit_tokens: 100_000, available_tokens: 1_500_000, effective_limit_tokens: 100_000, limited_by: 'preparation' });
  assert.equal(invocationLimit(db, inv.id, p.id), 100_000, 'the bound of its unknown allowance');
  // The mid-run stop: within the limit nothing; past it, the run limit.
  const usage = (n, raw) => db.prepare(`INSERT INTO usage_observations (id, created_at, project, invocation, seq, semantics, raw, at) VALUES (?, ?, ?, ?, ?, 'cumulative', ?, ?)`).run(`uo_${n}`, AT, p.id, inv.id, n, JSON.stringify(raw), AT);
  usage(1, { input_tokens: 60_000, output_tokens: 30_000 });
  assert.equal(budgetCheck(db, { run: c.run, invocation: inv.id }), null);
  usage(2, { input_tokens: 70_000, output_tokens: 31_000 });
  assert.equal(budgetCheck(db, { run: c.run, invocation: inv.id }), 'budget_run_billable_tokens', 'stopped past 100,000, not 1,500,000');
});
