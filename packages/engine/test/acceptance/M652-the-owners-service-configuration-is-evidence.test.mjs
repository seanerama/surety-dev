// M652, the owner's service configuration is evidence of what the candidate
// is (the M7 plan §3k, row M652; DECISIONS item 71.5; Sean 2026-12-02: "For
// a candidate whose output kind is unknown, use the current owner-written
// service configuration as evidence for that environment. Check the
// selected runtime and the start entry against the candidate, then apply
// the existing deployment gates. … With manual deployment, saving the
// configuration leaves the app ready for my click. With automatic Alpha
// deployment, establish exactly when the existing policy can start it, show
// that consequence before I save, and prove it queues at most one
// deployment. Preserve any required target approval."). Found on Daily
// Five: both deployments were requested by policy while every read said the
// output kind was unknown and readiness `unknown`.
//
// The fixture (harness/deploy/configured-service.mjs): a rapid prototype on
// the kernel lane whose specification states `python3 src/server.py` and
// whose Builder writes `src/server.py` only, so the candidate's tree has
// neither index.html nor a package.json start script (`output_kind
// unknown`, as Daily Five's). The owner's configuration pins the served
// Python (GET /v1/adapters/local_service, read at test time) with start
// `[python, 'src/server.py']`; the scripted deployment adapter stands in
// for the unit; the adapter is qualified by the labelled fixture.
//   (a) manual: saved → compatibility `hostable` on `output_basis
//       'configured_service'` with its checks and evidence, the project's
//       output kind still `unknown`; readiness `ready`, `primary_action
//       'deploy'`, `automatic.state 'manual'`; no deployment_requests row
//       across ticks; the owner's POST …/deployments 201 through the gates;
//   (b) on_phase_complete: before the save `automatic.state
//       'will_request_on_configuration'` naming the policy and the missing
//       configuration; after it, at the next tick one request `requested_by
//       'policy'`, `automatic.state 'requested'` with it; three ticks add
//       none, nor does a restart once the deployment completed (M407 (f)'s
//       order); readiness through the deployment;
//   (c), (d) the brief bound a configuration (Node, `server.mjs`, a file
//       the candidate lacks): `start_entry_in_candidate false`, readiness
//       `unknown` naming the file, `next` and `primary_action
//       'configure_environment'`, the policy's request refused at
//       preparation and recorded (`automatic.state 'refused'`); the owner's
//       corrected Python configuration (a new key, another identity than
//       the bound one): `deployment_target_approval` first, `automatic.state
//       'held'` naming it, no request until approved, then exactly one;
//   (e) no post_deploy_behavior check in the protected suite: readiness
//       `blocked` `required_check_missing` with the authoring offer;
//       `automatic.state 'held'` naming it; every request refused
//       `authorization_not_issued` ACCEPTANCE_SCOPE_INCOMPLETE until the
//       check is authored and passes;
//   (f) `request-checks` on such an environment is no longer `not_hostable`.
//
// Readings (the report says them): `automatic.reason` "naming" a thing is a
// case-insensitive match of its name in the reason; the request's `at` is
// any timestamp; "readiness during and after reads as the deployment
// proceeds" is read as never `unknown` and the environment `hostable` on
// the configured service from the request to alpha_ready, `means
// 'verified'` at alpha_ready.
//
// SAFETY: kernel lane; the scripted roles and deployment adapter in the
// test's own home; no unit, no systemctl; nothing is run but the test's own
// engine (stopped and started by the harness's verified stop for the
// restart).

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { restart } from './harness/brief57.mjs';
import { configContent, qualifyByFixture, requestDeployment, scriptCall } from './harness/deploy/kernel.mjs';
import { START, WITHOUT_BEHAVIOUR, envCompat, pythonBuilt, pythonConfig, readiness, save } from './harness/deploy/configured-service.mjs';
import { adapterRead } from './harness/deploy/host-runtimes.mjs';
import { sharedFixture } from './harness/gates.mjs';
import { CHECK_KINDS, answer, candidatesOfProject, decisionRead, deploymentRequestsOf, iterationRead, openDecisionsRead, projectRead, protoEngine, pump } from './harness/prototype.mjs';
import { tick } from './harness/runs.mjs';

