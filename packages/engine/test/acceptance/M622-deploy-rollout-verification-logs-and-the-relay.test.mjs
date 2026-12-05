// M622, deploy, rollout, verification, logs and the relay (slice 51; kernel
// lane). The M7 plan §3c M622 (DRAFT 1); D4 §2.4, §5, §13.2; SHAPES.md
// (kubernetes) §3; RECORD-k8s-followup.md; contract/kubernetes.json;
// SEAM.md §§582, 587.
//
// (a) a static_site candidate deployed: exactly one ConfigMap
//     (artifact.tar.gz + server.mjs + manifest.json, digests annotated), one
//     Deployment (init: the sha256 check then tar into an emptyDir; runtime:
//     the engine's static server --static --identity; non-root, read-only
//     root, no ServiceAccount token, node selector and resources as
//     configured) and one Service (ClusterIP 80 → port), all named
//     surety-<env>-g<g> and labelled; the frozen intent names exactly them;
// (b) the rollout observed progressing → available with the observed
//     generation and replicas; a pod rescheduled by the cluster reads as an
//     out-of-band restart;
// (c) the identity through a port-forward equals the artifact digest; the
//     engine-proposed post_deploy_serving check, once approved, runs through
//     the check boundary and records serving_verified, never functional or
//     visual acceptance;
// (d) logs bounded and through the redactor;
// (e) the relay: kubectl port-forward bound on 127.0.0.1:<local_port> only;
//     the environment read's relay {host, port, url}; port_forward_failed
//     recorded when it cannot bind;
// (f) an image that cannot be pulled; a rollout past its deadline: recorded
//     as conditions with the engine's decision raised; nothing reads
//     healthy.
//
// Kernel lane: the post-deploy serving execution moves through the
// scripted check boundary (SEAM.md §190), as M614's does; the engine's real
// check domain runs it on the sandbox lane (M624).

import assert from 'node:assert/strict';
import net from 'node:net';
import { networkInterfaces } from 'node:os';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';

import { assertRefused } from './harness/fixtures.mjs';
import { consume, openDecision } from './harness/decisions.mjs';
import { evaluationsOf, proposalsOf, sharedFixture } from './harness/gates.mjs';
import { recordChecks } from './harness/prototype.mjs';
import { recordExit } from './harness/checks/selection.mjs';
import { defPath } from './harness/checks/scope.mjs';
import { requestTick, tick, tickUntil } from './harness/runs.mjs';
import { withStore } from './harness/store.mjs';
import { DEPLOY_DEFS, attemptIntent, attemptsOf, candidateRow, operationsOf, postDeployExecutions, qualifyByFixture, requestDeployment, verificationsOf, roundsOf } from './harness/deploy/kernel.mjs';
import { SERVING_STATEMENT, SITE, STATIC_SERVER, hostGet, keysDeep, readJson } from './harness/deploy/static.mjs';
import {
  D,
  IMAGES,
  KUBERNETES,
  NS,
  TOKEN,
  envRead,
  foreignConfigMap,
  kubeFixture,
  kubeProject,
  kubeconfigYaml,
  objectBase,
  podsRunning,
  registerKubeconfig,
  untarGz,
  verbOf,
  writeKubeconfig,
} from './harness/deploy/kubernetes.mjs';

const one = (home, sql, ...params) => withStore(home, (db) => db.prepare(sql).get(...params));
const all = (home, sql, ...params) => withStore(home, (db) => db.prepare(sql).all(...params));
const decisionsOf = (home, project) => all(home, 'SELECT "id", "kind", "status", "subject_type", "subject_id" FROM "decisions" WHERE "project" = ? ORDER BY rowid', project);
const connects = (host, port) =>
  new Promise((resolve) => {
    const s = net.connect({ host, port });
    s.once('connect', () => {
      s.destroy();
      resolve(true);
    });
    s.once('error', () => resolve(false));
    setTimeout(() => {
      s.destroy();
      resolve(false);
    }, 2000);
  });

