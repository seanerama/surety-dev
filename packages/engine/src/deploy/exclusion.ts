// Is a path of the revision outside the artifact's projection (SEAM.md
// §260)? An exclude names a file, or a directory and everything under it,
// with or without a final `/`; `.surety/` is never projected. Pure: the
// sealing (deploy/artifact.ts) and the deployment compatibility's start
// entry (deploy/compatibility.ts) apply the same rule.
export function excluded(path: string, exclude: readonly string[]): boolean {
  if (path === '.surety' || path.startsWith('.surety/')) return true;
  return exclude.some((e) => {
    const p = e.endsWith('/') ? e.slice(0, -1) : e;
    return path === p || path.startsWith(`${p}/`);
  });
}
