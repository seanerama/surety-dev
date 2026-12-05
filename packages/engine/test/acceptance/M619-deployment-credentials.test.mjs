// M619, deployment credentials (slice 51; kernel lane). The M7 plan §3c M619
// (DRAFT 1); D4 §7; the owner's rulings of 2026-10-29 ("Keep the existing
// single-line secret contract for this slice. Handle kubeconfig encoding
// internally; users should select a protected file rather than manually
// base64-encode it. Treat encoded content as a secret throughout."; "Missing
// or expired deployment credentials should block that location with an
// actionable explanation, not stop the whole engine or disappear silently");
// CREDENTIAL-LIFETIME-AND-ROTATION.md §§5, 6; RECORD-k8s-followup.md (the
// 4b2d19bc and 5f67a8b5 addenda); contract/kubernetes.json; SEAM.md §§582,
// 584.
//
// (a) POST /v1/setup/deploy-secrets {ref, path, format kubeconfig} for a
//     0600 file: 200 {secret {ref, path, format, loaded, bytes, contexts,
//     encoding}}, the content never served, logged, journaled or given to a
//     model; a 0644 file: 400 secret_file_refused naming the mode and the
//     exact chmod 600 <path>; a path under the engine home or a symbolic
//     link: 400 secret_file_refused naming the reason (amended for objection 228);
// (b) GET /v1/setup/deploy-secrets: refs, paths, context names, expires_at;
//     never a value;
// (c) the registered file removed, unreadable, its token expired, or
//     rejected, then the engine restarted: the engine starts and serves; the
//     environment read's credential {state, ref, path, reason, action} with
//     the action naming the exact re-registration; readiness for that
//     environment names the credential; an event at start and at each
//     refusal; nothing silent;
// (d) a deploy, qualify, connection check (and configuration write) against
//     that location: 409 with the same code and action;
// (e) the token's expiry: expires_at and expires_in_days from the exp claim
//     (null when not a JWT); "rotate" under the warning threshold in the
//     connection check and the read; the token itself never served.
//
// "Protected" is the amended row's: a regular 0600 (or 0400) file outside
// the engine home (objection 228; SEAM.md §590).

