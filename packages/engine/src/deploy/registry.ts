// The registry read of an image the operator built and published (the M7
// plan §3n M656; the director brief's deliverable 2): the engine resolves an
// image reference pinned by digest against the registry the kubernetes
// location names, over the registry's HTTP API (GET /v2/<name>/manifests/
// <digest>, then the config blob), with no docker or skopeo. The bytes
// served are checked against the digest (a registry is content addressed:
// a manifest that does not hash to its digest is not that image). Nothing
// is pulled, pushed, tagged or deleted; no credential is sent.
//
// What it reads: the manifest digest (the reference's own), the config's
// labels `io.surety.artifact_digest` and `io.surety.version`. An image
// index (several platforms) is followed to its linux/amd64 manifest for the
// labels; the digest recorded stays the reference's.

import { createHash } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';

export const LABEL_ARTIFACT = 'io.surety.artifact_digest';
export const LABEL_VERSION = 'io.surety.version';

const ACCEPT = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');
const MAX_BYTES = 4 * 1024 * 1024;

export type RegistryFailure = { code: 'registry_unreachable' | 'image_not_found' | 'manifest_invalid'; reason: string };
export interface ImageRead {
  image_digest: string;
  config_digest: string | null;
  labels: Record<string, string>;
}

function get(url: string, accept: string, timeoutMs: number): Promise<{ status: number; body: Buffer; type: string | null } | { error: string }> {
  return new Promise((resolve) => {
    let u: URL;
    try {
      u = new URL(url);
    } catch (err) {
      resolve({ error: (err as Error).message });
      return;
    }
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request(u, { method: 'GET', headers: { accept }, timeout: timeoutMs, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      let n = 0;
      res.on('data', (c: Buffer) => {
        n += c.length;
        if (n > MAX_BYTES) {
          req.destroy(new Error(`more than ${MAX_BYTES} bytes`));
          return;
        }
        chunks.push(c);
      });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks), type: typeof res.headers['content-type'] === 'string' ? res.headers['content-type'] : null }));
      res.on('error', (err) => resolve({ error: err.message }));
    });
    req.on('timeout', () => req.destroy(new Error(`no answer within ${timeoutMs} ms`)));
    req.on('error', (err) => resolve({ error: err.message }));
    req.end();
  });
}

const sha256 = (b: Buffer): string => `sha256:${createHash('sha256').update(b).digest('hex')}`;

async function manifest(base: string, repository: string, digest: string, timeoutMs: number): Promise<{ doc: Record<string, unknown> } | RegistryFailure> {
  const r = await get(`${base}/v2/${repository}/manifests/${digest}`, ACCEPT, timeoutMs);
  if ('error' in r) return { code: 'registry_unreachable', reason: `GET ${base}/v2/${repository}/manifests/${digest} failed: ${r.error}` };
  if (r.status === 404) return { code: 'image_not_found', reason: `the registry at ${base} has no manifest ${digest} for ${repository}` };
  if (r.status !== 200) return { code: 'registry_unreachable', reason: `GET ${base}/v2/${repository}/manifests/${digest} answered ${r.status}` };
  if (sha256(r.body) !== digest) return { code: 'manifest_invalid', reason: `the manifest served for ${digest} hashes to ${sha256(r.body)}` };
  try {
    const doc = JSON.parse(r.body.toString('utf8')) as Record<string, unknown>;
    if (typeof doc !== 'object' || doc === null) throw new Error('not an object');
    return { doc };
  } catch (err) {
    return { code: 'manifest_invalid', reason: `the manifest ${digest} is not JSON (${(err as Error).message})` };
  }
}

// The image `<registry host>/<repository>@<digest>` read at `base` (the
// location's registry URL).
export async function readImage(base: string, repository: string, digest: string, timeoutMs = 10_000): Promise<{ ok: ImageRead } | { failed: RegistryFailure }> {
  const top = await manifest(base, repository, digest, timeoutMs);
  if ('code' in top) return { failed: top };
  let doc = top.doc;
  if (Array.isArray(doc.manifests)) {
    const pick = (doc.manifests as { digest?: unknown; platform?: { os?: unknown; architecture?: unknown } }[]).find((m) => m.platform?.os === 'linux' && m.platform?.architecture === 'amd64' && typeof m.digest === 'string');
    if (!pick) return { failed: { code: 'manifest_invalid', reason: `the image index ${digest} names no linux/amd64 manifest` } };
    const inner = await manifest(base, repository, pick.digest as string, timeoutMs);
    if ('code' in inner) return { failed: inner };
    doc = inner.doc;
  }
  const config = (doc.config as { digest?: unknown } | undefined)?.digest;
  if (typeof config !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(config)) return { ok: { image_digest: digest, config_digest: null, labels: {} } };
  const blob = await get(`${base}/v2/${repository}/blobs/${config}`, 'application/json, */*', timeoutMs);
  if ('error' in blob || blob.status !== 200 || sha256(blob.body) !== config) return { ok: { image_digest: digest, config_digest: config, labels: {} } };
  let labels: Record<string, string> = {};
  try {
    const c = JSON.parse(blob.body.toString('utf8')) as { config?: { Labels?: Record<string, unknown> | null } };
    for (const [k, v] of Object.entries(c.config?.Labels ?? {})) if (typeof v === 'string') labels[k] = v;
  } catch {
    labels = {};
  }
  return { ok: { image_digest: digest, config_digest: config, labels } };
}
