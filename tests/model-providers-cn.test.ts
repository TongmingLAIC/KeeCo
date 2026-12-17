import { readFileSync, readdirSync } from 'node:fs';
import { expect, it } from 'vitest';
import { importManifestPackage } from '@keeco/imports';
import { parseVideoObservation } from '@keeco/model-adapters';
import { validateEmbeddingResponse } from '@keeco/model-adapters/providers/embeddings';
import {
  compileModelService,
  modelAdapterSource,
  type ModelServiceResource
} from '@keeco/model-adapters/model-services/compile';
import {
  runModelAdapter,
  validateModelServiceAdapters
} from '@keeco/model-adapters/providers/adapter-sandbox';
import { adapterExchange } from '@keeco/model-adapters/providers/adapter-exchange';

const providers = ['alibaba-cn', 'minimax', 'zhipu', 'volcengine-ark', 'qianfan', 'tencent'];
const services = providers.map((name) => {
  const dir = 'packages/plugins/src/modules/model-services/' + name;
  const { supply } = importManifestPackage(
    readdirSync(dir)
      .filter((path) => path === 'keeco.yaml' || path.endsWith('.js'))
      .map((path) => ({ path, content: readFileSync(dir + '/' + path) }))
  );
  const component = supply.components[0]!;
  if (component.kind !== 'model-service') throw Error('Expected Model');
  return compileModelService(
    component.descriptor['declaration'] as ModelServiceResource,
    'installed'
  );
});
function registration(name: string) {
  return services.find((service) => service.service.name === name)!;
}
function lookup(name: string, id: string) {
  return registration(name).routes.find((route) => route.id === id)!;
}

it.each(providers)(
  'imports %s from its own package, compiles all scripts and keeps their source private',
  async (name) => {
    const service = registration(name);
    expect(JSON.stringify(service)).not.toContain('globalThis');
    expect(service.routes.map((route) => route.protocol)).toEqual(
      expect.arrayContaining(['openai.chat', 'openai.images.generations', 'openai.responses'])
    );
    await validateModelServiceAdapters(service);
  }
);

type Json = Record<string, unknown>;
const operation = (name: string, input: Json) => ({
  operation: 'model.' + name,
  version: '1.0.0',
  input
});
const clip = 'https://media.example/clip.mp4';
const picture = 'https://media.example/image.png';
const inline = 'data:image/png;base64,AQID';
const image = { type: 'base64', media_type: 'image/png', data: 'AQID' };
function upload(kind: string) {
  const form = new FormData();
  form.append(
    kind === 'audio' ? 'file' : 'image',
    new Blob([new Uint8Array([1, 2, 3])], { type: kind === 'audio' ? 'audio/wav' : 'image/png' }),
    kind === 'audio' ? 'test.wav' : 'test.png'
  );
  if (kind === 'image') form.append('prompt', 'a cat');
  return form;
}

async function exchange(
  name: string,
  id: string,
  model: string,
  body: Json | FormData,
  upstream: Json | Response,
  clientId?: string
) {
  const route = lookup(name, id);
  let url = '';
  let request!: Json | FormData;
  const response = await adapterExchange({
    route,
    ...(clientId && { clientId }),
    baseUrl: route.baseUrl,
    model,
    body,
    operation: 'inference',
    apiKey: 'fixture-only',
    signal: AbortSignal.timeout(6000),
    timeout: 5000,
    fetchImpl: async (target, init) => {
      expect(init?.redirect).toBe('manual');
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fixture-only');
      url = String(target);
      request =
        init?.body instanceof FormData
          ? init.body
          : init?.body instanceof URLSearchParams
            ? Object.fromEntries(init.body)
            : JSON.parse(String(init?.body));
      expect(JSON.stringify(request)).not.toContain('fixture-only');
      return upstream instanceof Response ? upstream : Response.json(upstream);
    },
    authorize: async () => {},
    accepted: async () => {},
    touch: () => {},
    usage: () => {}
  });
  const output = response.headers.get('content-type')?.includes('json')
    ? await response.json()
    : await response.text();
  return { url, request, output };
}

