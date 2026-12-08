// The service link of a post-deploy check bound to a kubernetes deployment
// (D4 §5.2; J8; SHAPES.md (kubernetes) §3): the same socket, bounds and log
// as local_service's link (deploy/service-host.ts `startLink`), relaying
// each connection to the frozen generation's pod through a `kubectl
// port-forward` the adapter starts for the link (lazily, at the first
// connection accepted) and ends when the link closes. Every connection is
// checked in the store first (`deploy.link_target`: the generation still
// current, its workload read running, its environment not being torn
// down); a tunnel is never retargeted.

import { lstatSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import net from 'node:net';
import { join, relative, sep } from 'node:path';

import { type Runtime, log } from '../runtime.js';
import { assertSocketPath } from '../socket-path.js';
import { KubernetesAdapter } from './adapters/kubernetes.js';
import { LINK_NAME, type LinkBinding, type LinkEntry, type LinkLimits, type ServiceLink, linkSocketName } from './service-host.js';

export async function startKubernetesLink(
  rt: Runtime,
  k: KubernetesAdapter,
  args: { execution: string; attempt: string; environment: string; generation: number; checkDomain: string; limits: LinkLimits; onLogBound?: () => void },
): Promise<ServiceLink> {
  const run = join(rt.home, 'run');
  mkdirSync(run, { recursive: true, mode: 0o700 });
  const path = assertSocketPath(join(run, linkSocketName(args.environment, args.generation, args.checkDomain)));
  const limits = args.limits;
  const first = await rt.read<{ ok: boolean; reason: string | null; binding: LinkBinding | null }>('deploy.link_target', { execution: args.execution });
  const binding: LinkBinding = first.binding ?? { execution: args.execution, round: '', operation: '', attempt: args.attempt, generation: args.generation, instance: null };
  const entries: LinkEntry[] = [];
  let logBytes = 0;
  let truncated = false;
  let active = 0;
  const open = new Set<net.Socket>();
  const closers = new Set<() => void>();
  let forward: Promise<{ port: number; end: () => Promise<void> } | null> | null = null;
  let closed = false;
  const tunnelPort = (): Promise<{ port: number; end: () => Promise<void> } | null> => {
    forward ??= k.podForward(args.environment, args.generation).then((pf) => {
      if ('why' in pf) {
        log('kubernetes link', new Error(pf.why), { execution: args.execution });
        forward = null;
        return null;
      }
      void pf.exited.then(() => {
        forward = null;
      });
      return { port: pf.port, end: () => KubernetesAdapter.end(pf.child, pf.exited) };
    });
    return forward;
  };
  const entry = (decision: LinkEntry['decision'], reason: string | null, limit: LinkEntry['limit'] = null): LinkEntry | null => {
    const e: LinkEntry = { ...binding, decision, reason, limit, opened_at: new Date().toISOString(), closed_at: null, ended: decision === 'refused' ? 'refused' : null, bytes_up: 0, bytes_down: 0 };
    const size = Buffer.byteLength(`${JSON.stringify({ ...e, closed_at: e.opened_at, ended: 'tunnel_max_seconds', bytes_up: 1e12, bytes_down: 1e12 })}\n`);
    if (truncated || logBytes + size > limits.logMaxBytes) {
      if (!truncated) {
        truncated = true;
        args.onLogBound?.();
      }
      return null;
    }
    logBytes += size;
    entries.push(e);
    return e;
  };
  const refuse = (client: net.Socket, reason: string, limit: LinkEntry['limit'] = null) => {
    entry('refused', reason, limit);
    client.destroy();
  };
  const server = await new Promise<net.Server>((resolve, reject) => {
    const srv = net.createServer((client) => {
      client.on('error', () => client.destroy());
      client.pause();
      if (truncated || closed) return void client.destroy();
      if (active >= limits.tunnelsMax) return refuse(client, 'tunnels_max', { key: 'service_link_tunnels_max', value: limits.tunnelsMax });
      active++;
      let released = false;
      const release = () => {
        if (!released) {
          released = true;
          active--;
        }
      };
      open.add(client);
      client.on('close', () => {
        open.delete(client);
        release();
      });
      void (async () => {
        const now = await rt.read<{ ok: boolean; reason: string | null }>('deploy.link_target', { execution: args.execution }).catch(() => ({ ok: false, reason: 'unread' }));
        if (client.destroyed) return release();
        if (!now.ok) return refuse(client, now.reason ?? 'refused');
        const fwd = await Promise.race([tunnelPort(), new Promise<null>((r) => setTimeout(() => r(null), limits.connectTimeoutMs))]);
        if (fwd === null) return refuse(client, 'connect_timeout', { key: 'service_link_connect_timeout', value: limits.connectTimeoutMs / 1000 });
        const up = net.connect({ host: '127.0.0.1', port: fwd.port });
        const connected = await new Promise<boolean>((r) => {
          const t = setTimeout(() => r(false), limits.connectTimeoutMs);
          up.once('connect', () => {
            clearTimeout(t);
            r(true);
          });
          up.once('error', () => {
            clearTimeout(t);
            r(false);
          });
        });
        if (!connected || client.destroyed) {
          up.destroy();
          if (!client.destroyed) refuse(client, 'connect_timeout', { key: 'service_link_connect_timeout', value: limits.connectTimeoutMs / 1000 });
          return;
        }
        const e = entry('accepted', null);
        if (e === null) {
          up.destroy();
          client.destroy();
          return;
        }
        open.add(up);
        let done = false;
        const close = (ended: string, limit: LinkEntry['limit'] = null) => {
          if (done) return;
          done = true;
          clearTimeout(lifetime);
          closers.delete(stop);
          e.closed_at = new Date().toISOString();
          e.ended = ended;
          if (limit) e.limit = limit;
          client.destroy();
          up.destroy();
          open.delete(up);
        };
        const stop = () => close('link_closed');
        closers.add(stop);
        const lifetime = setTimeout(() => close('tunnel_max_seconds', { key: 'service_link_tunnel_max_seconds', value: limits.tunnelMaxMs / 1000 }), limits.tunnelMaxMs);
        lifetime.unref?.();
        const buffer = { key: 'service_link_buffer_max_bytes', value: limits.bufferMaxBytes };
        client.on('data', (chunk: Buffer) => {
          e.bytes_up += chunk.length;
          up.write(chunk);
          if (up.writableLength > limits.bufferMaxBytes) close('buffer_max', buffer);
        });
        up.on('data', (chunk: Buffer) => {
          e.bytes_down += chunk.length;
          client.write(chunk);
          if (client.writableLength > limits.bufferMaxBytes) close('buffer_max', buffer);
        });
        client.on('end', () => up.end());
        up.on('end', () => client.end());
        client.on('close', () => close('closed'));
        up.on('close', () => close('closed'));
        up.on('error', () => close('closed'));
        client.resume();
      })().catch((err) => {
        log('kubernetes link', err, { execution: args.execution });
        client.destroy();
      });
    });
    srv.once('error', reject);
    srv.listen(path, () => resolve(srv));
  });
  const shut = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    server.close();
    for (const c of [...closers]) c();
    for (const c of open) c.destroy();
    const f = forward;
    forward = null;
    const got = f ? await f.catch(() => null) : null;
    if (got) await got.end();
    try {
      const base = realpathSync(run);
      const real = realpathSync(path);
      const rel = relative(base, real);
      if (rel !== '' && !rel.includes(sep) && LINK_NAME.test(rel) && lstatSync(real).isSocket()) rmSync(real, { force: true });
    } catch {
      // gone
    }
  };
  const unregister = k.registerLink({ close: shut });
  return {
    path,
    close: () => {
      unregister();
      void shut().catch((err) => log('kubernetes link', err, { execution: args.execution }));
    },
    entries: () => entries,
    truncated: () => truncated,
    dropTunnels: () => {
      for (const c of [...closers]) c();
    },
  };
}
