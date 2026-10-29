// Developer tests of the kubeconfig registered by its protected file (the
// owner's ruling of 2026-10-29: "Keep the existing single-line secret
// contract for this slice. Handle kubeconfig encoding internally; users
// should select a protected file rather than manually base64-encode it.
// Treat encoded content as a secret throughout."): the engine reads the
// file, refuses one that is not protected or not self-contained, holds its
// base64 as the one-line deploy secret, keeps only the path on disk, never
// answers a byte of it, and redacts the encoded whole and the credential
// values inside it.

import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { contextNames, credentialRefusal, credentialState, credentialStates, credentialValues, deploySecretStatus, kubeconfigShape, loadSavedDeploySecrets, registerDeploySecret, requireCredential } from '../../dist/setup/deploy-secrets.js';
import { heldSecret, holdSecret, redactText } from '../../dist/records/redact.js';
import { kubeconfigText } from '../../dist/deploy/adapters/kubernetes.js';

const TOKEN = 'eyJhbGciOiJSUzI1NiIsImtpZCI6InN5bnRoZXRpYy10ZXN0LXRva2VuIn0.synthetic-not-a-credential-0123456789';
const YAML = `apiVersion: v1
kind: Config
clusters:
- cluster:
    certificate-authority-data: LS0tLS1CRUdJTiBDRVJUSUZJQ0FURS0tLS0tCmZha2UKLS0tLS1FTkQgQ0VSVElGSUNBVEUtLS0tLQo=
    server: https://127.0.0.1:6443
  name: mini-k3s
contexts:
- context:
    cluster: mini-k3s
    namespace: surety-preview
    user: surety-deployer
  name: mini-k3s-surety
- name: "second ctx"
  context:
    cluster: mini-k3s
    user: surety-deployer
current-context: mini-k3s-surety
users:
- name: surety-deployer
  user:
    token: ${TOKEN}
`;

function fixture(t) {
  const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'kcf-'));
  const home = join(root, 'home');
  mkdirSync(home);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'mini-k3s-surety.kubeconfig');
  writeFileSync(path, YAML, { mode: 0o600 });
  return { root, home, path };
}

test('a kubeconfig file registered by its path: held as its base64 on one line, its contexts named, only the path kept on disk, no byte of it answered', (t) => {
  const f = fixture(t);
  const res = registerDeploySecret(f.home, { ref: 'deploy/mini_k3s_surety', path: f.path, format: 'kubeconfig' });
  assert.deepEqual(res.secret.contexts, ['mini-k3s-surety', 'second ctx']);
  assert.equal(res.secret.loaded, true);
  const held = heldSecret('deploy/mini_k3s_surety');
  assert.equal(held, Buffer.from(YAML).toString('base64'), 'the engine encoded it itself');
  assert.ok(!/[\r\n]/.test(held), 'one line: the deploy secret contract');
  assert.equal(kubeconfigText(held), YAML, 'decoded for a call only by the adapter');
  const manifest = join(f.home, 'deploy-secrets.json');
  assert.equal(statSync(manifest).mode & 0o777, 0o600);
  const text = readFileSync(manifest, 'utf8');
  assert.deepEqual(JSON.parse(text), [{ ref: 'deploy/mini_k3s_surety', path: f.path, format: 'kubeconfig' }]);
  for (const out of [text, JSON.stringify(res), JSON.stringify(deploySecretStatus(f.home))]) {
    assert.ok(!out.includes(TOKEN) && !out.includes(held) && !out.includes('LS0tLS1CRUdJTi'), 'no byte of the kubeconfig, encoded or not');
  }
  // Redacted everywhere the redactor runs: the encoded whole and the token in it.
  assert.equal(redactText(`a ${held} b`), 'a [REDACTED] b');
  assert.ok(!redactText(`kubectl said: token ${TOKEN}`).includes(TOKEN));
  const status = deploySecretStatus(f.home).secrets.find((s) => s.ref === 'deploy/mini_k3s_surety');
  assert.deepEqual(status, { ref: 'deploy/mini_k3s_surety', path: f.path, format: 'kubeconfig', source: 'registered_file', loaded: true, refused: null, contexts: ['mini-k3s-surety', 'second ctx'], state: 'ok', reason: null, action: null, expires_at: null, expires_in_days: null, warning: null });
});

