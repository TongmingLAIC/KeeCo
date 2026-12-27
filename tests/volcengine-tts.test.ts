import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  isVolcengineTtsResource,
  parseVolcengineFrame,
  synthesizeVolcengineTts,
  volcengineTtsEndpoint,
  volcengineTtsRequest
} from '../apps/api/src/volcengine-tts.js';
import { speechDiagnosticOf } from '../apps/api/src/gateway-tts.js';

const ENDPOINT = 'https://openspeech.bytedance.com/api/v3/tts/unidirectional';
const SECRET = 'volc-secret-0123456789abcdef';
const NARRATION = '这是一段不应出现在日志里的口播';
const input = (overrides: Partial<Parameters<typeof synthesizeVolcengineTts>[0]> = {}) => ({
  text: NARRATION,
  resource: 'seed-tts-2.0',
  speaker: 'zh_female_vv_uranus_bigtts',
  signal: new AbortController().signal,
  ...overrides
});
const options = { baseUrl: 'https://openspeech.bytedance.com/api/v3', apiKey: SECRET };

/** A stream that yields each string as one network chunk. */
const streamOf = (...chunks: string[]) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
      controller.close();
    }
  });
const audioFrame = (bytes: number[]) =>
  JSON.stringify({ code: 0, message: '', data: Buffer.from(bytes).toString('base64') });
const wordsFrame = (words: Array<[string, number, number]>) =>
  JSON.stringify({
    code: 0,
    message: '',
    data: null,
    sentence: {
      text: '',
      words: words.map(([word, startTime, endTime]) => ({
        word,
        startTime,
        endTime,
        confidence: 1
      }))
    }
  });
const FINISH = JSON.stringify({ code: 20000000, message: 'ok', data: null });
const respond = (...chunks: string[]) =>
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(streamOf(...chunks), { status: 200 }))
  );

afterEach(() => vi.unstubAllGlobals());