import assert from 'node:assert/strict';
import { chmodSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';

import { assertRefused } from './harness/fixtures.mjs';
import { consume, openDecision } from './harness/decisions.mjs';
import { proposalsOf, sharedFixture } from './harness/gates.mjs';
import { recordChecks } from './harness/prototype.mjs';
import { addProject, tick, tickUntil } from './harness/runs.mjs';
import { withStore } from './harness/store.mjs';
import { configure, requestDeployment } from './harness/deploy/kernel.mjs';
import { STATIC_PAGE_BUILT, pageBuilt, pagePublished } from './harness/deploy/static-journey.mjs';
import {
  IMAGES,
  KUBERNETES,
  TOKEN,
  assertNoKubeconfig,
  blockedEvents,
  envRead,
  filesIn,
  freePort,
  jwt,
  kubeContent,
  kubeFixture,
  kubeconfigYaml,
  putConfig,
  registerKubeconfig,
  writeKubeconfig,
} from './harness/deploy/kubernetes.mjs';

const DAY = 86_400;
const now = () => Math.floor(Date.now() / 1000);
const projectRead = async (fx, project) => (await fx.engine.get(`/v1/projects/${project}`)).body.project;
const register = (fx, ref, path) => fx.engine.post('/v1/setup/deploy-secrets', { ref, path, format: 'kubeconfig' });

describe('M619 (a), (b), (e) registration by a protected file, the listing, and the token\'s expiry', () => {
  const shared = sharedFixture();
  const J = {};
  before(async () => {
    const { fx, kube } = await kubeFixture(shared.context, { secretFile: false });
    Object.assign(J, { fx, kube });
    J.yaml = kubeconfigYaml();
    J.okFile = writeKubeconfig(join(fx.root, 'secrets', 'ok.kubeconfig'), J.yaml);
    J.ok = await register(fx, 'deploy/kube_ok', J.okFile);
    J.wideFile = writeKubeconfig(join(fx.root, 'secrets', 'wide.kubeconfig'), kubeconfigYaml({ token: `${TOKEN}w` }), 0o644);
    J.wide = await register(fx, 'deploy/kube_wide', J.wideFile);
    J.inHome = await register(fx, 'deploy/kube_home', writeKubeconfig(join(fx.home, 'mine.kubeconfig'), kubeconfigYaml({ token: `${TOKEN}h` })));
    const link = join(fx.root, 'secrets', 'link.kubeconfig');
    symlinkSync(J.okFile, link);
    J.link = await register(fx, 'deploy/kube_link', link);
    // (e) tokens with an expiry: ten days and an hour, ninety days.
    J.soonExp = now() + 10 * DAY + 3600;
    J.soonToken = jwt(J.soonExp);
    J.soonYaml = kubeconfigYaml({ token: J.soonToken });
    J.soon = await register(fx, 'deploy/kube_soon', writeKubeconfig(join(fx.root, 'secrets', 'soon.kubeconfig'), J.soonYaml));
    J.laterExp = now() + 90 * DAY + 3600;
    J.laterToken = jwt(J.laterExp);
    J.later = await register(fx, 'deploy/kube_later', writeKubeconfig(join(fx.root, 'secrets', 'later.kubeconfig'), kubeconfigYaml({ token: J.laterToken })));
    J.list = await fx.engine.get('/v1/setup/deploy-secrets');
    // A location naming the ten-day token: its read and its connection check.
    const p = await addProject(fx, { name: 'expiry' });
    J.project = p.id ?? p;
    await configure(fx.engine, J.project, 'soon', kubeContent(kube, { location: { kubeconfig: 'deploy/kube_soon' }, local_port: await freePort() }));
    await configure(fx.engine, J.project, 'plain', kubeContent(kube, { location: { kubeconfig: 'deploy/kube_ok' }, local_port: await freePort() }));
    J.soonRead = await envRead(fx.engine, J.project, 'soon');
    J.soonCheck = await fx.engine.post(`/v1/projects/${J.project}/environments/soon/connection-check`, {});
    J.plainRead = await envRead(fx.engine, J.project, 'plain');
    J.plainCheck = await fx.engine.post(`/v1/projects/${J.project}/environments/plain/connection-check`, {});
    J.answers = [J.ok, J.wide, J.inHome, J.link, J.soon, J.later, J.list, J.soonCheck, J.plainCheck].map((r) => r.text).join('\n');
    J.events = withStore(fx.home, (db) => db.prepare('SELECT "type", "subject", "payload" FROM "events"').all());
    // The test's own file planted under the home for (a) is not the engine's.
    J.home = filesIn(fx.home).filter(([path]) => !path.endsWith('/mine.kubeconfig'));
    J.scripted = filesIn(join(fx.root, 'scripted'));
    J.out = `${fx.engine.proc.out.stdout}\n${fx.engine.proc.out.stderr}`;
  });
  after(() => shared.cleanup());

  test('(a) a 0600 file: 200 {secret {ref, path, format, loaded, bytes, contexts, encoding}}, encoded by the engine', () => {
    assert.equal(J.ok.status, 200, J.ok.text);
    const s = J.ok.body.secret;
    for (const k of KUBERNETES.secret_answer_keys) assert.ok(k in s, `secret.${k} (${JSON.stringify(s)})`);
    assert.deepEqual([s.ref, s.path, s.format, s.loaded], ['deploy/kube_ok', J.okFile, 'kubeconfig', true]);
    assert.equal(s.bytes, Buffer.byteLength(J.yaml));
    assert.deepEqual(s.contexts, ['alpha-ctx', 'somewhere-else'], 'context names only');
    assert.match(s.encoding, /base64/);
    assert.match(s.encoding, /engine/, 'the engine encoded it, not the owner');
  });

  test('(a) the content is never served, logged, journaled or given to a role: not in any answer, event, file of the engine home, the engine\'s output, or the scripted roles\' inputs and outputs', () => {
    const kcs = [J.yaml, J.soonYaml];
    assertNoKubeconfig([['the answers', J.answers]], kcs);
    assertNoKubeconfig(J.events.map((e) => [`event ${e.type}`, `${e.subject}${e.payload}`]), kcs);
    assertNoKubeconfig(J.home, kcs);
    assertNoKubeconfig([['engine output', J.out]], kcs);
    assertNoKubeconfig(J.scripted, kcs);
    for (const t of [J.soonToken, J.laterToken]) {
      assert.ok(!J.answers.includes(t.split('.')[1]), 'no JWT payload in any answer');
      assert.ok(!J.home.some(([, b]) => b.includes(t.split('.')[1])), 'no JWT payload in the home');
    }
  });

  test('(a) a 0644 file: refused 400 secret_file_refused naming the mode and the exact chmod 600 <path> to run', () => {
    assert.equal(J.wide.status, 400, `${J.wide.status} ${J.wide.text}`);
    assert.equal(J.wide.body.code, 'secret_file_refused');
    assert.match(J.wide.body.reason, /mode 644/, 'the mode');
    assert.equal(J.wide.body.what_to_do, `Run chmod 600 '${J.wideFile}', then register it again: POST /v1/setup/deploy-secrets {"ref": "deploy/kube_wide", "path": "${J.wideFile}", "format": "kubeconfig"}.`);
    assert.ok(!J.wide.text.includes(TOKEN));
  });

  test('(a) a path under the engine home, or a symbolic link: refused 400 secret_file_refused naming the reason', () => {
    for (const [what, r, why] of [['a file under the engine home', J.inHome, /under the engine home/], ['a symbolic link', J.link, /symbolic link/]]) {
      assert.equal(r.status, 400, `${what}: ${r.status} ${r.text}`);
      assert.equal(r.body.code, 'secret_file_refused', what);
      assert.match(r.body.reason, why, `${what}: ${r.body.reason}`);
      assert.ok(!r.text.includes(TOKEN));
    }
  });

  test('(b) the listing: refs, paths, context names and expires_at; never a value', () => {
    assert.equal(J.list.status, 200, J.list.text);
    const byRef = Object.fromEntries(J.list.body.secrets.map((s) => [s.ref, s]));
    assert.deepEqual(Object.keys(byRef).sort(), ['deploy/kube_later', 'deploy/kube_ok', 'deploy/kube_soon'], 'the refused files were not registered');
    for (const s of Object.values(byRef)) {
      assert.ok('path' in s && 'contexts' in s && 'expires_at' in s, JSON.stringify(s));
      assert.deepEqual(s.contexts, ['alpha-ctx', 'somewhere-else']);
    }
    assert.equal(byRef['deploy/kube_ok'].path, J.okFile);
    assert.equal(byRef['deploy/kube_ok'].expires_at, null, 'a token that is not a JWT has no expiry');
    assert.equal(byRef['deploy/kube_soon'].expires_at, new Date(J.soonExp * 1000).toISOString());
  });

  test('(e) the expiry from the exp claim, read in memory: expires_at and expires_in_days; "rotate" under 14 days; none at ninety; null for a token that is not a JWT', () => {
    const soon = J.soon.body.secret;
    assert.equal(soon.expires_at, new Date(J.soonExp * 1000).toISOString());
    assert.equal(soon.expires_in_days, 10);
    assert.match(soon.warning ?? '', /rotate/);
    const later = J.later.body.secret;
    assert.equal(later.expires_at, new Date(J.laterExp * 1000).toISOString());
    assert.equal(later.expires_in_days, 90);
    assert.equal(later.warning, null);
    assert.deepEqual([J.ok.body.secret.expires_at, J.ok.body.secret.expires_in_days, J.ok.body.secret.warning], [null, null, null]);
  });

  test('(e) the connection check and the environment read say "rotate" under the threshold, with the expiry; the plain token has none', () => {
    for (const [what, c] of [['the read', J.soonRead.credential], ['the check', J.soonCheck.body.credential]]) {
      assert.deepEqual(Object.keys(c).sort(), KUBERNETES.credential_keys, what);
      assert.equal(c.state, 'ok', what);
      assert.equal(c.expires_at, new Date(J.soonExp * 1000).toISOString(), what);
      assert.equal(c.expires_in_days, 10, what);
      assert.match(c.warning ?? '', /rotate/, what);
    }
    assert.equal(J.soonCheck.status, 200, J.soonCheck.text);
    assert.equal(J.soonCheck.body.failure, null, J.soonCheck.text);
    for (const c of [J.plainRead.credential, J.plainCheck.body.credential]) assert.deepEqual([c.state, c.expires_at, c.expires_in_days, c.warning], ['ok', null, null, null]);
  });
});

// The four ways a credential stops being usable, across a restart, on a
// static page built to its phase's completion and ready to deploy.
describe('M619 (c), (d) a credential missing, unreadable, expired or rejected blocks its location, never the engine', () => {
  const shared = sharedFixture();
  const J = {};
  const REFS = { alpha: 'kube_gone', mode: 'kube_mode', old: 'kube_old', revoked: 'kube_revoked' };
  before(async () => {
    const { fx, kube } = await kubeFixture(shared.context, { secretFile: false });
    Object.assign(J, { fx, kube });
    J.files = {};
    for (const [env, ref] of Object.entries(REFS)) {
      J.files[env] = writeKubeconfig(join(fx.root, 'secrets', `${ref}.kubeconfig`), kubeconfigYaml({ token: env === 'old' ? jwt(now() + 30 * DAY) : `${TOKEN}-${env}` }));
      await registerKubeconfig(fx, `deploy/${ref}`, J.files[env]);
    }
    // The page, built; alpha configured in static mode on the cluster; the
    // engine's serving check applied and the candidate's checks run again,
    // until it is ready to deploy.
    const { p } = await pagePublished(fx, { name: 'pantry-k8s' });
    J.project = p.id;
    await pageBuilt(fx, p, { built: STATIC_PAGE_BUILT });
    await configure(fx.engine, p.id, 'alpha', kubeContent(kube, { location: { kubeconfig: `deploy/${REFS.alpha}` }, local_port: await freePort() }));
    const proposal = proposalsOf(fx.home, p.id).find((x) => x.proposed_by === 'engine');
    if (proposal) {
      const d = await openDecision(fx, p.id, 'check_correction_tightening', proposal.id, { max: 8 });
      await consume(fx, p.id, d, 'approve');
      await tickUntil(fx.engine, p.id, () => proposalsOf(fx.home, p.id).find((x) => x.id === proposal.id && x.status === 'applied'), { max: 8, what: "the engine's serving check applied" });
    }
    for (let i = 0; i < 10 && (await projectRead(fx, p.id)).build.deploy_readiness.state !== 'ready'; i++) {
      await recordChecks(fx, p.id);
      await tick(fx.engine, p.id);
    }
    for (const env of ['mode', 'old', 'revoked']) await configure(fx.engine, p.id, env, kubeContent(kube, { location: { kubeconfig: `deploy/${REFS[env]}` }, local_port: await freePort() }));
    J.ready = (await projectRead(fx, p.id)).build.deploy_readiness;
    J.candidate = withStore(fx.home, (db) => db.prepare('SELECT "id" FROM "candidates" WHERE "project" = ? ORDER BY "seq" DESC').get(p.id).id);
    J.seqBefore = withStore(fx.home, (db) => db.prepare('SELECT MAX("seq") AS n FROM "events"').get().n);

    // Each made unusable, then the engine restarted.
    rmSync(J.files.alpha);
    chmodSync(J.files.mode, 0o644);
    writeFileSync(J.files.old, kubeconfigYaml({ token: jwt(now() - 3600) }));
    await fx.engine.stop();
    kube.setCluster({ unauthorized: true });
    J.engine = await fx.start({ env: { HOME: fx.userHome } });
    J.serves = await J.engine.get('/v1/engine');
    J.reads = {};
    for (const env of Object.keys(REFS)) J.reads[env] = (await envRead(J.engine, p.id, env)).credential;
    J.atStart = blockedEvents(fx.home).filter((e) => e.seq > J.seqBefore && e.call === 'start');
    J.readiness = (await projectRead(fx, p.id)).build.deploy_readiness;
    // The revoked token: the server answers 401 at the first call that reaches it.
    J.firstRevoked = await J.engine.post(`/v1/projects/${p.id}/environments/revoked/connection-check`, {});
    J.reads.revoked = (await envRead(J.engine, p.id, 'revoked')).credential;

    // (d) every call against each blocked location.
    J.calls = {};
    J.seqCalls = withStore(fx.home, (db) => db.prepare('SELECT MAX("seq") AS n FROM "events"').get().n);
    for (const env of Object.keys(REFS)) {
      const location = { name: 'mini', kubeconfig: `deploy/${REFS[env]}`, context: 'alpha-ctx', namespace: 'surety-alpha', qualification_namespace: 'surety-qual', allow_qualification: true };
      J.calls[env] = {
        deploy: await requestDeployment(J.engine, p.id, J.candidate, env),
        qualify: await J.engine.post('/v1/adapters/kubernetes/qualify', { location, kubectl: kube.pinned, images: IMAGES }),
        check: await J.engine.post(`/v1/projects/${p.id}/environments/${env}/connection-check`, {}),
        configure: await putConfig(J.engine, p.id, env, kubeContent(kube, { location: { kubeconfig: `deploy/${REFS[env]}` }, local_port: await freePort() })),
      };
    }
    J.refusalEvents = blockedEvents(fx.home).filter((e) => e.seq > J.seqCalls);
    J.deploys = withStore(fx.home, (db) => db.prepare(`SELECT COUNT(*) AS n FROM "operations" WHERE "project" = ? AND "kind" = 'deploy'`).get(p.id).n);
    J.writes = kube.calls().filter((c) => ['apply', 'delete', 'patch'].includes(c.argv.find((a) => !a.startsWith('--'))));

    // Readiness again with the alpha credential expired rather than missing.
    const expired = writeKubeconfig(join(fx.root, 'secrets', 'kube_gone-2.kubeconfig'), kubeconfigYaml({ token: jwt(now() - 60) }));
    J.reRegistered = await register(fx, `deploy/${REFS.alpha}`, expired);
    J.readinessExpired = (await projectRead(fx, p.id)).build.deploy_readiness;
  });
  after(() => shared.cleanup());

  const STATES = { alpha: 'missing', mode: 'unreadable', old: 'expired', revoked: 'rejected' };

  test('(c) ready before: the page built, alpha configured on the cluster', () => {
    assert.equal(J.ready.state, 'ready', JSON.stringify(J.ready));
  });

  test('(c) the engine starts and serves with every credential unusable', () => {
    assert.equal(J.serves.status, 200, J.serves.text);
  });

  test('(c) the environment read\'s credential: the state, ref, path, reason and the action naming the exact re-registration', () => {
    for (const [env, state] of Object.entries(STATES)) {
      const c = J.reads[env];
      assert.deepEqual(Object.keys(c).sort(), KUBERNETES.credential_keys, env);
      assert.equal(c.state, state, `${env}: ${JSON.stringify(c)}`);
      assert.equal(c.ref, `deploy/${REFS[env]}`);
      assert.equal(c.path, J.files[env]);
      assert.equal(typeof c.reason, 'string');
      assert.ok(c.action.includes(`POST /v1/setup/deploy-secrets {"ref": "deploy/${REFS[env]}", "path": "${J.files[env]}", "format": "kubeconfig"}`), `${env}: the exact re-registration (${c.action})`);
    }
    assert.match(J.reads.alpha.reason, /ENOENT|does not exist/);
    assert.ok(J.reads.mode.action.startsWith(`Run chmod 600 '${J.files.mode}'`), J.reads.mode.action);
    assert.match(J.reads.old.reason, /expired at/);
    assert.match(J.reads.revoked.reason, /rejected/);
  });

  test('(c) readiness for that environment names the credential: blocked while missing, and while expired', () => {
    for (const [r, state] of [[J.readiness, 'missing'], [J.readinessExpired, 'expired']]) {
      assert.equal(r.state, 'blocked', JSON.stringify(r));
      assert.equal(r.environment, 'alpha');
      assert.equal(r.credential?.state, state, JSON.stringify(r.credential));
      assert.equal(r.credential?.ref, `deploy/${REFS.alpha}`);
      assert.ok(r.reason.includes(`deploy/${REFS.alpha}`) && r.reason.includes(state), r.reason);
    }
    assert.equal(J.reRegistered.status, 200, J.reRegistered.text);
  });

  test('(c) nothing silent: one deploy.credential_blocked event at the start for each location blocked then, with its action', () => {
    const byRef = Object.fromEntries(J.atStart.map((e) => [e.ref, e]));
    for (const env of ['alpha', 'mode', 'old']) {
      const e = byRef[`deploy/${REFS[env]}`];
      assert.ok(e, `an event at start for ${env} (${JSON.stringify(J.atStart.map((x) => [x.ref, x.state]))})`);
      assert.equal(e.state, STATES[env]);
      assert.equal(e.action, J.reads[env].action);
      assert.equal(e.subject.project, J.project);
    }
    assert.match(J.fx.engine.proc.out.stderr, /"what":"deploy credential"/, 'and a log line at the start');
  });

  test('(c) rejected: learnt at the first call that reaches the server (401), said by that check, then by the read', () => {
    assert.equal(J.firstRevoked.status, 200, J.firstRevoked.text);
    assert.equal(J.firstRevoked.body.failure?.code, 'credential_rejected', J.firstRevoked.text);
    assert.equal(J.firstRevoked.body.credential.state, 'rejected');
    assert.equal(J.reads.revoked.state, 'rejected');
  });

  test('(d) a deployment, a qualification, a connection check and a configuration write against each blocked location: 409 credential_<state> with the read\'s action', () => {
    for (const [env, state] of Object.entries(STATES)) {
      for (const [call, r] of Object.entries(J.calls[env])) {
        assertRefused(r, 409, `credential_${state}`, `${call} against ${env}`);
        assert.equal(r.body.what_to_do, J.reads[env].action, `${env} ${call}: the same action`);
        assert.equal(r.body.subject.ref, `deploy/${REFS[env]}`);
        assert.equal(r.body.subject.state, state);
      }
    }
    assert.equal(J.deploys, 0, 'no deploy operation was made');
    assert.deepEqual(J.writes.map((c) => c.argv.join(' ')), [], 'nothing was written to the cluster');
  });

  test('(d) each refusal recorded: deploy.credential_blocked with its call', () => {
    for (const [env, state] of Object.entries(STATES)) {
      const calls = J.refusalEvents.filter((e) => e.ref === `deploy/${REFS[env]}`).map((e) => e.call).sort();
      assert.deepEqual(calls, ['configure', 'connection_check', 'deploy', 'qualify'], `${env}: ${JSON.stringify(calls)}`);
      assert.ok(J.refusalEvents.filter((e) => e.ref === `deploy/${REFS[env]}`).every((e) => e.state === state));
    }
    assertNoKubeconfig(J.refusalEvents.map((e) => [`event ${e.call}`, JSON.stringify(e)]), []);
  });
});
