// The operator's image step of the sandbox journey (a FIXTURE; Surety
// never builds or publishes an image): a disposable `registry:2` this
// script starts (127.0.0.1 only, on a docker network of its own, named
// with the caller's tag), and the ticket service's image built from a
// candidate's tree with `docker buildx build --load` and pushed to it,
// answering the digest mapping. Everything it makes is named with the tag
// and removed by exact name (removeAll).
//
// CLI:  node build.mjs --tag <tag> --tree <dir> --artifact <sha256:…> --version <v> [--registry 127.0.0.1:<port>]
//       prints {image_ref_local, digest, version, artifact_digest} as JSON.

import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const REGISTRY_IMAGE = 'registry:2';
// The registry host image references name inside the cluster (a docker
// network alias the k3s node resolves; registries.yaml marks it http).
export const REGISTRY_ALIAS = 'registry.k8sv2.test';

const run = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: 'utf8', timeout: 900_000, ...opts });
const must = (r, what) => {
  if (r.status !== 0) throw new Error(`${what} failed (exit ${r.status}): ${(r.stderr || r.stdout || '').slice(-2000)}`);
  return r.stdout;
};

// The registry:2 image by its digest (pulled once by its tag if absent).
export function registryImageByDigest() {
  let d = run('docker', ['image', 'inspect', '-f', '{{index .RepoDigests 0}}', REGISTRY_IMAGE]);
  if (d.status !== 0) {
    must(run('docker', ['pull', REGISTRY_IMAGE]), 'docker pull registry:2');
    d = run('docker', ['image', 'inspect', '-f', '{{index .RepoDigests 0}}', REGISTRY_IMAGE]);
  }
  const ref = must(d, 'inspect registry:2').trim();
  if (!/@sha256:[0-9a-f]{64}$/.test(ref)) throw new Error(`registry:2 has no repo digest (${ref})`);
  return ref;
}

// The docker network and the registry, named `${tag}-net-${suffix}` and
// `${tag}-registry-${suffix}`; the registry's API on 127.0.0.1 only.
export function startRegistry(tag, suffix) {
  const network = `${tag}-net-${suffix}`;
  const container = `${tag}-registry-${suffix}`;
  must(run('docker', ['network', 'create', network]), 'docker network create');
  const image = registryImageByDigest();
  must(run('docker', ['run', '-d', '--name', container, '--network', network, '--network-alias', REGISTRY_ALIAS, '-p', '127.0.0.1::5000', image]), 'docker run registry');
  const port = must(run('docker', ['port', container, '5000/tcp']), 'docker port').trim().split('\n')[0].split(':').pop();
  return { network, container, image, port: Number(port), local: `127.0.0.1:${port}`, host: `${REGISTRY_ALIAS}:5000`, url: `http://127.0.0.1:${port}` };
}

// The ticket image of `tree` (a candidate's files, src/ and package.json),
// labelled with its artifact digest and version, pushed; its digest.
export function buildAndPush({ tag, tree, artifact, version, registry }) {
  const ctx = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'ticket-ctx-'));
  try {
    must(run('cp', ['-a', `${tree}/.`, ctx]), 'copy the tree');
    rmSync(join(ctx, '.git'), { recursive: true, force: true });
    copyFileSync(join(HERE, 'Dockerfile'), join(ctx, 'Dockerfile'));
    const local = `${registry.local}/ticket:${tag}-${version}`;
    must(
      run('docker', ['buildx', 'build', '--load', '--platform', 'linux/amd64', '--provenance=false', '--sbom=false', '--build-arg', `SURETY_ARTIFACT_DIGEST=${artifact}`, '--build-arg', `SURETY_VERSION=${version}`, '-t', local, ctx]),
      `docker buildx build ${version}`,
    );
    const pushed = must(run('docker', ['push', local]), `docker push ${version}`);
    const digest = /digest: (sha256:[0-9a-f]{64})/.exec(pushed)?.[1];
    if (!digest) throw new Error(`docker push printed no digest: ${pushed.slice(-500)}`);
    return { local, digest, image_ref: `${registry.host}/ticket@${digest}`, version, artifact_digest: artifact };
  } finally {
    rmSync(ctx, { recursive: true, force: true });
  }
}

// Every thing named here removed by its exact name; what each removal said.
export function removeAll({ containers = [], networks = [], images = [], volumes = [] }) {
  const out = [];
  for (const c of containers) out.push(`docker rm -f ${c}: exit ${run('docker', ['rm', '-f', '-v', c]).status}`);
  for (const i of images) out.push(`docker rmi ${i}: exit ${run('docker', ['rmi', i]).status}`);
  for (const v of volumes) out.push(`docker volume rm ${v}: exit ${run('docker', ['volume', 'rm', v]).status}`);
  for (const n of networks) out.push(`docker network rm ${n}: exit ${run('docker', ['network', 'rm', n]).status}`);
  return out;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const arg = (k) => {
    const i = process.argv.indexOf(`--${k}`);
    return i < 0 ? null : process.argv[i + 1];
  };
  const tag = arg('tag');
  const tree = arg('tree');
  if (!tag || !tree || !existsSync(tree) || !arg('artifact') || !arg('version') || !arg('registry')) {
    console.error('usage: node build.mjs --tag <tag> --tree <dir> --artifact <sha256:…> --version <v> --registry 127.0.0.1:<port>');
    process.exit(2);
  }
  const local = arg('registry');
  const r = buildAndPush({ tag, tree, artifact: arg('artifact'), version: arg('version'), registry: { local, host: `${REGISTRY_ALIAS}:5000` } });
  console.log(JSON.stringify(r));
}
