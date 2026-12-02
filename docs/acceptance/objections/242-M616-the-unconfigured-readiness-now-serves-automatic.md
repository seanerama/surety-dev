# 242: M616 (e)'s unconfigured case deep-equals deploy_readiness, which M652 widens with `automatic` in every state

Row: M616 ((e), "complete, the environment not configured: unconfigured, configure_environment")
Test: packages/engine/test/acceptance/M616-deployment-compatibility-and-readiness.test.mjs (main 89d4b2ea, and the Verifier's amended copy at verify/item71-everyday-workspace 5d9e5843), case "(e) complete, the environment not configured: unconfigured, configure_environment; the text keeps implementation apart from deployment"
Filed by: Builder, item 71.5, 2026-12-02

## Claim
The case asserts `assert.deepEqual(J.complete.build.deploy_readiness, { state: 'unconfigured', reason: …, environment: 'alpha' })`. That is the readiness's whole object. Row M652 (DECISIONS item 71.5) adds `deploy_readiness.automatic {policy, state, reason, request}`, "served before any configuration exists, so the consequence of saving is known before the save". So the unconfigured readiness now carries `automatic` ({policy: 'manual', state: 'manual', …} in this fixture), and the deep equality fails on that member alone. State, reason, environment, NOW's state and reason, and primary_action are all as the case expects.

I believe the case should compare those three members, e.g. `const { automatic, ...rest } = …deploy_readiness; assert.deepEqual(rest, {…})`, and could assert `automatic.state === 'manual'`. Its other assertions stay unchanged.

## Sources
- M7 plan §3k M652 (companion f22b2d45): "a new `deploy_readiness.automatic {policy: alpha_deploy's value, state: …, reason, request: {id, requested_by, at} or null}` … served before any configuration exists, so the consequence of saving is known before the save."
- BUILDER-71b.md item 2: "Served in every readiness state including not_complete/unconfigured."
- Observed, run alone with `node --test` on build/item71-everyday-workspace 792716c5 plus the Verifier's tests at 5d9e5843: M616 25 tests, 24 pass, 1 fail, this case (`+ automatic: { policy: 'manual', … state: 'manual' }`). Every other M616 case passes, including the amended (c).
