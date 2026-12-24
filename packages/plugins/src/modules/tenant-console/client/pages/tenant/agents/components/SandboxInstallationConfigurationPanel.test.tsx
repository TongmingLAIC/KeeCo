import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { App } from 'antd';
import type { InstallationConfiguration } from '@keeco/shared/api/types/agentLifecycle';

const desired: InstallationConfiguration = {
  installationId: 'grant-1',
  environmentId: 'production',
  generation: 3,
  specDigest: 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  configuration: [{ name: 'LOG_LEVEL', value: 'info' }],
  schema: [
    {
      name: 'LOG_LEVEL',
      type: 'string',
      required: false,
      default: 'info',
      sensitive: false,
      changeImpact: 'reload'
    },
    {
      name: 'API_TOKEN',
      type: 'string',
      required: true,
      sensitive: true,
      changeImpact: 'restart'
    }
  ]
};

const hooks = vi.hoisted(() => ({
  update: vi.fn(async () => desired),
  refetch: vi.fn()
}));

vi.mock('@keeco/shared/hooks', () => ({
  useInstallationConfiguration: () => ({
    data: desired,
    isLoading: false,
    error: null,
    refetch: hooks.refetch
  }),
  useUpdateInstallationConfiguration: () => ({
    mutateAsync: hooks.update,
    isPending: false
  })
}));
vi.mock('@keeco/plugins/authoring/client/hooks/agentLifecycle', async (original) => ({
  ...(await original<typeof import('@keeco/plugins/authoring/client/hooks/agentLifecycle')>()),
  useInstallationConfiguration: () => ({
    data: desired,
    isLoading: false,
    error: null,
    refetch: hooks.refetch
  }),
  useUpdateInstallationConfiguration: () => ({
    mutateAsync: hooks.update,
    isPending: false
  })
}));

import { SandboxInstallationConfigurationPanel } from './SandboxInstallationConfigurationPanel';

beforeAll(() => {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn()
    }))
  });
});

describe('SandboxInstallationConfigurationPanel', () => {
  afterEach(() => {
    cleanup();
    hooks.update.mockClear();
  });

  it('edits installation desired values with generation CAS', async () => {
    render(
      <App>
        <SandboxInstallationConfigurationPanel installationId="grant-1" />
      </App>
    );

    expect(screen.queryByText('期望代际 3')).toBeNull();
    expect(screen.queryByText('使用参数')).toBeNull();

    fireEvent.change(screen.getByLabelText('运行参数 LOG_LEVEL'), {
      target: { value: 'debug' }
    });
    fireEvent.change(screen.getByLabelText('运行参数 API_TOKEN'), {
      target: { value: 'secret://tenant/tl-claw-token' }
    });
    fireEvent.click(screen.getByRole('button', { name: '保存配置' }));

    await waitFor(() => {
      expect(hooks.update).toHaveBeenCalledWith({
        installationId: 'grant-1',
        body: {
          environmentId: 'production',
          expectedGeneration: 3,
          configuration: [
            { name: 'LOG_LEVEL', value: 'debug' },
            { name: 'API_TOKEN', secretRef: 'secret://tenant/tl-claw-token' }
          ]
        }
      });
    });
  });
});
