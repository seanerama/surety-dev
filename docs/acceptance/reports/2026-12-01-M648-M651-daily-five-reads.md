# M648 to M651: the Daily Five reads (DECISIONS item 71, M7 plan §3k), 2026-12-01

Verifier, branch verify/item71-everyday-workspace. Kernel lane, scripted deployment adapter; each file run alone with `node --test` (the runner's ROWS for M648 to M651 are on the companion 6a2de134, not on this base). Base: main 89d4b2ea. Builder head: build/item71-everyday-workspace 4b127eab (a `git archive` copy built with `npm ci && npm run build` under /tmp/i71v/bt, with the Verifier's files copied in).

## Counts (tests / pass / fail)

| File | Base 89d4b2ea | Builder 4b127eab |
|---|---|---|
| M648-the-hosts-runtimes-served | 5 / 0 / 5 (no `runtimes[]`, no `service_filesystem`) | 5 / 5 / 0 |
| M649-a-start-file-and-runtime-of-different-languages | 6 / 1 / 5 (Daily Five v1, Node + server.py, answered 201; no python entry to pin) | 6 / 6 / 0 |
| M650-the-written-configuration-readable | 4 / 1 / 3 (no `config.declared`; the null case passes on `config: null`) | 4 / 4 / 0 |
| M651-the-environment-list-carries-the-observations-generation | 6 / 2 / 4 (no `current_generation`, `verified_generation`, `operation_in_flight`, `observed.deployment_generation` on the row) | 6 / 6 / 0, three passes |
| M630 (regression) | 4 / 4 / 0 | 4 / 4 / 0 |
| M613 (kernel) | 8 / 8 / 0 | 8 / 8 / 0 |
| M616 | 23 / 23 / 0 | 23 / 23 / 0 |
| M74 (launch lint; the Builder's `--version` lives in src/invoke/runtime-version.ts) | not run | 3 / 3 / 0 |

What passes on the base is correct there: M649 (d), the cases not refused on language (start.sh, an unserved runtime, static mode); M650's null case; M651's fixture check and (e), the reads requesting no observation.

## Host facts observed (this workstation)

- `/usr/bin/python3` → `/usr/bin/python3.12` (a link); `/usr/local/bin/python3` absent; `/usr/bin/python3.N`: python3.12 only. One real path.
- `/usr/bin/python3.12 --version` prints `Python 3.12.3`; SHA-256 e50d468e8b0adfb05733f5b87b3cff34829c4a8c1aea50c865aa8bdfe4bb150f.
- Served: `{id: python3.12, language: python, extensions: ['.py'], source: host, path: /usr/bin/python3.12, sha256: e50d468e…, version: '3.12.3'}`. The test accepts the number (`3.12.3`) or the printed line (`Python 3.12.3`) for the row's "version as `--version` prints it"; the Builder serves the number.
- Node: the engine's own binary (`runtime`), /home/smahoney/.nvm/versions/node/v22.22.0/bin/node, `v22.22.0`.

## A correction to my own test, before the Builder's run

M649 first asserted "no event" after a refused PUT; on the Builder head the one event was `api.act`, the audit that D1 §11.1 requires for every mutating request, refusals included. The assertion now allows only that audit and checks it records status 422. No configuration event, no version, no environment, no decision and no work item are written.

## Gaps not covered

- M648 (e): which files the read opens, the `--version` timeout itself, and a failing `--version` (version null with its reason) cannot be arranged without writing to the host's /usr/bin. The Builder's unit test host-runtimes.test.mjs is meant to cover them; I have not run it.
- M648 (b) was observed only on a host with one Python. No host without a Python, and none with two distinct real paths, was exercised. The no-Python branch is written but was not run.
- M648 (c) shows the request is authorized (checkRuntime passed) for the served Python identity. A Python service was not deployed or run here: that is the sandbox lane (M625) and the console's U73.
- M651 (c) read the stage while the replacement's post-deploy round was registered and not yet decided. Other stages of an in-flight operation were not sampled.
- M650: declaring `check_secrets` serves neither the reference nor a digest. Which form `declared` takes for an absent `mode` is accepted either way (`service` or absent); the Builder serves the content as written.
