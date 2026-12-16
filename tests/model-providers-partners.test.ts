import { readFileSync, readdirSync } from 'node:fs';
import { importManifestPackage } from '@keeco/imports';
import {
  compileModelService,
  modelAdapterSource,
  type ModelServiceResource
} from '@keeco/model-adapters/model-services/compile';
import { adapterExchange } from '@keeco/model-adapters/providers/adapter-exchange';
import {
  runModelAdapter,
  validateModelServiceAdapters
} from '@keeco/model-adapters/providers/adapter-sandbox';
import { expect, it } from 'vitest';

type Json = Record<string, unknown>;
function load(name: string) {
  const dir = 'packages/plugins/src/modules/model-services/' + name + '/';
  const { supply } = importManifestPackage(
    readdirSync(dir)
      .filter((path) => path === 'keeco.yaml' || path.endsWith('.js'))
      .map((path) => ({ path, content: readFileSync(dir + path) }))
  );
  const component = supply.components[0]!;
  if (component.kind !== 'model-service') throw Error('Expected Model');
  return compileModelService(
    component.descriptor['declaration'] as ModelServiceResource,
    'installed'
  );
}
const providers = [
  'baichuan',
  'deepseek',
  'moonshot',
  'siliconflow',
  'sophnet',
  'stepfun',
  'novita'
];
const services = new Map(providers.map((name) => [name, load(name)]));
const routeFor = (name: string, id: string) =>
  services.get(name)!.routes.find((route) => route.id === id)!;
const extension = (operation: string, input: Json) => ({
  operation: 'model.' + operation,
  version: '1.0.0',
  input
});
async function exchange(
  name: string,
  id: string,
  model: string,
  body: Json | FormData,
  ...upstream: (Json | Response)[]
) {
  const route = routeFor(name, id);
  const calls: { url: string; body: unknown; method: string | undefined }[] = [];
  const grants: boolean[] = [];
  const response = await adapterExchange({
    route,
    baseUrl: route.baseUrl,
    model,
    body,
    operation: 'inference',
    apiKey: 'test-only',
    signal: AbortSignal.timeout(12000),
    timeout: 5000,
    authorize: async (poll) => {
      grants.push(poll);
    },
    touch: () => {},
    accepted: async () => {},
    usage: () => {},
    fetchImpl: async (url, init) => {
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer test-only');
      expect(init?.redirect).toBe('manual');
      calls.push({
        url: String(url),
        method: init?.method,
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body
      });
      const next = upstream.shift();
      if (!next) throw Error('Unexpected request');
      return next instanceof Response ? next : Response.json(next);
    }
  });
  expect(grants).toEqual(calls.map((_, i) => i > 0));
  expect(upstream).toHaveLength(0);
  return { calls, response };
}
function frame(name: string, id: string, phase: 'request' | 'response' | 'poll', args: Json) {
  const route = routeFor(name, id);
  return runModelAdapter(modelAdapterSource(route)!, phase, { protocol: route.protocol, ...args });
}
const image = { mediaType: 'image/png', data: 'YWJj' };
const input = {
  prompt: 'sunset',
  seconds: 6,
  size: '1280x720',
  image: { media_type: 'image/png', data: image.data }
};

