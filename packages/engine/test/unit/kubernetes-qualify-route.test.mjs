// The kubernetes adapter qualification through its route on the kernel lane
// (the console's finding K3, 2026-10-29): POST /v1/adapters/kubernetes/qualify
// runs D4 §2.6's nine cases for real against the FAKE kubectl
// (fixtures/kubernetes/fake-kubectl.mjs; no cluster, no kubeconfig of the
// user's) in the owner-made qualification namespace, and its answer has the
// form the route family answers for local_service (the same transition,
// qualificationAnswer; the acceptance harness's assertAnswerForm): {qualified,
// adapter, adapter_version, adapter_qualification, cases[9] in D4's order,
// evidence, environment, qualification_run}; the answer is the run's result,
// never `{run}`. No namespace is created or deleted; the run's objects are
// removed and the namespace and a foreign object stay.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { scriptedEngine } from '../acceptance/harness/runs.mjs';
import { ADAPTER_CASES } from '../acceptance/harness/deploy/qualify.mjs';
import { requestLong } from '../acceptance/harness/deploy/host.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const sha = (b) => createHash('sha256').update(b).digest('hex');
const SERVER = 'https://10.20.30.40:6443';
const KS_UID = '1b4e28ba-2fa1-11d2-883f-0016d3cca427';
const CA = Buffer.from('-----BEGIN CERTIFICATE-----\nZmFrZSBjYQ==\n-----END CERTIFICATE-----\n');
const D = (c) => `sha256:${c.repeat(64)}`;
const IMAGES = { init: `docker.io/library/busybox:1.37@${D('a')}`, runtime: `docker.io/library/node:22-alpine@${D('b')}` };
// The keys of the qualify route's answer (store/transitions/deploy.ts
// qualificationAnswer), the same for every adapter of the route family.
const ANSWER_KEYS = ['adapter', 'adapter_qualification', 'adapter_version', 'cases', 'environment', 'evidence', 'qualification_run', 'qualified'];

test('POST /v1/adapters/kubernetes/qualify runs the nine cases against the fake kubectl in the owner-made namespace and answers in local_service\'s form', { timeout: 900_000 }, async (t) => {
  const fx = await scriptedEngine(t, { start: false });
  const bin = join(fx.root, 'kb');
  mkdirSync(bin);
  const kubectl = join(bin, 'kubectl');
  writeFileSync(kubectl, `#!${process.execPath}\n${readFileSync(join(root, 'test', 'unit', 'fixtures', 'kubernetes', 'fake-kubectl.mjs'), 'utf8')}`);
  chmodSync(kubectl, 0o755);
  writeFileSync(
    join(bin, 'scenario.json'),
    JSON.stringify({
      clusters: { [SERVER]: { uid: KS_UID, version: 'v1.36.5+k3s1', reachable: true, username: 'system:serviceaccount:surety-preview:surety-deployer' } },
      namespaces: { 'kube-system': KS_UID, 'surety-preview': 'a1a1a1a1-0000-0000-0000-000000000000', 'surety-qualification': 'b2b2b2b2-0000-0000-0000-000000000000' },
      rollout: 'available',
      started_at: '2026-10-29T06:00:00Z',
    }),
  );
  writeFileSync(join(bin, 'state.json'), JSON.stringify({ objects: [{ namespace: 'surety-qualification', kind: 'ConfigMap', name: 'someone-elses', uid: '77777777-7777-7777-7777-777777777777', labels: { app: 'theirs' }, annotations: {} }], pods: [], seq: 0 }));
  const kubeconfig = join(fx.root, 'kubeconfig.json');
  writeFileSync(
    kubeconfig,
    JSON.stringify({
      clusters: [{ name: 'alpha', cluster: { server: SERVER, 'certificate-authority-data': CA.toString('base64') } }],
      contexts: [{ name: 'mini-k3s-surety', context: { cluster: 'alpha', user: 'deployer' } }],
      users: [{ name: 'deployer', user: { token: 'fake-token' } }],
    }),
    { mode: 0o600 },
  );
  await fx.start({ args: ['--secret-file', `deploy/kube_alpha=${kubeconfig}`] });
  const location = { name: 'mini', kubeconfig: 'deploy/kube_alpha', context: 'mini-k3s-surety', namespace: 'surety-preview', qualification_namespace: 'surety-qualification', allow_qualification: true };
  const res = await requestLong(fx.engine, 'POST', '/v1/adapters/kubernetes/qualify', { location, kubectl: { path: kubectl, sha256: sha(readFileSync(kubectl)) }, images: IMAGES }, 840_000);
  assert.equal(res.status, 200, res.text);
  const body = res.body;
  console.log(`# qualified ${body.qualified} adapter_qualification ${body.adapter_qualification}`);
  for (const c of body.cases ?? []) console.log(`# case ${c.case}: ${c.result} / ${c.control}${c.result !== 'passed' ? ` ${JSON.stringify(c.detail).slice(0, 300)}` : ''}`);
  // The route family's form (local_service's: the acceptance harness's assertAnswerForm, adapter aside).
  assert.deepEqual(Object.keys(body).sort(), ANSWER_KEYS, 'the answer is the run\'s result, as local_service\'s, not {run}');
  assert.equal(typeof body.qualified, 'boolean');
  assert.equal(body.adapter, 'kubernetes');
  assert.equal(body.adapter_version, '1');
  assert.deepEqual(body.cases.map((c) => c.case), [...ADAPTER_CASES], 'D4 §2.6\'s nine cases, in order');
  for (const c of body.cases) assert.deepEqual(Object.keys(c).sort(), ['case', 'control', 'detail', 'result'], `case ${c.case} carries result, control and detail`);
  assert.match(body.environment ?? '', /^env_[0-9A-HJKMNP-TV-Z]{26}$/);
  assert.match(body.qualification_run ?? '', /^aqr_/);
  if (body.qualified) {
    assert.match(body.adapter_qualification ?? '', /^aq_/);
    assert.match(body.evidence ?? '', /^rec_/);
  } else assert.equal(body.adapter_qualification, null);
  // Every case was run and judged here (none left not_exercised by the fake).
  assert.deepEqual(body.cases.filter((c) => c.result === 'not_exercised').map((c) => c.case), []);
  // The namespace is the owner's: never created or deleted; the run's objects gone, a foreign one left.
  const calls = readFileSync(join(bin, 'calls.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(!calls.some((c) => /kind: Namespace/.test(c.stdin) || c.argv.some((a) => /^\/api\/v1\/namespaces\/[^/]+$/.test(a))), 'no namespace made or deleted');
  const after = JSON.parse(readFileSync(join(bin, 'state.json'), 'utf8'));
  assert.deepEqual(after.objects.map((o) => `${o.namespace}/${o.kind}/${o.name}`), ['surety-qualification/ConfigMap/someone-elses']);
});