it('adapts DashScope multimodal inputs and normalizes its vectors, scores, images and speech', async () => {
  const result = await exchange(
    'alibaba-cn',
    'vision-embedding',
    'qwen3-vl-embedding',
    { input: [{ type: 'image', source: image }] },
    { output: { embeddings: [{ embedding: [0.1] }] } }
  );
  expect(result.request).toMatchObject({ input: { contents: [{ image: inline }] } });
  expect(
    validateEmbeddingResponse(result.output, { input: [{ type: 'image', source: image }] })
  ).toEqual({ model: 'qwen3-vl-embedding', data: [{ index: 0, embedding: [0.1] }] });
  const results = [{ index: 0, relevance_score: 1 }];
  const rank = await exchange(
    'alibaba-cn',
    'rerank',
    'qwen3-rerank',
    { query: 'word', documents: ['doc'], top_n: 1 },
    { output: { results } }
  );
  expect(rank.request).toMatchObject({
    input: { query: 'word', documents: ['doc'] },
    parameters: { top_n: 1 }
  });
  expect(rank.output).toEqual({ results });
  const edit = await exchange('alibaba-cn', 'edit', 'qwen-image-2.1-pro', upload('image'), {
    output: { choices: [{ message: { content: [{ image: picture }] } }] }
  });
  expect(edit.request).toMatchObject({
    input: { messages: [{ role: 'user', content: [{ image: inline }, { text: 'a cat' }] }] }
  });
  expect(edit.output).toEqual({ data: [{ url: picture }] });
  const asr = await exchange('alibaba-cn', 'transcribe', 'qwen3-asr-flash', upload('audio'), {
    choices: [{ message: { content: 'word' } }]
  });
  expect(asr.request).toMatchObject({
    messages: [
      { content: [{ type: 'input_audio', input_audio: { data: 'data:audio/wav;base64,AQID' } }] }
    ]
  });
  expect(asr.output).toEqual({ text: 'word' });
  const url = 'https://media.example/tts.wav';
  const tts = await exchange(
    'alibaba-cn',
    'tts',
    'qwen3-tts-flash',
    operation('qwen.tts', { text: '你好', voice: 'Cherry' }),
    { output: { audio: { url } } }
  );
  expect(tts.output).toEqual({ url });
});

it.each([
  [
    'qianfan',
    'variation',
    'ernie-irag-edit',
    'https://qianfan.baidubce.com/v2/images/edits',
    { image: inline, feature: 'variation' }
  ],
  [
    'minimax',
    'edit-cn',
    'MiniMax-H3-Image',
    'https://api.minimax.cn/v1/images/edits',
    { images: [{ image_url: inline }] }
  ],
  [
    'tencent',
    'edit',
    'hy-image-v3',
    'https://tokenhub.tencentmaas.com/v1/wand/hunyuan-image/v3-generation',
    { images: [inline] }
  ],
  [
    'qianfan',
    'edit',
    'qwen-image-edit',
    'https://qianfan.baidubce.com/v2/images/edits',
    { image: inline }
  ],
  [
    'volcengine-ark',
    'edit',
    'seedream',
    'https://ark.cn-beijing.volces.com/api/v3/images/generations',
    { image: inline }
  ]
] as const)(
  'maps %s image upload to its fixed endpoint',
  async (name, id, model, target, expected) => {
    const output = { data: [{ url: picture }] };
    const result = await exchange(name, id, model, upload('image'), output);
    expect(result.url).toBe(target);
    expect(result.request).toMatchObject({ model, prompt: 'a cat', ...expected });
    expect(result.output).toEqual(output);
  }
);

it('sends MiniMax ASR multipart, decodes hexadecimal TTS and validates music and token contracts', async () => {
  const asr = await exchange('minimax', 'transcribe-intl', 'asr-1.0', upload('audio'), {
    text: 'word'
  });
  expect((asr.request as FormData).get('file')).toMatchObject({ name: 'test.wav', size: 3 });
  expect(asr.output).toEqual({ text: 'word' });
  const speech = await exchange(
    'minimax',
    'tts-cn',
    'speech-2.8-hd',
    { input: 'word', voice: 'voice-a' },
    {
      base_resp: { status_code: 0 },
      extra_info: { audio_format: 'mp3' },
      data: { audio: '49443374657374' }
    }
  );
  expect(speech.request).toMatchObject({
    text: 'word',
    voice_setting: { voice_id: 'voice-a' },
    output_format: 'hex'
  });
  expect(speech.output).toEqual('ID3test');
  const url = 'https://media.example/music.mp3';
  const song = await exchange(
    'minimax',
    'tools-intl',
    'Music-3.0',
    operation('minimax.music', { prompt: 'pop', lyrics: 'lyrics' }),
    { data: { audio: url } }
  );
  expect(song.url).toBe('https://api.minimax.io/v1/music_generation');
  expect(song.output).toEqual({ url });
  const lyrics = await exchange(
    'minimax',
    'tools-intl',
    'Music-3.0',
    operation('minimax.lyrics', { prompt: 'summer' }),
    { song_title: 'song', lyrics: 'lyrics' }
  );
  expect(lyrics.request).toEqual({ mode: 'write_full_song', prompt: 'summer' });
  expect(lyrics.output).toEqual({ song_title: 'song', lyrics: 'lyrics' });
  const tokens = await exchange(
    'minimax',
    'tools-cn',
    'MiniMax-M4',
    operation('minimax.tokens', { text: 'hello' }),
    { input_tokens: 3 }
  );
  expect(tokens.request).toEqual({ model: 'MiniMax-M4', input: 'hello' });
});

