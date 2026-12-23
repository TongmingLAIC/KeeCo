import { expect, it, vi } from 'vitest';
import { loadInstalledSessionAgents } from './useInstalledSessionAgents';

const api = vi.hoisted(() => ({
  installations: vi.fn(),
  installation: vi.fn(),
  detail: vi.fn(),
  sessionSelection: vi.fn()
}));
vi.mock('@keeco/shared/api/pluginResources', () => ({ pluginResourcesApi: api }));
const installationId = '019f0000-0000-7000-8000-000000000003';
const pin = {
  skillId: '019f0000-0000-7000-8000-000000000001',
  revisionId: '019f0000-0000-7000-8000-000000000002'
};

it('keeps the original fixed Agent installation and revision for Session selection, and rejects mismatched authority', async () => {
  api.installations.mockResolvedValue([
    {
      id: installationId,
      itemId: 'different-catalog-item',
      desiredState: 'enabled',
      realizationState: 'ready',
      admissionOpen: true,
      owner: { kind: 'personal' }
    }
  ]);
  api.installation.mockResolvedValue({
    actions: { useInSessionAvailable: true },
    resource: {
      item: { id: 'different-catalog-item', kind: 'agent', name: '报告助手', summary: '摘要' },
      version: { label: '1.0' }
    }
  });
  const agent = {
    agentId: pin.skillId,
    agentInstallationId: installationId,
    agentInstallationRevisionId: pin.revisionId,
    skills: []
  };
  api.sessionSelection.mockResolvedValue(agent);
  const signal = new AbortController().signal;
  expect(await loadInstalledSessionAgents(signal)).toMatchObject([
    {
      id: pin.skillId,
      name: '报告助手',
      installationId,
      installationRevisionId: pin.revisionId,
      badge: '1.0'
    }
  ]);
  expect(api.installations).toHaveBeenCalledWith(signal, 'agent');
  expect(api.detail).not.toHaveBeenCalled();
  api.sessionSelection.mockResolvedValue({ ...agent, agentInstallationId: pin.revisionId });
  await expect(loadInstalledSessionAgents(signal)).rejects.toThrow('安装已变化');
});
