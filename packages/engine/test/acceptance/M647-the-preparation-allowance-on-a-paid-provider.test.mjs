// M647, the preparation allowance on a paid provider: a dated price, a
// verified alias, one limit end to end (slice 50; SANDBOX LANE, the fake
// `claude` of M135/M136; nothing paid). The owner's M7 plan §3j, row M647;
// D8 continued; DECISIONS item 68, Sean 2026-11-30: "Use a dated official
// Anthropic price source and a verifiable mapping from the qualified
// claude/opus alias to its priced model. If that mapping or price is
// unknown, keep the explicit approval fallback. Make the preparation
// allowance effective end to end: the Request a change preview, preparation
// manifest, dispatch reservation, and enforced run limit must agree."
//
// The price source (the row's (a)): platform.claude.com/docs/en/about-claude/
// pricing, read 2026-11-30: claude-opus-5-5 input 4, 5m cache write 5, cache
// hit 0.20, output 20 USD per million tokens (claude-opus-5 5 / 6.25 / 0.50 /
// 25; claude-sonnet-5-5 2 / 2.50 / 0.10 / 10).
//
// The fixture: one sandbox-lane engine. The backend `claude` is bound, in
// the engine's test mode, to the test's fake (harness/standin/fake-claude.mjs;
// it runs no model, contacts nothing and reads no credential). Its trust
// entry's model is the alias `opus` (the row's (b)). The entry is written by
// the harness's trust-entry fixture (SEAM.md §116), as M136's E86 (c) writes
// its entry, in the test's own home: a qualification attempt of the fake
// cannot succeed in this lane (objection 021: its containment canary's
// provider-tunnel control never runs), so no canary of this fixture leaves an
// observation, and every observation here is a completed preparation run on
// the entry. The fake acts the Spec Writer (mode role "complete", writing the
// specification and a result carrying the brief) and, with `report_model`,
// names claude-opus-5-5 in its stream for a `--model opus` run, as the real
// stream does; with `no_cost` its result carries no total_cost_usd, so the
// ledger prices the usage from the engine's price table.
//
// The cheapest honest fixture for (e): the entry before any run on it has no
// observation under `opus`, so (e) runs first, on the fresh entry; its
// approved run is then the entry's first observation (one completed
// invocation naming claude-opus-5-5), which (c) and (d) price by. The
// "observations that disagree" variant is not exercised. Should (e) end
// before its run completes, (c) makes the observation itself the same way
// (an approved preparation on a project of its own), so (c) does not depend
// on (e) passing.
//
//   (e) unresolved alias: the allowance granted claude/opus, 100,000 run
//       tokens, $15.00 ceiling; the preview `by: 'owner'`, its why naming the
//       alias unresolved on the entry; Iterate asks; the question's manifest
//       has priced_as and estimated_usd null with a basis saying so; its
//       text names the 100,000 limit; approved, the run is reserved at
//       100,000 (the receipt's budget snapshot) and the iteration read's
//       effective_limit_tokens is 100,000.
//   (c) covered: the same grant; the preview `by: 'allowance'`, run_token_limit
//       100,000, estimated_usd 2.00, priced_as claude-opus-5-5 with its basis
//       (the entry, the number of observations) and an estimate basis naming
//       100,000 tokens at claude-opus-5-5's output rate; Iterate 201 with
//       preparation.by 'allowance' and no decision; the receipt reserved at
//       100,000; the iteration read's effective_limit_tokens 100,000; the
//       ledger row priced `estimated` at claude-opus-5-5.
//   (d) over the ceiling, twice: 1,500,000 run tokens with $15.00 (estimate
//       $30.00), and 100,000 with $1.50 (estimate $2.00): `by: 'owner'`, the
//       why naming the estimate and the ceiling; Iterate asks, the question
//       naming them; its manifest priced_as claude-opus-5-5 with its basis.
//   (f) in each of (c) to (e): the preview read before Iterate predicts its
//       act (`by: 'allowance'` ⇔ 201 with preparation.by 'allowance' and no
//       decision; `by: 'owner'` ⇔ a prototype_preparation_approval raised),
//       and preview, manifest, reservation and enforced limit agree on
//       run_token_limit and estimated_usd.
//   (a) through what the reads serve (no read serves the price table): the
//       table's version, as the ledger row's pricing basis and the preview's
//       estimate basis name it, names the source and the date it was read;
//       claude-opus-5-5 priced through the estimate (100,000 → 2.00,
//       1,500,000 → 30.00) and through the ledger row (its four rates).
//       claude-opus-5 and claude-sonnet-5-5 are not observable through a
//       read in this fixture (the report says so).
//   (g) the base is not asserted here: the report records what this file
//       observes on the base.
//
// Readings this file makes (the report says them):
// - "the manifest": the prototype_preparation_approval's dependency_manifest
//   where the owner is asked; under the allowance, the preparation the
//   Iterate answer and the iteration read disclose.
// - "its basis (the entry, the number of observations)": the served object
//   names the entry's id and the number of observations, as a number under a
//   key naming observations or as "<n> observation(s)" in its text. The
//   number is read from the store: completed invocations on the entry whose
//   ledger row (the original, not a correction) requested `opus` and names
//   a model.
// - "the enforced limit": the receipt's budget snapshot
//   (budget_run_billable_tokens and prototype_allowance.effective_limit_tokens)
//   read from the store, as M602 reads it (no read serves the receipt), and
//   the iteration read's usage.runs[].invocations[].effective_limit_tokens.
//   The mid-run stop and the unknown-usage allowance are not driven here.
// - "build runs keep the build limits" ((e)) is not driven here.
//
// SAFETY (BS6 §4.1; E64; SEAM.md §141): the sandbox lane; the fake runs
// nothing but its file writes in its own workspace; nothing signalled but
// the test's own engine (the harness's verified stop). No real model, no
// real credential: the held key is the fake's placeholder.

