// M624, a static site on a disposable cluster, end to end (slice 52; sandbox
// lane). The M7 plan §3c M624 (DRAFT 1); D4 §2.6, §13.2;
// QUALIFICATION-BOOTSTRAP.md; RECORD-k8s-followup.md (the disposable-cluster
// results of 5b630a5f); SEAM.md §§583, 590. Adapted from the Builder's
// hand-run journey `test/unit/kubernetes-k3s-scoped.sandbox.mjs` (5b630a5f),
// held here as the Verifier's own.
//
// (a) a k3s-in-docker cluster this test creates; the bootstrap of
//     QUALIFICATION-BOOTSTRAP.md applied as written: the scoped
//     ServiceAccount holds exactly the everyday verbs (the bootstrap's own
//     check);
// (b) the connection check (41 permissions allowed, skew 0, the pinned
//     v1.36 kubectl; context_not_found for an absent context), the
//     qualification (nine cases), a deploy with the serving check through the
//     real check runner (serving_verified true), logs, the relay (the entry
//     page on 127.0.0.1 only), the teardown (a foreign ConfigMap and both
//     namespaces left);
// (c) the cluster removed: nothing of the test's left (no container, no
//     kubeconfig file, no unit).
//
// GATED. It runs only with SURETY_K8S_SANDBOX=1, on a host with at least
// 6 GiB available and no other agent's work beside it (the owner's rule of
// 2026-10-29 for this slice). Without the gate it FAILS, naming the gate: a
// row not run is never a pass, and never a skip. Never the owner's cluster:
// the one container is named surety-k3s-<SURETY_K8S_TAG, default k8v>, its
// API published on 127.0.0.1 only, removed by that exact name; no context of
// any ~/.kube/config is read; no Secret's value is read; no kubeconfig,
// token or certificate is printed.
//
// Inputs (defaults are the evidence batch of 2026-10-29 and the pinned
// kubectl): SURETY_K8S_BOOTSTRAP, SURETY_K8S_MANIFEST, SURETY_K8S_KUBECTL,
// SURETY_K8S_K3S_IMAGE.
//
// The journey itself, (a)'s bootstrap and (b), is
// harness/deploy/k8s-static-journey.mjs (applyOwnerBootstrap,
// runStaticSiteJourney), shared with M663 (b)'s regression control; this
// file makes and removes the cluster and the engine (SEAM.md §594).

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';

import { homeHash } from './harness/deploy/kernel.mjs';
import { REAL_ADAPTER, realAdapterStarts } from './harness/deploy/host.mjs';
import { applyOwnerBootstrap, runStaticSiteJourney } from './harness/deploy/k8s-static-journey.mjs';
import { sandboxEngine } from './harness/sandbox/lane.mjs';

const GATE = 'SURETY_K8S_SANDBOX';
const EVIDENCE = '/home/smahoney/surety-evidence/batch-2026-10-29/kubernetes';
const DOC = process.env.SURETY_K8S_BOOTSTRAP ?? join(EVIDENCE, 'QUALIFICATION-BOOTSTRAP.md');
const MANIFEST = process.env.SURETY_K8S_MANIFEST ?? join(EVIDENCE, 'proposed-scoped-credential.yaml');
const KUBECTL = process.env.SURETY_K8S_KUBECTL ?? '/home/smahoney/surety-tools/kubectl/v1.36.6/kubectl';
const K3S = process.env.SURETY_K8S_K3S_IMAGE ?? 'rancher/k3s:v1.36.5-k3s1';
const TAG = process.env.SURETY_K8S_TAG ?? 'k8v';
const CONTAINER = `surety-k3s-${TAG}`;
const IMAGES = {
  init: 'docker.io/library/busybox:1.37@sha256:a7dbc319b1438115a207e11930dc4bb3e643dcb3ec0bdd694bb36cd8fad289ec',
  runtime: 'docker.io/library/node:22-alpine@sha256:fe4f6d74e20370acb04ad889077d14d0f64a9c8ea6a42bc60cddf1e844699914',
};
const CLUSTER_NAME = `${TAG}-sandbox`;
const SURETY_CONTEXT = `${TAG}-sandbox-surety`;
const PREVIEW = 'surety-preview';
const QUAL = 'surety-qualification';

const run = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: 'utf8', timeout: 600_000, ...opts });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
const containerExists = () => run('docker', ['ps', '-a', '--filter', `name=^${CONTAINER}$`, '--format', '{{.Names}}']).stdout.trim() === CONTAINER;

