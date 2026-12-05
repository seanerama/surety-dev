# 228: M619 (a) expects 422 for a 0644 kubeconfig (naming the chmod) and for a path outside the owner's protected directory; the engine answers 400 `secret_file_refused`, with no chmod, and has no "owner's protected directory"

Row: M619
Test: packages/engine/test/acceptance/M619-deployment-credentials.test.mjs, suite "M619 (a), (b), (e) registration by a protected file, the listing, and the token's expiry", cases "(a) a 0644 file: 422 naming the mode and the chmod" and "(a) a path outside the owner's protected directory (under the engine home; a symbolic link): 422"
Filed by: Verifier, branch verify/kubernetes-adapter, 2026-10-29 (engine at build/kubernetes-adapter 6c1d1ecb)

## Claim

The row and the engine disagree in three ways. Each is the owner's to settle: the row is DRAFT 1 and the engine's choices are the Builder's (4b2d19bc). The tests pin the row as written.

1. **Status.** The row expects 422 for both refusals. `POST /v1/setup/deploy-secrets` answers 400 `secret_file_refused` (`src/setup/deploy-secrets.ts` `registerDeploySecret`).
2. **The chmod.** For a 0644 file the row expects a 422 "naming the mode and the chmod".
   - The engine's `reason` names the mode: "its mode 644 lets group or others read, write or run it (use 600 or 400)".
   - Its `what_to_do` is the general "Choose a regular, self-contained kubeconfig file owned by your user, mode 600 or 400, outside the engine home; …". It names no chmod.
   - The exact `Run chmod 600 '<path>'` action appears only later. It is the credential state of a file that was registered and then became unreadable, served in the environment read and the 409 refusals (M619 (c) and (d) pass on it).
3. **"The owner's protected directory".** The engine has no such directory.
   - It accepts any absolute path that is a regular file (not a link), owned by the engine's user, mode 0600 or 0400, and not under the engine home.
   - For example, a 0600 file under `/tmp/<dir>/` registers with 200 (cases (a) and (b) use one).
   - The test reads the row as the paths the engine itself refuses: a file under the engine home and a symbolic link. Both are refused, with 400.
   - If the owner meant a fixed directory (for example `~/.config/surety-kube/`, where PROPOSED-FIRST-DEPLOYMENT.md and the bootstrap put the scoped kubeconfig), the engine does not enforce one, and the case would need a path the engine accepts today. A file in `/tmp` is one.

Observed (the file run alone with `node --test --test-concurrency=1 --test-timeout=900000`, 2026-10-29): 15 tests, 13 pass, 2 fail.

```
not ok 3 - (a) a 0644 file: 422 naming the mode and the chmod
  400 {"code":"secret_file_refused","reason":"The kubeconfig file cannot be used: its mode 644 lets group or others read, write or run it (use 600 or 400).","what_to_do":"Choose a regular, self-contained kubeconfig file owned by your user, mode 600 or 400, outside the engine home; the engine encodes it itself (do not base64 it).", …}
  400 !== 422
not ok 4 - (a) a path outside the owner's protected directory (under the engine home; a symbolic link): 422
  a file under the engine home: 400 {"code":"secret_file_refused","reason":"The kubeconfig file cannot be used: it is under the engine home.", …}
  400 !== 422
```

## Sources

- docs/acceptance/sdlc-M7-acceptance-plan.md §3c, row M619 (a): "… for a 0600 file; a 0644 file; a path outside the owner's protected directory" → "200 …; 422 naming the mode and the chmod; 422."
- RECORD-k8s-followup.md, "Secret format": "reads the file (absolute; regular, not a link; owned by the engine user; mode 0600/0400 — `mode & 077 == 0`; outside the engine home; ≤ 256 KiB …) … Refusals `secret_file_refused` / `invalid_value` never echo content."
- CREDENTIAL-LIFETIME-AND-ROTATION.md §5, the `unreadable` row: "Run chmod 600 '<path>', then register it again: POST …" (the state's action, not the registration's refusal).
- src/setup/deploy-secrets.ts at 6c1d1ecb: `registerDeploySecret` (Refusal 400 `secret_file_refused`), `readKubeconfigFile`, `REFUSED_ACTION.mode`.