describe('M622 (a) to (e) a static site deployed to the cluster', () => {
  const shared = sharedFixture();
  const J = {};
  before(async () => {
    const { fx, kube } = await kubeFixture(shared.context, { secretFile: false, objects: [foreignConfigMap()], scenario: { rollout: 'progressing' } });
    Object.assign(J, { fx, kube });
    await registerKubeconfig(fx, 'deploy/kube_alpha', writeKubeconfig(join(fx.root, 'secrets', 'alpha.kubeconfig'), kubeconfigYaml()));
    // The project's own checks list their inputs file by file, so the
    // engine's serving check classifies as a tightening (SEAM.md §578).
    const defs = { acc: { ...DEPLOY_DEFS.acc, inputs: [defPath('acc')] }, smoke: { ...DEPLOY_DEFS.smoke, inputs: [defPath('smoke')] } };
    J.selector = { 'kubernetes.io/arch': 'amd64', 'surety.dev/pool': 'preview' };
    J.resources = { cpu: '150m', memory: '64Mi' };
    const ctx = await kubeProject(fx, kube, { defs, policy: { observation_cadence: 10, identity_observation_every: 1 }, over: { node_selector: J.selector, resources: J.resources, port: 8090 } });
    J.ctx = ctx;
    J.localPort = withStore(fx.home, (db) => JSON.parse(db.prepare('SELECT "content" FROM "environment_configs" WHERE "id" = ?').get(ctx.config.id).content)).access.local_port;
    // The engine's serving check, approved and applied as any tightening.
    J.proposal = proposalsOf(fx.home, ctx.project).find((p) => p.proposed_by === 'engine');
    const d = await openDecision(fx, ctx.project, 'check_correction_tightening', J.proposal.id, { max: 8 });
    await consume(fx, ctx.project, d, 'approve');
    await tickUntil(fx.engine, ctx.project, () => proposalsOf(fx.home, ctx.project).find((p) => p.id === J.proposal.id && p.status === 'applied'), { max: 8, what: "the engine's serving check applied" });
    await qualifyByFixture(fx.engine, { adapter: 'kubernetes' });
    for (let i = 0; i < 10; i++) {
      J.request = await requestDeployment(fx.engine, ctx.project, ctx.candidate.id, 'alpha');
      if (J.request.status === 201 || J.request.status === 200) break;
      await recordChecks(fx, ctx.project);
      await tick(fx.engine, ctx.project);
    }
    // (b) the rollout held progressing while the deploy effect reads it.
    await requestTick(fx.engine, ctx.project);
    for (let i = 0; i < 60 && J.progressing?.phase !== 'progressing'; i++) {
      await new Promise((r) => setTimeout(r, 250));
      J.progressing = (await envRead(fx.engine, ctx.project)).status;
    }
    podsRunning(kube);
    kube.setScenario({ rollout: 'available' });
    J.execution = await tickUntil(fx.engine, ctx.project, () => postDeployExecutions(fx.home, ctx.candidate.id)[0], { max: 30, what: 'the round to register its serving check' });
    J.available = (await envRead(fx.engine, ctx.project)).status;
    J.operation = operationsOf(fx.home, ctx.project, 'deploy').at(-1);
    J.attempt = attemptsOf(fx.home, J.operation.id)[0];
    J.intent = attemptIntent(fx.home, J.attempt.id);
    J.base = objectBase(ctx.env.id, J.intent.generation);
    J.objects = kube.state().objects;
    J.artifact = one(fx.home, 'SELECT * FROM "artifacts" WHERE "project" = ? AND "digest" = ?', ctx.project, J.operation.subject.artifact_digest);
    await recordExit(fx.engine, J.execution.id, 0);
    await tickUntil(fx.engine, ctx.project, () => (candidateRow(fx.home, ctx.candidate.id).progress === 'alpha_deployed' ? true : undefined), { max: 12, what: 'the candidate alpha_deployed' });
    J.complete = evaluationsOf(fx.home, ctx.candidate.id, 'alpha_complete').at(-1);
    J.round = roundsOf(fx.home, J.operation.id).at(-1);
    J.verification = verificationsOf(fx.home, J.round.id).at(-1);
    J.result = one(fx.home, 'SELECT * FROM "check_results" WHERE "execution" = ?', J.execution.id);
    J.check = one(fx.home, 'SELECT * FROM "checks" WHERE "id" = ?', J.execution.check);
    J.candidateRead = (await fx.engine.get(`/v1/projects/${ctx.project}/candidates/${ctx.candidate.id}`)).body.candidate;
    J.healthy = null;
    for (let i = 0; i < 30 && J.healthy?.condition !== 'healthy'; i++) {
      await new Promise((r) => setTimeout(r, 700));
      await tick(fx.engine, ctx.project);
      J.healthy = (await envRead(fx.engine, ctx.project)).observed;
    }
    // (d) logs: a held credential value in them, and more than the bound.
    kube.setScenario({ logs: `GET / 200\nAuthorization: Bearer ${TOKEN}\n${'y'.repeat(1_200_000)}\n` });
    J.logsAsked = await fx.engine.post(`/v1/projects/${ctx.project}/environments/alpha/logs`, {});
    for (let i = 0; i < 8 && J.logs?.state !== 'collected'; i++) {
      await tick(fx.engine, ctx.project);
      J.logs = (await fx.engine.get(`/v1/projects/${ctx.project}/environments/alpha/logs`)).body;
    }
    J.logRecord = J.logs?.logs?.length ? await fx.engine.get(`/v1/projects/${ctx.project}/records/${J.logs.logs.at(-1).record}`) : null;
    J.logCalls = kube.calls().filter((c) => verbOf(c) === 'logs');
    // (e) the relay, then a relay that cannot bind.
    J.relay = await fx.engine.post(`/v1/projects/${ctx.project}/environments/alpha/relay`, {});
    J.relayRead = (await envRead(fx.engine, ctx.project)).relay;
    J.page = await hostGet(J.localPort, '/');
    const others = Object.values(networkInterfaces()).flat().filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => i.address);
    J.elsewhere = others.length > 0 ? { address: others[0], connects: await connects(others[0], J.localPort) } : null;
    J.loopback = await connects('127.0.0.1', J.localPort);
    J.relayCalls = kube.calls().filter((c) => verbOf(c) === 'port-forward' && c.argv.some((a) => a.startsWith('service/')));
    J.closed = await fx.engine.request('DELETE', `/v1/projects/${ctx.project}/environments/alpha/relay`);
    J.closedRead = (await envRead(fx.engine, ctx.project)).relay;
    kube.setScenario({ port_forward_fails: true });
    J.unbound = await fx.engine.post(`/v1/projects/${ctx.project}/environments/alpha/relay`, {});
    J.unboundRead = await envRead(fx.engine, ctx.project);
    kube.setScenario({ port_forward_fails: false });
    // (b) a pod rescheduled by the cluster: another pod of the same Deployment, started later.
    const st = kube.state();
    for (const pod of st.pods) {
      pod.name = pod.name.replace(/-abcde$/, '-zz9qx');
      pod.uid = '12345678-1234-4234-8234-123456789012';
      pod.status.containerStatuses[0].state.running.startedAt = '2026-10-29T07:00:00Z';
    }
    kube.setState(st);
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 700));
      await tick(fx.engine, ctx.project);
      J.rescheduled = await envRead(fx.engine, ctx.project);
      if (J.rescheduled.out_of_band.length > 0) break;
    }
    J.decisions = decisionsOf(fx.home, ctx.project);
  });
  after(() => shared.cleanup());

  test('(a) exactly three objects of the engine\'s beside the foreign one, named surety-<env>-g<g>, and the frozen intent names exactly them', () => {
    assert.deepEqual(J.objects.map((o) => `${o.kind}/${o.name}`).sort(), ['ConfigMap/someone-elses', `ConfigMap/${J.base}-artifact`, `Deployment/${J.base}`, `Service/${J.base}`].sort());
    assert.deepEqual([...J.intent.create_units].sort(), [`configmap/${J.base}-artifact`, `deployment/${J.base}`, `service/${J.base}`].sort());
    for (const o of J.objects.filter((x) => x.name.startsWith('surety-'))) {
      assert.equal(o.namespace, NS);
      assert.ok(o.name.length <= 63 && /^[a-z0-9-]+$/.test(o.name), o.name);
    }
  });

  test('(a) every object labelled managed-by surety and with its environment, operation, attempt, generation and artifact', () => {
    for (const o of J.objects.filter((x) => x.name.startsWith('surety-'))) {
      assert.deepEqual(Object.keys(o.labels).sort(), [...KUBERNETES.labels].sort(), `${o.kind}: ${JSON.stringify(o.labels)}`);
      assert.equal(o.labels['app.kubernetes.io/managed-by'], KUBERNETES.managed_by);
      assert.equal(o.labels['surety.dev/environment'], J.ctx.env.id);
      assert.equal(o.labels['surety.dev/operation'], J.operation.id);
      assert.equal(o.labels['surety.dev/attempt'], J.attempt.id);
      assert.equal(o.labels['surety.dev/generation'], String(J.intent.generation));
      assert.ok(J.artifact.digest.slice(7).startsWith(o.labels['surety.dev/artifact']), `${o.labels['surety.dev/artifact']} is of ${J.artifact.digest}`);
    }
  });

  test('(a) the ConfigMap: artifact.tar.gz (the sealed site), server.mjs (the engine\'s static server), manifest.json (the artifact manifest), the digests annotated', async () => {
    const cm = J.objects.find((o) => o.kind === 'ConfigMap' && o.name === `${J.base}-artifact`);
    assert.deepEqual(Object.keys(cm.binaryData ?? {}), KUBERNETES.configmap.binary_data);
    assert.deepEqual(Object.keys(cm.data ?? {}).sort(), KUBERNETES.configmap.data);
    const files = await untarGz(Buffer.from(cm.binaryData['artifact.tar.gz'], 'base64'));
    for (const [p, text] of Object.entries(SITE)) assert.equal(files[p]?.toString('utf8'), text, `${p} in the artifact`);
    assert.equal(cm.data['server.mjs'], readFileSync(STATIC_SERVER, 'utf8'), "the engine's static server");
    assert.deepEqual(JSON.parse(cm.data['manifest.json']), readJson(J.artifact.manifest), 'the artifact manifest');
    assert.equal(cm.annotations['surety.dev/artifact-digest'], J.artifact.digest);
    assert.match(cm.annotations['surety.dev/server-digest'] ?? '', /^sha256:[0-9a-f]{64}$/);
    assert.match(cm.annotations['surety.dev/artifact-tar-sha256'] ?? '', /^[0-9a-f]{64}$/);
  });

  test('(a) the Deployment: init checks the sha256 then untars into an emptyDir; the runtime runs the static server --static --identity; non-root, read-only root, no ServiceAccount token; node selector and resources as configured; images by digest', () => {
    const dep = J.objects.find((o) => o.kind === 'Deployment');
    const pod = dep.spec.template.spec;
    assert.deepEqual(pod.initContainers.map((c) => c.command[0]), ['sha256sum', 'tar']);
    assert.ok(pod.initContainers[0].command.includes('-c'), 'sha256sum -c');
    assert.ok(pod.initContainers.every((c) => c.image === IMAGES.init));
    assert.equal(pod.containers.length, 1);
    const app = pod.containers[0];
    assert.equal(app.image, IMAGES.runtime);
    assert.equal(app.command[0], 'node');
    assert.ok(app.command.includes('--static') && app.command.includes('--identity'), JSON.stringify(app.command));
    assert.ok(app.command.some((a) => a.endsWith('server.mjs')));
    const emptyDirs = (pod.volumes ?? []).filter((v) => v.emptyDir !== undefined).map((v) => v.name);
    assert.ok(emptyDirs.length >= 1, JSON.stringify(pod.volumes));
    assert.ok((pod.initContainers[1].volumeMounts ?? []).some((m) => emptyDirs.includes(m.name)), 'the tar unpacks into an emptyDir');
    assert.equal(pod.automountServiceAccountToken, false);
    for (const c of [...pod.initContainers, ...pod.containers]) {
      assert.equal(c.securityContext.runAsNonRoot, true);
      assert.equal(c.securityContext.readOnlyRootFilesystem, true);
      assert.equal(c.securityContext.allowPrivilegeEscalation, false);
      assert.match(c.image, /@sha256:[0-9a-f]{64}$/);
    }
    assert.deepEqual(pod.nodeSelector, J.selector);
    assert.deepEqual(app.resources.requests, J.resources);
    assert.deepEqual(app.resources.limits, J.resources);
    assert.equal(app.ports?.[0]?.containerPort, 8090);
  });

  test('(a) the Service: ClusterIP, port 80 to the pod\'s port', () => {
    const svc = J.objects.find((o) => o.kind === 'Service');
    assert.equal(svc.spec.type, 'ClusterIP');
    assert.equal(svc.spec.ports.length, 1);
    assert.equal(svc.spec.ports[0].port, 80);
    assert.ok([8090, 'http'].includes(svc.spec.ports[0].targetPort), JSON.stringify(svc.spec.ports));
  });

  test('(b) the rollout read progressing, then available, with the observed generation and replicas', () => {
    assert.equal(J.progressing?.phase, 'progressing', JSON.stringify(J.progressing));
    assert.equal(J.progressing.observed_generation, 1);
    assert.equal(J.progressing.updated_replicas, 1);
    assert.equal(J.progressing.available_replicas, null, 'none available yet: unknown, not zero');
    assert.equal(J.available.phase, 'available', JSON.stringify(J.available));
    assert.deepEqual([J.available.observed_generation, J.available.updated_replicas, J.available.available_replicas], [1, 1, 1]);
    assert.ok(KUBERNETES.rollout_phases.includes(J.available.phase));
  });

  test('(b) a pod rescheduled by the cluster reads as an out-of-band restart, a decision raised; not healthy', () => {
    const oob = J.rescheduled.out_of_band;
    assert.equal(oob.length, 1, JSON.stringify(oob));
    assert.equal(oob[0].change, 'restarted');
    assert.equal(oob[0].resource, `deployment/${J.base}`);
    assert.ok(J.decisions.some((d) => d.kind === 'out_of_band_change' && d.subject_id === oob[0].id && d.status === 'open'), JSON.stringify(J.decisions));
    assert.notEqual(J.rescheduled.observed?.condition, 'healthy', JSON.stringify(J.rescheduled.observed));
  });

  test('(c) the identity read through a port-forward to the pod, on 127.0.0.1, equals the artifact digest', () => {
    const reads = readJson(J.verification.identity_reads);
    assert.ok(reads.length >= 1);
    for (const r of reads) assert.deepEqual([r.expected, r.read, r.match], [J.artifact.digest, J.artifact.digest, 'match']);
    const pf = J.kube.calls().filter((c) => verbOf(c) === 'port-forward');
    assert.ok(pf.some((c) => c.argv.some((a) => a.startsWith('pod/'))), 'the identity is read from the pod');
    for (const c of pf) assert.ok(c.argv.includes('--address=127.0.0.1'), c.argv.join(' '));
    assert.equal(J.healthy?.condition, 'healthy', JSON.stringify(J.healthy));
  });

  test('(c) the engine\'s serving check, approved, ran through the check boundary and recorded serving_verified, never functional or visual acceptance', () => {
    assert.ok(J.proposal, 'the engine proposed its serving check');
    assert.equal(J.check.kind, 'post_deploy_serving');
    assert.equal(J.result?.exit_status, 0);
    assert.equal(J.complete.outcome, 'satisfied', J.complete.reasons);
    const s = readJson(J.complete.serving);
    assert.deepEqual({ v: s.serving_verified, x: s.execution, r: s.result, st: s.statement }, { v: true, x: J.execution.id, r: J.result.id, st: SERVING_STATEMENT });
    assert.equal(J.verification.outcome, 'verified');
    for (const [where, v] of [['alpha_complete', J.complete], ['verification', J.verification], ['candidate read', J.candidateRead]]) assert.equal(keysDeep(readJson(v.serving ?? v) ?? {}).has('accepted'), false, `${where}: never accepted`);
    assert.equal(all(J.fx.home, `SELECT "id" FROM "runs" WHERE "project" = ? AND "role" IN ('verifier', 'reviewer')`, J.ctx.project).length, 0, 'no Verifier or Reviewer ran for it');
  });

  test('(d) logs: kubectl logs bounded (--tail, --limit-bytes) and the collected text through the redactor', () => {
    assert.equal(J.logsAsked.status, 202, JSON.stringify(J.logsAsked.body));
    assert.equal(J.logs?.state, 'collected', JSON.stringify(J.logs));
    assert.equal(J.logCalls.length, 1);
    const argv = J.logCalls[0].argv;
    const limit = Number(argv.find((a) => a.startsWith('--limit-bytes='))?.split('=')[1]);
    assert.ok(Number.isInteger(limit) && limit > 0, argv.join(' '));
    assert.ok(argv.some((a) => /^--tail=\d+$/.test(a)), argv.join(' '));
    assert.equal(J.logRecord?.status, 200, J.logRecord?.text);
    const text = J.logRecord.text;
    assert.ok(Buffer.byteLength(text) <= limit, `${Buffer.byteLength(text)} bytes within ${limit}`);
    assert.equal(J.logs.logs.at(-1).bytes, Buffer.byteLength(text));
    assert.ok(text.startsWith('GET / 200\n'), text.slice(0, 80));
    assert.ok(!text.includes(TOKEN), 'the held credential value is not in the logs');
    assert.match(text, /REDACTED/, 'redacted, not dropped');
  });

  test('(e) the relay: kubectl port-forward to the Service bound on 127.0.0.1:<local_port> only; the read\'s relay {host, port, url}', async () => {
    assert.equal(J.relay.status, 201, J.relay.text);
    const r = J.relay.body.relay;
    assert.deepEqual([r.host, r.port, r.url], ['127.0.0.1', J.localPort, `http://127.0.0.1:${J.localPort}/`]);
    assert.deepEqual([J.relayRead.host, J.relayRead.port, J.relayRead.url], [r.host, r.port, r.url]);
    assert.equal(J.relayCalls.length, 1);
    const argv = J.relayCalls[0].argv;
    assert.ok(argv.includes(`service/${J.base}`) && argv.includes('--address=127.0.0.1') && argv.includes(`${J.localPort}:80`), argv.join(' '));
    assert.equal(J.page.status, 200);
    assert.equal(J.page.bytes.toString(), SITE['index.html']);
    assert.equal(J.loopback, true);
    if (J.elsewhere) assert.equal(J.elsewhere.connects, false, `nothing listens on ${J.elsewhere.address}:${J.localPort}`);
    assert.equal(J.closed.status, 200, J.closed.text);
    assert.equal(J.closedRead, null);
  });

  test('(e) a relay that cannot bind: refused port_forward_failed and recorded on the environment', () => {
    assertRefused(J.unbound, 409, 'port_forward_failed', 'the relay\'s port-forward failed');
    assert.equal(J.unboundRead.relay, null);
    const c = J.unboundRead.conditions.filter((x) => x?.code).at(-1);
    assert.equal(c?.code, 'port_forward_failed', JSON.stringify(J.unboundRead.conditions));
  });
});