import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';

import { entries, rows, show } from './harness/brief57.mjs';
import { sharedFixture } from './harness/gates.mjs';
import { changePolicy } from './harness/journal.mjs';
import {
  answer,
  confirmed,
  currentIt,
  decisionRead,
  defaultScripts,
  iterationRead,
  iterationsRead,
  modelBrief,
  newApp,
  ok,
  ownerPolicy,
  pump,
  receiptsOfRun,
  specText,
} from './harness/prototype.mjs';
import { holdSecret } from './harness/records.mjs';
import { FakeClaude } from './harness/sandbox/fakeclaude.mjs';
import { sandboxEngine } from './harness/sandbox/lane.mjs';
import { PARK_ON_REFUSAL, apiKeyRef, installTrustEntry } from './harness/trust.mjs';

const PREP = 'prototype_preparation_approval';
const ALIAS = 'opus';
const OBSERVED = 'claude-opus-5-5';
const ALLOWANCE_MODEL = `claude/${ALIAS}`;
// Names under .example only, never resolved (SEAM.md §132).
const EGRESS = ['api.provider.example'];
// The page's claude-opus-5-5 rates, USD per million tokens.
const OPUS_5_5 = Object.freeze({ input: 4, cache_write: 5, cached_in: 0.2, out: 20 });
// The fake preparation's usage: each of the four rates counts.
const USAGE = Object.freeze({ input_tokens: 1000, cache_creation_input_tokens: 2000, cache_read_input_tokens: 10000, output_tokens: 500 });
const USAGE_USD = (USAGE.input_tokens * OPUS_5_5.input + USAGE.cache_creation_input_tokens * OPUS_5_5.cache_write + USAGE.cache_read_input_tokens * OPUS_5_5.cached_in + USAGE.output_tokens * OPUS_5_5.out) / 1_000_000;
const grantOf = (runTokens, usd) => ({ prototype_preparation_allowance: 'per_iteration', prototype_preparation_model: ALLOWANCE_MODEL, prototype_preparation_run_tokens: runTokens, prototype_preparation_usd_estimated: usd });

