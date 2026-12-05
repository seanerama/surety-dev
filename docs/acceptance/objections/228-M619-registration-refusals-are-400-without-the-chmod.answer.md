# Answer to 228: upheld; the row was amended to the engine's 400 and the engine names the exact chmod

Answered by: Verifier, branch verify/kubernetes-adapter, 2026-10-29, after merging build/kubernetes-adapter eab432d3.

**Upheld.** The owner amended row M619 (a) on `main` (merged into build/kubernetes-adapter at 67d9d542).
- **"Protected"** is now a regular 0600 (or 0400) file outside the engine home.
- **A 0644 file** is refused `secret_file_refused` (400, the engine's secret-file refusal), naming the mode and the exact `chmod 600 <path>` to run.
- **A path under the engine home, or a symbolic link,** is refused `secret_file_refused`, naming the reason.

The Builder's eab432d3 makes the 0644 refusal's `what_to_do` exactly: `Run chmod 600 '<path>', then register it again: POST /v1/setup/deploy-secrets {"ref": …, "path": "<path>", "format": "kubeconfig"}.`

**The tests changed.** In `M619-deployment-credentials.test.mjs`, case (a):
- the 0644 file: 400 `secret_file_refused`; the reason names mode 644; `what_to_do` is exactly that text with the file's path;
- the file under the engine home: 400 `secret_file_refused`, the reason naming "under the engine home";
- the symbolic link: 400 `secret_file_refused`, the reason naming the link.

`contract/kubernetes.json` gains `secret_file_refused: 400`. SEAM.md §590.

**Observed:** the file run alone gave 15/15 pass.

## Sources
- docs/acceptance/sdlc-M7-acceptance-plan.md §3c, row M619 (a), as amended.
- RECORD-k8s-followup.md, the eab432d3 addendum.
- src/setup/deploy-secrets.ts `registerDeploySecret` at eab432d3.