describe('M622 (f) a rollout that fails', () => {
  const shared = sharedFixture();
  const R = {};
  before(async () => {
    const { fx, kube } = await kubeFixture(shared.context, { objects: [foreignConfigMap()] });
    for (const [rollout, code] of [['image_pull', 'image_pull_failed'], ['deadline', 'rollout_timeout']]) {
      const ctx = await kubeProject(fx, kube, { name: rollout.replace('_', '-'), policy: { observation_cadence: 10, identity_observation_every: 1 } });
      await qualifyByFixture(fx.engine, { adapter: 'kubernetes' });
      kube.setScenario({ rollout });
      const request = await requestDeployment(fx.engine, ctx.project, ctx.candidate.id, ctx.env.name);
      const op = await tickUntil(fx.engine, ctx.project, () => {
        const o = operationsOf(fx.home, ctx.project, 'deploy').at(-1);
        return o && decisionsOf(fx.home, ctx.project).some((d) => d.subject_id === o.id) ? o : undefined;
      }, { max: 20, what: `the ${rollout} deployment's decision` });
      for (let i = 0; i < 4; i++) {
        await new Promise((r) => setTimeout(r, 700));
        await tick(fx.engine, ctx.project);
      }
      R[code] = { ctx, request, op: operationsOf(fx.home, ctx.project, 'deploy').at(-1), attempts: attemptsOf(fx.home, op.id), read: await envRead(fx.engine, ctx.project, ctx.env.name), decisions: decisionsOf(fx.home, ctx.project), candidate: candidateRow(fx.home, ctx.candidate.id), complete: evaluationsOf(fx.home, ctx.candidate.id, 'alpha_complete').at(-1) ?? null };
      kube.setScenario({ rollout: 'available' });
    }
  });
  after(() => shared.cleanup());

  for (const code of ['image_pull_failed', 'rollout_timeout']) {
    test(`(f) ${code}: recorded as the environment's condition, the engine's decision raised, nothing reads healthy`, () => {
      const r = R[code];
      assert.equal(r.request.status, 201, r.request.text);
      const c = r.read.conditions.filter((x) => x?.code).at(-1);
      assert.equal(c?.code, code, JSON.stringify(r.read.conditions));
      assert.equal(c.operation, r.op.id);
      assert.equal(r.read.status?.phase, 'failed', JSON.stringify(r.read.status));
      assert.match(r.attempts[0].receipt.steps.at(-1).detail, new RegExp(`^${code}`));
      const d = r.decisions.filter((x) => x.subject_id === r.op.id && x.status === 'open');
      assert.deepEqual(d.map((x) => x.kind), ['rollout_partial'], JSON.stringify(r.decisions));
      assert.notEqual(r.op.status, 'succeeded');
      assert.notEqual(r.read.observed?.condition, 'healthy', JSON.stringify(r.read.observed));
      assert.notEqual(r.candidate.progress, 'alpha_deployed');
      assert.ok(r.complete === null || r.complete.outcome !== 'satisfied');
    });
  }
});
