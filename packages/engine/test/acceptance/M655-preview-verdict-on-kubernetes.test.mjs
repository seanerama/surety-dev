// M655, the Kubernetes preview verdict is M654's verdict (the M7 plan §3n,
// row M655; slice 51, kernel lane; the director brief of 2026-12-04:
// "Preserve its single preview-availability verdict wherever the new
// adapter reports state"). SEAM.md §593.
//
// The fixture is a rapid prototype (harness/prototype.mjs, as M654's) whose
// brief's environment `alpha` is a Kubernetes location in static mode on the
// Verifier's fake kubectl (harness/deploy/kubernetes.mjs, as M620 to M623):
// the scripted roles build a static page (index.html beside server.mjs), the
// policy deploys it on the phase's completion, the round's post-deploy
// checks are recorded through the scripted check boundary. The relay is the
// fake's port-forward, bound on 127.0.0.1.
//
// At each step the environment read, GET …/environments' row, the project
// read's `environments[]` row, the iteration read's `alpha.preview` and the
// iteration list read's `alpha.preview` are read; then POST …/relay where
// the step allows it:
//   (a) every form serves the same `preview {state, reason, reason_text,
//       url}`: `open` while the relay is open (its url); `openable` when the
//       current generation's rollout is complete as last reconciled, the
//       location bound, its kubectl present and no teardown asked for or
//       under way; otherwise `not_openable` with M654's reasons and no new
//       value — `no_running_service` (nothing deployed, or the teardown
//       finalized), `environment_busy` (teardown asked for), and
//       `relay_unavailable` (a stored connection failure: the deploy
//       credential's token rejected; the cluster unreachable), each
//       `reason_text` the engine's own sentence;
//   (b) POST …/relay's outcome is the verdict a read served just before:
//       201 when `openable`, 409 with the same code otherwise; after an open
//       the reads serve `open`, after DELETE …/relay `openable`;
//   (c) an engine restart with the Deployment still rolled out (the fake
//       answering the reconcile): the first read after the restart and the
//       read after the first reconcile serve `openable`, and
//       `alpha.current_state` is as M654 (c) says, from the environment
//       read's own observation; no observation is invented; and a read
//       interrupted by the engine's own stop (the fake holding the
//       observer's read open across the stop, hold_get_ms) stores no cluster
//       failure, the first read after that restart `openable` (the plan as
//       amended on the companion 14841014);
//   (d) every served state and reason is one of the contract's
//       `PreviewState`/`PreviewReason`, and none outside them appears.
// The console's Open (row (d) of the plan, U80) is the console's row.
//
// SAFETY: kernel lane; no cluster, no kubectl of the host (the fake is the
// only kubectl a location names; the engine's HOME is the fixture's); the
// relay listens on 127.0.0.1 only. The engine is stopped through its own
// harness handle; nothing else is signalled.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { CLI, REPO_ROOT, engineEnv, makeTempDir, removeDir } from './harness/engine.mjs';
import { configure, environmentRead, qualifyByFixture, teardown } from './harness/deploy/kernel.mjs';
import { foreignConfigMap, freePort, kubeContent, kubeFixture, kubeconfigYaml, registerKubeconfig, verbOf, writeKubeconfig } from './harness/deploy/kubernetes.mjs';
import { sharedFixture } from './harness/gates.mjs';
import { eventsOfType } from './harness/journal.mjs';
import { advanceClock, requestTick, tick } from './harness/runs.mjs';
import { withStore } from './harness/store.mjs';
import { CHECK_KINDS, SERVER as APP_SERVER, answerOpen, ownerPolicy, builderScript, defaultScripts, iterationRead, iterationsRead, projectRead, pump, result, statusIs, toBrief, usage, write } from './harness/prototype.mjs';

const show = (v) => JSON.stringify(v)?.slice(0, 3000);
const PAGE = '<!doctype html>\n<html><head><title>tasks</title></head><body><h1>Tasks</h1></body></html>\n';
const REF = 'deploy/kube_alpha';

// The verdicts every form served, for (d).
const served = [];

// A prototype at alpha_ready on a Kubernetes static location. Returns {fx, kube, p, it, env, port, file}.
async function k8sPrototype(context, name) {
  const { fx, kube } = await kubeFixture(context, { secretFile: false, objects: [foreignConfigMap()] });
  defaultScripts(fx);
  // Stage 1 builds a static page (index.html at the root, no package.json:
  // output static_site) beside the task server; stage 2 as the default.
  fx.scripted.kindScript('stage_build', [{ steps: [usage(1500, 500, 700), write('index.html', PAGE), write('server.mjs', APP_SERVER), result()] }, builderScript(2), ...Array(100).fill(builderScript(2))]);
  const file = writeKubeconfig(join(fx.root, 'secrets', 'alpha.kubeconfig'), kubeconfigYaml());
  await registerKubeconfig(fx, REF, file);
  const { id: p, it } = await toBrief(fx, { name });
  await answerOpen(fx, p, 'spec_approval');
  const port = await freePort();
  const done = await configure(fx.engine, p, 'alpha', kubeContent(kube, { local_port: port }));
  const env = { ...done.environment, name: 'alpha' };
  await qualifyByFixture(fx.engine, { adapter: 'kubernetes' });
  return { fx, kube, p, it: it.id, env, port, file };
}

