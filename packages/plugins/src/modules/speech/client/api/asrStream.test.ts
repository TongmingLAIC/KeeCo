import { afterEach, expect, it, vi } from 'vitest';
import { apiQuery } from '@keeco/shared/api/client';
import { ASRStreamClient, fetchSpeechModels } from '@keeco/plugins/speech/client/api/asrStream';

vi.mock('@keeco/shared/api/client', () => ({
  apiBaseUrl: () => '',
  apiQuery: vi.fn(),
  apiUpdate: vi.fn()
}));
vi.mock('@keeco/shared/api/tenantScope', () => ({ getActiveTenantScope: () => undefined }));
afterEach(() => vi.unstubAllGlobals());

it('settles a pending connection when the user cancels before provider readiness', async () => {
  const close = vi.fn();
  vi.stubGlobal(
    'WebSocket',
    class {
      readyState = 0;
      close = close;
    }
  );
  const client = new ASRStreamClient(vi.fn());
  const pending = client.open();
  client.close();
  await expect(pending).rejects.toThrow('已取消');
  expect(close).toHaveBeenCalledOnce();
});

it('keeps model selection explicit on the stream and leaves legacy personal input unchanged', async () => {
  const urls: string[] = [];
  vi.stubGlobal(
    'WebSocket',
    class {
      readyState = 0;
      close = vi.fn();
      constructor(url: string) {
        urls.push(url);
      }
    }
  );
  for (const modelId of ['connected/a/b/c/d', undefined]) {
    const client = new ASRStreamClient(vi.fn(), modelId);
    const pending = client.open();
    client.close();
    await expect(pending).rejects.toThrow('已取消');
  }
  expect(new URL(urls[0]!).searchParams.get('modelId')).toBe('connected/a/b/c/d');
  expect(new URL(urls[1]!).searchParams.has('modelId')).toBe(false);
});

it('only offers models tagged by the model service for realtime transcription', async () => {
  const realtime = {
    modelId: 'asr',
    name: 'ASR',
    source: 'Models',
    modelFeatures: ['realtime-transcription']
  };
  vi.mocked(apiQuery).mockResolvedValue({
    models: [
      realtime,
      { modelId: 'chat', name: 'Chat', source: 'Models', modelFeatures: ['tools'] },
      {
        modelId: 'tts',
        name: 'Voice',
        source: 'Models',
        modelTypes: ['audio'],
        modelFeatures: ['speech-synthesis']
      },
      { modelId: 'untagged', name: 'Other', source: 'Models' }
    ]
  });
  const { signal } = new AbortController();
  expect(await fetchSpeechModels(signal)).toEqual([realtime]);
  expect(apiQuery).toHaveBeenCalledWith('/api/self/v1/asr-models', { signal });
});
