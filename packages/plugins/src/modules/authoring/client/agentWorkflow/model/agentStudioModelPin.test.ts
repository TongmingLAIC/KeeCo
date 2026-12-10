import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthorizedModelAuthoringView } from '@keeco/shared/api';
import { captureUsableModelRevision, resolveConversationalModelPin } from './agentStudioModelPin';

vi.mock('@keeco/shared/api', () => ({
  selfModelsApi: {
    capturePublicationRevision: vi.fn()
  }
}));

const { selfModelsApi } = (await import('@keeco/shared/api')) as unknown as {
  selfModelsApi: { capturePublicationRevision: ReturnType<typeof vi.fn> };
};

function model(catalogId: string): AuthorizedModelAuthoringView {
  return {
    modelCatalogId: catalogId,
    modelId: `setup-provider:${catalogId}`,
    displayName: catalogId,
    providerId: 'provider-1',
    providerName: '个人供应商',
    modelTypes: ['text'],
    modelFeatures: []
  };
}

const revisionOf = (catalogId: string, ingressProtocol: string) => ({
  modelId: `setup-provider:${catalogId}`,
  catalogId,
  ingressProtocol,
  revisionDigest: `sha256:${catalogId}`,
  routeRevisionDigest: 'sha256:route',
  policyDigest: 'sha256:policy'
});

beforeEach(() => {
  selfModelsApi.capturePublicationRevision.mockReset();
});

describe('agent studio model pin judgment', () => {
  it('accepts a model the session composer can chat with (non-openai.chat language route)', async () => {
    selfModelsApi.capturePublicationRevision.mockResolvedValue(
      revisionOf('model-anthropic', 'anthropic.messages')
    );
    const { model: picked, pin } = await resolveConversationalModelPin(
      [model('model-anthropic')],
      'model-anthropic'
    );
    expect(picked.modelCatalogId).toBe('model-anthropic');
    expect(pin).toEqual({
      modelCatalogId: 'model-anthropic',
      modelId: 'setup-provider:model-anthropic',
      revisionDigest: 'sha256:model-anthropic'
    });
    expect(selfModelsApi.capturePublicationRevision).toHaveBeenCalledWith('model-anthropic');
  });

  it('still accepts an openai.chat routed model', async () => {
    selfModelsApi.capturePublicationRevision.mockResolvedValue(
      revisionOf('model-openai', 'openai.chat')
    );
    const { pin } = await resolveConversationalModelPin([model('model-openai')], 'model-openai');
    expect(pin.revisionDigest).toBe('sha256:model-openai');
  });

  it('matches the catalog id case-insensitively like the picker value', async () => {
    selfModelsApi.capturePublicationRevision.mockResolvedValue(
      revisionOf('Model-Local', 'anthropic.messages')
    );
    const { pin } = await resolveConversationalModelPin([model('Model-Local')], 'MODEL-LOCAL');
    expect(pin.modelCatalogId).toBe('Model-Local');
  });

  it('refuses a model outside the authorized list', async () => {
    await expect(resolveConversationalModelPin([model('model-1')], 'model-gone')).rejects.toThrow(
      '所选模型已不在当前授权范围内'
    );
    expect(selfModelsApi.capturePublicationRevision).not.toHaveBeenCalled();
  });

  it('surfaces a failed capture as an actionable channel error, not a bare upstream message', async () => {
    selfModelsApi.capturePublicationRevision.mockRejectedValue(
      new Error('Model revision not found')
    );
    await expect(captureUsableModelRevision('model-broken')).rejects.toThrow(
      '该模型当前没有可用执行通道（Model revision not found）。请在「模型与供应商」检查供应商凭据与模型状态后重试。'
    );
  });
});