const policyRows = (home, p) => deploymentRequestsOf(home, p).filter((r) => r.requested_by === 'policy');
const newest = (home, p) => candidatesOfProject(home, p).at(-1);
const show = (v) => JSON.stringify(v)?.slice(0, 3000);
const names = (text, word) => new RegExp(word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i').test(text ?? '');
const requestChecks = (fx, p, env = 'alpha') => fx.engine.post(`/v1/projects/${p}/environments/${env}/request-checks`, {});
const ENGINE = () => ({ config: { lease_ttl: 600 } });

function assertAutomatic(r, policy, state, what) {
  const a = r?.automatic;
  assert.ok(a && typeof a === 'object', `${what}: deploy_readiness.automatic is served (${show(r)})`);
  assert.equal(a.policy, policy, `${what}: automatic.policy (${show(a)})`);
  assert.equal(a.state, state, `${what}: automatic.state (${show(a)})`);
  assert.ok(typeof a.reason === 'string' && a.reason.length > 0, `${what}: with its reason`);
  return a;
}

// The environment judged on the owner's configured service: every check true, the evidence the configuration's.
function assertConfiguredHostable(e, content, py, what) {
  assert.equal(e?.state, 'hostable', `${what}: the environment hostable (${show(e)})`);
  assert.equal(e.output_basis, 'configured_service', `${what}: on the owner's configured service`);
  assert.deepEqual(e.checks, { runtime_served: true, start_language_matches: true, start_entry_in_candidate: true }, `${what}: the three checks`);
  const ev = e.evidence;
  assert.ok(ev && typeof ev === 'object', `${what}: the evidence is served`);
  assert.match(String(ev.config ?? ''), /^envc_/, `${what}: evidence.config names the version's configuration`);
  assert.ok(Number.isInteger(ev.version), `${what}: evidence.version`);
  assert.deepEqual([ev.runtime?.path, ev.runtime?.sha256, ev.runtime?.language, ev.runtime?.version], [py.path, py.sha256, 'python', py.version], `${what}: the runtime as served (${show(ev.runtime)})`);
  assert.deepEqual(ev.start, content.start, `${what}: the start command`);
}

describe('M652 (a), (f) manual: saving the Python configuration leaves the app ready for the owner\'s click', () => {
  const shared = sharedFixture();
  const J = {};
  before(async () => {
    const fx = await protoEngine(shared.context, ENGINE());
    J.fx = fx;
    J.py = (await adapterRead(fx.engine)).runtimes?.find((r) => r.language === 'python');
    const { p } = await pythonBuilt(fx, { name: 'M652 a', policy: { alpha_deploy: 'manual' } });
    J.p = p;
    J.unsaved = await projectRead(fx, p);
    await qualifyByFixture(fx.engine);
    J.content = await pythonConfig(fx);
    J.saved = await save(fx, p, 'alpha', J.content);
    await scriptCall(fx.engine, J.saved.environment.id, 'deploy', [{ result: 'issued', apply: true }]);
    await tick(fx.engine, p, { rounds: 3 });
    J.read = await projectRead(fx, p);
    J.rows = deploymentRequestsOf(fx.home, p);
    J.checks = await requestChecks(fx, p);
    J.request = await requestDeployment(fx.engine, p, newest(fx.home, p).id, 'alpha');
  });
  after(() => shared.cleanup());

  test('(a) before the save: unconfigured, automatic manual', () => {
    const r = J.unsaved.build?.deploy_readiness;
    assert.equal(J.unsaved.build?.complete, true, 'the fixture is live: the build is complete');
    assert.equal(J.unsaved.deployment_compatibility.output_kind, 'unknown', `the tree says unknown (${J.unsaved.deployment_compatibility.reason})`);
    assert.equal(r?.state, 'unconfigured', show(r));
    const a = assertAutomatic(r, 'manual', 'manual', '(a) before the save');
    assert.equal(a.request ?? null, null);
  });

  test('(a) after the save: the environment hostable on the configured service; the project\'s output kind still the tree\'s', () => {
    assert.ok(J.py, 'the host serves a Python 3 (row M648)');
    const c = J.read.deployment_compatibility;
    assert.equal(c.output_kind, 'unknown', 'the project-level output kind stays what the tree says');
    assertConfiguredHostable(c.environments.find((e) => e.name === 'alpha'), J.content, J.py, '(a)');
  });

  test('(a) readiness ready on that basis, primary_action deploy, automatic manual; no request row', () => {
    const r = J.read.build.deploy_readiness;
    assert.equal(r.state, 'ready', show(r));
    assert.equal(r.basis, 'configured_service', show(r));
    assert.deepEqual(r.evidence, J.read.deployment_compatibility.environments.find((e) => e.name === 'alpha').evidence, 'the evidence echoed');
    assert.equal(r.means, 'request_deployment', 'ready to request deployment, not verified (M616 (e))');
    assert.equal(J.read.now.primary_action, 'deploy', show(J.read.now));
    assertAutomatic(r, 'manual', 'manual', '(a) after the save');
    assert.deepEqual(J.rows, [], 'no deployment_requests row across the ticks');
  });

  test('(a) the owner\'s click: POST …/deployments 201 through the existing gates', () => {
    assert.equal(J.request.status, 201, J.request.text);
    assert.equal(J.request.body?.authorization?.status, 'issued');
  });

  test('(f) request-checks on the configured service: no longer not_hostable', () => {
    assert.notEqual(J.checks.body?.code, 'not_hostable', `(→ ${J.checks.status} ${J.checks.text})`);
    assert.ok(J.checks.status === 202 || (J.checks.status === 409 && J.checks.body?.code === 'nothing_missing'), `the check is present: nothing_missing (→ ${J.checks.status} ${J.checks.text})`);
  });
});

describe('M652 (b) on_phase_complete: the consequence before the save, one request after it', () => {
  const shared = sharedFixture();
  const J = {};
  before(async () => {
    const fx = await protoEngine(shared.context, ENGINE());
    J.fx = fx;
    const { p, it } = await pythonBuilt(fx, { name: 'M652 b' });
    Object.assign(J, { p, it });
    await qualifyByFixture(fx.engine);
    await tick(fx.engine, p, { rounds: 2 });
    J.unsaved = await projectRead(fx, p);
    J.rowsBefore = deploymentRequestsOf(fx.home, p);
    J.content = await pythonConfig(fx);
    J.saved = await save(fx, p, 'alpha', J.content);
    await scriptCall(fx.engine, J.saved.environment.id, 'deploy', [{ result: 'issued', apply: true }, { result: 'issued', apply: true }]);
    await tick(fx.engine, p, { rounds: 1 });
    J.afterTick = { rows: policyRows(fx.home, p), read: await projectRead(fx, p) };
    await tick(fx.engine, p, { rounds: 3 });
    J.afterTicks = { rows: policyRows(fx.home, p), all: deploymentRequestsOf(fx.home, p) };
    // Through the deployment to alpha_ready, readiness read at each step.
    J.during = [];
    await pump(
      fx,
      p,
      async () => {
        const read = await projectRead(fx, p);
        J.during.push({ r: read.build.deploy_readiness, e: read.deployment_compatibility.environments.find((x) => x.name === 'alpha') });
        return (await iterationRead(fx, p, it)).iteration.status === 'alpha_ready' ? true : undefined;
      },
      { answer: CHECK_KINDS, max: 60, what: 'alpha_ready' },
    );
    J.end = { read: await projectRead(fx, p), rows: deploymentRequestsOf(fx.home, p) };
    // The restart after the completed request (M407 (f)'s order: a restart
    // during the deployment is the recovery rows' matter, not this one's).
    await restart(fx);
    await tick(fx.engine, p, { rounds: 3 });
    J.afterRestart = { rows: policyRows(fx.home, p), all: deploymentRequestsOf(fx.home, p), read: await projectRead(fx, p) };
  });
  after(() => shared.cleanup());

  test('(b) before the save: will_request_on_configuration, naming the policy and the missing configuration', () => {
    const r = J.unsaved.build?.deploy_readiness;
    assert.equal(r?.state, 'unconfigured', show(r));
    const a = assertAutomatic(r, 'on_phase_complete', 'will_request_on_configuration', '(b) before the save');
    assert.ok(names(a.reason, 'on_phase_complete') || names(a.reason, 'alpha_deploy') || names(a.reason, 'automatic'), `the reason names the policy (${a.reason})`);
    assert.ok(names(a.reason, 'configur'), `the reason names the missing configuration (${a.reason})`);
    assert.equal(a.request ?? null, null);
    assert.deepEqual(J.rowsBefore, [], 'nothing requested before the save');
  });

  test('(b) after the save, at the next tick: exactly one request by policy; automatic requested with it', () => {
    assert.equal(J.afterTick.rows.length, 1, `one policy request (${show(J.afterTick.rows)})`);
    const [row] = J.afterTick.rows;
    const a = assertAutomatic(J.afterTick.read.build.deploy_readiness, 'on_phase_complete', 'requested', '(b) after the save');
    assert.equal(a.request?.id, row.id, `the request named (${show(a.request)})`);
    assert.equal(a.request?.requested_by, 'policy');
    assert.ok(typeof a.request?.at === 'string' && a.request.at.length > 0, 'with its time');
  });

  test('(b) three further ticks and an engine restart add none (M407 (f))', () => {
    assert.deepEqual(J.afterTicks.rows.map((r) => r.id), J.afterTick.rows.map((r) => r.id), 'three ticks: the same one policy request');
    assert.equal(J.afterTicks.all.length, 1, `no other request of any kind (${show(J.afterTicks.all)})`);
    assert.equal(J.end.rows.length, 1, `still one through alpha_ready (${show(J.end.rows)})`);
    assert.deepEqual(J.afterRestart.rows.map((r) => r.id), J.afterTick.rows.map((r) => r.id), 'a restart and three ticks: the same one');
    assert.equal(J.afterRestart.all.length, 1, `no other request of any kind (${show(J.afterRestart.all)})`);
    assert.equal(J.afterRestart.read.build.deploy_readiness?.automatic?.state, 'requested', 'after the restart the read still says requested');
  });

  test('(b) readiness during and after the deployment', () => {
    assert.ok(J.during.length >= 1);
    for (const [i, d] of J.during.entries()) {
      assert.notEqual(d.r?.state, 'unknown', `read ${i}: readiness never unknown (${show(d.r)})`);
      assert.deepEqual([d.e?.state, d.e?.output_basis], ['hostable', 'configured_service'], `read ${i}: the environment on the configured service (${show(d.e)})`);
      assert.equal(d.r?.automatic?.state, 'requested', `read ${i}: automatic requested (${show(d.r?.automatic)})`);
    }
    const r = J.end.read.build.deploy_readiness;
    assert.deepEqual([r.state, r.means], ['ready', 'verified'], `at alpha_ready the candidate's deployment is verified (${show(r)})`);
  });
});

describe('M652 (c), (d) a bound configuration whose start entry the candidate lacks; the corrected one needs the target approval, then one request', () => {
  const shared = sharedFixture();
  const J = {};
  before(async () => {
    const fx = await protoEngine(shared.context, ENGINE());
    J.fx = fx;
    const node = (await adapterRead(fx.engine)).runtime;
    J.bound = configContent({ runtime: { path: node.path, sha256: node.sha256 }, start: [node.path, 'server.mjs'], port: 18653 });
    const { p } = await pythonBuilt(fx, {
      name: 'M652 cd',
      before: async (id) => {
        const saved = await save(fx, id, 'alpha', J.bound, 'the configuration the brief binds');
        J.envId = saved.environment.id;
        J.boundIdentity = saved.config.config_identity;
        await scriptCall(fx.engine, saved.environment.id, 'deploy', [{ result: 'issued', apply: true }, { result: 'issued', apply: true }]);
        await qualifyByFixture(fx.engine);
      },
      // Until the policy acted on the bound configuration.
      done: async (id) => (policyRows(fx.home, id).length > 0 ? true : undefined),
    });
    J.p = p;
    await tick(fx.engine, p, { rounds: 2 });
    J.refused = { read: await projectRead(fx, p), rows: policyRows(fx.home, p), checks: await requestChecks(fx, p) };
    // The owner corrects it: the Python configuration (another identity than the bound one).
    J.content = await pythonConfig(fx);
    J.py = (await adapterRead(fx.engine)).runtimes?.find((r) => r.language === 'python');
    J.corrected = await save(fx, p, 'alpha', J.content, 'the corrected configuration');
    await tick(fx.engine, p, { rounds: 3 });
    J.held = { read: await projectRead(fx, p), rows: policyRows(fx.home, p), open: (await openDecisionsRead(fx, p)).filter((d) => d.kind === 'deployment_target_approval') };
    if (J.held.open.length === 1) {
      const d = await decisionRead(fx, p, J.held.open[0].id);
      J.answered = await answer(fx, p, d, 'approve');
    }
    await tick(fx.engine, p, { rounds: 2 });
    J.approved = { read: await projectRead(fx, p), rows: policyRows(fx.home, p) };
    await tick(fx.engine, p, { rounds: 3 });
    await restart(fx);
    await tick(fx.engine, p, { rounds: 2 });
    J.final = { rows: policyRows(fx.home, p) };
  });
  after(() => shared.cleanup());

  test('(d) the start entry absent from the candidate\'s tree: the check false, readiness unknown naming the file, next and primary_action configure_environment', () => {
    const e = J.refused.read.deployment_compatibility.environments.find((x) => x.name === 'alpha');
    assert.equal(e?.state, 'unknown', show(e));
    assert.equal(e.checks?.start_entry_in_candidate, false, `the start entry check (${show(e.checks)})`);
    assert.equal(e.checks?.runtime_served, true, 'the Node runtime is served');
    assert.equal(e.checks?.start_language_matches, true, 'server.mjs is Node\'s');
    assert.ok(names(e.reason, 'server.mjs'), `the reason names the file (${e.reason})`);
    assert.equal(e.next, 'configure_environment', show(e));
    const r = J.refused.read.build.deploy_readiness;
    assert.equal(r.state, 'unknown', show(r));
    assert.ok(names(r.reason, 'server.mjs'), `readiness names the file (${r.reason})`);
    assert.equal(J.refused.read.now.primary_action, 'configure_environment', show(J.refused.read.now));
  });

  test('(d) under on_phase_complete the policy\'s request is refused at preparation and recorded; automatic refused with the reason', () => {
    assert.equal(J.refused.rows.length, 1, show(J.refused.rows));
    assert.equal(J.refused.rows[0].outcome, 'not_issued', show(J.refused.rows[0]));
    assert.equal(J.refused.rows[0].authorization, null, 'refused before any authorization');
    const a = assertAutomatic(J.refused.read.build.deploy_readiness, 'on_phase_complete', 'refused', '(d)');
    assert.equal(a.request?.id, J.refused.rows[0].id, show(a));
    assert.ok(names(a.reason, 'server.mjs') || names(a.reason, J.refused.rows[0].reason ?? 'config_invalid'), `the reason says why (${a.reason})`);
  });

  test('(c) the corrected configuration differs from the brief\'s bound identity: deployment_target_approval first, automatic held naming it, no request', () => {
    assert.notEqual(J.corrected.config.config_identity, J.boundIdentity, 'the fixture is live: another identity');
    assert.equal(J.held.open.length, 1, `one deployment_target_approval open (${show(J.held.open)})`);
    assert.deepEqual(J.held.rows.map((r) => r.id), J.refused.rows.map((r) => r.id), 'no request for the corrected configuration before the answer');
    const a = assertAutomatic(J.held.read.build.deploy_readiness, 'on_phase_complete', 'held', '(c)');
    assert.ok(names(a.reason, 'deployment_target_approval') || names(a.reason, J.held.open[0].id), `the reason names the decision (${a.reason})`);
    assertConfiguredHostable(J.held.read.deployment_compatibility.environments.find((x) => x.name === 'alpha'), J.content, J.py, '(c) the corrected configuration');
  });

  test('(c), (d) approved: the corrected configuration (a new key) requested exactly once, across ticks and a restart', () => {
    assert.equal(J.answered?.status, 200, `the owner approves (→ ${J.answered?.status} ${J.answered?.text})`);
    const fresh = J.approved.rows.filter((r) => r.id !== J.refused.rows[0].id);
    assert.equal(fresh.length, 1, `one request for the corrected configuration (${show(J.approved.rows)})`);
    assert.notEqual(fresh[0].request_key, J.refused.rows[0].request_key, 'a new key');
    const a = assertAutomatic(J.approved.read.build.deploy_readiness, 'on_phase_complete', 'requested', '(c) after the approval');
    assert.equal(a.request?.id, fresh[0].id);
    assert.deepEqual(J.final.rows.map((r) => r.id), J.approved.rows.map((r) => r.id), 'none added by three ticks and a restart');
  });

  test('(f) request-checks is not_hostable only when the environment is not hostable', () => {
    // While the bound configuration's start entry is missing the environment is unknown: not_hostable stands there.
    assert.equal(J.refused.checks.body?.code, 'not_hostable', `(→ ${J.refused.checks.status} ${J.refused.checks.text})`);
  });
});

describe('M652 (e), (f) the behaviour check outstanding: blocked, held, refused until it is authored and passes', () => {
  const shared = sharedFixture();
  const J = {};
  before(async () => {
    const fx = await protoEngine(shared.context, ENGINE());
    J.fx = fx;
    const { p } = await pythonBuilt(fx, { name: 'M652 e', checks: WITHOUT_BEHAVIOUR });
    J.p = p;
    await qualifyByFixture(fx.engine);
    J.saved = await save(fx, p, 'alpha', await pythonConfig(fx));
    await scriptCall(fx.engine, J.saved.environment.id, 'deploy', [{ result: 'issued', apply: true }, { result: 'issued', apply: true }]);
    await tick(fx.engine, p, { rounds: 2 });
    J.blocked = { read: await projectRead(fx, p), rows: policyRows(fx.home, p) };
    J.owner = await requestDeployment(fx.engine, p, newest(fx.home, p).id, 'alpha');
    J.checks = await requestChecks(fx, p);
    // The check authored (the engine's queued authoring; the owner answers its question), applied and passing: then issued.
    J.trace = [];
    J.issued = await pump(
      fx,
      p,
      async () => {
        const rows = deploymentRequestsOf(fx.home, p);
        J.trace.push(rows.map((r) => [r.requested_by, r.outcome, r.reason]));
        return rows.find((r) => r.authorization !== null) ?? undefined;
      },
      { answer: [...CHECK_KINDS, 'protected_change', 'check_authoring_review'], max: 80, what: 'a request issued once the check is authored and passes' },
    ).catch((err) => ({ error: err.message.slice(0, 1500) }));
  });
  after(() => shared.cleanup());

  test('(e) readiness blocked required_check_missing with the authoring offer, on the configured service', () => {
    const r = J.blocked.read.build.deploy_readiness;
    assert.equal(r.state, 'blocked', show(r));
    assert.equal(r.blocker?.what, 'required_check_missing', show(r.blocker));
    assert.equal(r.basis, 'configured_service', show(r));
    assert.ok(r.authoring && (r.authoring.offer || r.authoring.state !== 'none'), `the authoring offer, or the authoring under way (${show(r.authoring)})`);
  });

  test('(e) automatic held naming the missing check', () => {
    const a = assertAutomatic(J.blocked.read.build.deploy_readiness, 'on_phase_complete', 'held', '(e)');
    assert.ok(names(a.reason, 'post_deploy_behavior') || names(a.reason, 'required_check_missing') || names(a.reason, 'behaviour check') || names(a.reason, 'behavior check'), `the reason names the missing check (${a.reason})`);
  });

  test('(e) the requests refused authorization_not_issued with ACCEPTANCE_SCOPE_INCOMPLETE', () => {
    assert.equal(J.owner.status, 409, J.owner.text);
    assert.equal(J.owner.body?.code, 'authorization_not_issued', J.owner.text);
    assert.match(J.owner.text, /ACCEPTANCE_SCOPE_INCOMPLETE/, 'the gate\'s reason');
    for (const r of J.blocked.rows) assert.notEqual(r.outcome, 'pending', `the policy's request issued nothing (${show(r)})`);
    assert.ok(J.blocked.rows.every((r) => r.authorization === null), 'no authorization');
  });

  test('(e) authored and passing: a request is then issued', () => {
    assert.ok(!J.issued?.error, `a request issued once the check is authored and passes (${J.issued?.error}; trace ${show(J.trace.slice(-5))})`);
    assert.ok(J.issued?.authorization, show(J.issued));
  });

  test('(f) request-checks on such an environment is no longer not_hostable', () => {
    assert.notEqual(J.checks.body?.code, 'not_hostable', `(→ ${J.checks.status} ${J.checks.text})`);
    assert.equal(J.checks.status, 202, `the authoring asked or reused (→ ${J.checks.status} ${J.checks.text})`);
  });
});