test('at a start the registered file is read again; one that is no longer protected is held as nothing and said so, and a --secret-file reference is listed by name', (t) => {
  const f = fixture(t);
  registerDeploySecret(f.home, { ref: 'deploy/reload_me', path: f.path, format: 'kubeconfig' });
  assert.deepEqual(loadSavedDeploySecrets(f.home), []);
  chmodSync(f.path, 0o640);
  const refused = loadSavedDeploySecrets(f.home);
  assert.equal(refused.length, 1);
  assert.match(refused[0].refused, /mode 640/);
  const s = deploySecretStatus(f.home).secrets.find((x) => x.ref === 'deploy/reload_me');
  assert.equal(s.loaded, false);
  assert.match(s.refused, /mode 640/);
  holdSecret('deploy/from_flag', 'eyJvbmUtbGluZSI6dHJ1ZX0');
  const flag = deploySecretStatus(f.home).secrets.find((x) => x.ref === 'deploy/from_flag');
  assert.deepEqual(flag, { ref: 'deploy/from_flag', path: null, format: null, source: 'secret_file_flag', loaded: true, refused: null, contexts: null, state: 'ok', reason: null, action: null, expires_at: null, expires_in_days: null, warning: null });
  assert.equal(loadSavedDeploySecrets(f.home, ['deploy/reload_me']).length, 0, 'a --secret-file of the same reference wins');
});

test('refused: a value in place of a path, a file group or others may read, a link, a file under the engine home, not a kubeconfig, one that refers to other files, an unknown format', (t) => {
  const f = fixture(t);
  const code = (body) => {
    try {
      registerDeploySecret(f.home, body);
    } catch (err) {
      assert.ok(!JSON.stringify(err.body()).includes(TOKEN), 'no refusal carries the content');
      return err.code;
    }
    return null;
  };
  const ref = 'deploy/x';
  assert.equal(code({ ref, path: YAML, format: 'kubeconfig' }), 'secret_file_refused');
  assert.equal(code({ ref, value: YAML, format: 'kubeconfig' }), 'invalid_value');
  assert.equal(code({ ref, path: f.path, format: 'base64' }), 'invalid_value');
  assert.equal(code({ ref: 'backend/claude/api_key', path: f.path, format: 'kubeconfig' }), 'invalid_value');
  chmodSync(f.path, 0o644);
  assert.equal(code({ ref, path: f.path, format: 'kubeconfig' }), 'secret_file_refused');
  // Objection 228 (M619 (a)): 400 secret_file_refused naming the mode and the exact chmod to run.
  try {
    registerDeploySecret(f.home, { ref, path: f.path, format: 'kubeconfig' });
    assert.fail('refused');
  } catch (err) {
    assert.equal(err.status, 400);
    assert.match(err.reason, /its mode 644 lets group or others read/);
    assert.equal(err.whatToDo, `Run chmod 600 '${f.path}', then register it again: POST /v1/setup/deploy-secrets {"ref": "${ref}", "path": "${f.path}", "format": "kubeconfig"}.`);
  }
  chmodSync(f.path, 0o600);
  symlinkSync(f.path, join(f.root, 'link'));
  assert.equal(code({ ref, path: join(f.root, 'link'), format: 'kubeconfig' }), 'secret_file_refused');
  const inside = join(f.home, 'kc');
  writeFileSync(inside, YAML, { mode: 0o600 });
  assert.equal(code({ ref, path: inside, format: 'kubeconfig' }), 'secret_file_refused');
  const notKc = join(f.root, 'not');
  writeFileSync(notKc, 'just a token\n', { mode: 0o600 });
  assert.equal(code({ ref, path: notKc, format: 'kubeconfig' }), 'secret_file_refused');
  const refs = join(f.root, 'refs');
  writeFileSync(refs, YAML.replace(/certificate-authority-data: \S+/, 'certificate-authority: /etc/ca.crt'), { mode: 0o600 });
  assert.equal(code({ ref, path: refs, format: 'kubeconfig' }), 'secret_file_refused');
  assert.match(kubeconfigShape(readFileSync(refs, 'utf8')), /refers to other files \(certificate-authority\)/);
  assert.equal(heldSecret(ref), null, 'nothing was held');
});

