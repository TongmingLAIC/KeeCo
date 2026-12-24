import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RunRecord } from '@keeco/agent-runtime';
import type { ModelOutputWriter } from '@keeco/model-gateway';
import {
  createModelMediaOperation,
  type ModelMediaRequest,
  type MediaModelResolver,
  type SpeechSynthesizer
} from '../packages/plugins/src/modules/model-routing/media-operations.js';

// The Volcengine speech branch of the model media tool. Its response is a stream
// of JSON lines the shared transport cannot read, so the branch calls the
// trusted host's own port and stores the audio itself. Nothing here needs a
// database: the branch reads no attachment, and the output writer is a fake.
// The Alibaba Cloud protocols take the same branch.

const principal = { tenantId: 'tenant', subject: { kind: 'user' as const, id: 'alice' } };
const run = { id: 'run-1', tenantId: 'tenant', input: { principal } } as unknown as RunRecord;
const call = vi.fn();
const audio = new Uint8Array([0xff, 0xfb, 0x90, 0x00]);
/** What the port answers by default: the MP3 every Volcengine protocol produces. */
const mp3 = { audio, mediaType: 'audio/mpeg' };

function harness(
  options: {
    synthesizer?: false | ReturnType<typeof vi.fn>;
    resolver?: false | ReturnType<typeof vi.fn>;
  } = {}
) {
  const written: Parameters<ModelOutputWriter>[1][] = [];
  const write: ModelOutputWriter = async (_actor, output) => {
    written.push(output);
    return output;
  };
  const synthesizer =
    options.synthesizer === false ? undefined : (options.synthesizer ?? vi.fn(async () => mp3));
  const media = createModelMediaOperation(
    call as never,
    {} as never,
    {} as never,
    write,
    undefined,
    undefined,
    undefined,
    synthesizer as SpeechSynthesizer | undefined,
    options.resolver as MediaModelResolver | undefined
  );
  const request = (overrides: Partial<ModelMediaRequest> = {}): ModelMediaRequest => ({
    model: 'model-id',
    protocol: 'volcengine.tts.http',
    parameters: { text: '你好，世界。', voice: 'zh_female_vv_uranus_bigtts' },
    ...overrides
  });
  return { media, written, synthesizer, request };
}

beforeEach(() => vi.clearAllMocks());