// Every form at one moment (no POST).
async function moment(fx, p, it, { iteration = true } = {}) {
  const env = await environmentRead(fx.engine, p, 'alpha');
  const list = await fx.engine.get(`/v1/projects/${p}/environments`);
  assert.equal(list.status, 200, `GET …/environments (→ ${list.status} ${list.text})`);
  const project = await projectRead(fx, p);
  const m = { env, row: list.body.environments.find((e) => e.name === 'alpha'), proj: (project.environments ?? []).find((e) => e.name === 'alpha') };
  if (iteration) {
    m.it = await iterationRead(fx, p, it);
    m.item = (await iterationsRead(fx, p)).iterations.find((i) => i.id === it);
  }
  for (const [form, v] of forms(m)) if (v && typeof v === 'object') served.push({ form, state: v.state, reason: v.reason ?? null });
  return m;
}

function forms(m) {
  const out = [
    ['the environment read', m.env?.preview],
    ["GET …/environments' row", m.row?.preview],
    ["the project read's row", m.proj?.preview],
  ];
  if (m.it) out.push(["the iteration read's alpha", m.it.alpha?.preview], ["the iteration list read's alpha", m.item?.alpha?.preview]);
  return out;
}

// (a): every form serves the environment read's object, of the expected state and reason.
function assertVerdict(m, state, reason, what) {
  const [, first] = forms(m)[0];
  for (const [form, v] of forms(m)) {
    assert.ok(v && typeof v === 'object', `${what}: ${form} serves preview (${show(v)})`);
    assert.deepEqual([v.state, v.reason ?? null], [state, reason], `${what}: ${form}: ${state} ${reason ?? ''} (${show(v)})`);
    if (state === 'not_openable') {
      assert.ok(typeof v.reason_text === 'string' && v.reason_text.length > 0, `${what}: ${form}: reason_text, the engine's sentence (${show(v)})`);
      assert.equal(v.url ?? null, null, `${what}: ${form}: no url`);
    } else {
      assert.equal(v.reason_text ?? null, null, `${what}: ${form}: no reason_text when ${state}`);
    }
    if (state === 'openable') assert.equal(v.url ?? null, null, `${what}: ${form}: no url before an open`);
    assert.deepEqual(v, first, `${what}: ${form} serves the environment read's preview, the same object`);
  }
}

// An observation's text never decides the verdict: the sentence is not the observation's detail.
function assertNotFromObservation(m, what) {
  const v = m.env.preview;
  if (v.reason_text && m.env.observed?.detail) assert.notEqual(v.reason_text, m.env.observed.detail, `${what}: reason_text is the engine's sentence, not the observation's detail`);
}

// The environment's stored cluster read (environments.cluster_read), as the store holds it.
const clusterRead = (home, env) => withStore(home, (db) => JSON.parse(db.prepare('SELECT "cluster_read" FROM "environments" WHERE "id" = ?').get(env)?.cluster_read ?? 'null'));

const relayPost = (fx, p) => fx.engine.post(`/v1/projects/${p}/environments/alpha/relay`, {});
const relayDelete = (fx, p) => fx.engine.request('DELETE', `/v1/projects/${p}/environments/alpha/relay`);

// (b): POST …/relay refuses 409 with exactly the code the reads served.
function assertRelayRefused(res, reason, what) {
  assert.deepEqual([res.status, res.body?.code], [409, reason], `${what} (b): POST …/relay refuses with the code the reads served (${res.text})`);
}

// M654 (c) under a verdict that does not negate what is known of the service
// (openable, open, relay_unavailable, environment_busy): current_state follows
// the environment read's own observation as M653 (c) says.
function expectedCurrent(env) {
  const o = env.observed;
  if (!o || !o.observed_at || o.freshness === 'expired' || o.freshness === 'none') return 'not_observed';
  if (o.condition === 'healthy' && (o.freshness === 'fresh' || o.freshness === 'stale')) return 'available';
  return o.condition;
}

const diag = (t, m, label) =>
  t.diagnostic(`${label}: ${show({ preview: m.env?.preview, current_state: m.it?.alpha?.current_state, current_reason: m.it?.alpha?.current_reason, observed: m.env?.observed && { condition: m.env.observed.condition, freshness: m.env.observed.freshness, observed_at: m.env.observed.observed_at }, relay: m.env?.relay, status: m.env?.status, running: m.env?.running ?? null })}`);

