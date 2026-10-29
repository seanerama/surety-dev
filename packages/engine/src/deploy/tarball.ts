// A deterministic tar.gz of a sealed artifact (the kubernetes adapter's
// image path, SHAPES.md §3: the artifact delivered inside a ConfigMap). The
// archive is built from the artifact's manifest, never from a directory
// listing: one ustar entry per manifest entry, in the manifest's order,
// each preceded by the directories it needs (each once, in first-use
// order), every header with mtime 0, uid and gid 0, no user or group name,
// mode 0644 (0755 for the executable class and for directories); each
// file's bytes are checked against the manifest's size and SHA-256 as they
// are read, so the archive is the sealed artifact or nothing. The gzip
// stream is zlib's at level 9 with no name and mtime 0, so the same
// artifact gives the same bytes on the same engine.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

import type { ManifestEntry } from './artifact.js';

const BLOCK = 512;

function header(name: string, mode: number, size: number, type: '0' | '5'): Buffer {
  const h = Buffer.alloc(BLOCK, 0);
  let base = name;
  let prefix = '';
  if (Buffer.byteLength(name) > 100) {
    // ustar: split at a '/' so the name fits in 100 bytes and the prefix in 155.
    const parts = name.split('/');
    let i = parts.length - 1;
    for (; i > 0; i--) {
      const p = parts.slice(0, i).join('/');
      const n = parts.slice(i).join('/');
      if (Buffer.byteLength(n) <= 100 && Buffer.byteLength(p) <= 155) {
        prefix = p;
        base = n;
        break;
      }
    }
    if (i === 0) throw new Error(`${JSON.stringify(name)} is too long for a ustar header`);
  }
  h.write(base, 0, 100, 'utf8');
  h.write(`${mode.toString(8).padStart(7, '0')}\0`, 100, 8, 'ascii');
  h.write('0000000\0', 108, 8, 'ascii');
  h.write('0000000\0', 116, 8, 'ascii');
  h.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
  h.write('00000000000\0', 136, 12, 'ascii');
  h.write('        ', 148, 8, 'ascii');
  h.write(type, 156, 1, 'ascii');
  h.write('ustar\0', 257, 6, 'ascii');
  h.write('00', 263, 2, 'ascii');
  h.write(prefix, 345, 155, 'utf8');
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return h;
}

const pad = (n: number): Buffer => Buffer.alloc((BLOCK - (n % BLOCK)) % BLOCK, 0);

// The tar of the files at `root` that `manifest` names, checked against it.
export function tarOfManifest(root: string, manifest: readonly ManifestEntry[]): Buffer {
  const parts: Buffer[] = [];
  const dirs = new Set<string>();
  for (const [path, type, mode, size, sha256] of manifest) {
    if (type !== 'file' || path === '' || path.startsWith('/') || path.split('/').some((s) => s === '' || s === '.' || s === '..')) throw new Error(`${JSON.stringify(path)} is not a manifest path`);
    const segs = path.split('/');
    for (let i = 1; i < segs.length; i++) {
      const d = segs.slice(0, i).join('/');
      if (dirs.has(d)) continue;
      dirs.add(d);
      parts.push(header(`${d}/`, 0o755, 0, '5'));
    }
    const bytes = readFileSync(join(root, path));
    if (bytes.length !== size || createHash('sha256').update(bytes).digest('hex') !== sha256) throw new Error(`${path} is not the manifest's bytes`);
    parts.push(header(path, mode === '100755' ? 0o755 : 0o644, bytes.length, '0'), bytes, pad(bytes.length));
  }
  parts.push(Buffer.alloc(BLOCK * 2, 0));
  return Buffer.concat(parts);
}

// The tar, gzipped: the bytes the ConfigMap carries.
export function tarGzOfManifest(root: string, manifest: readonly ManifestEntry[]): Buffer {
  return gzipSync(tarOfManifest(root, manifest), { level: 9 });
}
