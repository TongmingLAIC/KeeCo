import { expect, it } from 'vitest';
import { modelServiceDirectory } from '@keeco/contracts/omniroute/model-service-setup';
import { executeNativeModel, parseVideoObservation } from '@keeco/model-adapters';
import { modelAdapterSource } from '@keeco/model-adapters/model-services/compile';
import { createModelAdapterSandbox } from '@keeco/model-adapters/providers/adapter-sandbox';

const services = modelServiceDirectory.builtin();
type Json = Record<string, unknown>;
function routeOf(name: string, id: string) {
  const route = services
    .find((item) => item.service.name === name)
    ?.routes.find((r) => r.id === id);
  if (!route) throw Error('Missing ' + name + '/' + id);
  return route;
}
async function call(
  name: string,
  id: string,
  model: string,
  body: Json | FormData,
  upstream: Json | Response
) {
  const route = routeOf(name, id);
  const protocol = route.protocol;
  let request!: { url: string; body: Json | FormData; headers: Headers };
  const result = await executeNativeModel({
    binding: { protocol, apiKey: 'fixture', baseUrl: route.baseUrl, model },
    request: { protocol, body },
    ...(route.adapter && { adapterRoute: route }),
    fetchImpl: async (url, init) => {
      request = {
        url: String(url),
        body: init?.body instanceof FormData ? init.body : JSON.parse(String(init?.body)),
        headers: new Headers(init?.headers)
      };
      return upstream instanceof Response ? upstream : Response.json(upstream);
    },
    beforeDispatch: async () => {},
    onSettled: async () => {}
  });
  const response = new Response(result.body, { headers: result.headers });
  const output = response.headers.get('content-type')?.includes('json')
    ? await response.json()
    : await response.text();
  return { request, output };
}

const operation = (name: string, input: Json) => ({
  operation: 'model.' + name,
  version: '1.0.0',
  input
});
const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAEC' } };
const content = [
  { type: 'text', text: 'read' },
  { type: 'image_url', image_url: { url: 'data:image/png;base64,AAEC' } }
];
it('routes Cerebras completions and rejects undeclared extension fields', async () => {
  const run = (input: Json) =>
    call('cerebras', 'complete', 'qwen-3.8-27b', operation('text.complete', input), {
      choices: [{ text: 'done' }]
    });
  const { request, output } = await run({ prompt: 'next' });
  expect(request.url).toBe('https://api.cerebras.ai/v1/completions');
  expect(request.body).toEqual({ prompt: 'next', model: 'qwen-3.8-27b', stream: false });
  expect(output).toEqual({ text: 'done' });
  await expect(run({ prompt: 'next', model: 'other' })).rejects.toMatchObject({ status: 400 });
});

it('adapts Cohere vision chat, streaming text and fused embeddings', async () => {
  const body = { messages: [{ role: 'user', content }] };
  const { request, output } = await call('cohere', 'cohere', 'command-a-vision-07-2025', body, {
    message: { content: [{ type: 'text', text: 'hello' }] },
    finish_reason: 'COMPLETE',
    usage: { tokens: { input_tokens: 3, output_tokens: 1 } }
  });
  expect(request.url).toBe('https://api.cohere.com/v2/chat');
  expect(request.body).toMatchObject(body);
  expect(output.choices[0].message.content).toBe('hello');
  expect(output.usage.total_tokens).toBe(4);
  const frames = [
    { type: 'content-delta', delta: { message: { content: { text: 'yes' } } } },
    { type: 'message-end', delta: { finish_reason: 'COMPLETE' } }
  ];
  const stream = await call(
    'cohere',
    'cohere',
    'command-a-03-2025',
    { ...body, stream: true },
    new Response(frames.map((row) => 'data: ' + JSON.stringify(row) + '\n\n').join(''), {
      headers: { 'content-type': 'text/event-stream' }
    })
  );
  expect(stream.output).toContain('"content":"yes"');
  expect(stream.output).toContain('"finish_reason":"stop"');
  const embed = await call(
    'cohere',
    'multimodal',
    'embed-v4.0',
    {
      input: [{ type: 'multimodal', content: [{ type: 'text', text: 'read' }, image] }],
      task: 'retrieval.query'
    },
    { embeddings: { float: [[0.2, 0.5]] } }
  );
  expect(embed.request.body).toMatchObject({ inputs: [{ content }], input_type: 'search_query' });
  expect(embed.output.data[0].embedding).toEqual([0.2, 0.5]);
  const tokens = await call(
    'cohere',
    'tokens',
    'command-a-03-2025',
    operation('text.detokenize', { tokens: [2, 5] }),
    { text: 'abc' }
  );
  expect(tokens.request.url).toBe('https://api.cohere.com/v1/detokenize');
  expect(tokens.output).toEqual({ text: 'abc' });
});

