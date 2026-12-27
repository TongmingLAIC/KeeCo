import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DASHSCOPE_AUDIO_TTS_PROTOCOL,
  dashscopeAudioTtsEndpoint,
  dashscopeAudioTtsRequest,
  synthesizeDashscopeAudioTts
} from '../apps/api/src/dashscope-audio-tts.js';
import { speechDiagnosticOf } from '../apps/api/src/gateway-tts.js';

const HOST = 'https://ws-123.cn-beijing.maas.aliyuncs.com';
const ENDPOINT = `${HOST}/api/v1/services/audio/tts/SpeechSynthesizer`;
const SECRET = 'sk-dashscope-secret-0123456789abcdef';
const NARRATION = '这是一段不应出现在日志里的口播';
const input = (overrides: Partial<Parameters<typeof synthesizeDashscopeAudioTts>[0]> = {}) => ({
  text: NARRATION,
  model: 'qwen-audio-3.1-tts-flash',
  voice: 'longanhuan_v3.1',
  signal: new AbortController().signal,
  ...overrides
});
const options = { baseUrl: HOST, apiKey: SECRET };

const streamOf = (...chunks: string[]) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
      controller.close();
    }
  });
/** One SSE `result` event exactly as the upstream frames it. */
const event = (payload: object) => `event:result\ndata:${JSON.stringify(payload)}\n\n`;
/**
 * The same event with the framing the upstream really sends: every event is
 * numbered with an `id:` line and preceded by an `:HTTP_STATUS` comment.
 */
const framedEvent = (id: number, payload: object) =>
  `id:${id}\nevent:result\n:HTTP_STATUS/200\ndata:${JSON.stringify(payload)}\n\n`;
const synthesis = (bytes: number[]) =>
  event({
    output: {
      type: 'sentence-synthesis',
      audio: { data: Buffer.from(bytes).toString('base64'), id: 'audio_1' },
      finish_reason: 'null',
      sentence: { index: 0, words: [] }
    },
    request_id: 'r-1'
  });
const sentenceEnd = (words: Array<[string, number, number]>, usage?: Record<string, number>) =>
  event({
    output: {
      type: 'sentence-end',
      original_text: '这是一段',
      audio: { data: '', id: 'audio_1' },
      finish_reason: 'null',
      sentence: {
        index: 0,
        words: words.map(([text, begin_time, end_time]) => ({
          text,
          begin_index: 0,
          end_index: 1,
          begin_time,
          end_time
        }))
      }
    },
    ...(usage ? { usage } : {}),
    request_id: 'r-1'
  });
const stopped = (usage?: Record<string, number>) =>
  event({
    output: {
      audio: { data: '', id: 'audio_1', url: 'https://example.com/output.mp3' },
      finish_reason: 'stop'
    },
    ...(usage ? { usage } : {}),
    request_id: 'r-1'
  });
const respond = (...chunks: string[]) =>
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(streamOf(...chunks), { status: 200 }))
  );

afterEach(() => vi.unstubAllGlobals());

