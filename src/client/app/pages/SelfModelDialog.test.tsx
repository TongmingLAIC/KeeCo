import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { App } from '@keeco/components/basic';
import {
  selfMaasCatalogApi,
  selfMaasProvidersApi,
  type SelfMaasCatalogView,
  type SelfMaasProviderView
} from '@keeco/shared/api';
import { SelfModelDialog } from './SelfModelDialog';

// Directory reads and catalog writes are substituted. Nothing here calls a model.
const provider = {
  id: 'saved-provider',
  name: 'Kimi',
  baseUrl: 'https://api.moonshot.ai/v1',
  credentialStatus: 'ok',
  hasCredential: true,
  status: 'active'
} as SelfMaasProviderView;
const registered = {
  id: 'registered-model',
  providerId: provider.id,
  upstreamModelId: 'kimi-k3',
  displayName: 'Kimi K3',
  modelTypes: ['text'],
  modelFeatures: [],
  nativeProtocols: ['openai.chat'],
  protocolCapabilities: { 'openai.chat': { inputModalities: ['text', 'image'] } },
  contextLength: 1048576,
  maxOutputTokens: null,
  status: 'enabled'
} as unknown as SelfMaasCatalogView;
type Props = Parameters<typeof SelfModelDialog>[0];
beforeEach(() => {
  vi.stubGlobal(
    'matchMedia',
    vi.fn(() => ({
      matches: false,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn()
    }))
  );
  vi.spyOn(selfMaasProvidersApi, 'discoverModels').mockResolvedValue({
    data: [{ id: 'kimi-k3' }, { id: 'kimi-k2.6' }, { id: 'custom-model', contextLength: 32000 }]
  });
  vi.spyOn(selfMaasCatalogApi, 'create').mockImplementation(
    async (body) =>
      ({
        id: `created-${body.upstreamModelId}`
      }) as SelfMaasCatalogView
  );
  vi.spyOn(selfMaasCatalogApi, 'update').mockResolvedValue(registered);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
function mount(extra: Partial<Props> = {}) {
  const onClose = vi.fn();
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })}
    >
      <App>
        <SelfModelDialog provider={provider} models={[]} onClose={onClose} {...extra} />
      </App>
    </QueryClientProvider>
  );
  return { onClose };
}
const listed = (id: string) => screen.findByRole('switch', { name: new RegExp(`^${id}$`) });
const advanced = (name: string) => screen.getByRole('checkbox', { name, hidden: true });
const checked = (element: HTMLElement) => (element as HTMLInputElement).checked;
const on = (element: HTMLElement) =>
  (element as HTMLButtonElement).getAttribute('aria-checked') === 'true';

it('adds every model switched on with what KeeCo already knows about it', async () => {
  const { onClose } = mount();
  // A preset service decides its own interface format.
  expect(screen.queryByRole('radio')).toBeNull();
  // Each model is picked with its own switch; there is no select-all.
  expect(screen.queryByText('全选')).toBeNull();
  fireEvent.click(await listed('kimi-k3'));
  fireEvent.click(await listed('custom-model'));
  fireEvent.click(screen.getByRole('button', { name: '添加 (2)' }));
  await waitFor(() => expect(selfMaasCatalogApi.create).toHaveBeenCalledTimes(2));
  const [first, second] = vi.mocked(selfMaasCatalogApi.create).mock.calls.map(([body]) => body);
  expect(first).toEqual(
    expect.objectContaining({
      providerId: provider.id,
      upstreamModelId: 'kimi-k3',
      name: 'kimi-k3',
      protocol: 'openai.chat',
      modelTypes: ['text'],
      modelFeatures: ['tools', 'reasoning'],
      contextLength: 1048576,
      protocolCapabilities: { 'openai.chat': { inputModalities: ['text', 'image'] } }
    })
  );
  // An unknown model gets what its directory reported and no claimed capability.
  expect(second).toEqual(
    expect.objectContaining({
      upstreamModelId: 'custom-model',
      contextLength: 32000,
      modelFeatures: []
    })
  );
  expect(second).not.toHaveProperty('protocolCapabilities');
  expect(onClose).toHaveBeenCalledTimes(1);
});

it('stores the fields typed over the recommendation and leaves the rest recommended', async () => {
  const { onClose } = mount();
  fireEvent.change(screen.getByLabelText('模型 ID'), { target: { value: 'kimi-k3' } });
  await waitFor(() =>
    expect((screen.getByLabelText('上下文窗口') as HTMLInputElement).placeholder).toBe('1048576')
  );
  fireEvent.change(screen.getByLabelText('上下文窗口'), { target: { value: '999999' } });
  expect(checked(advanced('图片理解'))).toBe(true);
  fireEvent.click(advanced('图片理解'));
  fireEvent.click(screen.getByRole('button', { name: '添加' }));
  await waitFor(() =>
    expect(selfMaasCatalogApi.create).toHaveBeenCalledWith(
      expect.objectContaining({
        upstreamModelId: 'kimi-k3',
        contextLength: 999999,
        protocolCapabilities: { 'openai.chat': { inputModalities: ['text'] } }
      })
    )
  );
  expect(onClose).toHaveBeenCalledTimes(1);
});

