import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { App as AntdApp } from 'antd';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AsrSettings } from '@keeco/shared/api/types/asrSettings';
import { AsrPanel } from './AsrPanel';

const { settings, save, queryState } = vi.hoisted(() => ({
  settings: {
    enabled: true,
    provider: 'aliyun_dashscope',
    providerConfig: { apiKey: { configured: true, last4: 'ab12' } },
    updatedAt: '2026-11-20T03:30:00.000Z'
  } as AsrSettings,
  queryState: {
    error: null as (Error & { status?: number }) | null,
    hideData: false,
    loading: false
  },
  save: vi.fn().mockResolvedValue({})
}));

vi.mock('@keeco/shared/hooks', () => ({
  useAsrSettings: () => ({
    data: queryState.error && queryState.hideData ? undefined : { ...settings },
    isLoading: Boolean(queryState.loading),
    isFetching: false,
    error: queryState.error,
    refetch: vi.fn(async () => ({ error: queryState.error }))
  }),
  useUpdateAsrSettings: () => ({ mutateAsync: save, isPending: false })
}));
vi.mock('@keeco/plugins/speech/client/hooks/settings', () => ({
  useAsrSettings: () => ({
    data: queryState.error && queryState.hideData ? undefined : { ...settings },
    isLoading: Boolean(queryState.loading),
    isFetching: false,
    error: queryState.error,
    refetch: vi.fn(async () => ({ error: queryState.error }))
  }),
  useUpdateAsrSettings: () => ({ mutateAsync: save, isPending: false })
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}));

afterEach(cleanup);
beforeEach(() => {
  save.mockReset();
  save.mockResolvedValue({});
  settings.provider = 'aliyun_dashscope';
  settings.enabled = true;
  queryState.error = null;
  queryState.hideData = false;
  queryState.loading = false;
  settings.providerConfig = { apiKey: { configured: true, last4: 'ab12' } };
});

describe('ASR secret mask presentation', () => {
  it('renders an unconfigured account without a provider and requires a selection before saving', () => {
    settings.provider = '';
    settings.enabled = false;
    render(
      <AntdApp>
        <AsrPanel tenantId="enterprise" canManage />
      </AntdApp>
    );
    expect(screen.getByRole('combobox')).toBeTruthy();
    expect(
      (screen.getByRole('button', { name: 'settings.asr.save' }) as HTMLButtonElement).disabled
    ).toBe(true);
    expect(save).not.toHaveBeenCalled();
  });
  it('shows a readable mask and preserves the saved secret when saving unrelated settings', async () => {
    render(
      <AntdApp>
        <AsrPanel tenantId="enterprise" canManage />
      </AntdApp>
    );
    const input = screen.getByLabelText('settings.asr.providers.aliyun_dashscope.fields.apiKey');
    expect(input.getAttribute('placeholder')).toBe('留空保留当前密钥');
    expect(input.getAttribute('value')).toBe('');
    expect(screen.queryByText('ab12')).toBeNull();
    expect(screen.getByText('settings.asr.secretConfigured')).toBeTruthy();
    fireEvent.click(screen.getByRole('switch'));
    fireEvent.click(screen.getByRole('button', { name: '停用并保存' }));
    await waitFor(() =>
      expect(save).toHaveBeenCalledWith({
        enabled: false,
        provider: 'aliyun_dashscope',
        providerConfig: {}
      })
    );
  });

  it('does not mistake an unconfigured mask object for an existing credential', async () => {
    settings.providerConfig.apiKey = { configured: false, last4: '' };
    render(
      <AntdApp>
        <AsrPanel tenantId="enterprise" canManage />
      </AntdApp>
    );
    expect(screen.getByText('settings.asr.secretMissing')).toBeTruthy();
    fireEvent.click(screen.getByRole('switch'));
    fireEvent.click(screen.getByRole('button', { name: '停用并保存' }));
    expect(
      await screen.findByText('请填写settings.asr.providers.aliyun_dashscope.fields.apiKey')
    ).toBeTruthy();
    expect(save).not.toHaveBeenCalled();
  });
});

it('dates the ASR settings panel by the last update, as the speech page does', () => {
  const { container } = render(
    <AntdApp>
      <AsrPanel tenantId="enterprise" canManage />
    </AntdApp>
  );
  // The speech recognition page shows 「最近更新」 from AsrSettings.updatedAt;
  // the settings panel of the same record must not drop when it last changed.
  expect(container.querySelector('time[datetime="2026-11-20T03:30:00.000Z"]')).not.toBeNull();
});