it.each(providers)(
  '%s loads through Model package validation without exposing scripts',
  async (name) => {
    const service = services.get(name)!;
    await validateModelServiceAdapters(service);
    expect(JSON.stringify(service)).not.toContain('globalThis.request');
    expect(service.routes.some((route) => route.protocol === 'openai.chat')).toBe(true);
  }
);
it('maps Baichuan text vectors separately from chat', () => {
  expect(routeFor('baichuan', 'text')).toMatchObject({
    baseUrl: 'https://api.baichuan-ai.com/v1',
    protocol: 'openai.embeddings',
    operations: { 'model.embed': '1.0.0' }
  });
});
it('sends DeepSeek OCR as multipart, projects only page fields and rejects undeclared input', async () => {
  const { calls, response } = await exchange(
    'deepseek',
    'web-document',
    'ocr',
    extension('deepseek.ocr', { file: image }),
    {
      pages: [{ index: 0, text: '字', raw: 'other' }],
      usage: { input_tokens: 2, output_tokens: 1 }
    }
  );
  expect(calls[0]?.url).toBe('https://api.deepseek.com/v1/tools/ocr');
  const form = calls[0]?.body as FormData;
  expect(form.get('purpose')).toBe('text_recognition');
  expect(await (form.get('file') as File).text()).toBe('abc');
  expect(await response.json()).toEqual({ pages: [{ index: 0, text: '字' }] });
  await expect(
    exchange(
      'deepseek',
      'web-document',
      'ocr',
      extension('deepseek.ocr', { file: image, path: '/other' })
    )
  ).rejects.toMatchObject({ status: 400 });
});
it('supports DeepSeek beta prefix and HTTP and WebSocket speech protocols', async () => {
  const { calls, response } = await exchange(
    'deepseek',
    'completion',
    'deepseek-flash',
    extension('deepseek.prefix', { messages: [{ role: 'user', content: 'next' }], prefix: 'abc' }),
    { choices: [{ message: { content: 'def' } }] }
  );
  expect(calls[0]).toMatchObject({
    url: 'https://api.deepseek.com/beta/chat/completions',
    body: {
      messages: [
        { role: 'user', content: 'next' },
        { role: 'assistant', prefix: true, content: 'abc' }
      ]
    }
  });
  expect(await response.json()).toEqual({ text: 'def' });
  const speech = await exchange(
    'deepseek',
    'tts',
    'tts',
    { input: 'hello' },
    new Response('wav', { headers: { 'content-type': 'audio/wav' } })
  );
  expect(speech.calls[0]?.body).toEqual({ text: 'hello', format: 'wav', voice_id: 'stella' });
  expect(await speech.response.text()).toBe('wav');
  expect(await frame('deepseek', 'stream', 'request', { body: { type: 'finish' } })).toEqual({
    type: 'json',
    data: { event: 'finish_text' }
  });
});
it('routes Kimi video uploads and search to the selected region', async () => {
  const { calls, response } = await exchange(
    'moonshot',
    'tools-cn',
    'kimi-k3.1-pro',
    extension('kimi.upload', { file: { mediaType: 'video/mp4', data: image.data } }),
    { id: 'file-42' }
  );
  expect(calls[0]?.url).toBe('https://api.moonshot.cn/v1/files');
  expect((calls[0]?.body as FormData).get('purpose')).toBe('video');
  expect(await response.json()).toEqual({ id: 'file-42', url: 'ms://file-42' });
  const search = await exchange(
    'moonshot',
    'tools',
    'kimi-k3.1-pro',
    extension('kimi.search-pro', { text_query: 'news' }),
    { search_results: [{ url: 'https://example.org/', title: 'news' }] }
  );
  expect(search.calls[0]?.url).toBe('https://api.moonshot.ai/v1/tools/search_pro');
  expect(await search.response.json()).toMatchObject({ results: [{ title: 'news' }] });
});
it('maps SiliconFlow edit inputs to numbered images and normalizes video status', async () => {
  const form = new FormData();
  form.set('prompt', 'compose');
  for (const content of ['abc', 'def'])
    form.append('image[]', new Blob([content], { type: 'image/png' }), 'test.png');
  const url = 'https://example.org/out';
  const { calls, response } = await exchange(
    'siliconflow',
    'edit-cn',
    'Qwen/Qwen-Image-Edit',
    form,
    { images: [{ url }] }
  );
  expect(calls[0]).toMatchObject({
    url: 'https://api.siliconflow.cn/v1/images/generations',
    body: { image: 'data:image/png;base64,YWJj', image2: 'data:image/png;base64,ZGVm' }
  });
  expect(await response.json()).toEqual({ data: [{ url }] });
  expect(routeFor('siliconflow', 'video-cn').adapter?.video).toMatchObject({
    statusMethod: 'POST',
    statusField: 'requestId',
    statusPath: '/video/status'
  });
  expect(
    await frame('siliconflow', 'video-cn', 'request', {
      model: 'MiniMaxAI/MiniMax-H3',
      operation: 'create',
      body: input
    })
  ).toMatchObject({ ratio: '16:9', duration: 6, images: [{ role: 'first_frame' }] });
  expect(
    await frame('siliconflow', 'video-cn', 'response', {
      operation: 'status',
      taskId: 'abc',
      body: { status: 'Succeed', results: { videos: [{ url }] } }
    })
  ).toEqual({ body: { status: 'succeeded', id: 'abc', url } });
});
it('binds SophNet CLIP to the approved project path and sends only embedding inputs', async () => {
  const body = extension('sophnet.embed', {
    easyllm_id: 'easy',
    model: 'clip-embeddings',
    input_texts: ['subject'],
    dimensions: 512,
    image
  });
  const { calls, response } = await exchange('sophnet', 'vectors', 'proj-1', body, {
    data: [{ embedding: [0, 1] }]
  });
  expect(calls[0]).toMatchObject({
    url: 'https://www.sophnet.com/api/open-apis/projects/proj-1/easyllms/embeddings',
    body: { input_images: [image.data], model: 'clip-embeddings', easyllm_id: 'easy' }
  });
  expect(await response.json()).toEqual({ vectors: [[0, 1]] });
  await expect(exchange('sophnet', 'vectors', '../path', body)).rejects.toMatchObject({
    status: 502
  });
});
it('polls SophNet image tasks with a fresh grant and maps Fun-ASR transcripts', async () => {
  const url = 'https://example.org/1.png';
  const { calls, response } = await exchange(
    'sophnet',
    'generate',
    'wan2.6-t2i',
    { prompt: 'scene', size: '1024x1024' },
    { output: { taskStatus: 'PENDING', taskId: 'img-1' } },
    { output: { taskStatus: 'SUCCEEDED', results: [{ url }] } }
  );
  expect(calls[0]?.body).toMatchObject({
    input: { prompt: 'scene' },
    parameters: { size: '1024*1024' }
  });
  expect(calls[1]).toEqual({
    url: 'https://www.sophnet.com/api/open-apis/projects/easyllms/imagegenerator/task/img-1',
    method: 'GET',
    body: undefined
  });
  expect(await response.json()).toEqual({ data: [{ url }] });
  expect(
    await frame('sophnet', 'transcribe', 'response', {
      pending: { id: 'asr' },
      body: { taskId: 'asr', status: 'SUCCEEDED', results: [{ transcripts: [{ text: 'said' }] }] }
    })
  ).toEqual({ body: { text: 'said' } });
});
it('preserves the StepFun task ID even when the query response omits it', async () => {
  const { calls, response } = await exchange(
    'stepfun',
    'tools',
    'step-asr',
    extension('stepfun.asr', { url: 'https://example.org/a.wav', format: 'wav' }),
    { task_id: 'asr-1' },
    {
      duration: 0.5,
      result: [{ text: 'ok', utterances: [{ text: 'ok', start_time: 0, end_time: 500 }] }]
    }
  );
  expect(calls[1]).toEqual({
    url: 'https://api.stepfun.com/v1/audio/asr/file/query',
    method: 'POST',
    body: { task_id: 'asr-1' }
  });
  expect(await response.json()).toMatchObject({ duration: 0.5, channels: [{ text: 'ok' }] });
  const pending = { task_id: 'music-1' };
  expect(
    await frame('stepfun', 'music', 'response', {
      pending,
      operation: 'model.stepfun.music',
      body: { status: 'RUNNING' }
    })
  ).toEqual({ pending });
  expect(
    await frame('stepfun', 'music', 'request', {
      model: 'stepaudio-3-music-preview',
      operation: 'model.stepfun.music',
      body: {
        task: 'music_cover',
        caption: 'folk',
        lyrics: 'test',
        reference_audio: { mediaType: 'audio/mpeg', data: 'YWJj' }
      }
    })
  ).toMatchObject({ song_audio: 'YWJj', model_id: 'stepaudio-3-music-preview' });
});
it('starts StepFun PCM input and completes only on final text after commit', async () => {
  expect(
    await frame('stepfun', 'recognize', 'request', {
      eventId: 'evt',
      model: 'step-asr',
      body: { type: 'open' }
    })
  ).toMatchObject({
    waitForReady: true,
    data: {
      event_id: 'evt',
      type: 'session.update',
      session: { audio: { input: { format: { rate: 16000 } } } }
    }
  });
  const body = {
    type: 'json',
    data: { type: 'conversation.item.input_audio_transcription.completed', transcript: 'hello' }
  };
  for (const finishing of [false, true])
    expect(await frame('stepfun', 'recognize', 'response', { body, finishing })).toEqual({
      type: 'json',
      data: { kind: 'final', text: 'hello', ended: finishing }
    });
});
it('decodes Novita MiniMax speech and retrieves the matching download URL without forwarding credentials', async () => {
  const synth = await exchange(
    'novita',
    'minimax-tts',
    'speech-2.8-hd',
    { input: 'hi', voice: 'English_CalmWoman' },
    { data: { audio: '49443300' }, base_resp: { status_code: 0 } }
  );
  expect(synth.response.headers.get('content-type')).toBe('audio/mpeg');
  expect(Buffer.from(await synth.response.arrayBuffer()).toString('hex')).toBe('49443300');
  const url = 'https://assets.example.org/audio?signature=test';
  const { calls, response } = await exchange(
    'novita',
    'voice-tools',
    'speech-2.8-turbo',
    extension('novita.speech.long', { text: 'hello', voice_id: 'speaker' }),
    { task_id: '123' },
    { task_id: '123', status: 'Success', file_id: 456 },
    { file: { file_id: '456', download_url: url }, base_resp: { status_code: 0 } }
  );
  expect(calls[1]?.url).toBe(
    'https://api.novita.ai/v3/minimax-en/v1/query/t2a_async_query_v2?task_id=123'
  );
  expect(calls[2]).toEqual({
    url: 'https://api.novita.ai/v3/minimax-en/v1/files/retrieve?file_id=456',
    method: 'GET',
    body: undefined
  });
  expect(await response.json()).toEqual({ task_id: '123', file_id: '456', url });
}, 12000);