const prepItems = (home, p) => rows(home, `SELECT * FROM "work_items" WHERE "project" = ? AND "kind" = 'brief_preparation' ORDER BY "seq"`, p);
const prepDecisionsAbout = (home, it) => rows(home, `SELECT * FROM "decisions" WHERE "kind" = ? AND "subject_id" = ? ORDER BY "seq"`, PREP, it);
const prepRunsOf = (home, it) => rows(home, `SELECT r.* FROM "runs" r JOIN "work_items" w ON w."id" = r."work_item" WHERE r."iteration" = ? AND w."kind" = 'brief_preparation' ORDER BY r."seq"`, it);
// The entry's observations under the alias, read from the store: completed
// invocations on the entry whose original ledger row requested the alias and
// names a model.
const observationsOn = (home, entry) =>
  rows(
    home,
    `SELECT DISTINCT lr."invocation", lr."model_observed" FROM "ledger_rows" lr JOIN "invocation_receipts" ir ON ir."id" = lr."invocation"
      WHERE ir."trust_entry" = ? AND lr."model_requested" = ? AND lr."model_observed" IS NOT NULL AND lr."corrects" IS NULL`,
    entry,
    ALIAS,
  );

const near = (a, b) => typeof a === 'number' && Math.abs(a - b) < 1e-9;
const texts = (v) => entries({ v }).map(([, , x]) => x).filter((x) => typeof x === 'string');

// The served object names the entry and the number of observations.
function assertNamesBasis(v, entry, n, what) {
  const all = JSON.stringify(v);
  assert.ok(all.includes(entry), `${what} names the entry ${entry} (${show(v)})`);
  const counted = entries({ v }).some(([, k, x]) => /observations/i.test(k) && x === n) || texts(v).some((t) => new RegExp(`\\b${n} observations?\\b`).test(t));
  assert.ok(counted, `${what} names the number of observations, ${n} (${show(v)})`);
}

// A prototype whose first iteration is discarded before preparation
// (iterable at once, as M644), its Spec Writer on the fake `claude`, the
// allowance granted through its widening when `grant` is given.
async function iterable(fx, name, grant) {
  const { id: p } = await newApp(fx, { name });
  const it = await currentIt(fx, p);
  await confirmed(fx, `/v1/projects/${p}/iterations/${it.id}/discard`);
  await changePolicy(fx.engine, p, { backend_spec_writer: 'claude', model_spec_writer: ALIAS, ...PARK_ON_REFUSAL });
  if (grant) {
    const g = await ownerPolicy(fx, p, grant, 'the preparation allowance');
    assert.equal(g.status, 409, `granting the allowance is a widening (→ ${g.res.status} ${g.res.text})`);
    const inEffect = (e) => Object.entries(grant).every(([k, v]) => e?.[k] === v);
    await pump(fx, p, async () => (inEffect((await fx.engine.get(`/v1/projects/${p}/policy`)).body?.effective) ? true : undefined), { max: 10, what: 'the allowance in effect' });
  }
  return { p, one: it.id };
}
const preview = async (fx, p) => (await iterationsRead(fx, p)).next_iterate?.preparation;
const iterate = (fx, p, from) => fx.engine.post(`/v1/projects/${p}/iterations/${from}/iterate`, { change: 'Show the number of open tasks at the top.' });

// The preparation run of iteration `it` ended (pumped, answering nothing).
async function prepRunEnded(fx, p, it) {
  await pump(fx, p, async () => (prepRunsOf(fx.home, it).some((r) => r.state === 'ended') ? true : undefined), { max: 40, what: `the preparation run of ${it} ended` });
  const [run] = prepRunsOf(fx.home, it);
  assert.equal(run.outcome, 'completed', `the fake's preparation completed (${show({ outcome: run.outcome, reason_class: run.reason_class, reason_text: run.reason_text })})`);
  return run;
}

// The reservation and the enforced limit of a preparation run: its receipt's
// budget snapshot (the store) and the iteration read's invocations.
async function limitsOf(fx, p, it, run) {
  const receipts = receiptsOfRun(fx.home, run.id);
  assert.equal(receipts.length, 1, `one receipt for the preparation run (${show(receipts.map((r) => r.id))})`);
  const snap = receipts[0].budget_snapshot;
  const read = await iterationRead(fx, p, it);
  const runView = (read.usage?.runs ?? []).find((r) => r.id === run.id);
  assert.ok(runView, `the iteration read lists the preparation run (${show(read.usage?.runs)})`);
  return { snap, invocations: runView.invocations ?? [], read };
}