it('uses Groq native Responses and keeps multipart translation intact', async () => {
  const form = new FormData();
  form.append('file', new Blob(['audio'], { type: 'audio/wav' }), 'sample.wav');
  const { request } = await call('groq', 'translate', 'whisper-large-v3', form, { text: 'Hi' });
  expect(request.url).toBe('https://api.groq.com/openai/v1/audio/translations');
  expect((request.body as FormData).get('model')).toBe('whisper-large-v3');
  expect((request.body as FormData).get('file')).toMatchObject({
    name: 'sample.wav',
    type: 'audio/wav'
  });
  expect(
    (await call('groq', 'groq-responses', 'openai/gpt-oss-20b', { input: 'Hello' }, {})).request.url
  ).toBe('https://api.groq.com/openai/v1/responses');
});

it('preserves Jina image classification, segmentation and search service boundaries', async () => {
  const result = await call(
    'jina',
    'processing',
    'jina-clip-v2',
    operation('content.classify', { input: [{ image: 'AAEC' }], labels: ['a', 'b'] }),
    { data: [{ index: 0, prediction: 'b', score: 0.75, object: 'classification' }] }
  );
  expect(result.request.url).toBe('https://api.jina.ai/v1/classify');
  expect(result.output).toEqual({ predictions: [{ index: 0, prediction: 'b', score: 0.75 }] });
  const split = await call(
    'jina',
    'processing',
    'cl100k_base',
    operation('text.segment', { content: 'Hello.' }),
    { chunks: ['Hello.'], num_tokens: 2 }
  );
  expect(split.request.body).toEqual({
    content: 'Hello.',
    tokenizer: 'cl100k_base',
    return_chunks: true
  });
  expect(routeOf('jina', 'jina-deepsearch').baseUrl).toBe('https://deepsearch.jina.ai/v1');
});

it('adapts Mistral PDF chat, OCR, speech, infill and moderation', async () => {
  const url = 'data:application/pdf;base64,AAEC';
  const chat = await call(
    'mistral',
    'mistral',
    'mistral-small-latest',
    { messages: [{ role: 'user', content: [{ type: 'file', file: { file_data: url } }] }] },
    { choices: [] }
  );
  expect(chat.request.body).toMatchObject({
    messages: [{ content: [{ type: 'document_url', document_url: url }] }]
  });
  const ocr = await call(
    'mistral',
    'mistral-operations',
    'mistral-ocr-latest',
    operation('document.ocr', { url, kind: 'document' }),
    { pages: [{ index: 0, markdown: 'hello', images: [] }] }
  );
  expect(ocr.request.url).toBe('https://api.mistral.ai/v1/ocr');
  expect(ocr.request.body).toMatchObject({ document: { type: 'document_url', document_url: url } });
  expect(ocr.output).toEqual({ pages: [{ index: 0, markdown: 'hello' }] });
  const speech = await call(
    'mistral',
    'synthesize',
    'voxtral-mini-tts-3-0',
    { input: 'hello', voice: 'gb_jane_neutral' },
    { audio_data: 'YWJj' }
  );
  expect(speech.request.body).toMatchObject({ voice_id: 'gb_jane_neutral' });
  expect(speech.output).toBe('abc');
  const fim = await call(
    'mistral',
    'codestral-operations',
    'codestral-latest',
    operation('code.fim', { prompt: 'f(', suffix: ')' }),
    { choices: [{ message: { content: '1' } }] }
  );
  expect(fim.request.url).toBe('https://codestral.mistral.ai/v1/fim/completions');
  expect(fim.output).toEqual({ text: '1' });
  const moderated = await call(
    'mistral',
    'mistral-operations',
    'mistral-moderation-latest',
    operation('text.moderate', { text: 'hello' }),
    { results: [{ categories: { category: false }, category_scores: { category: 0 } }] }
  );
  expect(moderated.output.categories[0]).toEqual({ name: 'category', flagged: false, score: 0 });
});

