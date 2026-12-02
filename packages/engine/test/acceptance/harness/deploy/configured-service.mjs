// Fixtures for row M652 (the M7 plan §3k; DECISIONS item 71.5, Sean
// 2026-12-02: the owner's service configuration is evidence of what the
// candidate is). A rapid prototype on the kernel lane (harness/prototype.mjs:
// the scripted roles, the scripted check boundary, the scripted deployment
// adapter), shaped like Daily Five: its specification's environment states a
// Python runtime and start command, and its Builder writes a standard-library
// `src/server.py` only, so the candidate's tree has neither index.html nor a
// package.json start script and its output kind is `unknown`. Nothing here
// starts a service, creates a unit or runs server.py.

import assert from 'node:assert/strict';

import { configContent, putConfig } from './kernel.mjs';
import { SERVER_PY, adapterRead, servedPython } from './host-runtimes.mjs';
import { CHECK_FILES, CHECK_KINDS, authoringScript, builderOwn, newApp, openDecisionsRead, prepScript, projectRead, pump, specText, statusIs, currentIt, answerOpen, tightened } from '../prototype.mjs';
import { tick } from '../runs.mjs';

export const START = 'src/server.py';
export const PY_SPEC = specText().replace('`node server.mjs`', '`python3 src/server.py`').replace("- Node's own modules only.", '- Python 3 standard library only.');

// The project's protected suite without the post-deploy behaviour check (row M652 (e)).
export const WITHOUT_BEHAVIOUR = Object.freeze(Object.fromEntries(Object.entries(CHECK_FILES).filter(([p]) => !p.endsWith('/operation.json'))));

// The Python prototype's scripts: the specification above, the Builder's
// src/server.py; `checks` the suite the Verifier authors first (then the
// whole suite, for an authoring the engine queues later).
export function pythonScripts(fx, { checks = CHECK_FILES } = {}) {
  fx.scripted.kindScript('brief_preparation', prepScript({ spec: PY_SPEC }));
  fx.scripted.kindScript('stage_build', builderOwn(START, SERVER_PY));
  fx.scripted.kindScript('check_authoring', [authoringScript({ files: checks }), ...Array(20).fill(authoringScript())]);
}

// The served Python identity's configuration of `name` (taken from the adapter read at test time).
export async function pythonConfig(fx, over = {}) {
  const py = servedPython(await adapterRead(fx.engine));
  return configContent({ runtime: { path: py.path, sha256: py.sha256 }, start: [py.path, START], port: 18652, ...over });
}

export async function save(fx, p, name, content, what = 'the owner saves the configuration') {
  const res = await putConfig(fx.engine, p, name, content);
  assert.ok([200, 201].includes(res.status), `${what} (→ ${res.status} ${res.text})`);
  return res.body;
}

export const readiness = async (fx, p) => (await projectRead(fx, p)).build?.deploy_readiness;
export const envCompat = async (fx, p, name = 'alpha') => (await projectRead(fx, p)).deployment_compatibility?.environments?.find((e) => e.name === name);

// A Python prototype to the brief, `before` run before the brief is approved
// (e.g. a configuration the brief then binds), then built until the build is
// complete (`done(p)` may say when instead). The owner answers only the check
// correction questions. Returns {p, it}.
export async function pythonBuilt(fx, { name, policy, checks, before, done, max = 100 } = {}) {
  pythonScripts(fx, { checks });
  const { id: p } = await newApp(fx, { name });
  const it = await currentIt(fx, p);
  if (policy) await tightened(fx, p, it.id, policy);
  await answerOpen(fx, p, 'prototype_preparation_approval');
  await pump(fx, p, statusIs(fx, p, it.id, 'awaiting_brief_approval'), { what: 'the brief' });
  if (before) await before(p);
  await answerOpen(fx, p, 'spec_approval');
  const complete = async () => ((await projectRead(fx, p)).build?.complete === true ? true : undefined);
  await pump(fx, p, done ? () => done(p) : complete, { answer: CHECK_KINDS, max, what: 'the build complete' });
  return { p, it: it.id };
}

export { CHECK_KINDS, openDecisionsRead, projectRead, pump, tick };