it('rejects mismatched Novita tasks, file IDs and insecure download URLs', async () => {
  const pending = { id: '123', file_id: '456' };
  for (const file of [
    { file_id: 789, download_url: 'https://assets.example.org/file' },
    { file_id: 456, download_url: 'http://assets.example.org/file' }
  ]) {
    await expect(
      frame('novita', 'voice-tools', 'response', {
        operation: 'model.novita.speech.long',
        pending,
        body: { file }
      })
    ).rejects.toThrow();
  }
  await expect(
    frame('novita', 'video-tools', 'response', {
      operation: 'model.novita.reference',
      pending: { id: 'mine' },
      body: { task: { id: 'other', status: 'running' } }
    })
  ).rejects.toThrow();
});
it('passes a reference image to Novita decisions and distinguishes it from H3 first-frame generation', async () => {
  const { calls, response } = await exchange(
    'novita',
    'decide',
    'autotrust/jev-27b-vl',
    extension('novita.decide', { kind: 'noul', question: 'Is this blue?', image }),
    { choice: 'yes', choice_index: 0, options: ['yes', 'no'], probabilities: [0.95, 0.05] }
  );
  expect(calls[0]?.body).toMatchObject({ state: ['', { image: 'data:image/png;base64,YWJj' }] });
  expect(await response.json()).toMatchObject({ choice: 'yes' });
  expect(
    await frame('novita', 'h3', 'request', {
      model: 'MiniMax-H3',
      operation: 'create',
      body: input
    })
  ).toMatchObject({ ratio: 'adaptive', content: [{ type: 'text' }, { role: 'first_frame' }] });
});

