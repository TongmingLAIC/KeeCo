import { describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { OpenAIChatModelAdapter, compileModelParameters } from '@keeco/model-adapters';
import { ArtifactService, InMemoryArtifactMetaStore, InMemoryBlobStore } from '@keeco/artifacts';
import { newEntityId, isEntityId } from '@keeco/ids';
import type { ModelMessage, ModelGenerateRequest, NativeModelCall } from '@keeco/agent-protocol';
import {
  toolMediaParts,
  createContextPackManifest,
  assertContextPackInput
} from '@keeco/agent-protocol';
import {
  DocumentHostAttachments,
  documentModelMediaReader,
  documentModelOutputWriter,
  GovernedLlmAdapter
} from '@keeco/execution-plane';
import { createUserMessage, createAssistantMessage } from '@keeco/harness/runtime/types';
import { materializeModelInput } from '../packages/model-adapters/src/providers/content.js';
import {
  toOpenAiMessages,
  toAnthropicMessages,
  toOpenAiResponseItems,
  toGeminiContents
} from '../packages/model-adapters/src/providers/transcript.js';
import { outputContent } from '../packages/model-adapters/src/providers/output-content.js';
import { settleTurn } from '../packages/model-adapters/src/providers/parse.js';
import { replayBlocks } from '../packages/execution-plane/src/harness/native-model-receipt.js';

const actor = { tenantId: 'tenant', userId: 'alice' };

it('carries a failed tool receipt with its original content to every supported wire format', () => {
  const error = 'Selected resource is unavailable';
  const transcript: ModelMessage[] = [
    {
      role: 'assistant',
      content: '',
      toolCalls: [{ id: 'inspect-1', name: 'inspect', arguments: '{}' }]
    },
    { role: 'tool', toolCallId: 'inspect-1', content: error, isError: true }
  ];
  expect(toOpenAiMessages(transcript)[1]).toEqual({
    role: 'tool',
    tool_call_id: 'inspect-1',
    content: `[tool_error: true]\n${error}`
  });
  expect(toOpenAiResponseItems(transcript)[1]).toEqual({
    type: 'function_call_output',
    call_id: 'inspect-1',
    output: `[tool_error: true]\n${error}`
  });
  expect(toAnthropicMessages(transcript)[1]).toEqual({
    role: 'user',
    content: [{ type: 'tool_result', tool_use_id: 'inspect-1', is_error: true, content: error }]
  });
  expect(toGeminiContents(transcript)[1]).toEqual({
    role: 'user',
    parts: [{ functionResponse: { id: 'inspect-1', name: 'inspect', response: { error } } }]
  });
});

it('compiles Gemini output modality presets without allowing arrays in headers', () => {
  const binding = {
    target: 'body' as const,
    path: 'generationConfig.responseModalities',
    values: { image: ['TEXT', 'IMAGE'] }
  };
  const profile = {
    revision: 'media-1',
    controls: [
      {
        id: 'output.mode',
        label: 'Output',
        widget: 'select' as const,
        default: 'image',
        options: [{ value: 'image', label: 'Image' }],
        bindings: [binding]
      }
    ]
  };
  const request = {
    protocol: 'gemini.generate_content',
    profile,
    selections: {},
    body: {},
    headers: {},
    url: 'https://example.test/models/image:generateContent'
  };
  expect(compileModelParameters(request).body).toEqual({
    generationConfig: { responseModalities: ['TEXT', 'IMAGE'] }
  });
  expect(() =>
    compileModelParameters({
      ...request,
      profile: {
        ...profile,
        controls: [
          {
            ...profile.controls[0]!,
            bindings: [{ ...binding, target: 'header', path: 'x-output' }]
          }
        ]
      }
    })
  ).toThrow('model_parameters_invalid');
});

const digest = (bytes: Buffer) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
async function fixture() {
  const meta = new InMemoryArtifactMetaStore();
  const attachments = new DocumentHostAttachments(
    new ArtifactService(meta, new InMemoryBlobStore()),
    meta
  );
  const bytes = Buffer.from([137, 80, 78, 71]);
  const id = newEntityId();
  await attachments.publish(actor, {
    id,
    name: 'image.png',
    mediaType: 'image/png',
    content: bytes
  });
  const source = {
    kind: 'attachment' as const,
    attachmentId: id,
    mediaType: 'image/png',
    digest: digest(bytes),
    byteSize: bytes.length
  };
  return { attachments, bytes, source };
}

it.each([false, true])(
  'preserves chat audio bytes and the configured MIME (stream=%s)',
  async (stream) => {
    const bytes = Buffer.from([0xff, 0xfb, 1, 2, 3]);
    const server = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        if (!stream) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              choices: [
                {
                  finish_reason: 'stop',
                  message: {
                    content: null,
                    audio: { data: bytes.toString('base64') }
                  }
                }
              ]
            })
          );
        } else {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          for (const chunk of [bytes.subarray(0, 2), bytes.subarray(2)])
            res.write(
              `data: ${JSON.stringify({
                choices: [
                  {
                    delta: {
                      audio: { data: chunk.toString('base64') }
                    }
                  }
                ]
              })}\n\n`
            );
          res.end('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw Error('Socket required');
      const model = new OpenAIChatModelAdapter({
        baseUrl: `http://127.0.0.1:${address.port}`,
        model: 'audio',
        apiKey: 'test-only',
        parameters: {
          protocol: 'openai.chat',
          selections: {},
          profile: {
            revision: 'audio-1',
            controls: [
              {
                id: 'audio.format',
                label: 'Audio format',
                widget: 'select',
                default: 'mp3',
                options: [{ value: 'mp3', label: 'MP3' }],
                bindings: [
                  { target: 'body', path: 'audio.format' },
                  { target: 'body', path: 'audio.voice', values: { mp3: 'alloy' } },
                  { target: 'body', path: 'modalities', values: { mp3: ['text', 'audio'] } }
                ]
              }
            ]
          }
        }
      });
      const result = await model.generate({
        transcript: [{ role: 'user', content: 'speak' }],
        tools: [],
        stream
      });
      expect(result.contentParts).toEqual([
        {
          type: 'audio',
          source: {
            kind: 'inline',
            data: bytes.toString('base64'),
            mediaType: 'audio/mpeg'
          }
        }
      ]);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
);

describe('structured media across ordinary and coding agent paths', () => {
  it('materializes immutable owned bytes without changing the sealed context; refuses drift and another owner', async () => {
    const f = await fixture();
    const request = {
      transcript: [
        {
          role: 'user' as const,
          content: 'look',
          contentParts: [
            { type: 'text' as const, text: 'look' },
            { type: 'image' as const, source: f.source }
          ]
        }
      ],
      tools: []
    };
    const manifest = createContextPackManifest(request, { strategyVersion: 'test' });
    const read = documentModelMediaReader(f.attachments);
    const rendered = await materializeModelInput({
      ...request,
      resolveMedia: (source, signal) => read(actor, source, signal)
    });
    assertContextPackInput(request, manifest);
    expect(rendered.transcript[0]!.contentParts![1]).toMatchObject({
      type: 'image',
      source: { kind: 'inline', data: f.bytes.toString('base64') }
    });
    expect(request.transcript[0]!.contentParts[1]).toMatchObject({
      source: { kind: 'attachment' }
    });
    await expect(read({ ...actor, userId: 'bob' }, f.source)).rejects.toThrow();
    await expect(read(actor, { ...f.source, digest: 'sha256:changed' })).rejects.toThrow(
      'model_attachment_version_changed'
    );
    await expect(read(actor, { ...f.source, mediaType: 'audio/wav' })).rejects.toThrow(
      'model_attachment_media_type_changed'
    );
  });

  it('preserves image/tool order and call correlation in all four language protocols', () => {
    const image = {
      type: 'image' as const,
      source: { kind: 'inline' as const, mediaType: 'image/png', data: 'AQID' }
    };
    const transcript: ModelMessage[] = [
      {
        role: 'user',
        content: 'look',
        contentParts: [{ type: 'text', text: 'before' }, image, { type: 'text', text: 'after' }]
      },
      {
        role: 'assistant',
        content: '',
        toolCalls: [
          { id: 'a', name: 'read', arguments: '{}' },
          { id: 'b', name: 'read', arguments: '{}' }
        ]
      },
      {
        role: 'tool',
        toolCallId: 'a',
        content: 'page',
        contentParts: [{ type: 'text', text: 'page' }, image]
      },
      { role: 'tool', toolCallId: 'b', content: 'second' }
    ];
    const chat = toOpenAiMessages(transcript) as { role: string }[];
    expect(chat[0]).toMatchObject({
      content: [{ type: 'text' }, { type: 'image_url' }, { type: 'text' }]
    });
    expect(chat.map((item) => item.role)).toEqual(['user', 'assistant', 'tool', 'tool', 'user']);
    expect(chat[2]).toMatchObject({ tool_call_id: 'a' });
    expect(chat[3]).toMatchObject({ tool_call_id: 'b' });
    expect(chat[4]).toMatchObject({
      content: [{ type: 'text' }, { image_url: { url: 'data:image/png;base64,AQID' } }]
    });
    const anthropic = toAnthropicMessages(transcript) as { content: unknown[] }[];
    expect(anthropic[2]!.content[0]).toMatchObject({
      type: 'tool_result',
      tool_use_id: 'a',
      content: [
        { type: 'text', text: 'page' },
        { type: 'image', source: { type: 'base64', data: 'AQID' } }
      ]
    });
    expect(toOpenAiResponseItems(transcript)[3]).toMatchObject({
      type: 'function_call_output',
      call_id: 'a',
      output: [{ type: 'input_text' }, { type: 'input_image' }]
    });
    expect((toGeminiContents(transcript)[2] as { parts: unknown[] }).parts).toMatchObject([
      { functionResponse: { name: 'read' } },
      { inlineData: { mimeType: 'image/png', data: 'AQID' } }
    ]);
  });

  it('persists provider media output as UUID v7 attachments and replays durable media blocks', async () => {
    const f = await fixture();
    const parts = outputContent(
      [
        { text: 'before' },
        { inlineData: { mimeType: 'image/png', data: f.bytes.toString('base64') } },
        { text: 'after' }
      ],
      'gemini.generate_content'
    );
    const raw = settleTurn({
      content: 'beforeafter',
      contentParts: parts,
      toolCalls: [],
      finishReason: 'stop'
    });
    const stored = await documentModelOutputWriter(f.attachments)(actor, raw);
    const media = stored.contentParts![1]!;
    if (!('source' in media) || media.source?.kind !== 'attachment')
      throw new Error('Durable media required');
    expect(isEntityId(media.source.attachmentId)).toBe(true);
    expect(media.source).not.toHaveProperty('data');
    expect((await f.attachments.read(actor, media.source.attachmentId)).content).toEqual(f.bytes);
    const seen: ModelGenerateRequest[] = [];
    const adapter = new GovernedLlmAdapter({ route: { name: 'media' } }, () => ({
      id: 'fixture',
      generate: async (request) => {
        seen.push(request);
        return stored;
      }
    }));
    const chunks = [];
    for await (const chunk of adapter.stream({
      provider: 'route',
      model: 'model',
      messages: [
        createUserMessage({
          content: [
            {
              type: 'image',
              attachment: {
                attachmentId: f.source.attachmentId,
                name: 'image.png',
                byteSize: 4,
                mimeType: 'image/png',
                digest: f.source.digest
              }
            }
          ],
          source: { kind: 'user' }
        })
      ],
      tools: []
    } as never))
      chunks.push(chunk);
    expect(seen[0]!.transcript[0]!.contentParts![0]).toMatchObject({
      type: 'image',
      source: f.source
    });
    const blocks = chunks.filter((c) => c.type === 'block-end').map((c) => c.block);
    expect(blocks.map((b) => b.type)).toEqual(['text', 'image', 'text']);
    expect(
      replayBlocks(
        { outcome: 'succeeded', blocks: blocks as import('@keeco/harness').ReceiptBlock[] },
        { text: 'beforeafter', reasoning: '', toolCalls: [] }
      )
        .filter((c) => c.type === 'block-end')
        .map((c) => c.block)
    ).toEqual(blocks);
    const again = new GovernedLlmAdapter({ route: { name: 'media' } }, () => ({
      id: 'fixture',
      generate: async (request) => {
        seen.push(request);
        return { content: 'ok', toolCalls: [] };
      }
    }));
    for await (const _ of again.stream({
      provider: 'route',
      model: 'model',
      messages: [
        createAssistantMessage({ content: blocks, source: { provider: 'route', model: 'model' } })
      ],
      tools: []
    } as never)) {
      /* consume */
    }
    expect(seen[1]!.transcript[0]!.contentParts!.map((p) => p.type)).toEqual([
      'text',
      'image',
      'text'
    ]);
  });

  it('accepts owned tool media and rejects executable or unowned extensions', () => {
    expect(
      toolMediaParts({
        modelContentParts: [
          {
            type: 'image',
            source: {
              kind: 'attachment',
              attachmentId: 'owned',
              mediaType: 'image/png',
              byteSize: 12
            }
          }
        ]
      })[0]
    ).toMatchObject({ source: { byteSize: 12 } });
    expect(() =>
      toolMediaParts({
        modelContentParts: [{ type: 'native', protocol: 'openai.chat', value: {} }]
      })
    ).toThrow();
    expect(() =>
      toolMediaParts({
        modelContentParts: [{ type: 'image', source: { kind: 'url', url: 'http://localhost' } }]
      })
    ).toThrow();
    expect(
      settleTurn({
        content: null,
        contentParts: [
          { type: 'image', source: { kind: 'inline', mediaType: 'image/png', data: 'AQID' } }
        ],
        toolCalls: [],
        finishReason: 'stop'
      }).contentParts
    ).toHaveLength(1);
  });
});

it('normal-agent media operations recheck owned multipart input and persist binary output', async () => {
  const { createModelMediaOperation } = await import('@keeco/plugins/model-routing');
  const { documentModelMediaReader, documentModelOutputWriter } =
    await import('@keeco/execution-plane');
  const f = await fixture();
  const requests: Parameters<NativeModelCall>[0][] = [];
  const call = vi.fn(async (input: Parameters<NativeModelCall>[0]) => {
    requests.push(input);
    await input.request.validateInput?.(input.request.signal);
    return {
      status: 200,
      headers: { 'content-type': 'audio/wav' },
      body: new Response(new Uint8Array([1, 2, 3, 4])).body!
    };
  });
  const operation = createModelMediaOperation(
    call,
    f.attachments,
    documentModelMediaReader(f.attachments),
    documentModelOutputWriter(f.attachments)
  );
  const run = {
    input: { principal: { tenantId: 'tenant', subject: { kind: 'user', id: 'alice' } } }
  } as never;
  const result = await operation(run, {
    model: 'speech',
    protocol: 'openai.audio.transcriptions',
    parameters: { language: 'zh' },
    files: [
      {
        field: 'file',
        attachmentId: f.source.attachmentId,
        mediaType: f.source.mediaType,
        digest: f.source.digest
      }
    ]
  });
  const body = requests[0]!.request.body as FormData;
  expect(await (body.get('file') as File).arrayBuffer()).toEqual(
    f.bytes.buffer.slice(f.bytes.byteOffset, f.bytes.byteOffset + f.bytes.byteLength)
  );
  expect(body.get('language')).toBe('zh');
  const parts = toolMediaParts(result);
  expect(parts).toMatchObject([
    { type: 'audio', source: { kind: 'attachment', byteSize: 4, mediaType: 'audio/wav' } }
  ]);
  expect(JSON.stringify(result)).not.toContain('base64');
  await expect(
    operation(run, {
      model: 'speech',
      protocol: 'openai.audio.transcriptions',
      parameters: {},
      files: [{ field: 'file', ...f.source, digest: 'sha256:wrong' }]
    })
  ).rejects.toThrow('model_attachment_version_changed');
  expect(call).toHaveBeenCalledTimes(1);
});

it('stores Seed-Audio tracks, subtitles and a finished video as owned attachments', async () => {
  const { createModelMediaOperation } = await import('@keeco/plugins/model-routing');
  const f = await fixture();
  const audioUrl = 'https://provider.example.test/audio.wav?signature=test-audio';
  const videoUrl = 'https://provider.example.test/video.mp4?signature=test-video';
  const subtitleUrl = 'https://provider.example.test/subtitles.srt?signature=test-subtitles';
  const generated = Buffer.from('media-output');
  const call = vi.fn<NativeModelCall>(async (input) => {
    await input.request.validateInput?.(input.request.signal);
    return {
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: Response.json({
        content: {
          audios: [{ url: audioUrl }],
          subtitles: [{ url: subtitleUrl, format: 'srt' }],
          video_url: videoUrl
        },
        output_format: 'wav'
      }).body!
    };
  });
  const readOutput = vi.fn(async () => ({
    bytes: generated,
    mediaType: 'application/octet-stream'
  }));
  const operation = createModelMediaOperation(
    call,
    f.attachments,
    documentModelMediaReader(f.attachments),
    documentModelOutputWriter(f.attachments),
    undefined,
    undefined,
    readOutput
  );
  const run = {
    input: { principal: { tenantId: 'tenant', subject: { kind: 'user', id: 'alice' } } }
  } as never;
  const result = await operation(run, {
    model: 'seed-audio',
    protocol: 'ark.audio.generations',
    parameters: { prompt: '配音', include: ['subtitles.srt', 'video_url'] },
    files: [{ field: 'reference_image', ...f.source }]
  });
  expect(call.mock.calls[0]?.[0].request.body).toMatchObject({
    content: [
      { type: 'text', text: '配音' },
      {
        type: 'image_url',
        role: 'reference_image',
        image_url: { url: `data:image/png;base64,${f.bytes.toString('base64')}` }
      }
    ]
  });
  expect(readOutput.mock.calls.map((args: unknown[]) => args[0])).toEqual([
    audioUrl,
    subtitleUrl,
    videoUrl
  ]);
  const parts = toolMediaParts(result);
  expect(parts).toMatchObject([
    {
      type: 'audio',
      source: { kind: 'attachment', digest: digest(generated), mediaType: 'audio/wav' }
    },
    { type: 'file', name: 'subtitles.srt' },
    { type: 'video', source: { kind: 'attachment', mediaType: 'video/mp4' } }
  ]);
  expect(JSON.stringify(result)).not.toContain('signature=');
  const attachment = parts[0];
  if (attachment?.type !== 'audio' || attachment.source.kind !== 'attachment')
    throw new Error('attachment required');
  expect(
    Buffer.from((await f.attachments.read(actor, attachment.source.attachmentId)).content)
  ).toEqual(generated);
});

it('preserves failed tool receipts across provider transcript formats', () => {
  const transcript: ModelMessage[] = [
    {
      role: 'assistant',
      content: '',
      toolCalls: [
        { id: 'a', name: 'read', arguments: '{}' },
        { id: 'b', name: 'read', arguments: '{}' }
      ]
    },
    { role: 'tool', toolCallId: 'a', content: 'unavailable', isError: true },
    { role: 'tool', toolCallId: 'b', content: 'found' }
  ];
  const chat = toOpenAiMessages(transcript);
  expect(chat[1]).toMatchObject({ tool_call_id: 'a', content: '[tool_error: true]\nunavailable' });
  expect(chat[2]).toMatchObject({ tool_call_id: 'b', content: 'found' });
  const responses = toOpenAiResponseItems(transcript);
  expect(responses[2]).toMatchObject({ call_id: 'a', output: '[tool_error: true]\nunavailable' });
  expect(responses[3]).toMatchObject({ call_id: 'b', output: 'found' });
  const anthropic = toAnthropicMessages(transcript);
  expect(anthropic[1]).toMatchObject({
    role: 'user',
    content: [{ tool_use_id: 'a', content: 'unavailable', is_error: true }]
  });
  expect(anthropic[2]).toMatchObject({
    role: 'user',
    content: [{ tool_use_id: 'b', content: 'found' }]
  });
  const gemini = toGeminiContents(transcript);
  expect(gemini[1]).toMatchObject({
    role: 'user',
    parts: [{ functionResponse: { name: 'read', response: { error: 'unavailable' } } }]
  });
  expect(gemini[2]).toMatchObject({
    role: 'user',
    parts: [{ functionResponse: { name: 'read', response: { content: 'found' } } }]
  });
});