it('asks for a switched-on model or an ID before adding anything', async () => {
  const { onClose } = mount();
  await listed('kimi-k3');
  fireEvent.click(screen.getByRole('button', { name: '添加' }));
  await screen.findByText('打开列表中的模型开关，或填写模型 ID');
  expect(selfMaasCatalogApi.create).not.toHaveBeenCalled();
  expect(onClose).not.toHaveBeenCalled();
});

it('keeps what failed switched on for another attempt and reports what was added', async () => {
  vi.mocked(selfMaasCatalogApi.create).mockImplementation(async (body) => {
    if (body.upstreamModelId === 'kimi-k2.6') throw new Error('offline');
    return { id: `created-${body.upstreamModelId}` } as SelfMaasCatalogView;
  });
  const { onClose } = mount();
  fireEvent.click(await listed('kimi-k3'));
  fireEvent.click(await listed('kimi-k2.6'));
  fireEvent.click(screen.getByRole('button', { name: '添加 (2)' }));
  await screen.findByText('其余模型添加失败，请重试');
  expect(on(screen.getByRole('switch', { name: 'kimi-k3' }))).toBe(false);
  expect(on(screen.getByRole('switch', { name: 'kimi-k2.6' }))).toBe(true);
  expect(onClose).not.toHaveBeenCalled();
});

it('shows a registered model as added and switched from the service list', async () => {
  mount({ models: [registered] });
  const existing = await listed('kimi-k3');
  expect(existing.closest('li')?.textContent).toContain('已添加');
  // It is already enabled, and its switch is not the place to change that.
  expect(on(existing)).toBe(true);
  expect((existing as HTMLButtonElement).disabled).toBe(true);
  fireEvent.change(screen.getByLabelText('模型 ID'), { target: { value: 'kimi-k3' } });
  fireEvent.click(screen.getByRole('button', { name: '添加' }));
  await screen.findByText('这个模型已添加');
  expect(selfMaasCatalogApi.create).not.toHaveBeenCalled();
});

it('sends only the fields that changed when editing a model', async () => {
  const { onClose } = mount({ editing: registered });
  expect((screen.getByLabelText('模型 ID') as HTMLInputElement).value).toBe('kimi-k3');
  expect((screen.getByLabelText('上下文窗口') as HTMLInputElement).value).toBe('1048576');
  fireEvent.change(screen.getByLabelText('上下文窗口'), { target: { value: '200000' } });
  fireEvent.click(advanced('视频理解'));
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(selfMaasCatalogApi.update).toHaveBeenCalledWith(registered.id, {
      contextLength: 200000,
      protocolCapabilities: {
        'openai.chat': { inputModalities: ['text', 'image', 'video'] }
      }
    })
  );
  expect(onClose).toHaveBeenCalledTimes(1);
});

it('closes an unchanged model without writing anything', async () => {
  const { onClose } = mount({ editing: registered });
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  expect(selfMaasCatalogApi.update).not.toHaveBeenCalled();
});

it('points at the connection instead of listing models when the service has no usable key', async () => {
  const onEditConnection = vi.fn();
  mount({
    provider: { ...provider, credentialStatus: 'missing' } as SelfMaasProviderView,
    onEditConnection
  });
  await screen.findByText('需要填写密钥');
  expect(selfMaasProvidersApi.discoverModels).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '编辑连接' }));
  expect(onEditConnection).toHaveBeenCalledTimes(1);
});

it('registers a speech model by its own protocol and capability tag', async () => {
  mount();
  fireEvent.mouseDown(screen.getByRole('combobox', { name: '类型' }));
  fireEvent.click(await screen.findByText('实时语音识别（Paraformer）'));
  expect(screen.queryByLabelText('上下文窗口')).toBeNull();
  fireEvent.change(screen.getByLabelText('模型 ID'), { target: { value: 'fun-asr-realtime' } });
  fireEvent.click(screen.getByRole('button', { name: '添加' }));
  await waitFor(() =>
    expect(selfMaasCatalogApi.create).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: provider.id,
        upstreamModelId: 'fun-asr-realtime',
        protocol: 'dashscope.asr.realtime',
        modelTypes: ['audio'],
        modelFeatures: ['realtime-transcription']
      })
    )
  );
});

it('lets a custom service choose its interface format', async () => {
  mount({
    provider: { ...provider, baseUrl: 'https://models.example/v1' } as SelfMaasProviderView
  });
  expect(
    screen.getByRole('radio', { name: 'OpenAI Chat Completions', checked: true })
  ).toBeTruthy();
});
