import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DASHSCOPE_TTS_PROTOCOL,
  dashscopeAudioMediaType,
  dashscopeTtsEndpoint,
  dashscopeTtsRequest,
  downloadDashscopeAudio,
  isDashscopeAudioUrl,
  synthesizeDashscopeTts
} from '../apps/api/src/dashscope-tts.js';
import { speechDiagnosticOf } from '../apps/api/src/gateway-tts.js';

const HOST = 'https://ws-123.cn-beijing.maas.aliyuncs.com';
const ENDPOINT = `${HOST}/api/v1/services/aigc/multimodal-generation/generation`;
const SECRET = 'sk-dashscope-secret-0123456789abcdef';
const NARRATION = '这是一段不应出现在日志里的口播';
const AUDIO_URL =
  'http://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/1d/ab/x.wav?Expires=1766113409&OSSAccessKeyId=k&Signature=s';
const input = (overrides: Partial<Parameters<typeof synthesizeDashscopeTts>[0]> = {}) => ({
  text: NARRATION,
  model: 'qwen3-tts-flash',
  voice: 'Cherry',
  signal: new AbortController().signal,
  ...overrides
});
/** A stand-in for the host's public-network channel; no test reaches the network. */
const fetchMedia = vi.fn(async () => {
  throw new Error('the audio download must not be reached in this test');
});
const options = { baseUrl: HOST, apiKey: SECRET, fetchMedia };
/** The upstream's one-shot answer, exactly as documented. */
const answer = (
  overrides: { audio?: Record<string, unknown>; usage?: Record<string, number> } = {}
) =>
  JSON.stringify({
    status_code: 200,
    request_id: 'r-1',
    code: '',
    message: '',
    output: {
      text: null,
      finish_reason: 'stop',
      choices: null,
      audio: { data: '', url: AUDIO_URL, id: 'audio_1', expires_at: 1766113409, ...overrides.audio }
    },
    usage: { input_tokens: 0, output_tokens: 0, characters: 195, ...overrides.usage }
  });
const respond = (body: string, status = 200) =>
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(body, { status }))
  );

afterEach(() => vi.unstubAllGlobals());

describe('DashScope Qwen-TTS endpoint', () => {
  it('accepts the address typed up to the host and appends its own operation path', () => {
    expect(dashscopeTtsEndpoint(HOST).toString()).toBe(ENDPOINT);
    expect(dashscopeTtsEndpoint(`${HOST}/`).toString()).toBe(ENDPOINT);
    expect(dashscopeTtsEndpoint(ENDPOINT).toString()).toBe(ENDPOINT);
    // The Audio-TTS operation is a different protocol's address: it is not
    // mistaken for this one, so it is treated as an unknown base, not as done.
    const other = dashscopeTtsEndpoint(`${HOST}/api/v1/services/audio/tts/SpeechSynthesizer`);
    expect(other.pathname).not.toBe('/api/v1/services/audio/tts/SpeechSynthesizer');
    expect(other.pathname.endsWith('/api/v1/services/aigc/multimodal-generation/generation')).toBe(
      true
    );
  });

  it('refuses the documented placeholder when it was not replaced', () => {
    expect(() =>
      dashscopeTtsEndpoint('https://{WorkspaceId}.cn-beijing.maas.aliyuncs.com')
    ).toThrow('app_host_speech_endpoint_invalid');
  });

  it('accepts the base typed up to /api/v1 without doubling the prefix', () => {
    for (const base of [`${HOST}/api/v1`, `${HOST}/api/v1/`]) {
      const url = dashscopeTtsEndpoint(base).toString();
      expect(url).toBe(ENDPOINT);
      expect(url.split('/api/v1')).toHaveLength(2);
    }
  });

  it('refuses an address that is not a plain http(s) origin', () => {
    for (const base of [
      'https://user:pass@ws-123.cn-beijing.maas.aliyuncs.com',
      `${HOST}?key=x`,
      'wss://ws-123.cn-beijing.maas.aliyuncs.com',
      'not a url'
    ])
      expect(() => dashscopeTtsEndpoint(base)).toThrow('app_host_speech_endpoint_invalid');
  });
});