describe('M655 (a), (b) the Kubernetes preview verdict at each step: every form alike, the relay route agreeing', () => {
  const shared = sharedFixture();
  const J = {};
  before(async () => {
    const k = await k8sPrototype(shared.context, 'M655 verdict');
    Object.assign(J, k);
    const { fx, kube, p, it } = k;
    // The observer on a short cadence (as M620, M622): the engine's own cluster reads.
    J.policy = await ownerPolicy(fx, p, { observation_cadence: 10, identity_observation_every: 1 }, 'the observation cadence');
    // (0) configured, no generation deployed.
    J.m0 = await moment(fx, p, it, { iteration: false });
    J.r0 = await relayPost(fx, p);
    // To the Alpha: built, deployed on the phase's completion, the round's checks recorded.
    await pump(fx, p, statusIs(fx, p, it, 'alpha_ready'), { answer: CHECK_KINDS, max: 120, what: 'alpha_ready on the Kubernetes location' });
    // (1) deployed, the relay closed.
    J.m1 = await moment(fx, p, it);
    J.r1 = await relayPost(fx, p);
    // (2) the relay open.
    J.m2 = await moment(fx, p, it);
    J.relayCalls = kube.calls().filter((c) => verbOf(c) === 'port-forward');
    J.d2 = await relayDelete(fx, p);
    // (3) the relay closed again.
    J.m3 = await moment(fx, p, it);
    J.r3 = await relayPost(fx, p);
    J.d3 = await relayDelete(fx, p);
    // (4) a stored connection failure: the deploy credential's token rejected (M619 (c)'s path, 401 on every call).
    kube.setCluster({ unauthorized: true });
    J.check4 = await fx.engine.post(`/v1/projects/${p}/environments/alpha/connection-check`, {});
    J.m4 = await moment(fx, p, it);
    J.r4 = await relayPost(fx, p);
    // Recovered as the credential's action says: the file registered again (the cluster accepting it again).
    kube.setCluster({ unauthorized: false });
    J.m4still = await moment(fx, p, it);
    J.reRegistered = await registerKubeconfig(fx, REF, J.file);
    J.check4ok = await fx.engine.post(`/v1/projects/${p}/environments/alpha/connection-check`, {});
    J.m4ok = await moment(fx, p, it);
    // (5) a stored connection failure: the cluster unreachable. The owner's
    // connection check says so at once (what the verdict then says is
    // recorded, not asserted: the row names a stored failure); the engine's
    // own cluster read (the observer, cadence 10 s) stores it.
    kube.setCluster({ reachable: false });
    J.check5 = await fx.engine.post(`/v1/projects/${p}/environments/alpha/connection-check`, {});
    J.m5check = await moment(fx, p, it);
    for (let i = 0; i < 40 && J.m5?.env.preview?.state !== 'not_openable'; i++) {
      await sleep(700);
      await tick(fx.engine, p);
      J.m5 = await moment(fx, p, it);
    }
    J.r5 = await relayPost(fx, p);
    kube.setCluster({ reachable: true });
    J.check5ok = await fx.engine.post(`/v1/projects/${p}/environments/alpha/connection-check`, {});
    for (let i = 0; i < 40 && J.m5ok?.env.preview?.state !== 'openable'; i++) {
      await sleep(700);
      await tick(fx.engine, p);
      J.m5ok = await moment(fx, p, it);
    }
    // (6) a teardown asked for, no tick asked for since.
    J.asked = await teardown(fx.engine, p, 'alpha');
    J.m6 = await moment(fx, p, it);
    J.r6 = await relayPost(fx, p);
    // (7) the teardown finalized.
    await pump(fx, p, async () => {
      const e = await environmentRead(fx.engine, p, 'alpha');
      return e.operation_in_flight === null && (e.running ?? null) === null ? true : undefined;
    }, { max: 40, what: 'the teardown to finalize' });
    J.m7 = await moment(fx, p, it);
    J.r7 = await relayPost(fx, p);
  });
  after(() => shared.cleanup());

  test('(0) configured, no generation deployed: not_openable no_running_service on the environment read and both rows; POST 409 no_running_service', (t) => {
    diag(t, J.m0, '(0)');
    assert.equal(J.m0.env.running ?? null, null, `the fixture is live: nothing runs (${show(J.m0.env.running)})`);
    assertVerdict(J.m0, 'not_openable', 'no_running_service', '(0)');
    assertRelayRefused(J.r0, 'no_running_service', '(0)');
  });

  test('(1) deployed, the rollout complete as last reconciled, the relay closed: openable on every form; POST 201', (t) => {
    diag(t, J.m1, '(1)');
    assert.equal(J.m1.it.iteration.status, 'alpha_ready', 'the fixture is live: the iteration is at its Alpha');
    assert.equal(J.m1.env.relay ?? null, null, 'the relay is closed');
    assertVerdict(J.m1, 'openable', null, '(1)');
    assert.equal(J.r1.status, 201, `(b) POST …/relay opens when the read said openable (${J.r1.text})`);
  });

  test('(2) the relay open: open with the relay\'s url on every form; the port-forward bound on 127.0.0.1', (t) => {
    diag(t, J.m2, '(2)');
    const url = J.r1.body?.relay?.url;
    assert.match(url ?? '', /^http:\/\/127\.0\.0\.1:\d+\//, `the relay's url (${show(J.r1.body)})`);
    assertVerdict(J.m2, 'open', null, '(2)');
    for (const [form, v] of forms(J.m2)) assert.equal(v.url, url, `(2): ${form}: the open relay's url`);
    assert.equal(J.m2.env.relay?.url, url, "the environment read's relay is the one opened");
    assert.ok(J.relayCalls.length >= 1 && J.relayCalls.every((c) => c.argv.includes('--address=127.0.0.1')), `port-forward bound on 127.0.0.1 only (${show(J.relayCalls.map((c) => c.argv))})`);
    assert.ok([200, 204].includes(J.d2.status), `DELETE …/relay closes it (${J.d2.status} ${J.d2.text})`);
  });

  test('(3) after DELETE …/relay: openable on every form again; POST 201', (t) => {
    diag(t, J.m3, '(3)');
    assertVerdict(J.m3, 'openable', null, '(3)');
    assert.equal(J.r3.status, 201, `(b) POST …/relay opens when the read said openable (${J.r3.text})`);
  });

  test('(4) the deploy credential rejected (a stored connection failure): not_openable relay_unavailable on every form, the engine\'s sentence; POST 409 relay_unavailable; re-registered as its action says, openable again', (t) => {
    diag(t, J.m4, '(4)');
    assert.equal(J.check4.body?.credential?.state, 'rejected', `the fixture is live: the connection check records the credential rejected (${show(J.check4.body)})`);
    assert.equal(J.m4.env.credential?.state, 'rejected', `the environment read's credential (${show(J.m4.env.credential)})`);
    assertVerdict(J.m4, 'not_openable', 'relay_unavailable', '(4)');
    assertNotFromObservation(J.m4, '(4)');
    assertRelayRefused(J.r4, 'relay_unavailable', '(4)');
    diag(t, J.m4still, '(4) the cluster accepting again, before the re-registration');
    assertVerdict(J.m4still, 'not_openable', 'relay_unavailable', '(4) the stored rejection, before the re-registration');
    diag(t, J.m4ok, '(4) restored');
    assert.deepEqual([J.check4ok.status, J.check4ok.body?.failure], [200, null], `the fixture is live: after the re-registration the check passes (${J.check4ok.status} ${show(J.check4ok.body?.failure ?? J.check4ok.body)})`);
    assertVerdict(J.m4ok, 'openable', null, '(4) restored');
  });

  test('(5) the cluster unreachable (a stored connection failure, the engine\'s own read): not_openable relay_unavailable on every form; POST 409 relay_unavailable; reachable again, openable', (t) => {
    diag(t, J.m5check, '(5) right after the connection check, before any tick (recorded, not asserted)');
    diag(t, J.m5, '(5)');
    assert.deepEqual([J.check5.status, J.check5.body?.failure?.code], [200, 'cluster_unreachable'], `the fixture is live (${J.check5.status} ${show(J.check5.body)})`);
    assertVerdict(J.m5, 'not_openable', 'relay_unavailable', '(5)');
    assertNotFromObservation(J.m5, '(5)');
    assertRelayRefused(J.r5, 'relay_unavailable', '(5)');
    diag(t, J.m5ok, '(5) restored');
    assert.deepEqual([J.check5ok.status, J.check5ok.body?.failure], [200, null], `the fixture is live: reachable again, the check passes (${J.check5ok.status} ${show(J.check5ok.body?.failure ?? J.check5ok.body)})`);
    assert.ok(/unreachable|deadline/.test(J.m5.env.preview.reason_text ?? ''), `(5): the engine's sentence names the stored failure (${J.m5.env.preview.reason_text})`);
    assertVerdict(J.m5ok, 'openable', null, '(5) restored');
  });

  test('(6) a teardown asked for: not_openable environment_busy on every form; POST 409 environment_busy', (t) => {
    diag(t, J.m6, '(6)');
    assert.ok(J.asked.status >= 200 && J.asked.status < 300, `the owner's teardown is asked for (→ ${J.asked.status} ${J.asked.text})`);
    assert.ok(J.m6.env.teardown_requested_at != null || J.m6.env.operation_in_flight?.kind === 'teardown', `the fixture is live: the teardown asked for or under way (${show({ teardown_requested_at: J.m6.env.teardown_requested_at, op: J.m6.env.operation_in_flight })})`);
    assertVerdict(J.m6, 'not_openable', 'environment_busy', '(6)');
    assertRelayRefused(J.r6, 'environment_busy', '(6)');
  });

  test('(7) the teardown finalized: not_openable no_running_service on every form; POST 409 no_running_service', (t) => {
    diag(t, J.m7, '(7)');
    assert.equal(J.m7.env.running ?? null, null, `the fixture is live: nothing runs (${show(J.m7.env.running)})`);
    assertVerdict(J.m7, 'not_openable', 'no_running_service', '(7)');
    assertRelayRefused(J.r7, 'no_running_service', '(7)');
  });
});

describe('M655 (c) an engine restart with the Deployment still rolled out', () => {
  const shared = sharedFixture();
  const J = {};
  before(async () => {
    const k = await k8sPrototype(shared.context, 'M655 restart');
    Object.assign(J, k);
    const { fx, kube, p, it } = k;
    await pump(fx, p, statusIs(fx, p, it, 'alpha_ready'), { answer: CHECK_KINDS, max: 120, what: 'alpha_ready on the Kubernetes location' });
    // The observer on a short cadence (as M620, M622), so the cluster is read
    // at the Alpha and, after the restart, at the first reconcile.
    await ownerPolicy(fx, p, { observation_cadence: 10, identity_observation_every: 1 }, 'the observation cadence');
    J.observedBefore = null;
    for (let i = 0; i < 60 && J.observedBefore?.condition !== 'healthy'; i++) {
      await sleep(700);
      await tick(fx.engine, p);
      J.observedBefore = (await environmentRead(fx.engine, p, 'alpha')).observed;
    }
    J.before = await moment(fx, p, it);
    J.objectsBefore = kube.objects();
    J.callsBeforeStop = kube.calls().length;
    J.stopAt = new Date().toISOString();
    await fx.engine.stop();
    J.stoppedAt = new Date().toISOString();
    J.callsAtStop = kube.calls().length;
    J.callsDuringStop = kube.calls().slice(J.callsBeforeStop);
    await fx.start({ env: { HOME: fx.userHome } });
    J.started = eventsOfType(fx.home, 'engine.started').at(-1);
    // The first read after the restart, no tick asked for.
    J.first = await moment(fx, p, it);
    J.observedAtFirst = eventsOfType(fx.home, 'environment.observed', J.started?.seq ?? 0).filter((e) => e.subject?.environment === J.env.id);
    // The first reconcile: ticks until the engine has read the cluster since
    // the restart (the fake answering) and recorded what it read.
    for (let i = 0; i < 40; i++) {
      await sleep(700);
      await tick(fx.engine, p);
      const read = kube.calls().slice(J.callsAtStop).some((c) => verbOf(c) === 'get');
      if (read && eventsOfType(fx.home, 'environment.observed', J.started?.seq ?? 0).some((e) => e.subject?.environment === J.env.id)) break;
    }
    J.reconcileCalls = kube.calls().slice(J.callsAtStop);
    J.reconciled = await moment(fx, p, it);
    J.observedSince = eventsOfType(fx.home, 'environment.observed', J.started?.seq ?? 0).filter((e) => e.subject?.environment === J.env.id);
    J.objectsAfter = kube.objects();
    J.writes = J.reconcileCalls.filter((c) => ['apply', 'create', 'patch', 'delete', 'replace'].includes(verbOf(c)));
    J.r = await relayPost(fx, p);
    J.after = await moment(fx, p, it);
    J.d = await relayDelete(fx, p);
    // A read interrupted by the engine's own stop (the plan's M655 (c) as
    // amended on the companion 14841014): the fake holds the observer's read
    // open (hold_get_ms) and the engine is stopped while it is held.
    const heldFile = join(kube.dir, 'held.jsonl');
    const held = () => (existsSync(heldFile) ? readFileSync(heldFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
    J.clusterReadBeforeHold = clusterRead(fx.home, J.env.id);
    kube.setScenario({ hold_get_ms: 20_000 });
    for (let i = 0; i < 60 && held().length === 0; i++) {
      await requestTick(fx.engine, p);
      await sleep(700);
    }
    J.held = held();
    J.holdStopAt = new Date().toISOString();
    const t0 = Date.now();
    await fx.engine.stop();
    J.holdStopMs = Date.now() - t0;
    J.heldAliveAfterStop = J.held.filter((h) => existsSync(`/proc/${h.pid}`)).length;
    kube.setScenario({ hold_get_ms: 0 });
    J.clusterReadAtStop = clusterRead(fx.home, J.env.id);
    await fx.start({ env: { HOME: fx.userHome } });
    J.clusterReadAfterHold = clusterRead(fx.home, J.env.id);
    J.interrupted = await moment(fx, p, it);
  });
  after(() => shared.cleanup());

  test('(c) before the restart: openable at the Alpha, observed healthy (the fixture)', (t) => {
    diag(t, J.before, 'before');
    assert.equal(J.observedBefore?.condition, 'healthy', `the fixture is live: the cluster observed healthy before the restart (${show(J.observedBefore)})`);
    assertVerdict(J.before, 'openable', null, 'before the restart');
  });

  test('(c) the first read after the restart: openable on every form; no observation invented; current_state as M654 (c)', (t) => {
    diag(t, J.first, 'first read');
    t.diagnostic(`stop: ${J.stopAt} to ${J.stoppedAt}; calls during the stop: ${show(J.callsDuringStop.map((c) => c.argv.filter((a) => !a.startsWith('--')).slice(0, 3).join(' ')))}`);
    assert.ok(J.started, 'engine.started of the new incarnation');
    assert.deepEqual(J.observedAtFirst, [], `no environment.observed between engine.started and the first read (${show(J.observedAtFirst)})`);
    assertVerdict(J.first, 'openable', null, 'the first read after the restart');
    assert.equal(J.first.it.alpha.current_state, expectedCurrent(J.first.env), `(c) current_state follows the environment read's observation under openable (${show({ current_state: J.first.it.alpha.current_state, current_reason: J.first.it.alpha.current_reason, observed: J.first.env.observed })})`);
  });

  test('(c) after the first reconcile (the fake answering the cluster read): openable; nothing deployed or written; current_state as M654 (c); every observation since the restart is one the engine made', (t) => {
    diag(t, J.reconciled, 'reconciled');
    t.diagnostic(`calls since the restart: ${show(J.reconcileCalls.map((c) => c.argv.filter((a) => !a.startsWith('--')).slice(0, 3).join(' ')))}`);
    assert.ok(J.reconcileCalls.some((c) => verbOf(c) === 'get'), 'the fixture is live: the engine read the cluster after the restart');
    assert.ok(J.observedSince.length >= 1, `the fixture is live: the first reconcile recorded what it read (${show(J.observedSince)})`);
    assert.deepEqual(J.writes.map((c) => c.argv.join(' ')), [], 'the reconcile wrote nothing to the cluster');
    assert.deepEqual(J.objectsAfter, J.objectsBefore, 'the cluster holds the same objects');
    assertVerdict(J.reconciled, 'openable', null, 'after the first reconcile');
    assert.equal(J.reconciled.it.alpha.current_state, expectedCurrent(J.reconciled.env), `(c) current_state as M654 (c) (${show({ current_state: J.reconciled.it.alpha.current_state, current_reason: J.reconciled.it.alpha.current_reason, observed: J.reconciled.env.observed })})`);
    for (const e of J.observedSince) assert.ok(J.reconcileCalls.length > 0, `an observation after the restart (${show(e)}) follows a read of the cluster`);
    assert.equal(J.r.status, 201, `(b) POST …/relay after the restart opens when the read said openable (${J.r.text})`);
    assertVerdict(J.after, 'open', null, 'after the open');
  });

  test('(c) a read interrupted by the engine\'s own stop is never recorded as a cluster failure: the stored cluster read holds no failure, and the first read after the restart is openable', (t) => {
    t.diagnostic(`held: ${show(J.held)}; stop at ${J.holdStopAt} took ${J.holdStopMs} ms; held fakes alive after the stop: ${J.heldAliveAfterStop}`);
    t.diagnostic(`cluster_read failure before ${show(J.clusterReadBeforeHold?.failure ?? null)}, at the stop ${show(J.clusterReadAtStop?.failure ?? null)}, after the restart ${show(J.clusterReadAfterHold?.failure ?? null)}`);
    diag(t, J.interrupted, 'first read after the interrupted stop');
    assert.ok(J.held.length >= 1, 'the fixture is live: an observer read was held open by the fake');
    assert.ok(J.held.every((h) => Date.parse(h.at) <= Date.parse(J.holdStopAt)), `each hold began before the stop (${show(J.held)})`);
    assert.ok(J.holdStopMs < 20_000, `the stop did not wait out the held read (${J.holdStopMs} ms): the read was interrupted`);
    assert.equal(J.clusterReadBeforeHold?.failure ?? null, null, 'no cluster failure stored before the hold');
    assert.equal(J.clusterReadAtStop?.failure ?? null, null, `no cluster failure stored by the interrupted read (${show(J.clusterReadAtStop)})`);
    assert.equal(J.clusterReadAfterHold?.failure ?? null, null, `none after the restart either (${show(J.clusterReadAfterHold)})`);
    assertVerdict(J.interrupted, 'openable', null, 'the first read after the interrupted stop');
  });
});

describe('M655 (d) every served verdict is in the contract\'s enums', () => {
  test('(d) PreviewState and PreviewReason as exported and committed; every state and reason the cases served is one of them', (t) => {
    const home = makeTempDir('m655c');
    t.after(() => removeDir(home));
    const exp = spawnSync(process.execPath, [CLI, 'contract', 'export'], { env: engineEnv(home), cwd: home, encoding: 'utf8', timeout: 120_000, maxBuffer: 64 * 1024 * 1024 });
    assert.equal(exp.status, 0, `surety contract export exits 0 (${exp.stderr?.slice(-600)})`);
    const doc = JSON.parse(exp.stdout);
    const states = doc.enums?.PreviewState;
    const reasons = doc.enums?.PreviewReason;
    assert.deepEqual([...(states ?? [])].sort(), ['not_openable', 'open', 'openable'], `PreviewState (${show(states)})`);
    assert.deepEqual([...(reasons ?? [])].sort(), ['environment_busy', 'no_running_service', 'redaction_unavailable', 'relay_unavailable'], `PreviewReason: M654's four, no new value (${show(reasons)})`);
    const committed = JSON.parse(readFileSync(join(REPO_ROOT, 'packages', 'engine', 'api', 'schema.json'), 'utf8'));
    assert.deepEqual([committed.enums?.PreviewState, committed.enums?.PreviewReason], [states, reasons], 'the committed api/schema.json declares them as exported');
    assert.ok(served.length > 0, 'the cases served verdicts (this describe runs after the others in this file)');
    const seen = new Set();
    for (const s of served) {
      assert.ok(states.includes(s.state), `${s.form}: state ${s.state} is a PreviewState`);
      if (s.reason !== null) assert.ok(reasons.includes(s.reason), `${s.form}: reason ${s.reason} is a PreviewReason`);
      seen.add(`${s.state}/${s.reason}`);
    }
    t.diagnostic(`served: ${[...seen].sort().join(', ')}`);
  });
});

// ---- (e) the owner's connection check is evidence (Sean 2026-12-09, DECISIONS item 75) ----------
//
// From the Alpha (openable): the cluster made unreachable on the fake and
// the owner's check of the written location (no body) answering
// cluster_unreachable → the reads that follow at once (no tick) serve
// not_openable relay_unavailable naming the check's failure, the store's
// cluster read holds it (source 'connection_check', at), POST …/relay 409
// with the same text; the cluster reachable again and the owner's check
// answering failure null → openable, POST 201. The same failure cleared by
// the observer's read (the engine's clock past the cadence, a tick) instead.
// A check whose only failure is a permission the relay does not need
// (`create deployments.apps`; a data verb) → the verdict unchanged, the
// answer's permissions[]/data_verbs[] carrying the explanation. A check
// sent with {location, kubectl} records nothing. Order by store sequence.

const reasonText = (m) => m.env.preview?.reason_text ?? '';
const relayReason = (res) => `${res.body?.reason ?? ''} ${res.body?.reason_text ?? ''}`;

describe('M655 (e) the owner\'s connection check is evidence: one verdict for Overview, Preview and the relay route', () => {
  const shared = sharedFixture();
  const J = {};
  before(async () => {
    const k = await k8sPrototype(shared.context, 'M655 check evidence');
    Object.assign(J, k);
    const { fx, kube, p, it, env } = k;
    J.policy = await ownerPolicy(fx, p, { observation_cadence: 10, identity_observation_every: 1 }, 'the observation cadence');
    await pump(fx, p, statusIs(fx, p, it, 'alpha_ready'), { answer: CHECK_KINDS, max: 120, what: 'alpha_ready on the Kubernetes location' });
    J.m0 = await moment(fx, p, it);
    J.cr0 = clusterRead(fx.home, env.id);
    const seq = () => withStore(fx.home, (db) => db.prepare('SELECT COALESCE(MAX("seq"), 0) AS n FROM "events"').get().n);
    const since = (s) => withStore(fx.home, (db) => db.prepare('SELECT "seq", "type", "payload" FROM "events" WHERE "seq" > ? ORDER BY "seq"').all(s));
    // (1) the owner's check finds the cluster unreachable.
    J.s0 = seq();
    kube.setCluster({ reachable: false });
    J.check1 = await fx.engine.post(`/v1/projects/${p}/environments/alpha/connection-check`, {});
    J.s1 = seq();
    J.cr1 = clusterRead(fx.home, env.id);
    J.m1 = await moment(fx, p, it);
    J.r1 = await relayPost(fx, p);
    // (2) reachable again; the owner's check answering failure null clears it.
    kube.setCluster({ reachable: true });
    J.check2 = await fx.engine.post(`/v1/projects/${p}/environments/alpha/connection-check`, {});
    J.s2 = seq();
    J.cr2 = clusterRead(fx.home, env.id);
    J.m2 = await moment(fx, p, it);
    J.r2 = await relayPost(fx, p);
    J.d2 = await relayDelete(fx, p);
    J.ev12 = since(J.s0).filter((e) => e.seq <= J.s2);
    // (3) unreachable again by the owner's check; cleared by the observer's read (no owner check).
    kube.setCluster({ reachable: false });
    J.check3 = await fx.engine.post(`/v1/projects/${p}/environments/alpha/connection-check`, {});
    J.s3 = seq();
    J.m3 = await moment(fx, p, it);
    kube.setCluster({ reachable: true });
    for (let i = 0; i < 20 && J.m4?.env.preview?.state !== 'openable'; i++) {
      await advanceClock(fx.engine, 12);
      await tick(fx.engine, p);
      J.m4 = await moment(fx, p, it);
    }
    J.s4 = seq();
    J.cr4 = clusterRead(fx.home, env.id);
    J.ev34 = since(J.s3).filter((e) => e.seq <= J.s4);
    J.r4 = await relayPost(fx, p);
    J.d4 = await relayDelete(fx, p);
    // (5) a permission the relay does not need, denied: create deployments.apps.
    kube.setCluster({ denied: ['create deployments.apps'] });
    J.check5 = await fx.engine.post(`/v1/projects/${p}/environments/alpha/connection-check`, {});
    J.cr5 = clusterRead(fx.home, env.id);
    J.m5 = await moment(fx, p, it);
    J.r5 = await relayPost(fx, p);
    J.d5 = await relayDelete(fx, p);
    // (6) a data verb denied.
    kube.setCluster({ denied: ['create secrets'] });
    J.check6 = await fx.engine.post(`/v1/projects/${p}/environments/alpha/connection-check`, {});
    J.m6 = await moment(fx, p, it);
    J.r6 = await relayPost(fx, p);
    J.d6 = await relayDelete(fx, p);
    kube.setCluster({ denied: [] });
    // (7) a check sent with {location, kubectl} answering unreachable records nothing.
    const content = withStore(fx.home, (db) => JSON.parse(db.prepare('SELECT "content" FROM "environment_configs" WHERE "environment" = ? ORDER BY "version" DESC LIMIT 1').get(env.id).content));
    J.cr7before = clusterRead(fx.home, env.id);
    kube.setCluster({ reachable: false });
    J.check7 = await fx.engine.post(`/v1/projects/${p}/environments/alpha/connection-check`, { location: content.location, kubectl: content.kubectl });
    J.cr7 = clusterRead(fx.home, env.id);
    J.m7 = await moment(fx, p, it);
    // (The relay itself needs the cluster: it is opened once reachable again; nothing was recorded meanwhile.)
    kube.setCluster({ reachable: true });
    J.r7 = await relayPost(fx, p);
  });
  after(() => shared.cleanup());

  test('(e) the fixture: at the Alpha, openable on every form', (t) => {
    diag(t, J.m0, '(e0)');
    assertVerdict(J.m0, 'openable', null, '(e0)');
  });

  test('(e) the owner\'s check (no body) answering cluster_unreachable is stored as the environment\'s cluster read (source connection_check, at), in the check\'s own request', (t) => {
    t.diagnostic(`check ${J.check1.status} ${show(J.check1.body?.failure)}; cluster_read ${show(J.cr1)}; events ${show(J.ev12.map((e) => [e.seq, e.type]))}`);
    assert.deepEqual([J.check1.status, J.check1.body?.failure?.code], [200, 'cluster_unreachable'], show(J.check1.body));
    assert.equal(J.cr1?.failure?.code, 'cluster_unreachable', show(J.cr1));
    // The row names `source 'connection_check'` and `at` with the stored failure; the engine holds both on it.
    assert.equal(J.cr1?.failure?.source ?? J.cr1?.source, 'connection_check', show(J.cr1));
    assert.ok(!Number.isNaN(Date.parse(J.cr1?.failure?.at ?? J.cr1?.at)), show(J.cr1));
    // In the check's own request: no tick (no observer read) ran between the check's start and the store read (item 51: by store sequence).
    assert.deepEqual(J.ev12.filter((e) => e.seq <= J.s1 && /^engine\.tick|^scheduler\.tick/.test(e.type)).map((e) => [e.seq, e.type]), [], 'no tick between the check and the stored failure');
  });

  test('(e) the reads that follow at once serve not_openable relay_unavailable naming the check\'s failure on every form; POST …/relay 409 relay_unavailable with the same text', (t) => {
    diag(t, J.m1, '(e1)');
    assertVerdict(J.m1, 'not_openable', 'relay_unavailable', '(e1)');
    assert.match(reasonText(J.m1), /unreachable/i, 'the reason_text names the check\'s failure');
    assertRelayRefused(J.r1, 'relay_unavailable', '(e1)');
    assert.ok(relayReason(J.r1).includes(reasonText(J.m1)), `the relay's refusal carries the same text (${J.r1.text})`);
  });

  test('(e) reachable again, the owner\'s check answering failure null clears it: openable on every form, POST 201; the clearing after the failure by store sequence', (t) => {
    diag(t, J.m2, '(e2)');
    assert.deepEqual([J.check2.status, J.check2.body?.failure], [200, null], show(J.check2.body?.failure));
    assert.equal(J.cr2?.failure ?? null, null, `the stored failure cleared (${show(J.cr2)})`);
    assertVerdict(J.m2, 'openable', null, '(e2)');
    assert.equal(J.r2.status, 201, J.r2.text);
    // The clearing is the owner's check's own: no tick ran between the failure and the clearing (by store sequence).
    assert.deepEqual(J.ev12.filter((e) => /^engine\.tick/.test(e.type)).map((e) => [e.seq, e.type]), [], `no observer read between the failure and its clearing (${show(J.ev12.map((e) => [e.seq, e.type]))})`);
  });

  test('(e) the same failure cleared by the observer\'s read (a tick, no owner check): openable, POST 201', (t) => {
    diag(t, J.m3, '(e3)');
    diag(t, J.m4, '(e4)');
    t.diagnostic(`cluster_read after the observer ${show(J.cr4)}; events ${show(J.ev34.map((e) => [e.seq, e.type]))}`);
    assertVerdict(J.m3, 'not_openable', 'relay_unavailable', '(e3)');
    assertVerdict(J.m4, 'openable', null, '(e4)');
    assert.equal(J.cr4?.failure ?? null, null, show(J.cr4));
    assert.ok(J.ev34.some((e) => /^engine\.tick/.test(e.type)), 'the clearing came with the observer\'s read (a tick), no owner check between');
    assert.equal(J.r4.status, 201, J.r4.text);
  });

  test('(e) a permission failure the relay does not need (create deployments.apps): the explanation in permissions[], the verdict unchanged, POST 201', (t) => {
    t.diagnostic(`check ${show({ failure: J.check5.body?.failure, denied: J.check5.body?.permissions?.filter((x) => x.allowed !== true) })}; cluster_read ${show(J.cr5)}`);
    assert.ok(J.check5.body?.permissions?.some((x) => x.verb === 'create' && x.resource === 'deployments.apps' && x.allowed === false), show(J.check5.body?.permissions));
    diag(t, J.m5, '(e5)');
    assertVerdict(J.m5, 'openable', null, '(e5)');
    assert.equal(J.r5.status, 201, J.r5.text);
  });

  test('(e) a data verb denied (create secrets): the explanation in data_verbs[], the verdict unchanged, POST 201', (t) => {
    t.diagnostic(`data_verbs ${show(J.check6.body?.data_verbs)}`);
    assert.ok(J.check6.body?.data_verbs?.some((x) => x.verb === 'create' && x.resource === 'secrets' && x.allowed === false), show(J.check6.body?.data_verbs));
    assertVerdict(J.m6, 'openable', null, '(e6)');
    assert.equal(J.r6.status, 201, J.r6.text);
  });

  test('(e) a check sent with {location, kubectl} answering unreachable records nothing: the stored read and the verdict unchanged', (t) => {
    t.diagnostic(`check ${J.check7.status} ${show(J.check7.body?.failure)}`);
    assert.equal(J.check7.body?.failure?.code, 'cluster_unreachable', show(J.check7.body));
    assert.deepEqual(J.cr7, J.cr7before);
    assertVerdict(J.m7, 'openable', null, '(e7)');
    assert.equal(J.r7.status, 201, J.r7.text);
  });
});