it('keeps System One choice labels on the wire and rejects repeated labels', async () => {
  const first = { name: 'one', description: 'first option' };
  const criteria = [first, { name: 'two', description: 'second option' }];
  const body = { state: 'first', question: 'Which?', criteria };
  const { calls, response } = await exchange(
    'siliconflow',
    'completion',
    'Kev-4B',
    extension('siliconflow.choice', body),
    {
      answers: { answer: { type: 'choice', choice: 'one' } },
      usage: { input_tokens: 2, output_tokens: 1 }
    }
  );
  expect(calls[0]?.body).toMatchObject({
    questions: {
      answer: { type: 'choice', criteria: { one: 'first option', two: 'second option' } }
    }
  });
  expect(await response.json()).toEqual({ choice: 'one' });
  await expect(
    exchange(
      'siliconflow',
      'completion',
      'Kev-4B',
      extension('siliconflow.choice', { ...body, criteria: [first, first] })
    )
  ).rejects.toThrow();
});

it('normalizes SophNet OCR positions and preserves document suffixes for attachment inputs', async () => {
  const ocr = await exchange(
    'sophnet',
    'document',
    'PaddleOCR-VL-1.5',
    extension('sophnet.ocr', { image }),
    { status: 0, result: [{ label: 'text', texts: 'ok', position: '0,0,720,1920' }] }
  );
  expect(await ocr.response.json()).toEqual({
    paragraphs: [{ text: 'ok', label: 'text', position: [0, 0, 720, 1920] }]
  });
  const doc = await exchange(
    'sophnet',
    'document',
    'parse',
    extension('sophnet.parse', {
      file: {
        mediaType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        data: 'YWJj'
      }
    }),
    { data: 'parsed' }
  );
  const file = (doc.calls[0]?.body as FormData).get('file') as File;
  expect(file.name).toBe('document.docx');
  expect(await doc.response.json()).toEqual({ markdown: 'parsed' });
});

