import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  VOLCENGINE_TTS_3_DEFAULT_MODEL,
  synthesizeVolcengineTts3,
  volcengineTts3Endpoint,
  volcengineTts3Request
} from '../apps/api/src/volcengine-tts-3.js';
import { speechDiagnosticOf } from '../apps/api/src/gateway-tts.js';

const HOST = 'https://voice.cn-beijing.volces.com';
const BASE = `${HOST}/api/v3`;
const VOICE = 'zh_female_vv_mars_bigtts';
const ENDPOINT = `${BASE}/text-to-speech/${VOICE}/streaming`;
const SECRET = 'volc-secret-0123456789abcdef';
const NARRATION = '这是一段不应出现在日志里的口播';
const input = (overrides: Partial<Parameters<typeof synthesizeVolcengineTts3>[0]> = {}) => ({
  text: NARRATION,
  model: VOLCENGINE_TTS_3_DEFAULT_MODEL,
  voice: VOICE,
  signal: new AbortController().signal,
  ...overrides
});
const options = { baseUrl: BASE, apiKey: SECRET };

const streamOf = (...chunks: string[]) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
      controller.close();
    }
  });
const audioEvent = (bytes: number[]) =>
  JSON.stringify({ event: 'audio', audio: Buffer.from(bytes).toString('base64') }) + '\n';
const alignmentEvent = (words: Array<[string, number, number]>) =>
  JSON.stringify({
    event: 'alignment',
    text: words.map(([word]) => word).join(''),
    words: words.map(([word, startTime, endTime]) => ({ word, startTime, endTime, phonemes: [] }))
  }) + '\n';
const READY = JSON.stringify({ event: 'ready', session_id: 's-1' }) + '\n';
const FINAL =
  JSON.stringify({ event: 'final', is_final: true, reason: 'TTS_STREAM_FINAL_REASON_CLOSED' }) +
  '\n';
const respond = (...chunks: string[]) =>
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(streamOf(...chunks), { status: 200 }))
  );

afterEach(() => vi.unstubAllGlobals());

describe('3.0 endpoint', () => {
  it('appends the operation with the voice as one encoded path segment', () => {
    expect(volcengineTts3Endpoint(BASE, VOICE).toString()).toBe(ENDPOINT);
    expect(volcengineTts3Endpoint(`${BASE}/`, VOICE).toString()).toBe(ENDPOINT);
    expect(
      volcengineTts3Endpoint('https://gateway.example.test/speech/api/v3', VOICE).toString()
    ).toBe('https://gateway.example.test/speech/api/v3/text-to-speech/' + VOICE + '/streaming');
  });

  it('keeps any version segment the person named, and encodes the voice', () => {
    expect(volcengineTts3Endpoint(`${HOST}/api/v4`, VOICE).toString()).toBe(
      `${HOST}/api/v4/text-to-speech/${VOICE}/streaming`
    );
    expect(volcengineTts3Endpoint(BASE, 'zh_female.vv').toString()).toBe(
      `${BASE}/text-to-speech/zh_female.vv/streaming`
    );
  });

  it('accepts the full URL typed out, and ignores the voice typed in it', () => {
    expect(volcengineTts3Endpoint(ENDPOINT, VOICE).toString()).toBe(ENDPOINT);
    expect(volcengineTts3Endpoint(ENDPOINT + '/', VOICE).toString()).toBe(ENDPOINT);
    // The voice is decided per request, so a different one in the address is replaced.
    expect(
      volcengineTts3Endpoint(`${BASE}/text-to-speech/other_voice/streaming`, VOICE).toString()
    ).toBe(ENDPOINT);
  });

  it('accepts plain http but not a websocket scheme', () => {
    expect(volcengineTts3Endpoint(BASE.replace('https:', 'http:'), VOICE).protocol).toBe('http:');
    expect(() => volcengineTts3Endpoint(BASE.replace('https:', 'wss:'), VOICE)).toThrow(
      'app_host_speech_endpoint_invalid'
    );
  });

  it('refuses any other ending, or an address that is not a plain origin', () => {
    for (const base of [
      HOST,
      `${HOST}/api`,
      // The 2.0 operation is not this one.
      `${BASE}/tts/unidirectional`,
      // The operation must sit under a version segment.
      `${HOST}/other/text-to-speech/${VOICE}/streaming`,
      // A different streaming operation.
      `${BASE}/text-to-speech/${VOICE}/other`,
      'https://user:pass@voice.cn-beijing.volces.com/api/v3',
      `${BASE}?key=x`,
      'not a url'
    ])
      expect(() => volcengineTts3Endpoint(base, VOICE)).toThrow('app_host_speech_endpoint_invalid');
  });

  it('refuses a voice that could leave its path segment', () => {
    for (const voice of ['a/b', 'a?b', 'a#b', 'a b', '', 'x'.repeat(65)])
      expect(() => volcengineTts3Endpoint(BASE, voice)).toThrow('app_host_speech_endpoint_invalid');
  });
});