describe('DashScope Qwen-TTS request', () => {
  it('sends the model, text and voice, and no audio format: the API has none', () => {
    const body = JSON.parse(dashscopeTtsRequest(input(), SECRET).body) as Record<string, unknown>;
    expect(body).toEqual({
      model: 'qwen3-tts-flash',
      input: { text: NARRATION, voice: 'Cherry' }
    });
    expect(JSON.stringify(body)).not.toContain('format');
  });

  it('sends the credential as a Bearer token and does not switch SSE on', () => {
    const headers = dashscopeTtsRequest(input(), SECRET).headers;
    expect(headers['Authorization']).toBe(`Bearer ${SECRET}`);
    expect(headers['Content-Type']).toBe('application/json');
    expect(headers['X-DashScope-SSE']).toBeUndefined();
  });

  it('refuses a voice or model that could carry other characters', () => {
    expect(() => dashscopeTtsRequest(input({ voice: 'Cherry\n' }), SECRET)).toThrow(
      'app_host_speech_voice_invalid'
    );
    expect(() => dashscopeTtsRequest(input({ model: '' }), SECRET)).toThrow(
      'app_host_speech_route_changed'
    );
  });
});

// The audio URL is untrusted provider text. The signed link is plain http, so
// the scheme is not what protects the host: the destination domain is.
describe('DashScope audio URL allow-list', () => {
  it('accepts the upstream storage over HTTPS only', () => {
    expect(isDashscopeAudioUrl(AUDIO_URL.replace('http:', 'https:'))).toBe(true);
    expect(isDashscopeAudioUrl('https://oss-cn-beijing.aliyuncs.com/a.wav')).toBe(true);
    expect(isDashscopeAudioUrl('https://aliyuncs.com/a.wav')).toBe(true);
    // The plain-http link the upstream returns is not allowed as-is; it is
    // upgraded before it is checked (see the download tests).
    expect(isDashscopeAudioUrl(AUDIO_URL)).toBe(false);
  });

  it.each([
    ['another vendor', 'https://cdn.example.test/a.wav'],
    [
      'a look-alike suffix',
      'https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com.evil.test/a.wav'
    ],
    ['a bare suffix without the dot', 'https://notaliyuncs.com/a.wav'],
    ['localhost', 'http://localhost/a.wav'],
    ['a loopback address', 'http://127.0.0.1/a.wav'],
    ['a private address', 'http://192.168.1.1/a.wav'],
    ['a metadata address', 'http://169.254.169.254/a.wav'],
    // Upgrading a plain-http link never rescues a destination outside the domain.
    [
      'a look-alike over http',
      'http://dashscope-result-bj.oss-cn-beijing.aliyuncs.com.evil.test/a.wav'
    ],
    ['a non-https scheme', 'ftp://x.oss-cn-beijing.aliyuncs.com/a.wav'],
    ['a file scheme', 'file:///etc/passwd'],
    ['credentials in the URL', 'http://user:pass@x.oss-cn-beijing.aliyuncs.com/a.wav'],
    ['a fragment', 'https://x.oss-cn-beijing.aliyuncs.com/a.wav#x'],
    ['not a URL', 'not a url'],
    ['not a string', undefined],
    ['not a string (object)', { url: AUDIO_URL }]
  ])('refuses %s', (_label, value) => {
    expect(isDashscopeAudioUrl(value)).toBe(false);
  });

  it('refuses a destination outside the allow-list before anything is sent', async () => {
    await expect(
      downloadDashscopeAudio(
        'https://cdn.example.test/a.wav',
        {},
        new AbortController().signal,
        fetchMedia
      )
    ).rejects.toThrow('app_host_speech_upstream_invalid');
    expect(fetchMedia).not.toHaveBeenCalled();
  });

  // The transport is the host's channel: it reaches the internet the way this
  // machine does (an OS proxy), which a bare direct transport could not. The
  // upstream's plain-http link is upgraded to HTTPS on the way, since the proxy
  // channel only carries HTTPS and the signed URL is served over both. The
  // download comes back labelled with what the storage served, with the
  // vendor's alias for wav spelled the standard way.
  it('reads the audio over the transport the host supplies, upgrading http to https, and labels it', async () => {
    const channel = vi.fn(
      async () =>
        new Response(new Uint8Array([0x52, 0x49, 0x46, 0x46]), {
          headers: { 'content-type': 'audio/x-wav' }
        })
    );
    const downloaded = await downloadDashscopeAudio(
      AUDIO_URL,
      { model: 'qwen3-tts-flash' },
      new AbortController().signal,
      channel
    );
    expect([...downloaded.audio]).toEqual([0x52, 0x49, 0x46, 0x46]);
    expect(downloaded.mediaType).toBe('audio/wav');
    expect(channel).toHaveBeenCalledWith(
      AUDIO_URL.replace(/^http:/, 'https:'),
      expect.objectContaining({ redirect: 'manual' })
    );
  });

  it('leaves a link the upstream already serves over https untouched, and its type as stated', async () => {
    const channel = vi.fn(
      async (_input: Parameters<typeof fetch>[0], _init?: Parameters<typeof fetch>[1]) =>
        new Response(new Uint8Array([1]), {
          headers: { 'content-type': 'audio/mpeg; charset=binary' }
        })
    );
    const downloaded = await downloadDashscopeAudio(
      AUDIO_URL.replace(/^http:/, 'https:'),
      {},
      new AbortController().signal,
      channel
    );
    expect(channel.mock.calls[0]![0]).toBe(AUDIO_URL.replace(/^http:/, 'https:'));
    expect(downloaded.mediaType).toBe('audio/mpeg');
  });

  it('labels an answer that states no type with the API default', () => {
    expect(dashscopeAudioMediaType('')).toBe('audio/wav');
    expect(dashscopeAudioMediaType(undefined)).toBe('audio/wav');
    expect(dashscopeAudioMediaType(null)).toBe('audio/wav');
  });
});

