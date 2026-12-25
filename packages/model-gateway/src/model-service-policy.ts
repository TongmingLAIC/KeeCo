import { modelServiceDirectory } from '@keeco/contracts/omniroute/model-service-setup';
import {
  compileModelService,
  type ModelServiceResource
} from '@keeco/model-adapters/model-services/compile';
import type { ModelSecurityPolicies } from './model-content-policy.js';
import type { GatewaySecurityPolicy } from './security-policy.js';

const SYNC_TTL_MS = 10_000;
let generation = 0;
const checked = new Map<string, { generation: number; expires: number }>();

/** Structural: the plugin service of the host this process belongs to. */
export interface InstalledModelServiceSource {
  activeComponents(
    tenantId: string,
    kind: 'model-service'
  ): Promise<readonly { readonly component: { readonly descriptor: Record<string, unknown> } }[]>;
}

const installedSources = new Map<InstalledModelServiceSource, symbol>();

/** Read installed Model services from the plugin platform, so every process registers the same ones. */
export function readInstalledModelServicesFrom(source: InstalledModelServiceSource) {
  const registration = Symbol();
  installedSources.delete(source);
  installedSources.set(source, registration);
  generation++;
  return () => {
    if (installedSources.get(source) !== registration) return;
    installedSources.delete(source);
    generation++;
    if (installedSources.size) return;
    for (const tenantId of checked.keys()) {
      if (modelServiceDirectory.installed(tenantId).length)
        modelServiceDirectory.configure(tenantId, { installed: [] });
    }
    checked.clear();
  };
}

/** This process changed a tenant's registrations itself; they are current. */
export function markModelServicesCurrent(tenantId: string) {
  checked.set(tenantId, { generation, expires: Date.now() + SYNC_TTL_MS });
}

/** Apply a tenant's disabled Model services to this process's registrations. */
export function applyModelServicePolicy(tenantId: string, policy: GatewaySecurityPolicy) {
  const next = [...new Set(policy.disabledModelServices)].sort();
  const current = [...modelServiceDirectory.disabled(tenantId)].sort();
  if (next.join('\n') !== current.join('\n'))
    modelServiceDirectory.configure(tenantId, { disabled: next });
  markModelServicesCurrent(tenantId);
}

/** A tenant belongs to one host; a process running several hosts asks each, newest first. */
async function installedComponents(tenantId: string) {
  let failure: unknown;
  for (const [source, registration] of [...installedSources].reverse()) {
    if (installedSources.get(source) !== registration) continue;
    try {
      const components = await source.activeComponents(tenantId, 'model-service');
      if (installedSources.get(source) === registration) return components;
    } catch (error) {
      failure ??= error;
    }
  }
  throw failure ?? new Error('model_service_source_closed');
}

async function installedRegistrations(tenantId: string) {
  if (installedSources.size === 0) return undefined;
  const components = await installedComponents(tenantId);
  // A declaration the host can no longer compile stays unregistered rather than blocking the rest.
  return components.flatMap(({ component }) => {
    try {
      return [
        compileModelService(
          component.descriptor['declaration'] as ModelServiceResource,
          'installed'
        )
      ];
    } catch {
      return [];
    }
  });
}

/**
 * Converge on a tenant's installed and disabled Model services at most every few seconds, so a
 * change another process made applies here within that interval.
 */
export async function syncModelServicePolicy(
  source: ModelSecurityPolicies,
  tenantId: string,
  fresh = false
): Promise<void> {
  const cached = checked.get(tenantId);
  if (!fresh && cached?.generation === generation && cached.expires > Date.now()) return;
  const started = generation;
  const [policy, installed] = await Promise.all([
    source.getSecurityPolicy(tenantId),
    installedRegistrations(tenantId)
  ]);
  // A host can close after its components resolve while the policy read is still pending.
  if (started !== generation) return syncModelServicePolicy(source, tenantId, true);
  if (installed) {
    const current = modelServiceDirectory.installed(tenantId);
    const key = (list: typeof current) =>
      list
        .map((registration) => JSON.stringify(registration))
        .sort()
        .join('\n');
    if (key(installed) !== key(current)) modelServiceDirectory.configure(tenantId, { installed });
  }
  applyModelServicePolicy(tenantId, policy);
}