describe('model media tool: Volcengine speech synthesis', () => {
  it('synthesizes through the port and stores the audio as the OpenAI path does', async () => {
    const { media, written, synthesizer, request } = harness();
    const result = await media(run, request(), new AbortController().signal);
    expect(result).toEqual({
      mediaType: 'audio/mpeg',
      byteSize: audio.byteLength,
      modelContentParts: [
        {
          type: 'audio',
          source: {
            kind: 'inline',
            mediaType: 'audio/mpeg',
            data: Buffer.from(audio).toString('base64')
          }
        }
      ]
    });
    expect(written).toHaveLength(1);
    // The port receives the person's identity, the protocol, the model and
    // exactly the two Volcengine parameters.
    expect(synthesizer).toHaveBeenCalledWith(
      { tenantId: 'tenant', userId: 'alice' },
      {
        protocol: 'volcengine.tts.http',
        modelIdentifier: 'model-id',
        text: '你好，世界。',
        voice: 'zh_female_vv_uranus_bigtts',
        signal: expect.any(AbortSignal)
      }
    );
    // Volcengine never goes through the shared transport.
    expect(call).not.toHaveBeenCalled();
  });

  it('works for the 3.0 protocol as well', async () => {
    const { media, synthesizer, request } = harness();
    await media(run, request({ protocol: 'volcengine.tts-3.http' }));
    expect(synthesizer).toHaveBeenCalledTimes(1);
    expect(synthesizer!.mock.calls[0]![1].protocol).toBe('volcengine.tts-3.http');
  });

  it('works for both Alibaba Cloud protocols as well, passing only text and voice', async () => {
    for (const protocol of ['dashscope.audio-tts.http', 'dashscope.tts.http'] as const) {
      const { media, synthesizer, written, request } = harness();
      const result = await media(
        run,
        request({ protocol, parameters: { text: '你好', voice: 'Cherry' } })
      );
      expect(synthesizer).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          protocol,
          modelIdentifier: 'model-id',
          text: '你好',
          voice: 'Cherry'
        })
      );
      // The same answer shape as every other speech protocol, labelled MP3.
      expect(result).toMatchObject({ mediaType: 'audio/mpeg', byteSize: audio.byteLength });
      expect(written[0]!.contentParts![0]).toMatchObject({
        type: 'audio',
        source: { kind: 'inline', mediaType: 'audio/mpeg' }
      });
    }
  });

  it('refuses a Qwen-TTS text over 600 characters before the port is called', async () => {
    const { media, synthesizer, request } = harness();
    const text = '字'.repeat(601);
    await expect(
      media(run, request({ protocol: 'dashscope.tts.http', parameters: { text, voice: 'Cherry' } }))
    ).rejects.toThrow('model_operation_text_too_long');
    expect(synthesizer).not.toHaveBeenCalled();
    // Exactly at the limit is accepted; the limit is counted in characters.
    await media(
      run,
      request({
        protocol: 'dashscope.tts.http',
        parameters: { text: '字'.repeat(600), voice: 'Cherry' }
      })
    );
    expect(synthesizer).toHaveBeenCalledTimes(1);
  });

  it('publishes no character limit for Qwen-Audio-TTS, whose document states none', async () => {
    const { media, synthesizer, request } = harness();
    await media(
      run,
      request({
        protocol: 'dashscope.audio-tts.http',
        parameters: { text: '字'.repeat(601), voice: 'longanhuan_v3.1' }
      })
    );
    expect(synthesizer).toHaveBeenCalledTimes(1);
  });

  // The port labels the audio with what its protocol produced. Qwen-TTS takes
  // no format parameter and answers with wav, so that is what the attachment
  // says; nothing here needs an FFmpeg to relabel it.
  it('stores the audio with the media type the port reports, labelling wav as wav', async () => {
    const wav = new Uint8Array([0x52, 0x49, 0x46, 0x46]);
    const { media, written, request } = harness({
      synthesizer: vi.fn(async () => ({ audio: wav, mediaType: 'audio/wav' }))
    });
    const result = await media(
      run,
      request({ protocol: 'dashscope.tts.http', parameters: { text: '你好', voice: 'Cherry' } })
    );
    expect(result).toMatchObject({ mediaType: 'audio/wav', byteSize: wav.byteLength });
    expect(written[0]!.contentParts![0]).toMatchObject({
      type: 'audio',
      source: { kind: 'inline', mediaType: 'audio/wav', data: Buffer.from(wav).toString('base64') }
    });
  });

  it.each([
    ['an empty model', ''],
    ['the protocol name', 'volcengine.tts.http']
  ])(
    'passes %s through to the port, which picks the model for the protocol',
    async (_label, model) => {
      const { media, synthesizer, request } = harness();
      await media(run, request({ model }));
      expect(synthesizer).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ modelIdentifier: model, protocol: 'volcengine.tts.http' })
      );
    }
  );

  it.each([
    ['openai.audio.speech', { input: '你好', voice: 'vv' }],
    ['ark.audio.generations', { prompt: '你好' }]
  ])('still requires a model for %s', async (protocol, parameters) => {
    const { media, synthesizer, request } = harness();
    await expect(
      media(
        run,
        request({ protocol: protocol as ModelMediaRequest['protocol'], model: '', parameters })
      )
    ).rejects.toThrow('model_tool_requires_model');
    expect(synthesizer).not.toHaveBeenCalled();
    expect(call).not.toHaveBeenCalled();
  });

  it('refuses when no port is wired in, without touching the transport', async () => {
    const { media, request } = harness({ synthesizer: false });
    await expect(media(run, request())).rejects.toThrow('speech_gateway_unavailable');
    expect(call).not.toHaveBeenCalled();
  });

  it.each([
    ['an OpenAI speech parameter', { speed: 1.2 }],
    ['a response format', { response_format: 'wav' }],
    ['an unknown key', { anything: 1 }]
  ])('refuses %s, which Volcengine has no meaning for', async (_label, extra) => {
    const { media, synthesizer, request } = harness();
    await expect(
      media(run, request({ parameters: { text: '你好', voice: 'vv', ...extra } }))
    ).rejects.toThrow('invalid_speech_parameters');
    expect(synthesizer).not.toHaveBeenCalled();
  });

  it.each([
    ['missing text', { voice: 'vv' }],
    ['blank text', { text: '   ', voice: 'vv' }],
    ['non-string text', { text: 42, voice: 'vv' }],
    ['missing voice', { text: '你好' }],
    ['a voice with a separator', { text: '你好', voice: 'a/b' }],
    ['a voice with a space', { text: '你好', voice: 'zh female' }]
  ])('refuses %s', async (_label, parameters) => {
    const { media, synthesizer, request } = harness();
    await expect(media(run, request({ parameters }))).rejects.toThrow('invalid_speech_parameters');
    expect(synthesizer).not.toHaveBeenCalled();
  });

  it('refuses attachments, which a synthesis has no input slot for', async () => {
    const { media, request } = harness();
    await expect(
      media(
        run,
        request({
          files: [{ field: 'file', attachmentId: 'a', digest: 'd', mediaType: 'audio/wav' }]
        })
      )
    ).rejects.toThrow('model_operation_does_not_accept_multipart');
  });

  it('refuses text over the 10,000 characters 3.0 accepts, before calling the port', async () => {
    const { media, synthesizer, request } = harness();
    const text = '字'.repeat(10_001);
    await expect(
      media(run, request({ protocol: 'volcengine.tts-3.http', parameters: { text, voice: 'vv' } }))
    ).rejects.toThrow('model_operation_text_too_long');
    expect(synthesizer).not.toHaveBeenCalled();
  });

  it('does not pre-refuse long text for 2.0, which publishes no limit', async () => {
    const { media, synthesizer, request } = harness();
    await media(run, request({ parameters: { text: '字'.repeat(10_001), voice: 'vv' } }));
    expect(synthesizer).toHaveBeenCalledTimes(1);
  });

  it('translates the upstream text-too-long code for 2.0', async () => {
    const refusing = vi.fn(async () => {
      throw Object.assign(new Error('app_host_speech_upstream_rejected'), {
        speechDiagnostic: { reason: '40402003' }
      });
    });
    const { media, request } = harness({ synthesizer: refusing });
    await expect(media(run, request())).rejects.toThrow('model_operation_text_too_long');
  });

  it('passes any other port failure through unchanged', async () => {
    const refusing = vi.fn(async () => {
      throw Object.assign(new Error('app_host_speech_upstream_rejected_401'), {
        speechDiagnostic: { reason: 'Unauthorized', status: 401 }
      });
    });
    const { media, request } = harness({ synthesizer: refusing });
    const error = await media(run, request()).catch((cause: unknown) => cause);
    expect((error as Error).message).toBe('app_host_speech_upstream_rejected_401');
  });

  it('re-checks the sealed call before the synthesis starts', async () => {
    const checks: string[] = [];
    const written: Parameters<ModelOutputWriter>[1][] = [];
    const synthesizer = vi.fn(async () => {
      checks.push('synthesize');
      return mp3;
    });
    const media = createModelMediaOperation(
      call as never,
      {} as never,
      {} as never,
      async (_actor, output) => {
        written.push(output);
        return output;
      },
      async () => {
        checks.push('validate');
      },
      undefined,
      undefined,
      synthesizer
    );
    const request: ModelMediaRequest = {
      model: 'model-id',
      protocol: 'volcengine.tts.http',
      parameters: { text: '你好', voice: 'vv' }
    };
    await media(run, request, undefined);
    expect(checks[0]).toBe('validate');
    expect(checks).toContain('synthesize');
    expect(written).toHaveLength(1);
  });

  it('leaves the OpenAI-compatible speech protocol on the shared transport', async () => {
    const { media, synthesizer, request } = harness();
    call.mockResolvedValueOnce({
      status: 200,
      headers: { 'content-type': 'audio/mpeg' },
      body: new Response(audio).body
    });
    await media(run, request({ protocol: 'openai.audio.speech' }));
    expect(call).toHaveBeenCalledTimes(1);
    expect(synthesizer).not.toHaveBeenCalled();
  });
});

