// A deployment location's credential as a state of that location (the
// owner's ruling of 2026-10-29: "Missing or expired deployment credentials
// should block that location with an actionable explanation, not stop the
// whole engine or disappear silently").
//
// Pure: no filesystem, no held value. The main thread computes a reference's
// state (setup/deploy-secrets.ts credentialState: the registered file, the
// held value, the token's expiry, the API server's last answer) and hands
// it to the store worker's reads as data; a reference the main thread did
// not describe is `missing` (missingCredential), never ok by default.
//
//   ok          held, its token not past its expiry, not rejected
//   missing     not held: never registered, or its registered file is gone
//   unreadable  its registered file exists and cannot be used (its mode,
//               its owner, a link, not a kubeconfig, ...)
//   expired     held, and its ServiceAccount token's `exp` is past
//   rejected    held, and the API server answered 401 Unauthorized (or
//               treated the call as system:anonymous) for it
//
// Served: `state, ref, path, source, reason, action, expires_at,
// expires_in_days, warning`. Never the kubeconfig, the token or its claims.

export const CREDENTIAL_STATES = ['ok', 'missing', 'unreadable', 'expired', 'rejected'] as const;
export type CredentialStateName = (typeof CREDENTIAL_STATES)[number];

export interface CredentialState {
  state: CredentialStateName;
  ref: string;
  // The registered file's path (not a secret); null for a reference held
  // from --secret-file or never registered.
  path: string | null;
  source: 'registered_file' | 'secret_file_flag' | null;
  // Why it is not usable (null when ok).
  reason: string | null;
  // What the owner does about it (null when ok and not near expiry).
  action: string | null;
  // The earliest `exp` of the ServiceAccount tokens the kubeconfig holds,
  // read in memory from the JWT's payload; null when there is no token or
  // it is not a JWT with an `exp`.
  expires_at: string | null;
  // Whole days from now to expires_at (negative once past); null with it.
  expires_in_days: number | null;
  // Under ROTATE_WARNING_DAYS before expiry: "expires in N days: rotate".
  warning: string | null;
}

// The rotation warning threshold: from 14 days before the token's expiry
// the connection check, the environment read and the secret listing say
// "expires in N days: rotate it".
export const ROTATE_WARNING_DAYS = 14;

export const REGISTER = (ref: string, path: string | null): string =>
  `POST /v1/setup/deploy-secrets {"ref": "${ref}", "path": "${path ?? '<absolute path of the kubeconfig file, mode 600>'}", "format": "kubeconfig"}`;

// The new-token action of an expired or rejected credential.
export const NEW_TOKEN = (ref: string, path: string | null): string =>
  `Create a new token and register the file again: with the admin credential, kubectl -n <the ServiceAccount's namespace> create token <ServiceAccount> --duration=<lifetime> into a new kubeconfig file (mode 600; CREDENTIAL-LIFETIME-AND-ROTATION.md), then ${REGISTER(ref, path)}.`;

// A reference no one described: not held by this engine.
export function missingCredential(ref: string): CredentialState {
  return {
    state: 'missing',
    ref,
    path: null,
    source: null,
    reason: `the engine holds no kubeconfig for ${ref}: it was never registered, and no --secret-file named it at this start`,
    action: `Register the kubeconfig: ${REGISTER(ref, null)}.`,
    expires_at: null,
    expires_in_days: null,
    warning: null,
  };
}

// The kubeconfig a held deploy secret carries: one line of JSON, or the
// base64 of the kubeconfig file (a registered file is held as its base64);
// decoded in memory only.
export function kubeconfigText(held: string): string {
  const v = held.trim();
  if (v.startsWith('{')) return v;
  if (/^[A-Za-z0-9+/]+={0,2}$/.test(v)) {
    const text = Buffer.from(v, 'base64').toString('utf8');
    if (/\bclusters\b/.test(text) && /\bcontexts\b/.test(text)) return text;
  }
  return held;
}

// The earliest `exp` of the bearer tokens a kubeconfig holds, read from
// each JWT's payload in memory (a ServiceAccount bound token is a JWT); null
// when none is a JWT with a numeric `exp`. Nothing else of a token is kept.
export function tokenExpiry(text: string): Date | null {
  let earliest: number | null = null;
  for (const m of text.matchAll(/(?<![\w-])["']?token["']?\s*:\s*["']?([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]*)/g)) {
    try {
      const claims = JSON.parse(Buffer.from(m[2]!, 'base64url').toString('utf8')) as { exp?: unknown };
      if (typeof claims.exp === 'number' && Number.isFinite(claims.exp)) earliest = earliest === null ? claims.exp : Math.min(earliest, claims.exp);
    } catch {
      // not a JWT payload: no expiry read from it
    }
  }
  return earliest === null ? null : new Date(earliest * 1000);
}

// expires_at, expires_in_days and the warning for an expiry, at `now`.
export function expiryFacts(ref: string, path: string | null, exp: Date | null, now: number): { expires_at: string | null; expires_in_days: number | null; warning: string | null; past: boolean } {
  if (exp === null) return { expires_at: null, expires_in_days: null, warning: null, past: false };
  const ms = exp.getTime() - now;
  const days = Math.floor(ms / 86_400_000);
  const past = ms <= 0;
  const warning = !past && days < ROTATE_WARNING_DAYS ? `the token of ${ref} expires in ${days} day${days === 1 ? '' : 's'} (${exp.toISOString()}): rotate it. ${NEW_TOKEN(ref, path)}` : null;
  return { expires_at: exp.toISOString(), expires_in_days: days, warning, past };
}
