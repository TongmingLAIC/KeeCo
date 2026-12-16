import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import * as api from '@keeco/shared/api/client';
import {
  modelServiceBinding,
  connectionModelService
} from '@keeco/contracts/omniroute/model-service-setup';
import { modelProviderQueryProtocols } from '@keeco/contracts/model-service-interfaces';
import { ProviderAdministration } from './ProviderAdministration';

afterEach(() => vi.restoreAllMocks());

async function show(baseUrl: string, platform = false) {
  const provider = {
    id: 'saved',
    baseUrl,
    modelService: modelServiceBinding({ baseUrl }),
    status: 'active' as const
  };
  const service = connectionModelService(provider)!.service;
  const directory = vi.spyOn(api, 'apiQuery').mockResolvedValue({
    data: {
      modelQueries: service.modelQueries.map((q) => ({
        ...q,
        interface: modelProviderQueryProtocols[q.protocol],
        availability: 'credential-required'
      })),
      usageQueries: service.usageQueries.map((q) => ({
        ...q,
        interface: modelProviderQueryProtocols[q.protocol],
        availability: 'credential-required'
      }))
    }
  });
  const command = vi.spyOn(api, 'apiCommand');
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ProviderAdministration provider={provider} platform={platform} />
    </QueryClientProvider>
  );
  expect(directory).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '管理查询' }));
  await screen.findByText('管理凭据仅用于本次查询，不会保存。');
  expect(command).not.toHaveBeenCalled();
  return command;
}

it('submits a single scoped usage POST and clears the key on failure', async () => {
  const command = (await show('https://api.openai.com/v1')).mockRejectedValue(
    new Error('private-value')
  );
  fireEvent.change(screen.getByLabelText('OpenAI Admin API Key'), {
    target: { value: 'private-value' }
  });
  fireEvent.change(screen.getByLabelText('开始日期'), { target: { value: '2026-01-01' } });
  fireEvent.change(screen.getByLabelText('结束日期（不含）'), { target: { value: '2026-01-02' } });
  fireEvent.click(screen.getByRole('button', { name: /^查\s*询$/ }));
  await screen.findByText(/^查询失败/);
  expect(command).toHaveBeenCalledTimes(1);
  expect(command).toHaveBeenCalledWith(
    '/api/self/v1/maas/providers/usage',
    { adminKey: 'private-value', from: '2026-01-01T00:00:00.000Z', to: '2026-01-02T00:00:00.000Z' },
    expect.objectContaining({
      query: { id: 'saved', query: 'organization-language' },
      redirect: 'error',
      tolerate401: true
    })
  );
  expect((screen.getByLabelText('OpenAI Admin API Key') as HTMLInputElement).value).toBe('');
  expect(screen.queryByText('private-value')).toBeNull();
});

it('uses the platform endpoint and only the dedicated management key pair for the endpoint directory', async () => {
  const command = (await show('https://ark.cn-beijing.volces.com/api/v3', true)).mockResolvedValue({
    data: { scope: 'inference-endpoints', endpoints: [{ id: 'endpoint-abcd' }] }
  });
  fireEvent.change(screen.getByLabelText('Access Key ID'), { target: { value: 'ak' } });
  fireEvent.change(screen.getByLabelText('Secret Access Key'), { target: { value: 'sk' } });
  fireEvent.click(screen.getByRole('button', { name: /^查\s*询$/ }));
  await screen.findByText('endpoint-abcd');
  expect(command).toHaveBeenCalledWith(
    '/api/v1/model-providers/models',
    { accessKeyId: 'ak', secretAccessKey: 'sk' },
    expect.objectContaining({ query: { id: 'saved', query: 'inference-endpoints' } })
  );
});