// A person names a model the way its details show it: by its upstream name.
// The shared transport answers only to catalog ids and aliases, so the name is
// translated first, for every protocol the transport serves.
describe('model media tool: model named by its upstream name', () => {
  const speech = (overrides: Partial<ModelMediaRequest> = {}): ModelMediaRequest => ({
    model: 'qwen/qwen-audio-3.0-tts-flash',
    protocol: 'openai.audio.speech',
    parameters: { input: '你好', voice: 'longanlingxi' },
    ...overrides
  });
  const reply = () =>
    call.mockResolvedValueOnce({
      status: 200,
      headers: { 'content-type': 'audio/mpeg' },
      body: new Response(audio).body
    });

  it('hands the transport the catalog id the resolver answered with', async () => {
    const resolver = vi.fn(async () => '0196a000-0000-7000-8000-000000000012');
    const { media } = harness({ resolver });
    reply();
    await media(run, speech(), new AbortController().signal);
    expect(call).toHaveBeenCalledWith(
      expect.objectContaining({
        modelIdentifier: '0196a000-0000-7000-8000-000000000012',
        request: expect.objectContaining({ protocol: 'openai.audio.speech' })
      })
    );
    // Asked with the person's identity, the name and the protocol, nothing else.
    expect(resolver).toHaveBeenCalledWith(
      { tenantId: 'tenant', userId: 'alice' },
      { modelIdentifier: 'qwen/qwen-audio-3.0-tts-flash', protocol: 'openai.audio.speech' }
    );
  });

  it('keeps the name the transport already knows, so its own authorization stands', async () => {
    const resolver = vi.fn(async () => null);
    const { media } = harness({ resolver });
    reply();
    await media(run, speech({ model: '0196a000-0000-7000-8000-000000000012' }));
    expect(call).toHaveBeenCalledWith(
      expect.objectContaining({ modelIdentifier: '0196a000-0000-7000-8000-000000000012' })
    );
  });

  it('passes an unknown name through unchanged, leaving the transport to refuse it', async () => {
    const resolver = vi.fn(async () => null);
    const { media } = harness({ resolver });
    call.mockRejectedValueOnce(new Error('model no-such-model not found'));
    await expect(media(run, speech({ model: 'no-such-model' }))).rejects.toThrow('not found');
    expect(call).toHaveBeenCalledWith(
      expect.objectContaining({ modelIdentifier: 'no-such-model' })
    );
  });

  it('asks the resolver for every transport-served protocol, with that protocol', async () => {
    const resolver = vi.fn(async () => null);
    const { media } = harness({ resolver });
    reply();
    await media(run, {
      model: 'some-upstream-name',
      protocol: 'openai.images.generations',
      parameters: { prompt: 'a cat' }
    });
    expect(resolver).toHaveBeenCalledWith(expect.anything(), {
      modelIdentifier: 'some-upstream-name',
      protocol: 'openai.images.generations'
    });
  });

  it('never consults the resolver on the Volcengine path, which resolves its own model', async () => {
    const resolver = vi.fn(async () => 'should-not-be-used');
    const { media, synthesizer, request } = harness({ resolver });
    await media(run, request({ model: '' }));
    expect(synthesizer).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ modelIdentifier: '' })
    );
    expect(resolver).not.toHaveBeenCalled();
    expect(call).not.toHaveBeenCalled();
  });

  it('behaves exactly as before when no resolver is wired in', async () => {
    const { media } = harness({ resolver: false });
    reply();
    await media(run, speech());
    expect(call).toHaveBeenCalledWith(
      expect.objectContaining({ modelIdentifier: 'qwen/qwen-audio-3.0-tts-flash' })
    );
  });
});
