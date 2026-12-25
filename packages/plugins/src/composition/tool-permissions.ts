import type { CapabilityDefinition } from '@keeco/plugin-permissions';
import { builtinCapabilityOwner, builtinModuleDeclarations } from '../modules/catalog.js';
import contributions from './bindings/tool.permissions.js';

type ResourceAccess = {
  prefix: string;
  setting: string;
  guardDispatch?: true;
} & (
  | { executor: { key: string; name: string }; managedTools?: never }
  | { managedTools: readonly string[]; executor?: never }
);

type SideEffect = 'none' | 'idempotent' | 'external-unknown';
interface ApprovalPolicy {
  confirmsNetwork(requested: unknown): boolean;
  modeRequiresToolApproval(mode: string | undefined, effect: SideEffect, tool?: string): boolean;
  dispatchConfirmation(input: {
    mode: string;
    sideEffect: SideEffect;
    tool: string | undefined;
    mandatory: boolean;
    sessionOwned: boolean;
    taskCoversOperation: boolean;
  }): 'mandatory' | 'operation' | null;
}

interface AutomationPolicy {
  effects: Readonly<Record<string, 'none' | 'idempotent'>>;
  allows(input: unknown, capability: string): boolean;
}

interface DocumentTaskPolicy {
  grant: string;
  action(operation: string): string;
  changesDocument(operation?: string): boolean;
  preview(
    id: string,
    args: Record<string, unknown>,
    inner: Record<string, unknown>
  ): { title: string; label: string } | undefined;
  defaultTitle: string;
  scopeLabel(resource: 'existing' | 'attachment' | 'new'): string;
}

export interface ToolPermissionContribution {
  /** Manifest operations do not appear in the built-in tool catalog. */
  module?: string;
  definitions?: readonly CapabilityDefinition[];
  delegated?: readonly string[];
  enterpriseOnly?: readonly string[];
  resources?: readonly ResourceAccess[];
  automation?: AutomationPolicy;
  approval?: ApprovalPolicy;
  documentTask?: DocumentTaskPolicy;
}

type DefinitionId<T> = T extends { definitions: readonly { id: infer Id extends string }[] }
  ? Id
  : never;
export type CapabilityId = DefinitionId<(typeof contributions)[number]>;
const entries: readonly ToolPermissionContribution[] = contributions;
const definitions = new Map<string, CapabilityDefinition>();
const delegated = new Set<string>();
const enterprise = new Set<string>();
const resources: ResourceAccess[] = [];
const claimed = new Set<string>();
const automation = new Map<string, AutomationPolicy>();
let approval: ApprovalPolicy | undefined;
let documentTask: DocumentTaskPolicy | undefined;
for (const entry of entries) {
  const ids = new Set([
    ...(entry.definitions ?? []).map((definition) => definition.id),
    ...(entry.delegated ?? []),
    ...(entry.enterpriseOnly ?? []),
    ...Object.keys(entry.automation?.effects ?? {}),
    ...(entry.documentTask ? [entry.documentTask.grant] : []),
    ...(entry.resources ?? []).flatMap((policy) => [policy.setting, ...(policy.managedTools ?? [])])
  ]);
  for (const id of ids) {
    if (!id || claimed.has(id) || builtinCapabilityOwner(id) !== entry.module)
      throw new Error('Conflicting tool permission owner: ' + id);
    claimed.add(id);
  }
  for (const definition of entry.definitions ?? []) {
    if (definitions.has(definition.id))
      throw new Error('Duplicate tool permission: ' + definition.id);
    definitions.set(definition.id, definition);
  }
  for (const id of entry.delegated ?? []) delegated.add(id);
  for (const id of entry.enterpriseOnly ?? []) enterprise.add(id);
  if (entry.automation)
    for (const id of Object.keys(entry.automation.effects)) automation.set(id, entry.automation);
  if (entry.approval) {
    if (approval) throw new Error('Duplicate tool approval policy');
    approval = entry.approval;
  }
  if (entry.documentTask) {
    if (documentTask) throw new Error('Duplicate document task policy');
    documentTask = entry.documentTask;
  }
  for (const resource of entry.resources ?? []) {
    const { prefix, setting, executor } = resource;
    if (
      !prefix.endsWith('.') ||
      !setting.startsWith(prefix) ||
      resource.managedTools?.some((id) => !id.startsWith(prefix)) ||
      builtinModuleDeclarations.some(
        (owner) =>
          owner.module !== entry.module && owner.capabilities.some((id) => id.startsWith(prefix))
      ) ||
      resources.some(
        (other) =>
          prefix.startsWith(other.prefix) ||
          other.prefix.startsWith(prefix) ||
          (executor && executor.key === other.executor?.key)
      )
    )
      throw new Error('Conflicting tool resource permission: ' + setting);
    resources.push(resource);
  }
}

export const capabilityDefinitions: readonly CapabilityDefinition[] = [...definitions.values()];
export const capabilityDefinition = (id: string) => definitions.get(id);
export const delegatesTool = (id: string) => delegated.has(id);
export const requiresEnterpriseMembership = (id: string) => enterprise.has(id);
export const toolResourceAccess = (id: string) =>
  resources.find((resource) => id.startsWith(resource.prefix));
export const hasResourceAccessSetting = (id: string) =>
  resources.some((resource) => resource.setting === id);
export const toolPermissionExecutors = resources.flatMap((resource) =>
  resource.executor ? [{ setting: resource.setting, executor: resource.executor }] : []
);

export const automationToolEffect = (id: string) => automation.get(id)?.effects[id];
export function automationConsentAllows(
  input: unknown,
  id: string,
  tools: readonly { capability: string }[]
) {
  const policy = automation.get(id);
  return (
    !!policy &&
    tools.every((tool) => automation.get(tool.capability) === policy) &&
    policy.allows(input, id)
  );
}

export function toolApprovalPolicy() {
  if (!approval) throw new Error('permission_policy_unavailable');
  return approval;
}

export function documentTaskPolicy() {
  if (!documentTask) throw new Error('document_task_policy_unavailable');
  return documentTask;
}

export const documentTaskPreview: DocumentTaskPolicy['preview'] = (...args) =>
  documentTask?.preview(...args);
export const changesTaskDocument = (operation?: string) =>
  !!operation && documentTaskPolicy().changesDocument(operation);