describe('3.0 request', () => {
  it('puts the model in the body and subtitles on by default', () => {
    const request = volcengineTts3Request(input(), SECRET);
    expect(JSON.parse(request.body)).toEqual({
      text: NARRATION,
      model_id: VOLCENGINE_TTS_3_DEFAULT_MODEL,
      enable_subtitle: true,
      output_format: { format: 'mp3', sample_rate: 24000 },
      enable_markdown_filter: true,
      enable_inline_tag: false
    });
    // The voice is in the URL, never in the body.
    expect(request.body).not.toContain(VOICE);
  });

  it('sends the credential as X-Api-Key with the 3.0 request id header, and no resource header', () => {
    const headers = volcengineTts3Request(input(), SECRET).headers;
    expect(headers['X-Api-Key']).toBe(SECRET);
    expect(headers['X-Request-Id']).toMatch(/^[0-9a-f-]{36}$/);
    expect(headers['X-Api-Resource-Id']).toBeUndefined();
    expect(headers['X-Api-Request-Id']).toBeUndefined();
    expect(headers['Authorization']).toBeUndefined();
  });

  it('refuses a voice or model that could carry other characters', () => {
    expect(() => volcengineTts3Request(input({ voice: 'zh female\n' }), SECRET)).toThrow(
      'app_host_speech_voice_invalid'
    );
    expect(() => volcengineTts3Request(input({ model: 'model\n' }), SECRET)).toThrow(
      'app_host_speech_route_changed'
    );
  });
});