it('binds GLM OCR and tokenizer to separate operations and rejects undeclared fields', async () => {
  const input = { file: { mediaType: 'image/png', data: 'AQID' } };
  const ocr = await exchange('zhipu', 'tools', 'glm-ocr', operation('glm.ocr', input), {
    md_results: '# title'
  });
  expect(ocr.url).toBe('https://open.bigmodel.cn/api/paas/v4/layout_parsing');
  expect(ocr.request).toEqual({ model: 'glm-ocr', file: inline });
  expect(ocr.output).toEqual({ markdown: '# title' });
  const tokenizer = await exchange(
    'zhipu',
    'tools',
    'glm-5',
    operation('glm.tokenize', { text: 'hello' }),
    { usage: { total_tokens: 4 } }
  );
  expect(tokenizer.url).toBe('https://open.bigmodel.cn/api/paas/v4/tokenizer');
  expect(tokenizer.output).toEqual({ total_tokens: 4 });
  await expect(
    exchange('zhipu', 'tools', 'glm-ocr', operation('glm.ocr', { ...input, endpoint: clip }), {})
  ).rejects.toThrow();
});

it('uses an explicitly supplied anonymous Baidu client ID for ASR and form-encoded synthesis', async () => {
  const cuid = 'sample-123';
  const asr = await exchange(
    'qianfan',
    'transcribe',
    'qianfan-asr-v1',
    operation('qianfan.asr', { speech: 'AQID', cuid }),
    { error_code: 0, result: ['word'] }
  );
  expect(asr.request).toMatchObject({ cuid, rate: 16000, speech: 'AQID' });
  expect(asr.output).toEqual({ text: 'word' });
  const tts = await exchange(
    'qianfan',
    'tts',
    'tts',
    { input: '你好 & Hi', cuid, voice: '0' },
    new Response('ID3output', { headers: { 'content-type': 'audio/mpeg' } })
  );
  expect(tts.request).toMatchObject({ cuid, tex: '你好 & Hi', per: '0', aue: '3' });
  expect(tts.output).toBe('ID3output');
  const clientId = '1234567890abcdef1234567890abcdef';
  const run = (id?: string) =>
    exchange(
      'qianfan',
      'tts',
      'tts',
      { input: 'hello', voice: '0' },
      new Response('ID3ok', { headers: { 'content-type': 'audio/mpeg' } }),
      id
    );
  expect((await run(clientId)).request).toMatchObject({ cuid: clientId });
  await expect(run()).rejects.toThrow();
});

it('polls the fixed Ark task collection and rejects a different Seed3D job', async () => {
  const route = lookup('volcengine-ark', 'tools');
  const tokenize = await exchange(
    'volcengine-ark',
    'tools',
    'doubao',
    operation('ark.tokenize', { text: 'a' }),
    { data: [{ token_ids: [1], total_tokens: 1 }] }
  );
  expect(tokenize.request).toMatchObject({ text: ['a'] });
  const run = (phase: 'request' | 'response' | 'poll', input: Json) =>
    runModelAdapter(modelAdapterSource(route)!, phase, {
      model: 'doubao-seed3d',
      protocol: route.protocol,
      operation: 'model.ark.seed3d',
      ...input
    });
  expect(await run('request', { body: { image_url: picture } })).toMatchObject({
    content: [{ type: 'image_url', image_url: { url: picture } }]
  });
  const { pending } = await run('response', { body: { id: 'task1' } });
  expect(await run('poll', { pending })).toEqual({ id: 'task1' });
  const body = {
    id: 'task1',
    status: 'succeeded',
    content: { file_url: 'https://media.example/scene.zip' }
  };
  expect(await run('response', { pending, body })).toEqual({ body: body.content });
  await expect(run('response', { pending, body: { ...body, id: 'task2' } })).rejects.toThrow();
});

