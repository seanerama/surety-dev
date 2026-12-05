// The kubectl runner: the one place the engine starts `kubectl`, for the
// `kubernetes` deployment adapter (deploy/adapters/kubernetes.ts; SHAPES.md
// §§1, 3, 4). It sits in invoke/, the choke point, beside the other host
// tools the engine starts; it runs nothing but the pinned kubectl the
// caller names by absolute path.
//
// Every call: an argument array and never a shell; a constructed
// environment (PATH of the system directories, LANG, and HOME a private
// directory under the engine home's run/, so nothing of the user's
// ~/.kube is read or written and KUBECONFIG is never inherited); a
// deadline and an output bound, past either of which the child is killed
// through its own handle; optional standard input. The caller passes
// `--kubeconfig <file> --context <context>` on every call (the adapter's
// `kubectl()`), so the current context of any kubeconfig is never used.
//
// A long-running child (`kubectl port-forward`, the relay and the identity
// read) is started by `startKubectl` and ended only through its handle.

import { type ChildProcess, spawn } from 'node:child_process';

const SYSTEM_DIRS = ['/usr/local/sbin', '/usr/local/bin', '/usr/sbin', '/usr/bin', '/sbin', '/bin'];

// `aborted`: the caller's signal ended the call (the engine stopping, an
// effect's own deadline): the engine's interruption, never the cluster's
// answer, so never read as cluster_unreachable.
export type KubectlFailure = 'unavailable' | 'deadline' | 'output_exceeded' | 'aborted';
export type KubectlResult = { ok: true; code: number; stdout: string; stderr: string } | { ok: false; failure: KubectlFailure; detail: string };

export const kubectlEnv = (home: string): Record<string, string> => ({ PATH: SYSTEM_DIRS.join(':'), LANG: 'C.UTF-8', HOME: home });

// One bounded call. Never throws.
export function runKubectl(
  path: string,
  args: string[],
  opts: { home: string; timeoutMs: number; outputBytes: number; signal?: AbortSignal | undefined; input?: string | Buffer },
): Promise<KubectlResult> {
  if (!path.startsWith('/')) return Promise.resolve({ ok: false, failure: 'unavailable', detail: 'kubectl is not named by an absolute path' });
  if (opts.signal?.aborted) return Promise.resolve({ ok: false, failure: 'aborted', detail: 'the call was interrupted before it started' });
  return new Promise((resolve) => {
    const ctl = new AbortController();
    const abort = () => ctl.abort();
    opts.signal?.addEventListener('abort', abort, { once: true });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let bytes = 0;
    let why: KubectlFailure | null = null;
    let child: ChildProcess;
    try {
      child = spawn(path, args, { env: kubectlEnv(opts.home), stdio: [opts.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'], signal: ctl.signal, killSignal: 'SIGKILL' });
    } catch (e) {
      opts.signal?.removeEventListener('abort', abort);
      resolve({ ok: false, failure: 'unavailable', detail: (e as Error).message });
      return;
    }
    const timer = setTimeout(() => {
      why = 'deadline';
      ctl.abort();
    }, Math.max(1, opts.timeoutMs));
    const take = (chunk: Buffer, into: Buffer[]) => {
      bytes += chunk.length;
      if (bytes > opts.outputBytes) {
        why = 'output_exceeded';
        ctl.abort();
        return;
      }
      into.push(chunk);
    };
    child.stdout!.on('data', (c: Buffer) => take(c, out));
    child.stderr!.on('data', (c: Buffer) => take(c, err));
    if (opts.input !== undefined && child.stdin) {
      child.stdin.on('error', () => undefined);
      child.stdin.end(opts.input);
    }
    let settled = false;
    child.on('error', (e) => {
      if (settled) return;
      if ((e as NodeJS.ErrnoException).code === 'ABORT_ERR') return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', abort);
      resolve({ ok: false, failure: 'unavailable', detail: e.message });
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', abort);
      if (why !== null || opts.signal?.aborted) return resolve({ ok: false, failure: why ?? 'aborted', detail: `kubectl ${args.find((a) => !a.startsWith('-')) ?? ''}: ${why ?? 'interrupted by its caller'}` });
      resolve({ ok: true, code: code ?? -1, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') });
    });
  });
}

// A long-running kubectl (port-forward): its standard output and error
// piped to the caller, nothing on its input. Ended only through the handle.
export function startKubectl(path: string, args: string[], opts: { home: string }): ChildProcess {
  if (!path.startsWith('/')) throw new Error('kubectl is not named by an absolute path');
  return spawn(path, args, { env: kubectlEnv(opts.home), stdio: ['ignore', 'pipe', 'pipe'] });
}