it('requests JSON for direct StepFun file transcription with the bound ASR model', async () => {
  const form = new FormData();
  form.set('file', new Blob(['audio'], { type: 'audio/wav' }), 'speech.wav');
  const { calls, response } = await exchange('stepfun', 'transcribe', 'stepaudio-2.5-asr', form, {
    text: 'hello'
  });
  expect(calls[0]?.url).toBe('https://api.stepfun.com/v1/audio/transcriptions');
  const parts = calls[0]?.body as FormData;
  expect(parts.get('response_format')).toBe('json');
  expect(parts.get('model')).toBe('stepaudio-2.5-asr');
  expect(await response.json()).toEqual({ text: 'hello' });
});

it('requires a source video and preserves its duration for SophNet HappyWan edits', async () => {
  const media = [{ type: 'reference_video', url: 'https://example.org/input.mp4' }];
  const context = { operation: 'model.sophnet.happywan', model: 'happywan-prime' };
  const body = { reference_task_type: 'edit', prompt: 'new style', media };
  expect(await frame('sophnet', 'document', 'request', { ...context, body })).toEqual({
    model: 'happywan-prime',
    input: { prompt: 'new style', media },
    parameters: { ratio: 'adaptive', duration: -1, reference_task_type: 'edit' }
  });
  await expect(
    frame('sophnet', 'document', 'request', { ...context, body: { ...body, media: [] } })
  ).rejects.toThrow();
  expect(
    await frame('sophnet', 'document', 'response', {
      ...context,
      pending: { id: 'v1' },
      body: {
        output: {
          task_id: 'v1',
          task_status: 'SUCCEEDED',
          video_url: 'https://example.org/out.mp4'
        }
      }
    })
  ).toEqual({ body: { url: 'https://example.org/out.mp4' } });
});
