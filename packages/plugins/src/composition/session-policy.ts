import scopeProviders, { type ServiceScope } from './bindings/session.service-scope.js';
import type { RunRecord } from '@keeco/agent-runtime';
import type { Message } from '@keeco/harness/runtime/types';
import { currentCapabilityId, type MonitorPhase } from '@keeco/contracts';
import type { StorageEngine } from '@keeco/storage/driver';
import { builtinCapabilityOwner } from '../modules/catalog.js';
import contributions from './bindings/session.policy.js';

export interface SelectedEdit {
  documentId: string;
  baseVersion: unknown;
  baseDigest: unknown;
}

export interface SessionPolicy {
  module: string;
  errorCodes?: Readonly<Record<string, readonly string[]>>;
  nativeFailure?(error: unknown): { code: string; message: string; harness?: true } | undefined;
  phase?: MonitorPhase;
  snapshot?: {
    tool: string;
    required(args: Record<string, unknown>): boolean;
    capture(messages: readonly Message[], run: RunRecord, callId: string, name: string): unknown;
  };
  /** Suggestions are candidates only. They confer neither visibility nor permission. */
  lookup?: {
    local?: { match: RegExp; tools: readonly string[]; prepare?: boolean };
    report?: readonly string[];
    search?: readonly string[];
    fetch?: readonly string[];
    question?: { tool: string; key: string; instructions: string };
  };
  attachments?: { mediaTypes: readonly string[]; tools: readonly string[] };
  references?: { tools: readonly string[]; matches?(facts: { hasDocument: boolean }): boolean };
  conversation?: readonly string[];
  resources?: readonly string[];
  atomicWrites?: readonly string[];
  internal?: readonly string[];
  explicitBinding?: readonly string[];
  roles?: readonly { id: string; sessionRole: string }[];
  /** Operations most tasks need, listed from the first request when the Run may use them. */
  start?: readonly string[];
  /** Reads a script may call. Nothing in their results loses its authorization on its own later. */
  script?: readonly string[];
  aliases?: readonly string[];
  validate?(id: string, args: Record<string, unknown>): void;
  classify?(
    id: string,
    args: Record<string, unknown>
  ):
    | 'metadata'
    | 'confirmation'
    | 'internal'
    | 'read'
    | 'selection-read'
    | 'new-resource'
    | SelectedEdit
    | undefined;
  selections?(
    engine: Pick<StorageEngine, 'query'>,
    invocation: {
      runId: string;
      principal: { tenantId: string; workspaceId: string; subjectId: string; subjectKind: 'user' };
    }
  ): Promise<
    readonly { documentId: string; intent?: string; version: number; digest: string }[] | null
  >;
}

// Only shipped modules can classify operations, and only for their own catalog entries.
const owners = new Map<string, SessionPolicy>();
const aliases = new Map<string, SessionPolicy>();
const roles = new Map<string, string>();
const byRole = new Map<string, string>();
const policies: readonly SessionPolicy[] = contributions;
for (const policy of policies) {
  if (owners.has(policy.module)) throw new Error('Duplicate Session policy: ' + policy.module);
  owners.set(policy.module, policy);
  for (const id of [
    ...(policy.snapshot ? [policy.snapshot.tool] : []),
    ...Object.keys(policy.errorCodes ?? {}),
    ...(policy.lookup?.question ? [policy.lookup.question.tool] : []),
    ...(policy.references?.tools ?? []),
    ...(policy.attachments?.tools ?? []),
    ...(policy.conversation ?? []),
    ...(policy.resources ?? []),
    ...(policy.atomicWrites ?? []),
    ...(policy.internal ?? []),
    ...(policy.explicitBinding ?? []),
    ...(policy.start ?? []),
    ...(policy.script ?? []),
    ...(policy.roles ?? []).map((role) => role.id)
  ]) {
    if (builtinCapabilityOwner(id) !== policy.module)
      throw new Error('Session policy owner mismatch: ' + id);
  }
  for (const role of policy.roles ?? []) {
    if (!role.sessionRole || roles.has(role.id) || byRole.has(role.sessionRole))
      throw new Error('Duplicate Session role: ' + role.id);
    roles.set(role.id, role.sessionRole);
    byRole.set(role.sessionRole, role.id);
  }
  for (const id of policy.aliases ?? []) {
    if (aliases.has(id) || builtinCapabilityOwner(id))
      throw new Error('Conflicting Session alias: ' + id);
    aliases.set(id, policy);
  }
}

const explicitBindings = new Set(policies.flatMap((policy) => policy.explicitBinding ?? []));
export const defaultSessionTool = (id: string) => !explicitBindings.has(id);

const atomicWrites = new Set(policies.flatMap((policy) => policy.atomicWrites ?? []));
export const canCommitResource = (capability?: string) =>
  typeof capability === 'string' && atomicWrites.has(currentCapabilityId(capability));

export const sessionConversationTools: ReadonlySet<string> = new Set(
  policies.flatMap((p) => p.conversation ?? [])
);
export const sessionResourceTools: ReadonlySet<string> = new Set(
  policies.flatMap((p) => p.resources ?? [])
);
export const sessionInternalTools: ReadonlySet<string> = new Set([
  ...sessionConversationTools,
  ...policies.flatMap((p) => p.internal ?? [])
]);
export const sessionStartTools: readonly string[] = policies.flatMap((p) => p.start ?? []);
export const sessionScriptTools: readonly string[] = policies.flatMap((p) => p.script ?? []);
export const sessionToolRole = (id: string) => roles.get(id);
export function sessionPolicyFor(id: string) {
  const owner = builtinCapabilityOwner(id);
  return owner ? owners.get(owner) : aliases.get(id);
}

export function validateSessionTool(id: string, args: Record<string, unknown>) {
  sessionPolicyFor(id)?.validate?.(id, args);
}

export const sessionToolFor = (role: string) => byRole.get(role);
export function sessionNativeFailure(error: unknown) {
  for (const policy of policies) {
    const failure = policy.nativeFailure?.(error);
    if (failure) return failure;
  }
}
export const readSources = policies.flatMap((policy) => policy.lookup ?? []);

export function attachmentToolNames(mediaType: string) {
  const mime = mediaType.split(';')[0]!.trim().toLowerCase();
  return policies.flatMap(({ attachments }) =>
    attachments?.mediaTypes.includes(mime) ? attachments.tools : []
  );
}

export function referenceToolNames(facts: { hasDocument: boolean }) {
  return policies.flatMap(({ references }) =>
    references && (!references.matches || references.matches(facts)) ? references.tools : []
  );
}

const serviceScopes: readonly ServiceScope[] = scopeProviders;
export const serviceToolScope: ServiceScope['preflight'] = (input, tools) => {
  let selected: ReturnType<ServiceScope['preflight']> = null;
  for (const policy of serviceScopes) {
    const decision = policy.preflight(input, tools);
    if (!decision) continue;
    if (decision.kind === 'refused') return decision;
    if (selected) return { kind: 'refused', reason: 'conflicting_service_scope' };
    selected = decision;
  }
  return selected;
};

export const serviceFirstInputTools: ServiceScope['firstInput'] = (input, tools) => {
  let selected: readonly string[] | null = null;
  for (const policy of serviceScopes) {
    const decision = policy.firstInput(input, tools);
    if (!decision) continue;
    if (selected) return [];
    selected = decision;
  }
  return selected;
};
