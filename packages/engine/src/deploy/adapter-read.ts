// GET /v1/adapters/:adapter (SHAPES.md §1): what the local_service adapter
// can do on this engine and host, read, never probed: its version, the
// qualification in force (the store's), the runtime a configuration may pin
// here (the engine's own node, by path, SHA-256 and version), the modes a
// configuration may name, the engine's static server, and the outputs it
// hosts or packages; and (row M648; DECISIONS item 71) every runtime a
// configuration may pin on this host, `runtimes[]`, the engine's node first,
// with the filesystem a service may write, `service_filesystem`, from the
// service profile's own constants. Any other adapter name is 404. A read:
// nothing is written or started but each found interpreter's `--version`,
// run with a timeout (deploy/host-runtimes.ts).

import { Refusal } from '../refusal.js';
import type { Runtime } from '../runtime.js';
import { ADAPTERS } from '../store/transitions/deploy.js';
import { adapterVersion } from './qualification.js';
import { STATIC_ENTRY_DEFAULT, staticServer } from './static-site.js';
import { ADAPTER_CAPABILITIES, modesOf } from './capabilities.js';
import { SERVING_CHECK_KEY } from './serving-install.js';
import { SERVING_COMMAND, SERVING_DESCRIPTION, SERVING_KIND } from '../checks/schema.js';
import { SERVING_STATEMENT } from '../store/transitions/serving.js';
import { servedRuntimes } from './host-runtimes.js';
import { serviceFilesystem } from './service-profile.js';
import { KUBECTL_SKEW_MAX, KUBECTL_SKEW_RULE, NAMESPACES_EXPLICIT, kubectlCandidates } from './adapters/kubernetes.js';
import { CREDENTIAL_STATES, ROTATE_WARNING_DAYS } from './credential-state.js';
import { ARTIFACT_MAX_DEFAULT, KUBERNETES_SLICE_TEXT, NODE_SELECTOR_DEFAULT, RESOURCES_DEFAULT } from './kubernetes-config.js';

// The outputs local_service hosts, and those the engine also packages: the
// adapter capabilities table's (deploy/capabilities.ts), the one source the
// deployment compatibility reads too.
export const ADAPTER_OUTPUTS = ADAPTER_CAPABILITIES.local_service!.outputs;