it.each([
  [
    'alibaba-cn',
    'wan',
    'wan2.6-i2v',
    5,
    '1280x720',
    { input: { img_url: inline }, parameters: { resolution: '720P', duration: 5 } },
    { output: { task_id: 'task1', task_status: 'PENDING' } },
    {
      output: { task_id: 'task1', task_status: 'SUCCEEDED', video_url: clip },
      usage: { duration: 5 }
    }
  ],
  [
    'zhipu',
    'cogvideox',
    'cogvideox-3',
    5,
    '1280x720',
    { image_url: inline, size: '1280x720' },
    { id: 'task1', task_status: 'PROCESSING' },
    { id: 'task1', task_status: 'SUCCESS', video_result: [{ url: clip }] }
  ],
  [
    'qianfan',
    'video',
    'K3.0',
    5,
    '1280x720',
    { type: 'img2video', model_parameters: { image: 'AQID', duration: '5', mode: 'std' } },
    { code: 0, data: { task_id: 'task1', task_status: 'submitted' } },
    {
      code: 0,
      data: {
        task_id: 'task1',
        task_status: 'succeed',
        task_result: { videos: [{ url: clip, duration: '5' }] }
      }
    }
  ],
  [
    'minimax',
    'h3-cn',
    'MiniMax-H3',
    5,
    '1366x768',
    {
      content: [
        { type: 'text', text: 'move' },
        { type: 'image_url', image_url: { url: inline }, role: 'first_frame' }
      ]
    },
    { task_id: 'task1' },
    { id: 'task1', status: 'succeeded', content: { url: clip }, duration: 5 }
  ],
  [
    'minimax',
    'hailuo',
    'MiniMax-Hailuo-2.3',
    6,
    '1366x768',
    { first_frame_image: inline, duration: 6 },
    { task_id: 'task1' },
    { task_id: 'task1', status: 'Success', file_id: 'file1' }
  ],
  [
    'tencent',
    'video',
    'hy-video-v1.5',
    5,
    '1280x720',
    { image: inline, resolution: '720p' },
    { task_id: 'task1' },
    { task_id: 'task1', status: 'succeeded', videos: [{ url: clip }] }
  ]
] as const)(
  'normalizes %s video %s creation, polling and result references',
  async (name, id, model, seconds, size, expected, created, ready) => {
    const route = lookup(name, id);
    const run = (phase: 'request' | 'response', operation: string, body: Json) =>
      runModelAdapter(modelAdapterSource(route)!, phase, {
        model,
        protocol: route.protocol,
        operation,
        body
      });
    expect(await run('request', 'create', { prompt: 'move', image, seconds, size })).toMatchObject({
      model,
      ...expected
    });
    const accepted = await run('response', 'create', created);
    expect(
      parseVideoObservation(route.protocol, accepted.body, undefined, route.adapter!.video)
    ).toMatchObject({ taskId: 'task1', state: 'running' });
    const status = await run('response', 'status', ready);
    if (id === 'hailuo') {
      expect(status.body).toEqual({ id: 'task1', status: 'succeeded', file_id: 'file1' });
      expect(await run('response', 'file', { file: { download_url: clip } })).toEqual({
        body: { url: clip }
      });
    } else
      expect(
        parseVideoObservation(route.protocol, status.body, 'task1', route.adapter!.video)
      ).toMatchObject({ state: 'succeeded', result: { kind: 'public-url', url: clip } });
  }
);
it('adapts Qwen live audio, protects the model selection and retains both Wan input frames', async () => {
  const route = lookup('alibaba-cn', 'qwen-live');
  expect(route.adapter).toMatchObject({ path: '/realtime', modelQuery: 'model' });
  const run = (phase: 'request' | 'response', body: Json) =>
    runModelAdapter(modelAdapterSource(route)!, phase, {
      model: 'qwen3-livetranslate-flash-realtime',
      eventId: 'e1',
      body
    });
  expect(await run('request', { type: 'open' })).toMatchObject({ waitForReady: true });
  expect(await run('response', { type: 'json', data: { type: 'session.created' } })).toEqual({
    type: 'ready'
  });
  expect(await run('request', { type: 'binary', data: 'AQID' })).toEqual({
    type: 'json',
    data: { event_id: 'e1', type: 'input_audio_buffer.append', audio: 'AQID' }
  });
  await expect(
    run('request', { type: 'json', data: { type: 'session.update', session: { model: 'other' } } })
  ).rejects.toThrow();
  expect(await run('request', { type: 'finish' })).toMatchObject({
    data: { type: 'session.finish' }
  });
  const wan = await runModelAdapter(modelAdapterSource(lookup('alibaba-cn', 'wan'))!, 'request', {
    model: 'wan3.0-video',
    body: { prompt: 'move', seconds: 24, size: '1280x720', image, lastFrame: image }
  });
  expect(wan).toMatchObject({
    input: {
      media: [
        { type: 'first_frame', url: inline },
        { type: 'last_frame', url: inline }
      ]
    }
  });
});