describe('DashScope Audio-TTS endpoint', () => {
  it('accepts the address typed up to the host and appends the operation path', () => {
    expect(dashscopeAudioTtsEndpoint(HOST).toString()).toBe(ENDPOINT);
    expect(dashscopeAudioTtsEndpoint(`${HOST}/`).toString()).toBe(ENDPOINT);
    // A gateway in front of the upstream keeps its prefix.
    expect(dashscopeAudioTtsEndpoint('https://gateway.example.test/bailian').toString()).toBe(
      'https://gateway.example.test/bailian/api/v1/services/audio/tts/SpeechSynthesizer'
    );
  });

  it('accepts the full operation URL typed out, and does not append it twice', () => {
    expect(dashscopeAudioTtsEndpoint(ENDPOINT).toString()).toBe(ENDPOINT);
    expect(dashscopeAudioTtsEndpoint(`${ENDPOINT}/`).toString()).toBe(ENDPOINT);
  });

  // Alibaba Cloud's SDKs name the base as `…/api/v1`, so that is a form people
  // type. It used to be treated as an origin and get the operation path
  // appended whole, producing `/api/v1/api/v1/…` and a 404 from the upstream.
  it('accepts the base typed up to /api/v1, the form the SDKs document', () => {
    const origin = 'https://ws-123.cn-beijing.maas.aliyuncs.com';
    for (const base of [
      `${origin}/api/v1`,
      `${origin}/api/v1/`,
      // A gateway in front of the upstream keeps its prefix in front of the base.
      'https://gateway.example.test/bailian/api/v1'
    ]) {
      const url = dashscopeAudioTtsEndpoint(base).toString();
      expect(url).toBe(
        base.replace(/\/+$/, '').replace(/\/api\/v1$/, '') +
          '/api/v1/services/audio/tts/SpeechSynthesizer'
      );
      expect(url.split('/api/v1')).toHaveLength(2);
    }
    // The scheme the person typed is kept, like every other connection.
    expect(dashscopeAudioTtsEndpoint(origin.replace('https:', 'http:') + '/api/v1').protocol).toBe(
      'http:'
    );
  });

  it('refuses the documented placeholder when it was not replaced', () => {
    for (const base of [
      'https://{WorkspaceId}.cn-beijing.maas.aliyuncs.com',
      `https://{WorkspaceId}.cn-beijing.maas.aliyuncs.com${'/api/v1/services/audio/tts/SpeechSynthesizer'}`
    ])
      expect(() => dashscopeAudioTtsEndpoint(base)).toThrow('app_host_speech_endpoint_invalid');
  });

  it('accepts plain http like every other connection, but not a websocket scheme', () => {
    expect(dashscopeAudioTtsEndpoint(HOST.replace('https:', 'http:')).protocol).toBe('http:');
    expect(() => dashscopeAudioTtsEndpoint(HOST.replace('https:', 'wss:'))).toThrow(
      'app_host_speech_endpoint_invalid'
    );
  });

  it('refuses an address that is not a plain http(s) origin', () => {
    for (const base of [
      'https://user:pass@ws-123.cn-beijing.maas.aliyuncs.com',
      `${HOST}?key=x`,
      `${HOST}#fragment`,
      'ftp://ws-123.cn-beijing.maas.aliyuncs.com',
      'not a url'
    ])
      expect(() => dashscopeAudioTtsEndpoint(base)).toThrow('app_host_speech_endpoint_invalid');
  });
});

describe('DashScope Audio-TTS request', () => {
  it('asks for SSE, MP3 and word timestamps, with the model and voice in the body', () => {
    const request = dashscopeAudioTtsRequest(input(), SECRET);
    expect(JSON.parse(request.body)).toEqual({
      model: 'qwen-audio-3.1-tts-flash',
      input: {
        text: NARRATION,
        voice: 'longanhuan_v3.1',
        format: 'mp3',
        word_timestamp_enabled: true
      }
    });
  });

  it('sends the credential as a Bearer token and switches SSE on by header', () => {
    const headers = dashscopeAudioTtsRequest(input(), SECRET).headers;
    expect(headers['Authorization']).toBe(`Bearer ${SECRET}`);
    expect(headers['X-DashScope-SSE']).toBe('enable');
    expect(headers['Content-Type']).toBe('application/json');
    expect(headers['X-Api-Key']).toBeUndefined();
  });

  it('refuses a voice or model that could carry other characters', () => {
    expect(() => dashscopeAudioTtsRequest(input({ voice: 'long anhuan\n' }), SECRET)).toThrow(
      'app_host_speech_voice_invalid'
    );
    expect(() => dashscopeAudioTtsRequest(input({ model: 'model/x' }), SECRET)).toThrow(
      'app_host_speech_route_changed'
    );
  });
});

