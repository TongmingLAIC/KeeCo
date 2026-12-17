import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
const custom = { ...provider, baseUrl: 'https://models.example/v1' };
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
    data: [
      { id: 'kimi-k3' },
      { id: 'kimi-k2.6', providerCapabilities: ['image-input'] },
      { id: 'custom-model', contextLength: 32000 }
    ]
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
const on = (element: HTMLElement) =>
  (element as HTMLButtonElement).getAttribute('aria-checked') === 'true';

it('adds every switched-on model with only what its directory reported', async () => {
  const { onClose } = mount();
  expect(screen.getAllByRole('radio').map((item) => (item as HTMLInputElement).value)).toEqual([
    'openai.chat',
    'openai.responses'
  ]);
  // Each model is picked with its own switch; there is no select-all.
  expect(screen.queryByText('全选')).toBeNull();
  expect((await listed('kimi-k2.6')).closest('li')?.textContent).toContain('图片理解');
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
      modelFeatures: []
    })
  );
  expect(first).not.toHaveProperty('contextLength');
  expect(first).not.toHaveProperty('protocolCapabilities');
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
  expect((screen.getByLabelText('上下文窗口') as HTMLInputElement).placeholder).toBe('');
  fireEvent.change(screen.getByLabelText('上下文窗口'), { target: { value: '999999' } });
  fireEvent.click(screen.getByRole('button', { name: '添加' }));
  await waitFor(() =>
    expect(selfMaasCatalogApi.create).toHaveBeenCalledWith(
      expect.objectContaining({
        upstreamModelId: 'kimi-k3',
        contextLength: 999999
      })
    )
  );
  expect(vi.mocked(selfMaasCatalogApi.create).mock.calls[0]?.[0]).not.toHaveProperty(
    'protocolCapabilities'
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
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(selfMaasCatalogApi.update).toHaveBeenCalledWith(registered.id, {
      contextLength: 200000
    })
  );
  expect(onClose).toHaveBeenCalledTimes(1);
});

it('lets a manually added model declare multiple input types without changing discovery entries', async () => {
  mount();
  fireEvent.click(await listed('kimi-k3'));
  fireEvent.change(screen.getByLabelText('模型 ID'), { target: { value: 'my-vision-model' } });
  const group = within(screen.getByRole('group', { name: '输入类型' }));
  const text = group.getByRole<HTMLInputElement>('checkbox', { name: '文本输入' });
  expect(text.checked && text.disabled).toBe(true);
  fireEvent.click(group.getByRole('checkbox', { name: '图片理解' }));
  fireEvent.click(group.getByRole('checkbox', { name: '视频理解' }));
  fireEvent.click(screen.getByRole('button', { name: /^添加(?: \(\d+\))?$/ }));
  await waitFor(() => expect(selfMaasCatalogApi.create).toHaveBeenCalledTimes(2));
  const [listedModel, manualModel] = vi
    .mocked(selfMaasCatalogApi.create)
    .mock.calls.map(([body]) => body);
  expect(listedModel).not.toHaveProperty('protocolCapabilities');
  expect(manualModel).toMatchObject({
    upstreamModelId: 'my-vision-model',
    protocolCapabilities: { 'openai.chat': { inputModalities: ['text', 'image', 'video'] } }
  });
});

it('preselects stored input types and updates them without discarding other capabilities', async () => {
  const protocolCapabilities = {
    'openai.chat': { inputModalities: ['text', 'image', 'document'], tools: true },
    'openai.responses': { inputModalities: ['text', 'video'] }
  } as NonNullable<SelfMaasCatalogView['protocolCapabilities']>;
  mount({ editing: { ...registered, protocolCapabilities } });
  const group = within(screen.getByRole('group', { name: '输入类型' }));
  const image = group.getByRole<HTMLInputElement>('checkbox', { name: '图片理解' });
  expect(image.checked).toBe(true);
  fireEvent.click(image);
  fireEvent.click(group.getByRole('checkbox', { name: '音频理解' }));
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(selfMaasCatalogApi.update).toHaveBeenCalledWith(registered.id, {
      protocolCapabilities: {
        ...protocolCapabilities,
        'openai.chat': { inputModalities: ['text', 'document', 'audio'], tools: true }
      }
    })
  );
});

it('edits an explicit parameter profile without persisting service defaults or losing other capabilities', async () => {
  const inherited = { revision: 'service', controls: [] };
  mount({
    editing: {
      ...registered,
      sessionProtocol: 'openai.chat',
      sessionParameterProfile: inherited
    }
  });
  fireEvent.click(screen.getByText('会话参数（JSON）'));
  const editor = await screen.findByRole<HTMLTextAreaElement>('textbox', {
    name: '会话参数（JSON）'
  });
  expect(editor.value).toBe('');
  expect(JSON.parse(editor.placeholder)).toEqual(inherited);
  fireEvent.change(editor, { target: { value: '{"revision":"draft"}' } });
  expect(screen.getByRole<HTMLButtonElement>('button', { name: '保存' }).disabled).toBe(true);
  const override = { revision: 'personal', controls: [] };
  fireEvent.change(editor, { target: { value: JSON.stringify(override) } });
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(selfMaasCatalogApi.update).toHaveBeenCalledWith(registered.id, {
      protocolCapabilities: {
        'openai.chat': { inputModalities: ['text', 'image'], parameterProfile: override }
      }
    })
  );
});