it.each([
  ['minimax', 'live-cn', 'speech-2.8-turbo'],
  ['minimax', 'live-intl', 'speech-2.8-turbo'],
  ['tencent', 'live', 'minimax-speech-2.8-turbo']
])('pins %s %s live synthesis to the selected voice model', async (name, id, model) => {
  const route = lookup(name, id);
  const run = (phase: 'request' | 'response', body: Json) =>
    runModelAdapter(modelAdapterSource(route)!, phase, { model, body });
  const open = await run('request', { type: 'open' });
  if (name === 'tencent')
    expect(route.adapter?.sockets?.[String(open.socket)]).toEqual({
      path: '/wand/ws/' + model,
      query: { isProxy: '1' }
    });
  expect(await run('response', { type: 'json', data: { event: 'connected_success' } })).toEqual({
    type: 'ready'
  });
  const data = { event: 'task_start', voice_setting: { voice_id: 'male-qn-qingse' } };
  expect(await run('request', { type: 'json', data })).toMatchObject({
    data: { model: 'speech-2.8-turbo' }
  });
  await expect(
    run('request', { type: 'json', data: { ...data, model: 'other' } })
  ).rejects.toThrow();
  expect(await run('request', { type: 'finish' })).toMatchObject({
    data: { event: 'task_finish' }
  });
});

it('submits one fused TokenHub vector, handles audio links and pins Hi3D polling to the submitted job', async () => {
  const model = 'kinfra-vl-embedding-2b';
  const request = {
    input: [
      {
        type: 'multimodal',
        content: [
          { type: 'text', text: 'a' },
          { type: 'image', source: image }
        ]
      }
    ]
  };
  const vector = await exchange('tencent', 'kinfra', model, request, {
    model,
    data: [{ index: 0, embedding: [0.2] }]
  });
  expect(vector.request).toMatchObject({
    input: [
      { type: 'text', text: 'a' },
      { type: 'image_url', image_url: { url: inline } }
    ]
  });
  expect(validateEmbeddingResponse(vector.output, request)).toMatchObject({ model });
  const url = 'https://media.example/audio.mp3';
  const tts = await exchange(
    'tencent',
    'tools',
    'minimax-speech-2.8-hd',
    operation('tokenhub.tts', { text: 'ok', voice: 'v' }),
    { data: { audio: url } }
  );
  expect(tts.request).toMatchObject({ voice_setting: { voice_id: 'v' }, output_format: 'url' });
  expect(tts.output).toEqual({ url });
  const music = await exchange(
    'tencent',
    'tools',
    'minimax-music-v3.0',
    operation('tokenhub.music', { prompt: 'pop', lyrics: 'text' }),
    { data: { audio: url } }
  );
  expect(music.url).toBe('https://tokenhub.tencentmaas.com/v1/wand/minimax-music/generation');
  const route = lookup('tencent', 'tools');
  const run = (phase: 'request' | 'response' | 'poll', input: Json) =>
    runModelAdapter(modelAdapterSource(route)!, phase, {
      model: 'hi3d-3.0',
      protocol: route.protocol,
      operation: 'model.tokenhub.hi3d',
      ...input
    });
  expect(await run('request', { body: { image_base64: 'AQID' } })).toMatchObject({
    model: 'hi3d-3.0',
    image_base64: 'AQID'
  });
  const { pending } = await run('response', { body: { id: 'task1', status: 'queued' } });
  expect(await run('poll', { pending })).toEqual({ model: 'hi3d-3.0', id: 'task1' });
  const data = { url: 'https://media.example/scene.zip' };
  expect(await run('response', { pending, body: { status: 'completed', data } })).toEqual({
    body: data
  });
});

it('uses the bound GLM search engine and projects only declared result fields', async () => {
  const result = { title: 'title', link: 'https://example.org/', content: 'text' };
  const search = await exchange(
    'zhipu',
    'tools',
    'search_std',
    operation('glm.search', { query: 'Q' }),
    { search_result: [{ ...result, icon: 'icon' }] }
  );
  expect(search.url).toBe('https://open.bigmodel.cn/api/paas/v4/web_search');
  expect(search.request).toEqual({ search_engine: 'search_std', search_query: 'Q' });
  expect(search.output).toEqual({ results: [result] });
});
