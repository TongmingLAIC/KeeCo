import type { ExecutionPrincipal } from '@keeco/agent-runtime';

export type DecisionAdmission = (principal: ExecutionPrincipal) => Promise<string | undefined>;

// The opaque scope is never part of a model request or a persisted decision.
const scopes = new WeakMap<object, { principal: ExecutionPrincipal; pin?: string }>();

export function decisionScope(principal: ExecutionPrincipal | undefined) {
  const scope = {};
  if (principal?.subject.kind === 'user') scopes.set(scope, { principal });
  return scope;
}

export async function decisionAdmitted(admit?: DecisionAdmission, scope?: object) {
  if (!admit) return true;
  const owner = scope && scopes.get(scope);
  if (!owner) return false;
  const pin = await admit(owner.principal);
  if (!pin) return false;
  owner.pin ??= pin;
  return owner.pin === pin;
}
