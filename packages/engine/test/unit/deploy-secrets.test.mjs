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

import { contextNames, credentialValues, deploySecretStatus, kubeconfigShape, loadSavedDeploySecrets, registerDeploySecret } from '../../dist/setup/deploy-secrets.js';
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
  assert.deepEqual(status, { ref: 'deploy/mini_k3s_surety', path: f.path, format: 'kubeconfig', source: 'registered_file', loaded: true, refused: null, contexts: ['mini-k3s-surety', 'second ctx'] });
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
  assert.deepEqual(flag, { ref: 'deploy/from_flag', path: null, format: null, source: 'secret_file_flag', loaded: true, refused: null, contexts: null });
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