describe('DashScope Audio-TTS synthesis', () => {
  // Captured from the real upstream: it numbers every event with an `id:` line
  // and precedes it with an `:HTTP_STATUS` comment. The framing lines used to
  // be parsed as JSON, so the very first event failed the whole synthesis.
  it('reads the real event framing: id, event, comment, then data', async () => {
    const words = [
      { text: 'Hello', begin_index: 0, end_index: 1, begin_time: 80, end_time: 480 },
      { text: ' world.', begin_index: 1, end_index: 2, begin_time: 480, end_time: 800 }
    ];
    const audio = { data: '', id: 'audio_1', expires_at: 1797415857 };
    respond(
      framedEvent(1, {
        output: {
          type: 'sentence-begin',
          original_text: 'Hello world.',
          audio,
          finish_reason: 'null',
          sentence: { index: 0, words }
        },
        request_id: 'r-1'
      }),
      framedEvent(2, {
        output: {
          type: 'sentence-synthesis',
          audio: { ...audio, data: Buffer.from([1, 2]).toString('base64') },
          finish_reason: 'null',
          sentence: { index: 0, words }
        },
        request_id: 'r-1'
      }),
      framedEvent(3, {
        output: {
          type: 'sentence-synthesis',
          audio: { ...audio, data: Buffer.from([3]).toString('base64') },
          finish_reason: 'null',
          sentence: { index: 0, words: [] }
        },
        request_id: 'r-1'
      }),
      framedEvent(6, {
        output: {
          type: 'sentence-end',
          original_text: 'Hello world.',
          audio,
          finish_reason: 'null',
          sentence: { index: 0, words }
        },
        usage: { input_tokens: 3, output_tokens: 14, total_tokens: 17, characters: 12 },
        request_id: 'r-1'
      }),
      framedEvent(7, {
        output: {
          audio: {
            ...audio,
            url: 'http://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/prod/x.mp3?Expires=1&Signature=s'
          },
          finish_reason: 'stop'
        },
        usage: { input_tokens: 3, output_tokens: 14, total_tokens: 17, characters: 12 },
        request_id: 'r-1'
      })
    );
    const result = await synthesizeDashscopeAudioTts(input(), options);
    expect(Array.from(result.audio)).toEqual([1, 2, 3]);
    // Each word is reported once, although every event repeats the sentence's words.
    expect(result.words).toEqual([
      { text: 'Hello', startTime: 0.08, endTime: 0.48 },
      { text: ' world.', startTime: 0.48, endTime: 0.8 }
    ]);
    expect(result.billedChars).toBe(12);
    expect(result.billedTokens).toEqual({ input: 3, output: 14 });
  });

  it('reports the failure the upstream states in an SSE event with an HTTP_STATUS comment', async () => {
    respond(
      'id:1\nevent:result\n:HTTP_STATUS/400\ndata:' +
        JSON.stringify({
          request_id: 'r-1',
          code: 'InvalidParameter',
          message: `Please ensure input text is valid. ${NARRATION}`
        }) +
        '\n\n'
    );
    const error = await synthesizeDashscopeAudioTts(input(), options).catch(
      (cause: unknown) => cause
    );
    expect((error as Error).message).toBe('app_host_speech_upstream_rejected');
    expect(speechDiagnosticOf(error)).toMatchObject({ status: 200, reason: 'InvalidParameter' });
    expect(JSON.stringify(speechDiagnosticOf(error))).not.toContain(NARRATION);
  });

  it('assembles the audio events, converts the timestamps to seconds and reports both usages', async () => {
    respond(
      event({
        output: {
          type: 'sentence-begin',
          original_text: '这是一段',
          audio: { data: '' },
          finish_reason: 'null',
          sentence: { index: 0, words: [] }
        },
        request_id: 'r-1'
      }),
      synthesis([1, 2]),
      sentenceEnd(
        [
          ['这是', 100, 400],
          ['一段', 400, 700]
        ],
        { input_tokens: 5, output_tokens: 15, total_tokens: 20, characters: 3 }
      ),
      synthesis([3]),
      stopped({ input_tokens: 11, output_tokens: 30, total_tokens: 41, characters: 21 })
    );
    const result = await synthesizeDashscopeAudioTts(input(), options);
    expect(Array.from(result.audio)).toEqual([1, 2, 3]);
    expect(result.words).toEqual([
      { text: '这是', startTime: 0.1, endTime: 0.4 },
      { text: '一段', startTime: 0.4, endTime: 0.7 }
    ]);
    // The last event's usage is the final one; the earlier ones are not summed.
    expect(result.billedChars).toBe(21);
    expect(result.billedTokens).toEqual({ input: 11, output: 30 });
    // The stream was asked for MP3 and is labelled as such.
    expect(result.mediaType).toBe('audio/mpeg');
  });

  it('reports no usage when the stream states none', async () => {
    respond(synthesis([1]), stopped());
    const result = await synthesizeDashscopeAudioTts(input(), options);
    expect(result.billedChars).toBeUndefined();
    expect(result.billedTokens).toBeUndefined();
  });

  it('reports characters alone for a model billed by characters that states no tokens', async () => {
    respond(synthesis([1]), stopped({ characters: 21 }));
    const result = await synthesizeDashscopeAudioTts(input(), options);
    expect(result.billedChars).toBe(21);
    expect(result.billedTokens).toBeUndefined();
  });

  it('ignores a usage count that is not a count', async () => {
    respond(synthesis([1]), stopped({ characters: -3, input_tokens: 1.5, output_tokens: 30 }));
    const result = await synthesizeDashscopeAudioTts(input(), options);
    expect(result.billedChars).toBeUndefined();
    expect(result.billedTokens).toBeUndefined();
  });

  it('keeps a multi-byte word intact when its bytes arrive split across chunks', async () => {
    const bytes = new TextEncoder().encode(
      synthesis([1]) + sentenceEnd([['你好', 100, 400]]) + stopped()
    );
    const split = bytes.indexOf(0xe4) + 1;
    expect(split).toBeGreaterThan(0);
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(bytes.slice(0, split));
                controller.enqueue(bytes.slice(split));
                controller.close();
              }
            }),
            { status: 200 }
          )
      )
    );
    const result = await synthesizeDashscopeAudioTts(input(), options);
    expect(result.words).toEqual([{ text: '你好', startTime: 0.1, endTime: 0.4 }]);
  });

  it('reports a stream that ends before finish_reason is stop as interrupted', async () => {
    respond(synthesis([1]), sentenceEnd([['这', 0, 100]]));
    const error = await synthesizeDashscopeAudioTts(input(), options).catch(
      (cause: unknown) => cause
    );
    expect((error as Error).message).toBe('app_host_speech_upstream_interrupted');
  });

  it('reports a stream with no audio as invalid', async () => {
    respond(stopped());
    const error = await synthesizeDashscopeAudioTts(input(), options).catch(
      (cause: unknown) => cause
    );
    expect((error as Error).message).toBe('app_host_speech_upstream_invalid');
  });

  it('reports a failure the upstream states inside a 200 stream with its code', async () => {
    respond(
      event({
        code: 'InvalidParameter',
        message: `voice denied for ${NARRATION}`,
        request_id: 'r-1'
      })
    );
    const error = await synthesizeDashscopeAudioTts(input(), options).catch(
      (cause: unknown) => cause
    );
    expect((error as Error).message).toBe('app_host_speech_upstream_rejected');
    const diagnostic = speechDiagnosticOf(error)!;
    expect(diagnostic).toMatchObject({ status: 200, reason: 'InvalidParameter' });
    expect(JSON.stringify(diagnostic)).not.toContain(NARRATION);
    expect(JSON.stringify(diagnostic)).not.toContain(SECRET);
  });

  it('reports a non-2xx answer with its status and the upstream code and message', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              code: 'InvalidApiKey',
              message: `bad key ${SECRET} for ${NARRATION}`,
              request_id: 'r-1'
            }),
            { status: 401 }
          )
      )
    );
    const error = await synthesizeDashscopeAudioTts(input(), options).catch(
      (cause: unknown) => cause
    );
    expect((error as Error).message).toBe('app_host_speech_upstream_rejected_401');
    const diagnostic = speechDiagnosticOf(error)!;
    expect(diagnostic).toMatchObject({
      status: 401,
      url: ENDPOINT,
      model: 'qwen-audio-3.1-tts-flash',
      voice: 'longanhuan_v3.1',
      // Alibaba Cloud states its code at the top level, not under `error`.
      reason: 'InvalidApiKey',
      // The upstream echoed both the credential and the narration: both are redacted.
      upstreamMessage: 'bad key [redacted] for [redacted]'
    });
    expect(JSON.stringify(diagnostic)).not.toContain(SECRET);
    expect(JSON.stringify(diagnostic)).not.toContain(NARRATION);
  });

  it('reports a transport failure as unreachable with the underlying code', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('fetch failed', {
          cause: Object.assign(new Error('connect'), { code: 'ECONNREFUSED' })
        });
      })
    );
    const error = await synthesizeDashscopeAudioTts(input(), options).catch(
      (cause: unknown) => cause
    );
    expect((error as Error).message).toBe('app_host_speech_upstream_unreachable');
    expect(speechDiagnosticOf(error)).toMatchObject({ reason: 'ECONNREFUSED' });
  });

  it('does not relabel a caller abort as a provider failure', async () => {
    const controller = new AbortController();
    controller.abort();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new DOMException('This operation was aborted', 'AbortError');
      })
    );
    const error = await synthesizeDashscopeAudioTts(
      input({ signal: controller.signal }),
      options
    ).catch((cause: unknown) => cause);
    expect((error as Error).name).toBe('AbortError');
    expect(speechDiagnosticOf(error)).toBeUndefined();
  });

  it('is registered under its own protocol id, distinct from the Qwen-TTS one', () => {
    expect(DASHSCOPE_AUDIO_TTS_PROTOCOL).toBe('dashscope.audio-tts.http');
  });

  it('forwards the host-supplied fetchImpl and disables redirect following', async () => {
    const globalFetch = vi.fn(async () => {
      throw new Error('global fetch must not be called when fetchImpl is provided');
    });
    vi.stubGlobal('fetch', globalFetch);
    const customFetch = vi.fn(
      async () => new Response(streamOf(synthesis([4, 5, 6]), stopped()), { status: 200 })
    );
    const result = await synthesizeDashscopeAudioTts(input(), {
      ...options,
      fetchImpl: customFetch
    });
    expect([...result.audio]).toEqual([4, 5, 6]);
    expect(globalFetch).not.toHaveBeenCalled();
    expect(customFetch).toHaveBeenCalledTimes(1);
    const init = (customFetch.mock.calls[0] as unknown[] | undefined)?.[1] as
      RequestInit | undefined;
    expect(init?.redirect).toBe('error');
  });
});