test('context names and credential values are read without kubectl, from YAML and JSON', () => {
  assert.deepEqual(contextNames(YAML), ['mini-k3s-surety', 'second ctx']);
  assert.deepEqual(contextNames(JSON.stringify({ clusters: [], contexts: [{ name: 'a' }, { name: 'b' }] })), ['a', 'b']);
  assert.equal(contextNames('clusters: []\ncontexts: []\n'), null, 'none read: unknown, not empty');
  assert.deepEqual(credentialValues(YAML), [TOKEN]);
  assert.deepEqual(credentialValues(JSON.stringify({ users: [{ user: { token: TOKEN } }] })), [TOKEN]);
});

// ---- the owner's ruling of 2026-10-29: a missing or unusable credential blocks its location -----

test('a registered file gone, or no longer protected, at a start: the start goes on; the credential reads missing or unreadable with the action to take; registering it again makes it ok', async (t) => {
  const f = fixture(t);
  const ref = 'deploy/gone_file';
  registerDeploySecret(f.home, { ref, path: f.path, format: 'kubeconfig' });
  assert.equal(credentialState(f.home, ref).state, 'ok');
  // Mode wider than 0600: unreadable, the chmod to run.
  chmodSync(f.path, 0o644);
  assert.equal(loadSavedDeploySecrets(f.home).length, 1, 'answered, never thrown: the start goes on');
  const wide = credentialState(f.home, ref);
  assert.equal(wide.state, 'unreadable');
  assert.equal(wide.path, f.path);
  assert.match(wide.reason, /mode 644 lets group or others read/);
  assert.equal(wide.action, `Run chmod 600 '${f.path}', then register it again: POST /v1/setup/deploy-secrets {"ref": "${ref}", "path": "${f.path}", "format": "kubeconfig"}.`);
  // The file gone: missing, put it back or write a new one.
  rmSync(f.path);
  loadSavedDeploySecrets(f.home);
  const gone = credentialState(f.home, ref);
  assert.equal(gone.state, 'missing');
  assert.match(gone.reason, /does not exist \(ENOENT\)/);
  assert.match(gone.action, /^Put the kubeconfig file back at .* \(mode 600\) or write a new one, then register it again: POST \/v1\/setup\/deploy-secrets/);
  const listed = deploySecretStatus(f.home).secrets.find((x) => x.ref === ref);
  assert.deepEqual([listed.loaded, listed.state, listed.action], [false, 'missing', gone.action]);
  assert.equal(credentialStates(f.home)[ref].state, 'missing');
  // The refusal of a call on that location, recorded, with the same code and action.
  const recorded = [];
  await assert.rejects(requireCredential(f.home, ref, 'deploy', async (a) => recorded.push(a), { project: 'proj_x', environment: 'alpha' }), (err) => {
    assert.equal(err.status, 409);
    assert.equal(err.code, 'credential_missing');
    assert.equal(err.whatToDo, gone.action);
    assert.deepEqual(err.subject, { ref, state: 'missing', path: f.path, environment: 'alpha' });
    return true;
  });
  assert.deepEqual(recorded.map((r) => [r.ref, r.state, r.call, r.project, r.environment, r.action]), [[ref, 'missing', 'deploy', 'proj_x', 'alpha', gone.action]]);
  // Written again and registered: ok, and the call goes on.
  writeFileSync(f.path, YAML, { mode: 0o600 });
  assert.equal(registerDeploySecret(f.home, { ref, path: f.path, format: 'kubeconfig' }).secret.state, 'ok');
  assert.equal((await requireCredential(f.home, ref, 'deploy', async () => assert.fail('nothing recorded for an ok credential'))).state, 'ok');
  // Never registered, never held.
  const never = credentialState(f.home, 'deploy/never_seen');
  assert.equal(never.state, 'missing');
  assert.equal(never.source, null);
  assert.equal(credentialRefusal(never).code, 'credential_missing');
  for (const c of [wide, gone, never]) assert.ok(!JSON.stringify(c).includes(TOKEN));
});

test('a deploy-secrets.json that cannot be read refuses no start: one refused entry, and its references read unreadable', (t) => {
  const f = fixture(t);
  writeFileSync(join(f.home, 'deploy-secrets.json'), 'not json', { mode: 0o600 });
  const r = loadSavedDeploySecrets(f.home);
  assert.equal(r.length, 1);
  assert.equal(r[0].ref, null);
  assert.match(r[0].refused, /could not be read safely/);
  assert.equal(credentialState(f.home, 'deploy/any_ref').state, 'unreadable');
});