function assertBoundAt(limits, n, what) {
  assert.equal(limits.snap.budget_run_billable_tokens, n, `${what}: the receipt is reserved at ${n} (budget_snapshot.budget_run_billable_tokens: ${show(limits.snap)})`);
  assert.equal(limits.snap.prototype_allowance?.effective_limit_tokens, n, `${what}: budget_snapshot.prototype_allowance.effective_limit_tokens is ${n} (${show(limits.snap.prototype_allowance)})`);
  assert.ok(limits.invocations.length >= 1, `${what}: the iteration read shows the run's invocation`);
  assert.deepEqual(limits.invocations.map((i) => i.effective_limit_tokens), limits.invocations.map(() => n), `${what}: usage.runs[].invocations[].effective_limit_tokens is ${n}`);
}

describe('M647 the preparation allowance on a paid provider: a dated price, a verified alias, one limit end to end (sandbox lane, the fake claude, nothing paid)', () => {
  const shared = sharedFixture();
  const S = { bodies: {} };
  before(async () => {
    const fx = await sandboxEngine(shared.context);
    defaultScripts(fx);
    const fake = new FakeClaude(join(fx.root, 'fake-claude'), { modeDir: fx.scripted.dir });
    // The Spec Writer's preparation, acted by the fake: the specification and
    // a result carrying the brief; the stream names claude-opus-5-5; no cost
    // reported.
    fake.set({
      role: 'complete',
      report_model: OBSERVED,
      no_cost: true,
      usage: USAGE,
      files: { '.surety/spec/spec.md': specText() },
      result: { status: 'completed', summary: 'fake: the brief and its minimal specification', brief: modelBrief() },
    });
    await holdSecret(fx.engine, apiKeyRef('claude'), 'sk-test-surety-fake-claude-not-a-key-0000');
    const entry = await installTrustEntry(fx.engine, { binary: { path: fake.path, sha256: fake.sha256 } }, { status: 'active', model: ALIAS, egress_hosts: [...EGRESS] });
    Object.assign(S, { fx, fake, entry: entry.id });
  });
  after(async () => {
    if (process.env.M647_BODIES_OUT) writeFileSync(process.env.M647_BODIES_OUT, `${JSON.stringify(S.bodies, null, 2)}\n`);
    await shared.cleanup();
  });

  test('(e) unresolved alias: by owner, the why naming the alias unresolved on the entry; Iterate asks; the manifest null with its basis; approved, reserved and enforced at 100,000; (f) the preview predicts the act and the four figures agree', { timeout: 600_000 }, async (t) => {
    const { fx, entry } = S;
    assert.deepEqual(observationsOn(fx.home, entry), [], 'the fixture: no observation on the entry under the alias yet');
    const { p, one } = await iterable(fx, 'M647 e', grantOf(100_000, 15));
    const pv = await preview(fx, p);
    S.bodies.unresolved = pv;
    t.diagnostic(`next_iterate.preparation (unresolved): ${JSON.stringify(pv)}`);
    assert.equal(pv?.by, 'owner', `the preview: the owner is asked (${show(pv)})`);
    assert.match(String(pv.why), /unresolved/i, `the why says the alias is unresolved (${pv.why})`);
    assert.ok(String(pv.why).includes(entry), `the why names the entry ${entry} (${pv.why})`);
    assert.deepEqual([pv.priced_as, pv.estimated_usd], [null, null], `unresolved: priced_as and estimated_usd null, never 0 (${show(pv)})`);
    assert.equal(pv.run_token_limit, 100_000, `the preview's run_token_limit (${show(pv)})`);

    const res = await iterate(fx, p, one);
    assert.equal(res.status, 201, `Iterate (→ ${res.status} ${res.text})`);
    const two = res.body.iteration.id;
    const open = prepDecisionsAbout(fx.home, two).filter((d) => d.status === 'open');
    assert.equal(open.length, 1, '(f) by owner ⇔ Iterate raises the preparation question');
    assert.deepEqual(prepItems(fx.home, p), [], 'no preparation work before the answer');
    const d = await decisionRead(fx, p, open[0].id);
    const m = d.dependency_manifest;
    assert.deepEqual([m.priced_as, m.estimated_usd], [null, null], `the manifest: priced_as and estimated_usd null (${show(m)})`);
    assert.match(String(m.estimate_basis), /unresolved/i, `the manifest's basis says the alias is unresolved (${m.estimate_basis})`);
    assert.ok(String(m.estimate_basis).includes(entry), `and names the entry (${m.estimate_basis})`);
    assert.equal(m.run_token_limit, 100_000, `the manifest's run_token_limit (${show(m)})`);
    assert.match(d.question, /\b100,?000 billable tokens\b/, `the approval's text names the 100,000 limit (${d.question})`);
    assert.deepEqual([pv.run_token_limit, pv.estimated_usd], [m.run_token_limit, m.estimated_usd], '(f) the preview and the manifest agree');

    await ok(answer(fx, p, d), 200, 'the owner approves the preparation');
    const run = await prepRunEnded(fx, p, two);
    assert.equal(run.model_requested, ALIAS, `the run requested the alias (${run.model_requested})`);
    const limits = await limitsOf(fx, p, two, run);
    assertBoundAt(limits, 100_000, '(e) approved by the owner');
    assert.deepEqual(limits.invocations.map((i) => i.model_observed), [OBSERVED], `the fixture: the run observed ${OBSERVED}`);
  });

  test('(c) covered: by allowance, 100,000, $2.00, priced_as claude-opus-5-5 with its basis; Iterate 201, no decision; reserved and enforced at 100,000; the ledger row estimated at claude-opus-5-5; (f) the preview predicts the act and the four figures agree', { timeout: 600_000 }, async (t) => {
    const { fx, entry } = S;
    if (observationsOn(fx.home, entry).length === 0) {
      // (e) ended before its run: the observation made the same way.
      const { p: o, one: o1 } = await iterable(fx, 'M647 observe');
      const made = await ok(iterate(fx, o, o1), 201, 'Iterate (the observation)');
      const [q] = prepDecisionsAbout(fx.home, made.iteration.id).filter((x) => x.status === 'open');
      assert.ok(q, 'the observation\'s preparation asks');
      await ok(answer(fx, o, await decisionRead(fx, o, q.id)), 200, 'the owner approves (the observation)');
      await prepRunEnded(fx, o, made.iteration.id);
    }
    const obs = observationsOn(fx.home, entry);
    assert.deepEqual([...new Set(obs.map((x) => x.model_observed))], [OBSERVED], `the fixture: every observation on the entry names ${OBSERVED} (${show(obs)})`);
    const n = obs.length;

    const { p, one } = await iterable(fx, 'M647 c', grantOf(100_000, 15));
    const pv = await preview(fx, p);
    S.bodies.covered = pv;
    t.diagnostic(`next_iterate.preparation (covered): ${JSON.stringify(pv)}`);
    assert.equal(pv?.by, 'allowance', `the preview: by the allowance (${show(pv)})`);
    assert.equal(pv.run_token_limit, 100_000, `the preview's run_token_limit (${show(pv)})`);
    assert.ok(near(pv.estimated_usd, 2), `the preview's estimated_usd is 2.00: 100,000 × 20 / 1,000,000 (${pv.estimated_usd})`);
    assert.equal(pv.priced_as, OBSERVED, `the preview's priced_as (${show(pv)})`);
    assertNamesBasis(pv, entry, n, 'the preview');
    const basis = texts(pv).find((x) => /\b100,?000\b/.test(x) && x.includes(OBSERVED) && /output rate/i.test(x));
    assert.ok(basis, `the preview's basis says the arithmetic: 100,000 billable tokens at the output rate of ${OBSERVED} (${show(pv)})`);
    S.previewBasis = basis;
    S.preview2 = pv;

    const res = await iterate(fx, p, one);
    assert.equal(res.status, 201, `(f) by allowance ⇔ Iterate 201 (→ ${res.status} ${res.text})`);
    const two = res.body.iteration.id;
    const pr = res.body.preparation ?? res.body.iteration?.preparation;
    assert.equal(pr?.by, 'allowance', `(f) the Iterate answer: preparation.by 'allowance' (${res.text.slice(0, 1500)})`);
    assert.deepEqual(prepDecisionsAbout(fx.home, two).map((x) => [x.id, x.status]), [], '(f) and no decision');
    assert.equal(prepItems(fx.home, p).length, 1, 'the preparation created at once');
    assert.deepEqual([pr.provider, pr.model, pr.run_token_limit], ['claude', ALIAS, 100_000], `the disclosed preparation (the manifest under the allowance): claude, ${ALIAS}, 100,000 (${show(pr)})`);
    assert.ok(near(pr.estimated_usd, 2), `the disclosed preparation's estimated_usd is 2.00 (${show(pr)})`);

    const run = await prepRunEnded(fx, p, two);
    const limits = await limitsOf(fx, p, two, run);
    assertBoundAt(limits, 100_000, '(c) under the allowance');
    const disclosed = entries(limits.read).filter(([, k, x]) => k === 'preparation' && x && typeof x === 'object' && x.by === 'allowance').map(([, , x]) => x);
    assert.ok(disclosed.length >= 1, 'the iteration read discloses the preparation by allowance');
    for (const x of disclosed) assert.deepEqual([x.run_token_limit, near(x.estimated_usd, 2)], [100_000, true], `(f) the read's disclosure agrees: 100,000 and 2.00 (${show(x)})`);
    assert.deepEqual([pv.run_token_limit, pr.run_token_limit, limits.snap.budget_run_billable_tokens, limits.invocations[0].effective_limit_tokens], [100_000, 100_000, 100_000, 100_000], '(f) preview, manifest, reservation and enforced limit: one figure');

    const [inv] = limits.invocations;
    assert.equal(inv.model_observed, OBSERVED, `the ledger row names ${OBSERVED}`);
    assert.equal(inv.cost?.status, 'estimated', `the ledger row is priced estimated (${show(inv.cost)})`);
    assert.ok(near(inv.cost.usd, USAGE_USD), `at claude-opus-5-5's four rates: ${USAGE_USD} (${show({ cost: inv.cost, usage: inv.usage })})`);
    S.ledger = inv;
  });

  test('(d) over the ceiling: 1,500,000 run tokens with $15.00 (estimate $30.00): by owner, the why naming the estimate and the ceiling; Iterate asks, naming them; the manifest priced_as claude-opus-5-5 with its basis; (f)', { timeout: 600_000 }, async (t) => {
    const { fx, entry } = S;
    const n = observationsOn(fx.home, entry).length;
    assert.ok(n >= 1, 'the fixture: the entry has an observation under the alias ((e) or (c) made it)');
    const { p, one } = await iterable(fx, 'M647 d1', grantOf(1_500_000, 15));
    const pv = await preview(fx, p);
    S.bodies.over_ceiling = pv;
    t.diagnostic(`next_iterate.preparation (over the ceiling, 1,500,000 / $15.00): ${JSON.stringify(pv)}`);
    assert.equal(pv?.by, 'owner', `the preview: the owner is asked (${show(pv)})`);
    assert.equal(pv.run_token_limit, 1_500_000, `the preview's run_token_limit (${show(pv)})`);
    assert.ok(near(pv.estimated_usd, 30), `the preview's estimated_usd is 30.00 (${pv.estimated_usd})`);
    assert.equal(pv.priced_as, OBSERVED, `the preview's priced_as (${show(pv)})`);
    assertNamesBasis(pv, entry, n, 'the preview');
    assert.match(String(pv.why), /\$30\.00/, `the why names the estimate (${pv.why})`);
    assert.match(String(pv.why), /\$15\.00/, `the why names the ceiling (${pv.why})`);
    S.preview30 = pv;

    const res = await iterate(fx, p, one);
    assert.equal(res.status, 201, `Iterate (→ ${res.status} ${res.text})`);
    const two = res.body.iteration.id;
    const open = prepDecisionsAbout(fx.home, two).filter((x) => x.status === 'open');
    assert.equal(open.length, 1, '(f) by owner ⇔ Iterate raises the preparation question');
    assert.deepEqual(prepItems(fx.home, p), [], 'no preparation work before the answer');
    const d = await decisionRead(fx, p, open[0].id);
    const all = JSON.stringify(d);
    assert.ok(/\$30\.00/.test(all) && /\$15\.00/.test(all), `the question's evidence names the estimate and the ceiling (${all.slice(0, 2500)})`);
    const m = d.dependency_manifest;
    assert.equal(m.priced_as, OBSERVED, `the manifest's priced_as (${show(m)})`);
    assertNamesBasis(m, entry, n, 'the manifest');
    assert.deepEqual([m.run_token_limit, near(m.estimated_usd, 30)], [1_500_000, true], `the manifest: 1,500,000 and 30.00 (${show(m)})`);
    assert.deepEqual([pv.run_token_limit, pv.estimated_usd], [m.run_token_limit, m.estimated_usd], '(f) the preview and the manifest agree');
  });

  test('(d) over the ceiling: 100,000 run tokens with $1.50 (estimate $2.00): by owner, the why naming the estimate and the ceiling; Iterate asks, naming them; the manifest priced_as claude-opus-5-5 with its basis; (f)', { timeout: 600_000 }, async (t) => {
    const { fx, entry } = S;
    const n = observationsOn(fx.home, entry).length;
    assert.ok(n >= 1, 'the fixture: the entry has an observation under the alias ((e) or (c) made it)');
    const { p, one } = await iterable(fx, 'M647 d2', grantOf(100_000, 1.5));
    const pv = await preview(fx, p);
    S.bodies.over_ceiling_low = pv;
    t.diagnostic(`next_iterate.preparation (over the ceiling, 100,000 / $1.50): ${JSON.stringify(pv)}`);
    assert.equal(pv?.by, 'owner', `the preview: the owner is asked (${show(pv)})`);
    assert.equal(pv.run_token_limit, 100_000, `the preview's run_token_limit (${show(pv)})`);
    assert.ok(near(pv.estimated_usd, 2), `the preview's estimated_usd is 2.00 (${pv.estimated_usd})`);
    assert.equal(pv.priced_as, OBSERVED, `the preview's priced_as (${show(pv)})`);
    assertNamesBasis(pv, entry, n, 'the preview');
    assert.match(String(pv.why), /\$2\.00/, `the why names the estimate (${pv.why})`);
    assert.match(String(pv.why), /\$1\.50/, `the why names the ceiling (${pv.why})`);

    const res = await iterate(fx, p, one);
    assert.equal(res.status, 201, `Iterate (→ ${res.status} ${res.text})`);
    const two = res.body.iteration.id;
    const open = prepDecisionsAbout(fx.home, two).filter((x) => x.status === 'open');
    assert.equal(open.length, 1, '(f) by owner ⇔ Iterate raises the preparation question');
    assert.deepEqual(prepItems(fx.home, p), [], 'no preparation work before the answer');
    const d = await decisionRead(fx, p, open[0].id);
    const all = JSON.stringify(d);
    assert.ok(/\$2\.00/.test(all) && /\$1\.50/.test(all), `the question's evidence names the estimate and the ceiling (${all.slice(0, 2500)})`);
    const m = d.dependency_manifest;
    assert.equal(m.priced_as, OBSERVED, `the manifest's priced_as (${show(m)})`);
    assertNamesBasis(m, entry, n, 'the manifest');
    assert.deepEqual([m.run_token_limit, near(m.estimated_usd, 2)], [100_000, true], `the manifest: 100,000 and 2.00 (${show(m)})`);
    assert.deepEqual([pv.run_token_limit, pv.estimated_usd], [m.run_token_limit, m.estimated_usd], '(f) the preview and the manifest agree');
  });

  test('(a) the price table, through what the reads serve: its version names the official source and the date read (2026-11-30); claude-opus-5-5 at the page\'s rates (100,000 → 2.00, 1,500,000 → 30.00; the ledger row at its four rates)', () => {
    assert.ok(S.ledger, 'the ledger row of (c) was read (else (c) did not reach it)');
    assert.ok(S.preview30, 'the 1,500,000 preview of (d) was read (else (d) did not reach it)');
    const version = String(S.ledger.cost.pricing_basis ?? '');
    assert.match(version, /2026-11-30/, `the ledger row's pricing basis (the table's version) names the date the page was read (${version})`);
    assert.match(version, /anthropic/i, `and the source, Anthropic's (${version})`);
    assert.match(version, /pricing/i, `its pricing page (${version})`);
    assert.ok(String(S.previewBasis).includes(version), `the preview's estimate basis names the same table version (${S.previewBasis})`);
    assert.ok(near(S.preview2?.estimated_usd, 2), '100,000 at claude-opus-5-5 → 2.00');
    assert.ok(near(S.preview30.estimated_usd, 30), '1,500,000 at claude-opus-5-5 → 30.00');
    assert.ok(near(S.ledger.cost.usd, USAGE_USD), `the observed usage at claude-opus-5-5's input 4, cache write 5, cache hit 0.20, output 20 → ${USAGE_USD}`);
  });
});