test('M624 (a), (b), (c) a static site on a disposable k3s cluster: bootstrap, check, qualification, deploy with the real serving check, logs, relay, teardown, the cluster removed', { timeout: 3_600_000 }, async (t) => {
  // ---- the gate: a failure naming it, never a skip ----
  assert.equal(process.env[GATE], '1', `M624 runs only with ${GATE}=1 on a host with at least 6 GiB available and no other agent's work beside it (the sandbox row of the static-site Kubernetes preview, slice 52). It was not run: this is a failure, not a pass.`);
  const memKiB = Number(/MemAvailable:\s+(\d+)/.exec(readFileSync('/proc/meminfo', 'utf8'))?.[1] ?? 0);
  assert.ok(memKiB >= 6 * 1048576, `M624 needs at least 6 GiB available beside the cluster; MemAvailable is ${(memKiB / 1048576).toFixed(1)} GiB. Not run.`);
  for (const [what, p] of [['the bootstrap procedure', DOC], ['the scoped credential manifest', MANIFEST], ['the pinned kubectl', KUBECTL]]) assert.ok(existsSync(p), `${what} is at ${p}`);
  assert.equal(run('docker', ['version', '--format', '{{.Server.Version}}']).status, 0, 'docker answers');
  assert.equal(containerExists(), false, `no container named ${CONTAINER} exists before the test (another run's would not be ours)`);

  const log = (...a) => console.log('[M624]', ...a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))));
  let secrets = [];
  const say = (what, text) => {
    for (const s of secrets) assert.ok(!String(text).includes(s), `${what} would print a credential`);
    log(what, text);
  };
  const pinnedVersion = JSON.parse(run(KUBECTL, ['version', '--client', '-o', 'json'], { env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent' } }).stdout).clientVersion.gitVersion;
  assert.match(pinnedVersion, /^v1\.36\./, 'the pinned kubectl is a v1.36');

  // ---- the engine on the sandbox lane: host checks, real adapters, real check domains ----
  const fx = realAdapterStarts(await sandboxEngine(t, { start: false, config: { domain_memory_max: 2_147_483_648 } }));
  const apiPort = await freePort();
  let removed = false;
  const removeCluster = () => {
    if (removed) return;
    removed = true;
    const rm = run('docker', ['rm', '-f', CONTAINER]);
    log(`docker rm -f ${CONTAINER}: exit ${rm.status}`);
  };
  t.after(removeCluster);
  const started = run('docker', ['run', '-d', '--privileged', '--name', CONTAINER, '-p', `127.0.0.1:${apiPort}:6443`, K3S, 'server', '--disable', 'traefik', '--disable', 'servicelb', '--disable', 'metrics-server']);
  assert.equal(started.status, 0, started.stderr);
  log(`started ${CONTAINER} (${K3S}), its API on 127.0.0.1:${apiPort} only`);
  const admin = join(fx.root, 'admin.kubeconfig');
  for (let i = 0; i < 120 && !existsSync(admin); i++) {
    const c = run('docker', ['exec', CONTAINER, 'cat', '/etc/rancher/k3s/k3s.yaml']);
    if (c.status === 0 && c.stdout.includes('server:')) writeFileSync(admin, c.stdout.replace(/server: https:\/\/127\.0\.0\.1:6443/, `server: https://127.0.0.1:${apiPort}`), { mode: 0o600 });
    else await sleep(1000);
  }
  assert.ok(existsSync(admin), "the disposable cluster's admin kubeconfig (the test's own; never printed, never given to the engine)");
  secrets.push(...[/client-key-data: (\S+)/.exec(readFileSync(admin, 'utf8'))?.[1], /client-certificate-data: (\S+)/.exec(readFileSync(admin, 'utf8'))?.[1]].filter(Boolean));
  const kenv = { PATH: '/usr/bin:/bin', HOME: join(fx.root, 'kubehome') };
  mkdirSync(kenv.HOME, { recursive: true });
  const kc = (...args) => run(KUBECTL, [`--kubeconfig=${admin}`, '--context=default', ...args], { env: kenv });
  for (let i = 0; i < 180; i++) {
    if (kc('get', 'nodes', '-o', 'jsonpath={.items[0].status.conditions[?(@.type=="Ready")].status}').stdout.trim() === 'True') break;
    await sleep(1000);
  }
  for (let i = 0; i < 120; i++) {
    if (kc('get', 'serviceaccount', 'default', '-n', 'default').status === 0) break;
    await sleep(1000);
  }

  // ---- (a) the owner's bootstrap, word for word (harness/deploy/k8s-static-journey.mjs) ----
  const scoped = join(fx.root, 'scoped.kubeconfig');
  applyOwnerBootstrap({ doc: DOC, manifest: MANIFEST, kubectl: KUBECTL, admin, adminContext: 'default', kenv, clusterName: CLUSTER_NAME, suretyContext: SURETY_CONTEXT, out: scoped, secrets, say });

  // ---- (b) the engine started; the journey on this cluster ----
  await fx.start({ args: [...REAL_ADAPTER] });
  const engine = fx.engine;
  const location = { name: `${TAG}-preview`, kubeconfig: `deploy/${TAG}_surety`, context: SURETY_CONTEXT, namespace: PREVIEW, qualification_namespace: QUAL };
  const facts = await runStaticSiteJourney({ fx, kubectl: KUBECTL, scoped, ref: `deploy/${TAG}_surety`, suretyContext: SURETY_CONTEXT, location, images: IMAGES, kc, preview: PREVIEW, qualification: QUAL, log });
  log('journey facts', facts);

  // ---- (c) the cluster removed; nothing of the test's left ----
  await engine.stop();
  removeCluster();
  rmSync(admin, { force: true });
  rmSync(scoped, { force: true });
  assert.equal(containerExists(), false, `no container ${CONTAINER} left`);
  assert.equal(existsSync(admin) || existsSync(scoped), false, 'no kubeconfig file left');
  const runDir = join(fx.home, 'run');
  assert.ok(!existsSync(runDir) || !run('ls', [runDir]).stdout.includes('.kubeconfig'), 'no resolved kubeconfig file left in the home');
  const units = run('systemctl', ['--user', 'list-units', '--all', `surety-${homeHash(fx.home)}-*`, '--no-legend', '--plain']).stdout.trim();
  assert.equal(units, '', `no unit of this home left (${units})`);
});
