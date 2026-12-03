# Surety

An evidence-gated delivery engine for AI coding agents.

Surety drives headless coding agents (Claude Code, Codex CLI) through a governed software lifecycle. The engine, not the agent, performs every git operation, runs every check, and decides every state change, and it advances work only on evidence it observed itself. It is the successor to spec-driven-devops and Verity.

## Status (2026-12-02)

The six planned milestones are built and accepted, and the engine is in daily use building small applications end to end:

| Milestone | What it added | Accepted |
|---|---|---|
| M1 | The engine kernel on a scripted adapter: the store, the state machine, receipts and the gates. | E45 |
| M2 | One real coding agent (Claude Code) inside isolation the engine observes: the namespace sandbox, the cgroup execution boundary, the trust table and qualification. | E88 |
| M3 | The check runner: a project's protected checks run and judged in the sandbox, the diff classifier. | E109 |
| M4 | Deployment of a sealed candidate to a real Alpha environment (a `local_service` unit under the user's service manager) and verification by observation. | E138 |
| M5 | Idea to Alpha: the Vision, Spec Writer and Architect sessions, the governed specification, phased planning, the engine driving a whole build, retrofit of an existing repository. | E154 |
| M6 | The Designer: a governed design, the interface inventory, design criteria entering the specification through approval, the design preview and the design review at Alpha. | E171 |

Since M6 the engine has grown under the M7 and UI1 acceptance plans rather than a new milestone: the rapid-prototype path (a brief, phased planning, build, deployment to a local preview and iteration on a running Alpha), static-site and service previews with serving verification, deployment readiness and deploy-to-preview from the owner's own service configuration, the preparation allowance priced from the official provider page, the workspace assistant, and the facts a first-time owner needs to act without an operator. Acceptance rows run from M01 to M652 across eight plans; every row has a test, and the full kernel and sandbox suite runs clean on the release host before each engine release.

The browser console (the operator console and the Everyday Workspace) lives in a separate repository, `surety-console`, pinned to an engine revision by its `engine-pin.json`. It is a client of the engine's published API and holds no state.

## Where to start

- **Building or reviewing:** [CLAUDE.md](CLAUDE.md) names the roles and what each may write; [docs/spec/M6-build-spec.md](docs/spec/M6-build-spec.md) is the latest build specification, and the M1 to M5 specifications still govern what they built.
- **Acceptance plans:** [docs/acceptance/](docs/acceptance/) holds the plans M1 to M7 and UI1, the Builders' objections and the Verifiers' reports.
- **Design documents:** [docs/design/](docs/design/) holds D1 (engine core) to D8 (portfolio and intake).
- **Decisions:** [docs/foundations/sdlc-foundations-v1.1-errata-draft.md](docs/foundations/sdlc-foundations-v1.1-errata-draft.md) records the owner's decisions E1 onward that amend the foundations.
- **All documents:** [docs/README.md](docs/README.md).

## Layout

| Path | Contents |
|---|---|
| `packages/engine` | The engine: TypeScript compiled with `tsc`, SQLite as the runtime store. `src/` the engine, `migrations/` the store schema, `api/schema.json` the published API contract, `test/acceptance/` the acceptance rows, `test/unit/` the Builders' developer tests. |
| `packages/ui` | A placeholder. The console is the separate `surety-console` repository. |
| `scripts` | The test runner, the role-boundary check and the design consistency check. |
| `docs` | Foundations, design, acceptance plans, build specifications, reviews, architecture whiteboards, the MVP mockup. |

## Commands

```
npm install                                        # once
npm run build                                      # tsc only
npm run test:unit                                  # the Builders' developer tests
node scripts/run-tests.mjs acceptance --slice N    # acceptance files for slices 1..N (38 = all of M1 to M5; M6 is slices 39 to 46)
npm test                                           # unit, then the full kernel and sandbox suite
node scripts/check-role-boundary.mjs <builder|verifier> main <branch>
```

The test runner builds first and fails on a skipped test, a file with no passing test, a misnamed or unlisted file, or a row with no test: a skip is not a pass. Two lanes never run in `npm test`: the paid real-backend lane (`--lane real`), only by the owner's command, and the exhaustion lane (`--lane exhaust`), only on the dedicated test host.

## Running the engine

```
SURETY_HOME=$HOME/surety-home surety serve --shell /path/to/surety-console/public
```

The engine listens on the loopback interface, writes its operator token to `$SURETY_HOME/api.token`, and serves the console shell from the directory named by `--shell`. The `surety` command also offers `store backup` and `store restore`, `contract export|check|appendix` for the API contract, and operator commands (`qualify`, `qualify-adapter`, `env`, `deploy`, `project`, `spec`, `session`, `pace`, `design`) that send one request each to a running engine.

## Requirements

Node 22 or later, git and a Linux host with user namespaces, cgroups v2 and a user service manager (systemd). The engine's only runtime dependency is `better-sqlite3`, pinned exactly. Developed and run on WSL2.
