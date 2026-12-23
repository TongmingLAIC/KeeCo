import { currentCapabilityId } from '@keeco/contracts';
import type { ZodType } from 'zod';
import type { ProjectApplicationPermission } from '@keeco/contracts/project-routes';
import { builtinCapabilityOwner } from '../modules/catalog.js';
import { shippedApplicationDomains } from './resource-permissions.generated.js';
import contributions from './bindings/resource.policy.js';

type Args = Record<string, unknown>;
type Requirements = (args: Args) => { capability: string; arguments: Args }[];

export interface ResourcePolicy {
  module: string;
  operations?: Readonly<Record<string, string>>;
  hostPermissions?: readonly string[];
  workspaceSources?: {
    readPermission: ProjectApplicationPermission;
    initial: readonly string[];
    local: readonly string[];
  };
  boundReads?: readonly string[];
  dependencies?: Readonly<Record<string, Requirements>>;
  web?(id: string):
    | {
        schema: ZodType;
        domains?: readonly string[];
        sessionRequired?: boolean;
        requiresHarness?: boolean;
        componentPackage?: string;
      }
    | undefined;
  resolve?(
    id: string,
    args?: Args
  ):
    | {
        permission: string;
        workspace?: ProjectApplicationPermission;
        peer?: boolean;
        recoverWrite?: boolean;
        denyReadRecovery?: boolean;
      }
    | undefined;
}

const operations = new Map<string, string>();
type DeclaredOperation<T, Role extends string> = T extends {
  operations: Record<Role, infer Id extends string>;
}
  ? Id
  : never;
export function resourceOperation<Role extends string>(role: Role) {
  const operation = operations.get(role);
  if (!operation) throw new Error('Missing resource operation: ' + role);
  return operation as DeclaredOperation<(typeof contributions)[number], Role>;
}

const policies = new Map<string, ResourcePolicy>();
const reads = new Set<string>();
const dependencies = new Map<string, Requirements>();
const domains: Readonly<Record<string, readonly string[]>> = shippedApplicationDomains;
const host = new Map<string, readonly string[]>();
const entries: readonly ResourcePolicy[] = contributions;
const sources = entries.flatMap((entry) => entry.workspaceSources ?? []);
if (sources.length > 1) throw new Error('Conflicting workspace source policies');
export const workspaceSources = sources[0];
for (const policy of entries) {
  const { module, hostPermissions } = policy;
  if (policies.has(module)) throw new Error('Duplicate resource policy: ' + module);
  policies.set(module, policy);
  if (hostPermissions) {
    if (
      Object.hasOwn(domains, module) ||
      hostPermissions.some((id) => !id.startsWith(module + '.'))
    )
      throw new Error('Conflicting host permissions: ' + module);
    host.set(module, hostPermissions);
  }
  const permissions = hostPermissions ?? domains[module] ?? [];
  for (const [role, id] of Object.entries(policy.operations ?? {})) {
    if (operations.has(role)) throw new Error('Duplicate resource operation: ' + role);
    if (builtinCapabilityOwner(id) !== module && !permissions.includes(id))
      throw new Error('Resource operation owner mismatch: ' + id);
    operations.set(role, id);
  }
  for (const id of [...(policy.boundReads ?? []), ...Object.keys(policy.dependencies ?? {})]) {
    if (builtinCapabilityOwner(id) !== module && !permissions.includes(id))
      throw new Error('Resource policy owner mismatch: ' + id);
  }
  for (const id of policy.boundReads ?? []) reads.add(id);
  for (const [id, resolve] of Object.entries(policy.dependencies ?? {})) {
    if (dependencies.has(id)) throw new Error('Duplicate dependency declaration: ' + id);
    dependencies.set(id, resolve);
  }
}

type HostDomain = Extract<
  (typeof contributions)[number],
  { hostPermissions: readonly string[] }
>['module'];
export const hostResourcePermissions = Object.fromEntries(host) as Record<
  HostDomain,
  readonly string[]
>;
export const boundResourceReads: ReadonlySet<string> = reads;
export function resourcePolicyFor(id: string, args?: Args) {
  // Resolve the owner through the current name, preserving the permission of the recorded call.
  const owner = builtinCapabilityOwner(currentCapabilityId(id));
  return owner ? policies.get(owner)?.resolve?.(id, args) : undefined;
}
export function resourceDependencies(id: string, args: Args) {
  return dependencies.get(id)?.(args) ?? [];
}

export function webResourceFor(id: string) {
  const owner =
    builtinCapabilityOwner(currentCapabilityId(id)) ??
    Object.keys(domains).find((name) => domains[name]?.includes(id));
  return owner ? policies.get(owner)?.web?.(id) : undefined;
}