it('clears only the selected protocol override and preserves simultaneous modality changes', async () => {
  const override = { revision: 'personal', controls: [] };
  mount({
    editing: {
      ...registered,
      sessionProtocol: 'openai.responses',
      nativeProtocols: ['openai.chat', 'openai.responses'],
      protocolCapabilities: {
        'openai.chat': { parameterProfile: override },
        'openai.responses': { tools: true, parameterProfile: override }
      }
    }
  });
  fireEvent.click(screen.getByText('会话参数（JSON）'));
  fireEvent.click(await screen.findByRole('button', { name: '恢复默认' }));
  fireEvent.click(screen.getByRole('checkbox', { name: '图片理解' }));
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  await waitFor(() =>
    expect(selfMaasCatalogApi.update).toHaveBeenCalledWith(registered.id, {
      protocolCapabilities: {
        'openai.chat': { parameterProfile: override },
        'openai.responses': { tools: true, inputModalities: ['text', 'image'] }
      }
    })
  );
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
  mount({ provider: custom });
  fireEvent.mouseDown(screen.getByRole('combobox', { name: '类型' }));
  fireEvent.click(await screen.findByText('实时语音识别'));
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
  mount({ provider: custom });
  expect(
    screen.getByRole('radio', { name: 'OpenAI Chat Completions', checked: true })
  ).toBeTruthy();
});

const listedOrder = () =>
  [...document.querySelectorAll('.self-model-choice strong')].map((node) => node.textContent);
const chooseType = async (label: string) => {
  const type = screen.getByRole('combobox', { name: '类型' });
  fireEvent.mouseDown(type);
  fireEvent.change(type, { target: { value: label } });
  fireEvent.click(await screen.findByText(label));
};

it('moves speech synthesis models to the front when that type is chosen', async () => {
  vi.mocked(selfMaasProvidersApi.discoverModels).mockResolvedValue({
    data: [
      { id: 'chat-first' },
      { id: 'vendor-tts' },
      { id: 'declared-voice', providerCapabilities: ['text-input', 'audio-output'] },
      { id: 'qwen/qwen-audio' },
      { id: 'chat-last' }
    ]
  });
  mount({ provider: custom });
  await listed('chat-first');
  expect(listedOrder()).toEqual([
    'chat-first',
    'vendor-tts',
    'declared-voice',
    'qwen/qwen-audio',
    'chat-last'
  ]);
  await chooseType('语音合成');
  await waitFor(() =>
    expect(listedOrder()).toEqual([
      'vendor-tts',
      'declared-voice',
      'qwen/qwen-audio',
      'chat-first',
      'chat-last'
    ])
  );
});

it('keeps every model searchable under speech synthesis, including unlabelled speech', async () => {
  vi.mocked(selfMaasProvidersApi.discoverModels).mockResolvedValue({
    data: [{ id: 'qwen-voice' }, { id: 'vendor-tts' }, { id: 'chat-model' }]
  });
  mount({ provider: custom });
  await listed('qwen-voice');
  await chooseType('语音合成');
  await waitFor(() => expect(listedOrder()).toEqual(['vendor-tts', 'qwen-voice', 'chat-model']));
  // "qwen-voice" is not recognisable as speech, yet searching still finds it.
  fireEvent.change(screen.getByRole('searchbox', { name: '搜索模型' }), {
    target: { value: 'voice' }
  });
  await listed('qwen-voice');
  expect(screen.queryByRole('switch', { name: 'chat-model' })).toBeNull();
});

it('leaves the model order alone for every other type', async () => {
  vi.mocked(selfMaasProvidersApi.discoverModels).mockResolvedValue({
    data: [{ id: 'chat-model' }, { id: 'vendor-tts' }]
  });
  mount({ provider: custom });
  await listed('chat-model');
  await chooseType('图像生成');
  await waitFor(() => expect(listedOrder()).toEqual(['chat-model', 'vendor-tts']));
});

it('offers only registered operations on a Gemini connection and adds an embedding model', async () => {
  mount({ provider: { ...provider, baseUrl: 'https://generativelanguage.googleapis.com/v1beta' } });
  fireEvent.mouseDown(screen.getByRole('combobox', { name: '类型' }));
  expect(screen.getByText('模型扩展')).toBeTruthy();
  expect(screen.getByText('图像编辑')).toBeTruthy();
  expect(screen.queryByText('图像变体')).toBeNull();
  fireEvent.click(await screen.findByText('Gemini 向量'));
  fireEvent.change(screen.getByLabelText('模型 ID'), { target: { value: 'embedding-fixture' } });
  fireEvent.click(screen.getByRole('button', { name: '添加' }));
  await waitFor(() =>
    expect(selfMaasCatalogApi.create).toHaveBeenCalledWith(
      expect.objectContaining({
        protocol: 'gemini.embeddings',
        modelTypes: ['embedding'],
        upstreamModelId: 'embedding-fixture'
      })
    )
  );
});