describe('DashScope Qwen-TTS synthesis', () => {
  it('uses inlined audio when the answer carries it, labelled with the default format, and reports the characters', async () => {
    respond(answer({ audio: { data: Buffer.from([1, 2, 3]).toString('base64'), url: '' } }));
    const result = await synthesizeDashscopeTts(input(), options);
    expect(Array.from(result.audio)).toEqual([1, 2, 3]);
    // Inlined audio is the API's own default format.
    expect(result.mediaType).toBe('audio/wav');
    expect(result.billedChars).toBe(195);
    // The tokens this model reports are pinned to zero and it is billed by
    // characters: those zeros are not a token count.
    expect(result.billedTokens).toBeUndefined();
    expect(result.words).toEqual([]);
  });

  // The usual answer names a wav on the upstream's storage. The audio is handed
  // on as what it is: nothing here needs an FFmpeg to turn it into MP3.
  it('downloads the named file over the host channel and labels it wav, without transcoding', async () => {
    respond(answer());
    const wav = [0x52, 0x49, 0x46, 0x46, 0x01, 0x02];
    const channel = vi.fn(
      async (_input: Parameters<typeof fetch>[0], _init?: Parameters<typeof fetch>[1]) =>
        new Response(new Uint8Array(wav), { headers: { 'content-type': 'audio/x-wav' } })
    );
    const result = await synthesizeDashscopeTts(input(), { ...options, fetchMedia: channel });
    expect(Array.from(result.audio)).toEqual(wav);
    expect(result.mediaType).toBe('audio/wav');
    expect(result.billedChars).toBe(195);
    expect(channel).toHaveBeenCalledTimes(1);
    expect(String(channel.mock.calls[0]![0])).toBe(AUDIO_URL.replace(/^http:/, 'https:'));
  });

  it('refuses an audio URL outside the allow-list, with the request facts on the diagnostic', async () => {
    respond(answer({ audio: { url: 'https://cdn.example.test/a.wav?Signature=leak' } }));
    const error = await synthesizeDashscopeTts(input(), options).catch((cause: unknown) => cause);
    expect((error as Error).message).toBe('app_host_speech_upstream_invalid');
    const diagnostic = speechDiagnosticOf(error)!;
    expect(diagnostic).toMatchObject({ model: 'qwen3-tts-flash', voice: 'Cherry' });
    // The refused link is named by host and path only, as on any other failure.
    expect(diagnostic.url).toBe('https://cdn.example.test/a.wav');
  });

  // The signed link is a credential until it expires: whoever holds its query
  // can download the file. A failed download is written to the operator log
  // with a diagnostic, so that query must never be on it.
  it('reports a failed download by the host and path, never by the signature', async () => {
    const channel = vi.fn(
      async (_input: Parameters<typeof fetch>[0], _init?: Parameters<typeof fetch>[1]) => {
        throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
      }
    );
    respond(answer());
    const error = await synthesizeDashscopeTts(input(), { ...options, fetchMedia: channel }).catch(
      (cause: unknown) => cause
    );
    expect((error as Error).message).toBe('app_host_speech_upstream_unreachable');
    const diagnostic = speechDiagnosticOf(error)!;
    expect(diagnostic).toMatchObject({
      url: 'https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/1d/ab/x.wav',
      reason: 'ECONNREFUSED',
      model: 'qwen3-tts-flash',
      voice: 'Cherry'
    });
    // Nothing that would let a log reader download the file: no query at all.
    expect(JSON.stringify(diagnostic)).not.toMatch(/[?&]/);
    for (const secret of ['Expires', 'OSSAccessKeyId', 'Signature', '1766113409'])
      expect(JSON.stringify(diagnostic)).not.toContain(secret);
    // The request itself still went to the full signed link.
    expect(String(channel.mock.calls[0]![0])).toBe(AUDIO_URL.replace(/^http:/, 'https:'));
  });

  // A successful answer is one small document. A larger body is a misbehaving
  // upstream and must not be buffered whole.
  it('refuses a successful answer larger than the answer cap', async () => {
    const huge = JSON.stringify({ output: { finish_reason: 'stop' }, padding: 'x'.repeat(70_000) });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(huge, { status: 200 }))
    );
    const error = await synthesizeDashscopeTts(input(), options).catch((cause: unknown) => cause);
    expect((error as Error).message).toBe('app_host_speech_upstream_invalid');
    expect(speechDiagnosticOf(error)).toMatchObject({ status: 200 });
  });

  it('reports a successful answer that is not JSON as invalid, with the status', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('<html>ok</html>', { status: 200 }))
    );
    const error = await synthesizeDashscopeTts(input(), options).catch((cause: unknown) => cause);
    expect((error as Error).message).toBe('app_host_speech_upstream_invalid');
    expect(speechDiagnosticOf(error)).toMatchObject({ status: 200 });
  });

  it('reports a failure the upstream states inside a 200 answer with its code', async () => {
    respond(
      JSON.stringify({
        code: 'InvalidParameter',
        message: `voice denied for ${NARRATION} key ${SECRET}`,
        request_id: 'r-1'
      })
    );
    const error = await synthesizeDashscopeTts(input(), options).catch((cause: unknown) => cause);
    expect((error as Error).message).toBe('app_host_speech_upstream_rejected');
    const diagnostic = speechDiagnosticOf(error)!;
    expect(diagnostic).toMatchObject({
      status: 200,
      url: ENDPOINT,
      model: 'qwen3-tts-flash',
      voice: 'Cherry',
      inputChars: 15,
      reason: 'InvalidParameter'
    });
    expect(JSON.stringify(diagnostic)).not.toContain(NARRATION);
    expect(JSON.stringify(diagnostic)).not.toContain(SECRET);
  });

  it('reports a non-2xx answer with its status and the upstream code', async () => {
    respond(
      JSON.stringify({ code: 'InvalidApiKey', message: `bad key ${SECRET}`, request_id: 'r-1' }),
      401
    );
    const error = await synthesizeDashscopeTts(input(), options).catch((cause: unknown) => cause);
    expect((error as Error).message).toBe('app_host_speech_upstream_rejected_401');
    const diagnostic = speechDiagnosticOf(error)!;
    expect(diagnostic).toMatchObject({ status: 401, reason: 'InvalidApiKey' });
    expect(JSON.stringify(diagnostic)).not.toContain(SECRET);
  });

  it('reports an answer that did not finish as interrupted', async () => {
    respond(
      answer({ audio: { url: AUDIO_URL } }).replace(
        '"finish_reason":"stop"',
        '"finish_reason":"null"'
      )
    );
    const error = await synthesizeDashscopeTts(input(), options).catch((cause: unknown) => cause);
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
    const error = await synthesizeDashscopeTts(input(), options).catch((cause: unknown) => cause);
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
    const error = await synthesizeDashscopeTts(input({ signal: controller.signal }), options).catch(
      (cause: unknown) => cause
    );
    expect((error as Error).name).toBe('AbortError');
    expect(speechDiagnosticOf(error)).toBeUndefined();
  });

  it('is registered under its own protocol id', () => {
    expect(DASHSCOPE_TTS_PROTOCOL).toBe('dashscope.tts.http');
  });

  it('uses the host-supplied fetchImpl and disables redirect following', async () => {
    const globalFetch = vi.fn(async () => {
      throw new Error('global fetch must not be called when fetchImpl is provided');
    });
    vi.stubGlobal('fetch', globalFetch);
    const customFetch = vi.fn(
      async () =>
        new Response(answer({ audio: { data: Buffer.from([1, 2, 3]).toString('base64') } }), {
          status: 200
        })
    );
    const result = await synthesizeDashscopeTts(input(), { ...options, fetchImpl: customFetch });
    expect([...result.audio]).toEqual([1, 2, 3]);
    expect(globalFetch).not.toHaveBeenCalled();
    expect(customFetch).toHaveBeenCalledTimes(1);
    const init = (customFetch.mock.calls[0] as unknown[] | undefined)?.[1] as
      RequestInit | undefined;
    expect(init?.redirect).toBe('error');
  });
});