describe('3.0 synthesis', () => {
  it('assembles the audio events and collects the alignment words of a full stream', async () => {
    respond(
      READY,
      audioEvent([1, 2]),
      alignmentEvent([
        ['这是', 0.1, 0.4],
        ['一段', 0.4, 0.7]
      ]),
      audioEvent([3]),
      FINAL
    );
    const result = await synthesizeVolcengineTts3(input(), options);
    expect(Array.from(result.audio)).toEqual([1, 2, 3]);
    // The upstream was asked for MP3 and is labelled as such.
    expect(result.mediaType).toBe('audio/mpeg');
    expect(result.words).toEqual([
      { text: '这是', startTime: 0.1, endTime: 0.4 },
      { text: '一段', startTime: 0.4, endTime: 0.7 }
    ]);
  });

  it('reads a JSONL line split across network chunks, and sends the voice in the URL', async () => {
    const half = audioEvent([9]);
    respond(READY, half.slice(0, 20), half.slice(20), FINAL.slice(0, 15), FINAL.slice(15));
    const result = await synthesizeVolcengineTts3(input(), options);
    expect(Array.from(result.audio)).toEqual([9]);
    const [url, init] = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(String(url)).toBe(ENDPOINT);
    expect(JSON.parse(init.body as string).text).toBe(NARRATION);
  });

  it('ignores an event it does not know', async () => {
    respond(READY, JSON.stringify({ event: 'flush', anything: 1 }) + '\n', audioEvent([1]), FINAL);
    const result = await synthesizeVolcengineTts3(input(), options);
    expect(Array.from(result.audio)).toEqual([1]);
  });

  it('reports a final event whose reason is not CLOSED as a rejection', async () => {
    respond(
      audioEvent([1]),
      JSON.stringify({ event: 'final', is_final: true, reason: 'TTS_STREAM_FINAL_REASON_ERROR' }) +
        '\n'
    );
    const error = await synthesizeVolcengineTts3(input(), options).catch((cause: unknown) => cause);
    expect((error as Error).message).toBe('app_host_speech_upstream_rejected');
    expect(speechDiagnosticOf(error)).toMatchObject({
      status: 200,
      reason: 'final_TTS_STREAM_FINAL_REASON_ERROR'
    });
  });

  it('reports an error event with the upstream code and message', async () => {
    respond(
      JSON.stringify({
        event: 'error',
        error: {
          type: 'validation_error',
          code: 'invalid_voice',
          message: `voice denied for ${NARRATION}`,
          param: 'voice_id',
          request_id: 'r-1'
        }
      }) + '\n'
    );
    const error = await synthesizeVolcengineTts3(input(), options).catch((cause: unknown) => cause);
    expect((error as Error).message).toBe('app_host_speech_upstream_rejected');
    const diagnostic = speechDiagnosticOf(error)!;
    expect(diagnostic).toMatchObject({ status: 200, reason: 'invalid_voice' });
    expect(JSON.stringify(diagnostic)).not.toContain(NARRATION);
    expect(JSON.stringify(diagnostic)).not.toContain(SECRET);
  });

  it('reports a non-2xx answer with its status and a sanitized message', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              event: 'error',
              error: { code: 'unauthorized', message: `bad key ${SECRET}` }
            }),
            { status: 401 }
          )
      )
    );
    const error = await synthesizeVolcengineTts3(input(), options).catch((cause: unknown) => cause);
    expect((error as Error).message).toBe('app_host_speech_upstream_rejected_401');
    const diagnostic = speechDiagnosticOf(error)!;
    expect(diagnostic).toMatchObject({
      status: 401,
      url: ENDPOINT,
      model: VOLCENGINE_TTS_3_DEFAULT_MODEL
    });
    expect(JSON.stringify(diagnostic)).not.toContain(SECRET);
  });

  it('reports a stream that ends before the final event as interrupted', async () => {
    respond(READY, audioEvent([1]));
    const error = await synthesizeVolcengineTts3(input(), options).catch((cause: unknown) => cause);
    expect((error as Error).message).toBe('app_host_speech_upstream_interrupted');
  });

  it('reports a stream with no audio as invalid', async () => {
    respond(READY, FINAL);
    const error = await synthesizeVolcengineTts3(input(), options).catch((cause: unknown) => cause);
    expect((error as Error).message).toBe('app_host_speech_upstream_invalid');
  });

  it('refuses audio that is not base64 instead of decoding it permissively', async () => {
    respond(JSON.stringify({ event: 'audio', audio: 'not base64!' }) + '\n', FINAL);
    const error = await synthesizeVolcengineTts3(input(), options).catch((cause: unknown) => cause);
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
                controller.enqueue(new TextEncoder().encode(audioEvent([1])));
                controller.error(new Error('read ECONNRESET'));
              }
            }),
            { status: 200 }
          )
      )
    );
    const error = await synthesizeVolcengineTts3(input(), options).catch((cause: unknown) => cause);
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
    const error = await synthesizeVolcengineTts3(input(), options).catch((cause: unknown) => cause);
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
    const error = await synthesizeVolcengineTts3(
      input({ signal: controller.signal }),
      options
    ).catch((cause: unknown) => cause);
    expect((error as Error).name).toBe('AbortError');
    expect(speechDiagnosticOf(error)).toBeUndefined();
  });
});