it('保留草稿并允许清空可选字段；失败后可重试，成功后清除输入的密钥', async () => {
  settings.provider = 'openai_compatible';
  settings.providerConfig = {
    baseUrl: 'wss://example.test',
    model: 'old',
    language: 'zh',
    apiKey: { configured: true, last4: 'abcd' }
  };
  const panel = (
    <AntdApp>
      <AsrPanel tenantId="enterprise" canManage />
    </AntdApp>
  );
  const view = render(panel);
  const model = screen.getByLabelText(
    'settings.asr.providers.openai_compatible.fields.model'
  ) as HTMLInputElement;
  const key = screen.getByLabelText(
    'settings.asr.providers.openai_compatible.fields.apiKey'
  ) as HTMLInputElement;
  fireEvent.change(model, { target: { value: '' } });
  fireEvent.change(key, { target: { value: 'changed' } });
  settings.providerConfig.language = 'en';
  queryState.error = new Error('unavailable');
  view.rerender(
    <AntdApp>
      <AsrPanel tenantId="enterprise" canManage />
    </AntdApp>
  );
  expect(screen.getByText('重新读取配置失败')).toBeTruthy();
  expect(model.value).toBe('');
  expect(key.value).toBe('changed');
  save.mockRejectedValueOnce(new Error('写入失败'));
  fireEvent.click(screen.getByRole('button', { name: 'settings.asr.save' }));
  await screen.findByText('写入失败');
  expect(key.value).toBe('changed');
  fireEvent.click(screen.getByRole('button', { name: 'settings.asr.save' }));
  await waitFor(() => expect(key.value).toBe(''));
  expect(save).toHaveBeenLastCalledWith({
    provider: 'openai_compatible',
    enabled: true,
    providerConfig: { model: '', apiKey: 'changed' }
  });
});

it('把地址错误留在字段上，并在保存后重开恢复参数与凭据状态', async () => {
  settings.provider = 'openai_compatible';
  settings.providerConfig = {
    baseUrl: 'wss://speech.example.org/v1/realtime',
    model: 'realtime-transcribe',
    language: 'zh',
    apiKey: { configured: true, last4: 'abcd' }
  };
  const view = render(
    <AntdApp>
      <AsrPanel tenantId="enterprise" canManage tenantName="星河科技" />
    </AntdApp>
  );
  expect(
    screen.getByText('此设置属于星河科技，不改变成员的个人配置或浏览器识别方式。')
  ).toBeTruthy();
  expect(screen.getAllByText('settings.asr.optionalSuffix')).toHaveLength(2);
  const address = screen.getByLabelText(
    'settings.asr.providers.openai_compatible.fields.baseUrl'
  ) as HTMLInputElement;
  fireEvent.change(address, { target: { value: 'https://user:secret@speech.example.org/v1' } });
  fireEvent.click(screen.getByRole('button', { name: 'settings.asr.save' }));
  expect(
    await screen.findByText('服务地址须使用 ws:// 或 wss:// 且不能包含用户名或密码。')
  ).toBeTruthy();
  expect(screen.getAllByText('settings.asr.optionalSuffix')).toHaveLength(2);
  expect(save).not.toHaveBeenCalled();

  fireEvent.change(address, { target: { value: 'wss://speech.example.org/v1/realtime' } });
  const model = screen.getByLabelText(
    'settings.asr.providers.openai_compatible.fields.model'
  ) as HTMLInputElement;
  fireEvent.change(model, { target: { value: 'realtime-transcribe-2' } });
  save.mockImplementation(async (body) => {
    settings.providerConfig = {
      ...settings.providerConfig,
      baseUrl: body.providerConfig.baseUrl ?? settings.providerConfig.baseUrl,
      model: body.providerConfig.model ?? settings.providerConfig.model,
      apiKey: { configured: true, last4: 'wxyz' }
    };
  });
  fireEvent.click(screen.getByRole('button', { name: 'settings.asr.save' }));
  await waitFor(() => expect(save).toHaveBeenCalled());
  view.rerender(
    <AntdApp>
      <AsrPanel tenantId="enterprise" canManage tenantName="星河科技" />
    </AntdApp>
  );
  expect(
    (
      screen.getByLabelText(
        'settings.asr.providers.openai_compatible.fields.baseUrl'
      ) as HTMLInputElement
    ).value
  ).toBe('wss://speech.example.org/v1/realtime');
  expect(
    (
      screen.getByLabelText(
        'settings.asr.providers.openai_compatible.fields.model'
      ) as HTMLInputElement
    ).value
  ).toBe('realtime-transcribe-2');
  const key = screen.getByLabelText(
    'settings.asr.providers.openai_compatible.fields.apiKey'
  ) as HTMLInputElement;
  expect(key.value).toBe('');
  expect(key.getAttribute('placeholder')).toBe('留空保留当前密钥');
  expect(screen.queryByText('wxyz')).toBeNull();
  expect(screen.getByText('配置已保存；尚未验证实际识别。')).toBeTruthy();
});

it('读取失败时不展示可编辑的供应商或凭据', () => {
  queryState.hideData = true;
  queryState.error = Object.assign(new Error('offline'), { status: 503 });
  render(
    <AntdApp>
      <AsrPanel tenantId="enterprise" canManage />
    </AntdApp>
  );
  expect(screen.getByRole('heading', { name: '无法读取语音识别配置' })).toBeTruthy();
  expect(screen.getByText('尚未取得当前企业的配置，暂不能编辑。')).toBeTruthy();
  expect(screen.queryByRole('combobox')).toBeNull();
  expect(screen.queryByText('settings.asr.secretConfigured')).toBeNull();
});