it('maps NVIDIA NIM embeddings, passage ranks and guarded image outputs', async () => {
  const vector = await call(
    'nvidia',
    'multimodal',
    'nvidia/nemotron-3.5-embed-8b',
    { input: [image], task: 'retrieval.query' },
    { data: [{ index: 0, embedding: [0.2] }] }
  );
  expect(vector.request.body).toMatchObject({
    input_type: 'query',
    input: ['data:image/png;base64,AAEC']
  });
  const rank = await call(
    'nvidia',
    'rerank',
    'nvidia/nv-rerankqa-mistral-4b-v3',
    { query: 'q', documents: ['one', 'two'] },
    { rankings: [{ index: 1, logit: 0.8 }] }
  );
  expect(rank.request.url).toBe('https://ai.api.nvidia.com/v1/retrieval/nvidia/reranking');
  expect(rank.request.body).toMatchObject({
    query: { text: 'q' },
    passages: [{ text: 'one' }, { text: 'two' }]
  });
  expect(rank.output.results[0]).toEqual({ index: 1, relevance_score: 0.8 });
  const generate = (finishReason: string) =>
    call(
      'nvidia',
      'flux',
      'flux.1-dev',
      { prompt: 'coast' },
      { artifacts: [{ finishReason, base64: 'AAEC' }] }
    );
  expect((await generate('SUCCESS')).request.url).toBe(
    'https://ai.api.nvidia.com/v1/genai/black-forest-labs/flux.1-dev'
  );
  await expect(generate('CONTENT_FILTERED')).rejects.toThrow();
});

it.each(['openrouter', 'together'])(
  'keeps %s messages authentication, edits and durable video paths bound to the route',
  async (name) => {
    const router = name === 'openrouter';
    const base = router ? 'https://openrouter.ai/api/v1' : 'https://api.together.ai/v1';
    const { request } = await call(name, name + '-messages', 'engine', { messages: [] }, {});
    expect(request.url).toBe(base + '/messages');
    expect(request.headers.get(router ? 'authorization' : 'x-api-key')).toBe(
      router ? 'Bearer fixture' : 'fixture'
    );
    const form = new FormData();
    form.append('image', new Blob([new Uint8Array([0, 1, 2])], { type: 'image/png' }), 'image.png');
    form.append('prompt', 'edit');
    const edit = await call(name, 'edit', 'engine', form, { data: [{ b64_json: 'AAEC' }] });
    expect(edit.request.url).toBe(base + (router ? '/images' : '/images/generations'));
    expect(edit.request.body).toMatchObject(
      router
        ? { input_references: [content[1]] }
        : { reference_images: ['data:image/png;base64,AAEC'] }
    );
    const route = routeOf(name, 'video');
    const sandbox = createModelAdapterSandbox(modelAdapterSource(route)!);
    try {
      const body = await sandbox.run('request', {
        protocol: route.protocol,
        model: 'engine',
        body: {
          prompt: 'go',
          seconds: 6,
          size: '1280x720',
          image: image.source,
          lastFrame: image.source
        }
      });
      expect(body).toMatchObject(
        router
          ? {
              duration: 6,
              frame_images: [{ frame_type: 'first_frame' }, { frame_type: 'last_frame' }]
            }
          : { seconds: '6', media: { frame_images: [{ frame: 'first' }, { frame: 'last' }] } }
      );
      const result = await sandbox.run('response', {
        protocol: route.protocol,
        body: {
          status: 'completed',
          id: 'video-1',
          outputs: { video_url: 'https://assets.example/video.mp4' }
        }
      });
      const parsed = parseVideoObservation(
        route.protocol,
        result.body,
        'video-1',
        route.adapter!.video
      );
      expect(parsed.result?.kind).toBe(router ? 'provider-content' : 'public-url');
    } finally {
      await sandbox.dispose();
    }
  }
);

it.each(['mistral', 'together'])('maps %s live PCM and speech events', async (name) => {
  const route = routeOf(name, 'asr');
  const sandbox = createModelAdapterSandbox(modelAdapterSource(route)!);
  try {
    const audio = await sandbox.run('request', {
      protocol: route.protocol,
      body: { type: 'binary', data: 'AAEC' }
    });
    expect(audio.data).toMatchObject({
      audio: 'AAEC',
      type: name === 'mistral' ? 'input_audio.append' : 'input_audio_buffer.append'
    });
    const event = await sandbox.run('response', {
      protocol: route.protocol,
      finishing: true,
      body: {
        type: 'json',
        data:
          name === 'mistral'
            ? { type: 'transcription.done', text: 'hello' }
            : { type: 'conversation.item.input_audio_transcription.completed', transcript: 'hello' }
      }
    });
    expect(event.data).toEqual({ kind: 'final', text: 'hello', ended: true });
    const speech = await sandbox.run('response', {
      protocol: 'model.realtime',
      body: {
        type: 'json',
        data:
          name === 'mistral'
            ? { type: 'speech.audio.delta', audio_data: 'AAEC' }
            : { type: 'conversation.item.audio_output.delta', delta: 'AAEC' }
      }
    });
    expect(speech).toEqual({ type: 'binary', data: 'AAEC' });
  } finally {
    await sandbox.dispose();
  }
});
