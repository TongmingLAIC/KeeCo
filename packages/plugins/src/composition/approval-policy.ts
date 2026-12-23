import type { ToolDecisionPolicy } from '@keeco/harness/runtime/tools';
import services, { type PlatformService } from './bindings/platform.service.js';

export function approvalProvider(providers: readonly PlatformService[] = services) {
  const approvals = providers.filter((provider) => provider.role === 'approval');
  if (approvals.length > 1) throw new Error('Duplicate approval service');
  return approvals[0];
}

// Headless workers have no Cordis installation scope. Never approve without a policy.
export const approvalPolicy: ToolDecisionPolicy = {
  async decide(facts) {
    const policy = approvalProvider()?.policy;
    if (!policy) throw new Error('approval_policy_unavailable');
    return policy.decide(facts);
  }
};