export async function adapterRead(rt: Runtime, adapter: string): Promise<Record<string, unknown>> {
  if (!(ADAPTERS as readonly string[]).includes(adapter)) {
    throw new Refusal(404, 'not_found', `No adapter ${JSON.stringify(adapter)} is known to this engine.`, `Read GET /v1/adapters/${ADAPTERS[0]}.`, { adapter });
  }
  const qualification = await rt.read<{ status: string; id: string | null; at: string | null }>('adapter.read', { adapter });
  const server = staticServer();
  // SHAPES.md (kubernetes) §1, with the console's settled interface (point
  // 3): the kubectl this host offers, the images the owner suggested in the
  // engine's configuration (null when unset: the engine never resolves a
  // tag to a digest itself), and the defaults a location is filled with.
  if (adapter === 'kubernetes') {
    const v = rt.config.values as unknown as Record<string, unknown>;
    const init = typeof v.kubernetes_image_init === 'string' ? v.kubernetes_image_init : null;
    const runtime = typeof v.kubernetes_image_runtime === 'string' ? v.kubernetes_image_runtime : null;
    const caps = ADAPTER_CAPABILITIES[adapter];
    return {
      adapter,
      adapter_version: adapterVersion(adapter),
      // The owner's ruling of 2026-10-29: this slice is a static-site
      // Kubernetes preview; image build and publish are deferred.
      label: caps?.label ?? null,
      description: KUBERNETES_SLICE_TEXT,
      deferred: [...(caps?.deferred ?? [])],
      qualification,
      // What this host can pin (D4 §13.1), suggestions only: every kubectl
      // candidate with the version the engine read from it, the pinned
      // ~/surety-tools/kubectl/<version>/kubectl first (newest first), the
      // system path's after; `kubectl` is the first of them. A location pins
      // its own by path and SHA-256; which candidate fits a cluster is the
      // skew rule's, known once the connection check reads the server.
      ...(await (async () => {
        const candidates = await kubectlCandidates(rt.home);
        const first = candidates[0];
        return {
          kubectl: { path: first?.path ?? null, sha256: first?.sha256 ?? null, version: first?.version ?? null, source: first?.source ?? null, supported_skew_minor_versions: KUBECTL_SKEW_MAX },
          kubectl_candidates: candidates,
          kubectl_skew_rule: KUBECTL_SKEW_RULE,
        };
      })()),
      // What a location names for its credential and its qualification.
      credential: {
        kubeconfig: 'deploy/<name>',
        // The owner's ruling of 2026-10-29 ("Use the scoped ServiceAccount, not
        // the admin kubeconfig for normal engine operation"): the everyday
        // credential is a token of the ServiceAccount the bootstrap creates
        // (QUALIFICATION-BOOTSTRAP.md step 1; objection 227).
        service_account: {
          name: 'surety-deployer',
          namespace: 'surety-preview',
          role: 'ClusterRole surety-deployer, bound only by RoleBindings',
          bound_in: ['surety-preview', 'surety-qualification'],
          statement:
            "The everyday credential is the scoped ServiceAccount surety-deployer (namespace surety-preview) the bootstrap creates, Role-bound in the deployment namespace (surety-preview) and the qualification namespace (surety-qualification), reading only kube-system and those two Namespace objects by name; never the admin kubeconfig. Its kubeconfig (a bound token, kubectl -n surety-preview create token surety-deployer --duration=2160h) is registered by its file: POST /v1/setup/deploy-secrets.",
        },
        register: 'POST /v1/setup/deploy-secrets {"ref": "deploy/<name>", "path": <a kubeconfig file, mode 0600, owned by the engine user>, "format": "kubeconfig"}',
        qualification: 'location.qualification_namespace: a namespace the owner made; the same everyday credential, no namespace verbs',
        // The owner's ruling of 2026-10-29: a credential not usable blocks its
        // location (refused credential_<state>), with the action to take.
        states: [...CREDENTIAL_STATES],
        rotate_warning_days: ROTATE_WARNING_DAYS,
      },
      // Namespace listing stays disabled (the owner's ruling of 2026-10-29).
      namespaces: NAMESPACES_EXPLICIT,
      modes: modesOf(adapter) ?? [],
      static: { server: { path: server.path, sha256: server.sha256 }, entry_default: STATIC_ENTRY_DEFAULT },
      outputs: (ADAPTER_CAPABILITIES[adapter]?.outputs ?? []).map((o) => ({ ...o })),
      image_path: 'configmap_artifact',
      access_methods: ['port_forward'],
      artifact_max_bytes: ARTIFACT_MAX_DEFAULT,
      images: init !== null && runtime !== null ? { init, runtime } : null,
      node_selector_default: { ...NODE_SELECTOR_DEFAULT },
      resources_default: { ...RESOURCES_DEFAULT },
    };
  }
  const runtimes = await servedRuntimes();
  // The engine's own node, always first (its file is the running engine's).
  const node = runtimes[0]!;
  return {
    adapter,
    adapter_version: adapterVersion(adapter),
    qualification,
    runtime: { path: node.path, sha256: node.sha256, version: node.version },
    runtimes,
    service_filesystem: serviceFilesystem(),
    modes: modesOf(adapter) ?? [],
    static: {
      server: { path: server.path, sha256: server.sha256 },
      entry_default: STATIC_ENTRY_DEFAULT,
      // The engine's serving check (SHAPES.md §3), proposed by the engine
      // for a project configured in static mode (deploy/serving-install.ts).
      serving_check: { kind: SERVING_KIND, key: SERVING_CHECK_KEY, command: SERVING_COMMAND, gate_kinds: ['alpha_complete'], description: SERVING_DESCRIPTION, records: SERVING_STATEMENT },
    },
    outputs: (ADAPTER_CAPABILITIES[adapter]?.outputs ?? []).map((o) => ({ ...o })),
  };
}
