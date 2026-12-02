// What a host runtime says its version is (row M648; DECISIONS item 71):
// `<runtime> --version`, run directly (no shell), with a fixed minimal
// environment and a timeout, for the local_service adapter's read of the
// runtimes a configuration may pin (deploy/host-runtimes.ts). The program is
// an interpreter found at a fixed candidate path of the host, never a file a
// session wrote. Nothing here runs a backend.

import { execFile } from 'node:child_process';

export const RUNTIME_VERSION_TIMEOUT_MS = 5000;

// Both streams (an interpreter prints its version on either), or why
// nothing was read: the error's code or signal, never a guessed version.
export function runtimeVersionOutput(path: string): Promise<{ output: string } | { error: string }> {
  return new Promise((resolve) => {
    execFile(
      path,
      ['--version'],
      { timeout: RUNTIME_VERSION_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: 64 * 1024, env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' } },
      (err, stdout, stderr) => {
        if (err) {
          const e = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null; code?: string | number | null };
          const why = e.killed ? `it did not answer within ${RUNTIME_VERSION_TIMEOUT_MS} ms` : e.signal ? `it ended on ${e.signal}` : e.code !== undefined && e.code !== null ? `it failed (${String(e.code)})` : `it failed (${e.message})`;
          resolve({ error: `${path} --version: ${why}` });
          return;
        }
        resolve({ output: `${String(stdout)}\n${String(stderr)}` });
      },
    );
  });
}
