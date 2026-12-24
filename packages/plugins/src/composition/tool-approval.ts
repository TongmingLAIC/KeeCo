import type { PreToolDecision } from '@keeco/harness/runtime/tools';
import { builtinCapabilityOwner, builtinModuleDeclarations } from '../modules/catalog.js';
import contributions from './bindings/tool.approval.js';

type Denial = Extract<PreToolDecision, { kind: 'deny' }>;

export interface ToolApprovalPolicy {
  module: string;
  validate(tool: string, args: object, schemaErrors: readonly string[]): Denial | undefined;
  // Normalization is for repeat detection only. Approval still seals the original arguments.
  normalize(tool: string, args: Record<string, unknown>): Record<string, unknown>;
  preventRepeat(tool: string): ((prior: 'match' | 'unreadable') => Denial) | undefined;
}

export interface ToolCancellationPolicy {
  prefix: string;
  cancelled(meta: unknown): boolean;
  deny(): Denial;
}

const policies = new Map<string, ToolApprovalPolicy>();
const cancellations: ToolCancellationPolicy[] = [];
const entries: readonly (ToolApprovalPolicy | ToolCancellationPolicy)[] = contributions;
for (const entry of entries) {
  if ('prefix' in entry) {
    const { prefix } = entry;
    if (
      !/^[a-z][\w-]*(?:\.[\w-]+)*\.$/u.test(prefix) ||
      cancellations.some(
        (other) => prefix.startsWith(other.prefix) || other.prefix.startsWith(prefix)
      )
    )
      throw new Error('Conflicting cancellation policy: ' + prefix);
    cancellations.push(entry);
    continue;
  }
  if (policies.has(entry.module)) throw new Error('Duplicate approval policy: ' + entry.module);
  policies.set(entry.module, entry);
}
for (const { module, capabilities } of builtinModuleDeclarations) {
  if (policies.has(module) && capabilities.some((name) => toolCancellation(name, name)))
    throw new Error('Conflicting repeat policy: ' + module);
}

// A native operation may have no catalog entry. An alias cannot claim its cancellation history.
export function toolCancellation(name: string, pinnedCapability: string | undefined) {
  if (pinnedCapability !== name) return;
  return cancellations.find((policy) => name.startsWith(policy.prefix));
}

export function toolApproval(name: string) {
  const owner = builtinCapabilityOwner(name);
  return owner ? policies.get(owner) : undefined;
}