describe('volcengine endpoint and request', () => {
  it('accepts only the documented resource ids', () => {
    for (const resource of ['seed-tts-2.0', 'seed-icl-2.0', 'seed-tts-1.0-concurr'])
      expect(isVolcengineTtsResource(resource)).toBe(true);
    expect(isVolcengineTtsResource('seed-tts-3.0')).toBe(false);
    expect(isVolcengineTtsResource(undefined)).toBe(false);
  });

  it('accepts the base typed up to a version segment and appends only the operation path', () => {
    expect(volcengineTtsEndpoint('https://openspeech.bytedance.com/api/v3').toString()).toBe(
      ENDPOINT
    );
    // A trailing slash is not part of the base; a gateway in front of Volcengine keeps its prefix.
    expect(volcengineTtsEndpoint('https://openspeech.bytedance.com/api/v3/').toString()).toBe(
      ENDPOINT
    );
    expect(volcengineTtsEndpoint('https://gateway.example.test/speech/api/v3').toString()).toBe(
      'https://gateway.example.test/speech/api/v3/tts/unidirectional'
    );
  });

  it('accepts plain http like every other connection, but not a websocket scheme', () => {
    expect(volcengineTtsEndpoint('http://openspeech.bytedance.com/api/v3').toString()).toBe(
      'http://openspeech.bytedance.com/api/v3/tts/unidirectional'
    );
    expect(() => volcengineTtsEndpoint('wss://openspeech.bytedance.com/api/v3')).toThrow(
      'app_host_speech_endpoint_invalid'
    );
  });

  it('does not fix the version: any version segment the person names is kept', () => {
    expect(volcengineTtsEndpoint('https://openspeech.bytedance.com/api/v4').toString()).toBe(
      'https://openspeech.bytedance.com/api/v4/tts/unidirectional'
    );
    expect(volcengineTtsEndpoint('https://example.test/v1').toString()).toBe(
      'https://example.test/v1/tts/unidirectional'
    );
    expect(volcengineTtsEndpoint('https://openspeech.bytedance.com/api/v3beta1').toString()).toBe(
      'https://openspeech.bytedance.com/api/v3beta1/tts/unidirectional'
    );
  });

  it('accepts the full operation URL typed out, and leaves it untouched', () => {
    expect(volcengineTtsEndpoint(ENDPOINT).toString()).toBe(ENDPOINT);
    expect(volcengineTtsEndpoint(ENDPOINT + '/').toString()).toBe(ENDPOINT);
    expect(
      volcengineTtsEndpoint(
        'https://gateway.example.test/speech/api/v3/tts/unidirectional'
      ).toString()
    ).toBe('https://gateway.example.test/speech/api/v3/tts/unidirectional');
    expect(
      volcengineTtsEndpoint('https://openspeech.bytedance.com/api/v1/tts/unidirectional').toString()
    ).toBe('https://openspeech.bytedance.com/api/v1/tts/unidirectional');
  });

  it('refuses any other ending, or an address that is not a plain http(s) origin', () => {
    for (const base of [
      // Neither a version segment nor the operation: the address is not filled in here.
      'https://openspeech.bytedance.com',
      'https://example.test/api',
      // Another operation under the same version is not this one.
      'https://openspeech.bytedance.com/api/v3/tts/unidirectional/stream',
      // The operation path must sit under a version segment.
      'https://openspeech.bytedance.com/other/tts/unidirectional',
      // A "v" that is not a version number.
      'https://openspeech.bytedance.com/api/vision',
      // A websocket scheme is not an HTTP address.
      'wss://openspeech.bytedance.com/api/v3',
      'ftp://openspeech.bytedance.com/api/v3',
      'https://user:pass@openspeech.bytedance.com/api/v3',
      'https://openspeech.bytedance.com/api/v3?key=x',
      'not a url'
    ])
      expect(() => volcengineTtsEndpoint(base)).toThrow('app_host_speech_endpoint_invalid');
  });

  it('asks 2.0 for subtitles and 1.0 for timestamps', () => {
    const body = (resource: string) =>
      JSON.parse(volcengineTtsRequest(input({ resource }), SECRET).body) as {
        req_params: { audio_params: Record<string, unknown>; additions: string; speaker: string };
      };
    expect(body('seed-tts-2.0').req_params.audio_params).toEqual({
      format: 'mp3',
      sample_rate: 24000,
      enable_subtitle: true
    });
    expect(body('seed-icl-2.0').req_params.audio_params).toMatchObject({ enable_subtitle: true });
    expect(body('seed-tts-1.0').req_params.audio_params).toMatchObject({ enable_timestamp: true });
    expect(JSON.parse(body('seed-tts-2.0').req_params.additions)).toEqual({
      disable_markdown_filter: true,
      disable_emoji_filter: true
    });
  });

  it('sends the credential in the X-Api-Key header with a request id', () => {
    const request = volcengineTtsRequest(input(), SECRET);
    expect(request.headers['X-Api-Key']).toBe(SECRET);
    expect(request.headers['X-Api-Resource-Id']).toBe('seed-tts-2.0');
    // Asks for the upstream's own billed-character count, which settles the bill.
    expect(request.headers['X-Control-Require-Usage-Tokens-Return']).toBe('*');
    expect(request.headers['X-Api-Request-Id']).toMatch(/^[0-9a-f-]{36}$/);
    expect(request.headers['Authorization']).toBeUndefined();
  });

  it('refuses a speaker id that could carry other characters', () => {
    expect(() => volcengineTtsRequest(input({ speaker: 'zh female\n' }), SECRET)).toThrow(
      'app_host_speech_voice_invalid'
    );
  });
});

describe('volcengine frame parsing', () => {
  it('reads a chunked line and an SSE data line as the same frame', () => {
    expect(parseVolcengineFrame(audioFrame([1, 2]))).toEqual({
      code: 0,
      message: '',
      data: Buffer.from([1, 2]).toString('base64')
    });
    expect(parseVolcengineFrame('event: 352')).toBeUndefined();
    expect(parseVolcengineFrame('data: {"code":20000000,"message":"OK"}')).toEqual({
      code: 20000000,
      message: 'OK'
    });
  });

  it('refuses a line that is not one JSON object, and skips an empty SSE data line', () => {
    for (const line of ['<html>502</html>', '[1,2]', 'null'])
      expect(() => parseVolcengineFrame(line)).toThrow('app_host_speech_upstream_invalid');
    expect(parseVolcengineFrame('data: ')).toBeUndefined();
  });

  it('skips the SSE framing fields an event may carry before its data line', () => {
    // Alibaba Cloud numbers every event (`id:N`); `retry:` is the other SSE field.
    // Field names are case-sensitive in SSE, so the match is too.
    for (const line of ['id:1', 'id: 42', 'retry: 3000'])
      expect(parseVolcengineFrame(line)).toBeUndefined();
    // A data line is still read after them.
    expect(parseVolcengineFrame('data: {"code":20000000}')).toEqual({ code: 20000000 });
  });
});

