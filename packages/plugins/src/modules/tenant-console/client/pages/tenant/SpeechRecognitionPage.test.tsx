import { App } from 'antd';
import { MemoryRouter } from 'react-router-dom';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import SpeechRecognitionPage from './SpeechRecognitionPage';

const { settings, save } = vi.hoisted(() => ({
  settings: {
    enabled: true,
    provider: 'openai_compatible',
    providerConfig: {
      baseUrl: 'wss://example.test/asr',
      language: 'zh',
      apiKey: { configured: true, last4: 'ab12' }
    }
  },
  save: vi.fn()
}));

vi.mock('@keeco/shared/api/tenantScope', () => ({ useActiveTenantScope: () => 'tenant' }));
vi.mock('@keeco/shared/auth', () => ({ useCan: () => true }));
vi.mock('@keeco/plugins/speech/client/hooks/settings', () => ({
  useAsrSettings: () => ({ data: settings }),
  useUpdateAsrSettings: () => ({ mutateAsync: save, isPending: false })
}));
vi.mock('../settings/EnterpriseSpeechModel', () => ({
  useEnterpriseSpeechModelBinding: () => ({ data: { modelId: null, options: [] } }),
  EnterpriseSpeechModel: () => null
}));

function mount() {
  render(
    <App>
      <MemoryRouter>
        <SpeechRecognitionPage />
      </MemoryRouter>
    </App>
  );
}

describe('企业语音识别', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('keeps the saved configuration behind the disable prompt and returns to the list on cancel', async () => {
    mount();
    const table = document.querySelector<HTMLElement>('.model-settings-table')!;
    expect(within(table).getByText('当前显示 6 条记录')).toBeTruthy();
    fireEvent.click(within(table).getByRole('switch'));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('停用企业流式识别');
    expect(table.isConnected).toBe(true);
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
    expect(within(table).getByRole('switch').getAttribute('aria-checked')).toBe('true');
    expect(save).not.toHaveBeenCalled();
  });

  it('opens the address row in the service editor without exposing the credential', () => {
    mount();
    fireEvent.click(screen.getByRole('button', { name: '编辑服务地址' }));
    expect(screen.getByDisplayValue(settings.providerConfig.baseUrl)).toBe(document.activeElement);
    expect(screen.queryByText(/ab12/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '返回语音识别' }));
    expect(screen.getByText('当前显示 6 条记录')).toBeTruthy();
    expect(save).not.toHaveBeenCalled();
  });
});
