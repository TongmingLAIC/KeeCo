import { describe, expect, it } from 'vitest';
import { resolveAdminActiveKey } from '@keeco/shared/menu/consoleNavigation';
import { buildTenantNavigation } from '../../../navigation';

describe('tenant agent navigation', () => {
  const items = buildTenantNavigation('tenant-1');

  it('points agent management at /agent and workflow management at /workflows', () => {
    const agentCenter = items.find((item) => item.key === 'agent-center');
    const workflows = items.find((item) => item.key === 'workflows');

    expect(agentCenter?.fallbackLabel).toBe('智能体');
    expect(agentCenter?.to).toBe('/tenant/agent?tid=tenant-1');
    expect(workflows?.fallbackLabel).toBe('工作流');
    expect(workflows?.to).toBe('/tenant/workflows?tid=tenant-1');
    expect(items.find((item) => item.key === 'agent-executions')).toBeUndefined();
  });

  it('resolves active keys for agent management and workflows', () => {
    expect(resolveAdminActiveKey('/tenant/agent', items, 'overview')).toBe('agent-center');
    expect(resolveAdminActiveKey('/tenant/agent/studio', items, 'overview')).toBe('agent-center');
    expect(resolveAdminActiveKey('/tenant/workflows', items, 'overview')).toBe('workflows');
    expect(resolveAdminActiveKey('/tenant/workflow', items, 'overview')).toBe('workflows');
    expect(resolveAdminActiveKey('/tenant/workflow/', items, 'overview')).toBe('workflows');
    expect(resolveAdminActiveKey('/tenant/agent/executions', items, 'overview')).toBe(
      'agent-center'
    );
  });
});