describe('volcengine synthesis', () => {
  it('reports the upstream billed-character count from the closing frame', async () => {
    respond(
      audioFrame([1]).concat('\n'),
      JSON.stringify({ code: 20000000, message: 'ok', data: null, usage: { text_words: 7 } }),
      '\n'
    );
    const result = await synthesizeVolcengineTts(input(), options);
    expect(result.billedChars).toBe(7);
    // The upstream was asked for MP3 and is labelled as such.
    expect(result.mediaType).toBe('audio/mpeg');
  });

  it('reports no billed count when the closing frame carries none', async () => {
    respond(audioFrame([1]).concat('\n'), FINISH, '\n');
    const result = await synthesizeVolcengineTts(input(), options);
    expect(result.billedChars).toBeUndefined();
  });

  it('ignores a billed count that is not a count', async () => {
    respond(
      audioFrame([1]).concat('\n'),
      JSON.stringify({ code: 20000000, message: 'ok', data: null, usage: { text_words: -3 } }),
      '\n'
    );
    const result = await synthesizeVolcengineTts(input(), options);
    expect(result.billedChars).toBeUndefined();
  });

  it('assembles the audio frames of a chunked stream and collects the words', async () => {
    respond(
      audioFrame([1, 2]).concat('\n'),
      wordsFrame([
        ['这是', 0.1, 0.4],
        ['一段', 0.4, 0.7]
      ]),
      '\n',
      audioFrame([3]),
      '\n',
      FINISH,
      '\n'
    );
    const result = await synthesizeVolcengineTts(input(), options);
    expect(Array.from(result.audio)).toEqual([1, 2, 3]);
    expect(result.words).toEqual([
      { text: '这是', startTime: 0.1, endTime: 0.4 },
      { text: '一段', startTime: 0.4, endTime: 0.7 }
    ]);
  });

  it('reads an SSE stream whose event and data lines arrive split across chunks', async () => {
    respond(
      'event: 352\nda',
      'ta: ',
      audioFrame([9]),
      '\n\nevent: 152\ndata: ',
      FINISH.slice(0, 20),
      FINISH.slice(20)
    );
    const result = await synthesizeVolcengineTts(input(), options);
    expect(Array.from(result.audio)).toEqual([9]);
  });

  it('keeps a multi-byte word intact when its bytes arrive split across chunks', async () => {
    const bytes = new TextEncoder().encode(
      audioFrame([1]) + '\n' + wordsFrame([['你好', 0.1, 0.4]]) + '\n' + FINISH + '\n'
    );
    // The first byte of the three-byte character 你 ends the first chunk.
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
    const result = await synthesizeVolcengineTts(input(), options);
    expect(result.words).toEqual([{ text: '你好', startTime: 0.1, endTime: 0.4 }]);
  });

  it('refuses a resource id the endpoint does not serve', async () => {
    await expect(
      synthesizeVolcengineTts(input({ resource: 'seed-tts-9.9' as 'seed-tts-2.0' }), options)
    ).rejects.toThrow('app_host_speech_route_changed');
  });

  it('reports a non-2xx answer with its status and a sanitized message', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              code: 45000000,
              message: `speaker denied for ${NARRATION} key ${SECRET}`
            }),
            {
              status: 403
            }
          )
      )
    );
    const error = await synthesizeVolcengineTts(input(), options).catch((cause: unknown) => cause);
    expect((error as Error).message).toBe('app_host_speech_upstream_rejected_403');
    const diagnostic = speechDiagnosticOf(error)!;
    expect(diagnostic).toMatchObject({ url: ENDPOINT, model: 'seed-tts-2.0', status: 403 });
    expect(JSON.stringify(diagnostic)).not.toContain(SECRET);
    expect(JSON.stringify(diagnostic)).not.toContain(NARRATION);
  });

  it('reports an in-stream failure code with the upstream code and message', async () => {
    respond(
      JSON.stringify({ code: 40402003, message: 'TTSExceededTextLimit:exceed max limit' }),
      '\n'
    );
    const error = await synthesizeVolcengineTts(input(), options).catch((cause: unknown) => cause);
    expect((error as Error).message).toBe('app_host_speech_upstream_rejected');
    expect(speechDiagnosticOf(error)).toMatchObject({
      status: 200,
      reason: '40402003',
      upstreamMessage: 'TTSExceededTextLimit:exceed max limit'
    });
  });

  it('reports a stream that ends before the finish code as interrupted', async () => {
    respond(audioFrame([1]), '\n');
    const error = await synthesizeVolcengineTts(input(), options).catch((cause: unknown) => cause);
    expect((error as Error).message).toBe('app_host_speech_upstream_interrupted');
  });

  it('reports a stream with no audio as invalid', async () => {
    respond(FINISH, '\n');
    const error = await synthesizeVolcengineTts(input(), options).catch((cause: unknown) => cause);
    expect((error as Error).message).toBe('app_host_speech_upstream_invalid');
  });

  it('refuses audio that is not base64 instead of decoding it permissively', async () => {
    respond(JSON.stringify({ code: 0, data: 'not base64!' }), '\n', FINISH, '\n');
    const error = await synthesizeVolcengineTts(input(), options).catch((cause: unknown) => cause);
    expect((error as Error).message).toBe('app_host_speech_upstream_invalid');
  });

  it('reports a reset stream as interrupted, not as a refusal', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode(audioFrame([1]) + '\n'));
                controller.error(new Error('read ECONNRESET'));
              }
            }),
            { status: 200 }
          )
      )
    );
    const error = await synthesizeVolcengineTts(input(), options).catch((cause: unknown) => cause);
    expect((error as Error).message).toBe('app_host_speech_upstream_interrupted');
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
    const error = await synthesizeVolcengineTts(input(), options).catch((cause: unknown) => cause);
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
    const error = await synthesizeVolcengineTts(
      input({ signal: controller.signal }),
      options
    ).catch((cause: unknown) => cause);
    expect((error as Error).name).toBe('AbortError');
    expect(speechDiagnosticOf(error)).toBeUndefined();
  });

  it('disables redirect following on credentialed synthesis requests', async () => {
    const mockFetch = vi.fn(
      async () =>
        new Response(streamOf(audioFrame([1, 2, 3]) + '\n' + FINISH + '\n'), { status: 200 })
    );
    await synthesizeVolcengineTts(input(), { ...options, fetchImpl: mockFetch });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const init = (mockFetch.mock.calls[0] as unknown[] | undefined)?.[1] as RequestInit | undefined;
    expect(init?.redirect).toBe('error');
  });

  it('rejects a non-audio stream that exceeds the total stream byte ceiling', async () => {
    const pad = ': ' + 'a'.repeat(65532) + '\n';
    let sent = 0;
    let cancelled = false;
    const flood = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent >= 26 * 1024 * 1024) {
          controller.enqueue(
            new TextEncoder().encode(audioFrame([1, 2, 3]) + '\n' + FINISH + '\n')
          );
          controller.close();
          return;
        }
        sent += pad.length;
        controller.enqueue(new TextEncoder().encode(pad));
      },
      cancel() {
        cancelled = true;
      }
    });
    const mockFetch = vi.fn(async () => new Response(flood, { status: 200 }));
    const error = await synthesizeVolcengineTts(input(), {
      ...options,
      fetchImpl: mockFetch
    }).catch((cause: unknown) => cause);
    expect((error as Error).message).toBe('app_host_speech_upstream_invalid');
    expect(cancelled).toBe(true);
  });
});
