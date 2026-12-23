import {
  executionValueDigest,
  type RunRecord,
  type RunStore,
  type ModelContentPart
} from '@keeco/agent-runtime';
import type { DocumentAttachments } from '@keeco/document';
import { readPublicProviderOutput } from '@keeco/model-gateway';
import type {
  ModelMediaReader,
  ModelOutputWriter,
  ModelPrincipal,
  NativeModelCall,
  VideoGateway
} from '@keeco/model-gateway';
import type { NativeToolDispatchReference } from '@keeco/contracts';
import { MODEL_ADAPTER_MAX_BYTES } from '@keeco/contracts/model-operation-schema';
import { modelOperationIds } from './tool-contract.js';
import { z } from 'zod';

const arkAudioInputRoles = {
  reference_audio: {
    type: 'audio_url',
    mime: /^audio\/(wav|x-wav|mpeg|mp3)$/,
    maxBytes: 15_000_000
  },
  separate_audio: {
    type: 'audio_url',
    mime: /^audio\/(wav|x-wav|mpeg|mp3)$/,
    maxBytes: 90_000_000
  },
  reference_image: {
    type: 'image_url',
    mime: /^image\/(jpeg|png|webp|bmp|tiff|gif|heic|heif)$/,
    maxBytes: 10_000_000
  }
} as const;

export const modelMediaFileFields = [
  'file',
  'image',
  'image[]',
  'mask',
  'firstFrame',
  'lastFrame',
  'reference_audio',
  'separate_audio',
  'reference_image'
] as const;

export interface ModelMediaRequest {
  model: string;
  protocol:
    | 'model.extension'
    | 'openai.images.generations'
    | 'openai.images.edits'
    | 'openai.images.variations'
    | 'openai.audio.speech'
    | 'ark.audio.generations'
    | 'volcengine.tts.http'
    | 'volcengine.tts-3.http'
    | 'dashscope.audio-tts.http'
    | 'dashscope.tts.http'
    | 'openai.audio.transcriptions'
    | 'openai.audio.translations'
    | 'video.generations'
    | 'cohere.rerank';
  parameters: Record<string, unknown>;
  files?: Array<{
    field: (typeof modelMediaFileFields)[number];
    attachmentId: string;
    digest: string;
    mediaType: string;
  }>;
}

/**
 * The speech protocols with no gateway ingress: their response is a stream or
 * a document the shared transport cannot read, so the trusted host synthesizes
 * through its own port and hands back the audio labelled with what it is.
 */
export type HostSpeechProtocol =
  | 'volcengine.tts.http'
  | 'volcengine.tts-3.http'
  | 'dashscope.audio-tts.http'
  | 'dashscope.tts.http';
const HOST_SPEECH_PROTOCOLS: readonly HostSpeechProtocol[] = [
  'volcengine.tts.http',
  'volcengine.tts-3.http',
  'dashscope.audio-tts.http',
  'dashscope.tts.http'
];
const isHostSpeech = (protocol: string): protocol is HostSpeechProtocol =>
  HOST_SPEECH_PROTOCOLS.includes(protocol as HostSpeechProtocol);

/**
 * A host speech synthesis for the model media tool: Volcengine or Alibaba
 * Cloud's native APIs, called by the trusted host's own port. The audio comes
 * back labelled with what the protocol produced, since one of them answers
 * with wav.
 */
export interface SpeechSynthesizer {
  (
    actor: ModelPrincipal,
    input: {
      /** The protocol the tool was called with; the host picks the model when none is named. */
      protocol: HostSpeechProtocol;
      modelIdentifier: string;
      text: string;
      voice: string;
      signal?: AbortSignal;
    }
  ): Promise<{ audio: Uint8Array; mediaType: string }>;
}

/** Volcengine 3.0 accepts at most 10,000 characters, Qwen-TTS at most 600; the others publish no limit. */
const HOST_SPEECH_MAX_CHARS: Readonly<Record<string, number>> = {
  'volcengine.tts-3.http': 10_000,
  'dashscope.tts.http': 600
};
const SPEECH_VOICE = /^[A-Za-z0-9_.-]{1,64}$/;
const SPEECH_KEYS = new Set(['text', 'voice']);

const extensionCall = z.strictObject({
  operation: z.string().startsWith('model.').min(7),
  version: z.string().min(1),
  input: z.record(z.string(), z.unknown())
});
type MediaAttachment = NonNullable<ModelMediaRequest['files']>[number] & { kind: 'attachment' };

async function extensionWithFiles(
  parameters: ModelMediaRequest['parameters'],
  files: MediaAttachment[],
  resolve: (file: MediaAttachment) => ReturnType<ModelMediaReader>
) {
  const parsed = extensionCall.safeParse(parameters);
  if (!parsed.success || files.length > modelMediaFileFields.length)
    throw new Error('invalid_model_extension_attachments');
  const body = parsed.data;
  const occupied = new Set(Object.keys(body.input));
  for (const { field, digest } of files) {
    if (
      !modelMediaFileFields.includes(field) ||
      occupied.has(field) ||
      !/^sha256:[a-f0-9]{64}$/.test(digest)
    )
      throw new Error('invalid_model_extension_attachment_field');
    occupied.add(field);
  }
  let remaining = MODEL_ADAPTER_MAX_BYTES - Buffer.byteLength(JSON.stringify(body));
  for (const file of files) {
    if (remaining <= 0) throw new Error('model_extension_attachments_too_large');
    const { field } = file;
    const mediaType = file.mediaType.split(';')[0]!.trim().toLowerCase();
    const family = field === 'reference_audio' || field === 'separate_audio' ? 'audio/' : 'image/';
    if (
      !/^[a-z][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/.test(mediaType) ||
      (field !== 'file' && !mediaType.startsWith(family))
    )
      throw new Error('invalid_model_extension_attachment_type');
    const source = await resolve(file);
    const data = source.data;
    remaining -=
      data.length + Buffer.byteLength(JSON.stringify({ [field]: { mediaType, data: '' } }));
    if (remaining < 0) throw new Error('model_extension_attachments_too_large');
    if (
      source.mediaType.split(';')[0]!.trim().toLowerCase() !== mediaType ||
      !data ||
      Buffer.from(data, 'base64').toString('base64') !== data
    )
      throw new Error('invalid_model_extension_attachment');
    body.input[field] = { mediaType, data };
  }
  return body;
}

const arkAudioMime: Readonly<Record<string, string>> = {
  wav: 'audio/wav',
  mp3: 'audio/mpeg',
  pcm: 'audio/pcm',
  ogg_opus: 'audio/ogg'
};
const arkSubtitleMime = { srt: 'application/x-subrip', jsonl: 'application/jsonl' } as const;
const arkSubtitle = z
  .array(z.object({ format: z.enum(['srt', 'jsonl']), url: z.string() }))
  .max(2)
  .default([]);
const arkAudioOutput = z.object({
  audios: z
    .array(
      z.object({ url: z.string(), description: z.string().optional(), type: z.string().optional() })
    )
    .min(1)
    .max(6),
  subtitles: arkSubtitle,
  subtitles_source: arkSubtitle,
  video_url: z.string().optional()
});

async function captureArkAudio(
  result: Record<string, unknown>,
  media: ModelContentPart[],
  read: typeof readPublicProviderOutput,
  signal?: AbortSignal
): Promise<Record<string, unknown>> {
  const parsed = arkAudioOutput.safeParse(result['content']);
  if (!parsed.success) throw new Error('invalid_ark_audio_output');
  const content = parsed.data;
  let remaining = 96 * 1024 * 1024;
  async function save(
    url: string,
    type: 'audio' | 'video' | 'file',
    limit: number,
    fallbackMime?: string,
    name?: string
  ) {
    if (remaining <= 0) throw new Error('invalid_ark_audio_output');
    const { bytes, mediaType } = await read(url, Math.min(remaining, limit), signal);
    const mime =
      type === 'file' || mediaType === 'application/octet-stream' ? fallbackMime : mediaType;
    if (!bytes.length || !mime || (type !== 'file' && !mime.startsWith(`${type}/`)))
      throw new Error('invalid_ark_audio_output');
    remaining -= bytes.length;
    const mediaIndex = media.length;
    media.push({
      type,
      ...(name ? { name } : {}),
      source: { kind: 'inline', data: Buffer.from(bytes).toString('base64'), mediaType: mime }
    });
    return mediaIndex;
  }
  const format = String(result['output_format'] ?? 'wav');
  const audios = [];
  for (const { url, ...metadata } of content.audios) {
    const mediaIndex = await save(
      url,
      'audio',
      32 * 1024 * 1024,
      arkAudioMime[format],
      arkAudioMime[format]
        ? `audio-${audios.length + 1}.${format === 'ogg_opus' ? 'ogg' : format}`
        : undefined
    );
    audios.push({ ...metadata, mediaIndex });
  }
  const outputs: Record<string, unknown> = { audios };
  for (const field of ['subtitles', 'subtitles_source'] as const) {
    if (!content[field].length) continue;
    const subtitles = [];
    for (const { url, format } of content[field]) {
      const mediaIndex = await save(
        url,
        'file',
        2 * 1024 * 1024,
        arkSubtitleMime[format],
        `${field}.${format}`
      );
      subtitles.push({ format, mediaIndex });
    }
    outputs[field] = subtitles;
  }
  if (content.video_url) {
    const location = new URL(content.video_url).pathname.toLowerCase();
    const mime = location.endsWith('.mp4')
      ? 'video/mp4'
      : location.endsWith('.mov')
        ? 'video/quicktime'
        : undefined;
    outputs.video = { mediaIndex: await save(content.video_url, 'video', 64 * 1024 * 1024, mime) };
  }
  return { ...result, content: outputs };
}

/** Verify the sealed native dispatch before an attachment-backed model call. */
export async function requireBoundModelMediaCall(
  store: Pick<RunStore, 'getRun' | 'readNativeToolDispatch' | 'revalidateSessionRun'>,
  run: RunRecord,
  input: ModelMediaRequest,
  dispatch: { callId: string; native?: NativeToolDispatchReference } | undefined
) {
  const native = dispatch?.native;
  if (!native || native.runId !== run.id || native.callId !== `tool:${dispatch?.callId}`)
    throw new Error('file_media_dispatch_invalid');
  const live = await store.getRun(run.id);
  const observed = await store.readNativeToolDispatch?.(native);
  if (
    !live?.binding ||
    live.status !== 'running' ||
    live.barrier.active ||
    live.binding.closureDigest !== run.binding?.closureDigest ||
    live.leaseGeneration !== run.leaseGeneration ||
    observed?.capabilityId !== modelOperationIds.media ||
    executionValueDigest(observed.arguments) !== executionValueDigest(input) ||
    (live.input.sessionContext && !(await store.revalidateSessionRun?.(live.id))?.ok)
  )
    throw new Error('file_media_dispatch_invalid');
}

/**
 * Finds the catalog model a person named, for a protocol the shared transport
 * serves. A person reads a model's upstream name in its details and types that,
 * but the catalog answers only to its own ids and aliases. The port answers
 * with the catalog id, or null when the name names nothing for that protocol.
 */
export interface MediaModelResolver {
  (
    actor: ModelPrincipal,
    input: { modelIdentifier: string; protocol: string }
  ): Promise<string | null>;
}

/** Exact operation routing, owned input files, and durable output files. */
export function createModelMediaOperation(
  call: NativeModelCall,
  attachments: DocumentAttachments,
  read: ModelMediaReader,
  write: ModelOutputWriter,
  validateInput?: (run: RunRecord, input: ModelMediaRequest) => Promise<void>,
  video?: VideoGateway,
  readOutput = readPublicProviderOutput,
  speechSynthesizer?: SpeechSynthesizer,
  resolveModel?: MediaModelResolver
) {
  return async (
    run: RunRecord,
    input: ModelMediaRequest,
    signal?: AbortSignal
  ): Promise<Record<string, unknown>> => {
    await validateInput?.(run, input);
    const principal = run.input.principal;
    if (!principal || principal.subject.kind !== 'user')
      throw new Error('model_operation_user_required');
    const actor = {
      tenantId: principal.tenantId,
      userId: principal.subject.id,
      ...(principal.accountAuthentication
        ? { accountAuthentication: principal.accountAuthentication }
        : {})
    };
    if (input.protocol === 'video.generations') {
      if (!video) throw new Error('video_gateway_unavailable');
      const { action, jobId, requestKey, ...parameters } = input.parameters;
      if (action === 'get' || action === 'cancel') {
        if (input.files?.length) throw new Error('video_frame_roles_invalid');
        if (typeof jobId !== 'string') throw new Error('video_job_id_required');
        const current = await video.get(actor, jobId);
        if (current.model !== input.model && current.modelCatalogId !== input.model)
          throw new Error('video_job_model_mismatch');
        return action === 'get' ? current : video.cancel(actor, jobId);
      }
      if (
        action !== 'create' ||
        typeof requestKey !== 'string' ||
        !/^[A-Za-z0-9_-]{1,64}$/.test(requestKey)
      )
        throw new Error('video_request_key_required');
      for (const file of input.files ?? []) {
        const field = file.field === 'firstFrame' ? 'image' : file.field;
        if ((file.field !== 'firstFrame' && file.field !== 'lastFrame') || field in parameters)
          throw new Error('video_frame_roles_invalid');
        const source = await read(actor, { ...file, kind: 'attachment' }, signal);
        parameters[field] = { type: 'base64', media_type: source.mediaType, data: source.data };
      }
      signal?.throwIfAborted();
      await validateInput?.(run, input);
      return video.create(actor, { ...parameters, model: input.model }, `${run.id}:${requestKey}`);
    }
    if (input.parameters['stream'] === true) throw new Error('model_tool_requires_settled_output');
    if (isHostSpeech(input.protocol))
      return synthesizeSpeech(
        actor,
        input,
        input.protocol,
        speechSynthesizer,
        write,
        validateInput ? () => validateInput(run, input) : undefined,
        signal
      );
    // Only a host speech synthesis may leave the model out; every other protocol names one.
    if (!input.model) throw new Error('model_tool_requires_model');
    const multipart = [
      'openai.images.edits',
      'openai.images.variations',
      'openai.audio.transcriptions',
      'openai.audio.translations'
    ].includes(input.protocol);
    const seedAudio = input.protocol === 'ark.audio.generations';
    const extension = input.protocol === 'model.extension';
    if (!multipart && !seedAudio && !extension && input.files?.length)
      throw new Error('model_operation_does_not_accept_multipart');
    let body: Record<string, unknown> | FormData = { ...input.parameters };
    const references = (input.files ?? []).map((file) => ({
      ...file,
      kind: 'attachment' as const
    }));
    if (extension && references.length)
      body = await extensionWithFiles(input.parameters, references, (file) =>
        read(actor, file, signal)
      );
    if (seedAudio) {
      const { prompt, content, ...parameters } = body;
      if (
        (prompt !== undefined &&
          (content !== undefined || typeof prompt !== 'string' || !prompt.trim())) ||
        (content !== undefined && !Array.isArray(content)) ||
        references.length > 6
      )
        throw new Error('invalid_ark_audio_input');
      const parts = prompt === undefined ? [...(content ?? [])] : [{ type: 'text', text: prompt }];
      let requestBytes = Buffer.byteLength(JSON.stringify(body));
      for (const file of references) {
        const role = file.field;
        if (role !== 'reference_audio' && role !== 'separate_audio' && role !== 'reference_image')
          throw new Error('invalid_ark_audio_attachment_role');
        const spec = arkAudioInputRoles[role];
        const source = await read(actor, file, signal);
        const mime = source.mediaType.split(';')[0]!.trim().toLowerCase();
        requestBytes += source.data.length;
        if (
          !spec.mime.test(mime) ||
          Buffer.byteLength(source.data, 'base64') > spec.maxBytes ||
          requestBytes > 120_000_000
        )
          throw new Error('invalid_ark_audio_attachment');
        const mediaType =
          mime === 'audio/x-wav' ? 'audio/wav' : mime === 'audio/mpeg' ? 'audio/mp3' : mime;
        parts.push({
          type: spec.type,
          role,
          [spec.type]: { url: `data:${mediaType};base64,${source.data}` }
        });
      }
      if (!parts.length) throw new Error('invalid_ark_audio_input');
      body = { ...parameters, content: parts };
    }
    if (multipart) {
      const form = new FormData();
      for (const [key, value] of Object.entries(input.parameters))
        if (value !== undefined)
          form.append(key, typeof value === 'string' ? value : JSON.stringify(value));
      for (const file of references) {
        if (!['file', 'image', 'image[]', 'mask'].includes(file.field))
          throw new Error('model_multipart_attachment_role_invalid');
        const source = await read(actor, file, signal);
        const stored = await attachments.read(actor, file.attachmentId);
        form.append(
          file.field,
          new Blob([new Uint8Array(Buffer.from(source.data, 'base64'))], {
            type: source.mediaType
          }),
          stored.name
        );
      }
      body = form;
    }
    // The shared transport resolves catalog ids and aliases only. A name it
    // would not know is first translated to the catalog id, so a person can
    // name a model the way its details show it.
    const modelIdentifier = resolveModel
      ? ((await resolveModel(actor, { modelIdentifier: input.model, protocol: input.protocol })) ??
        input.model)
      : input.model;
    const result = await call({
      ...actor,
      modelIdentifier,
      request: {
        protocol: input.protocol,
        body,
        ...(signal ? { signal } : {}),
        validateInput: async (currentSignal) => {
          await validateInput?.(run, input);
          for (const file of references) await read(actor, file, currentSignal);
          await validateInput?.(run, input);
        }
      }
    });
    const mime = result.headers['content-type'] ?? 'application/octet-stream';
    if (extension && !mime.includes('json')) {
      await result.body.cancel();
      throw new Error('invalid_model_operation_response');
    }
    const media: ModelContentPart[] = [];
    let output: Record<string, unknown>;
    if (mime.includes('json')) {
      const value: unknown = await new Response(result.body).json();
      if (!value || typeof value !== 'object' || Array.isArray(value))
        throw new Error('invalid_model_operation_response');
      output = value as Record<string, unknown>;
      // Extension output is provider data. Keep it separate from host-owned attachment fields.
      if (extension) return input.parameters['describe'] === true ? output : { result: output };
      if (seedAudio) {
        await validateInput?.(run, input);
        output = await captureArkAudio(output, media, readOutput, signal);
      }
      if (input.protocol.startsWith('openai.images.') && Array.isArray(output['data'])) {
        output = {
          ...output,
          data: output['data'].map((item: unknown) => {
            if (
              !item ||
              typeof item !== 'object' ||
              !('b64_json' in item) ||
              typeof item.b64_json !== 'string'
            )
              return item;
            const { b64_json, ...metadata } = item;
            const format = input.parameters['output_format'];
            media.push({
              type: 'image',
              source: {
                kind: 'inline',
                data: b64_json,
                mediaType: `image/${format === 'jpeg' ? 'jpeg' : format === 'webp' ? 'webp' : 'png'}`
              }
            });
            return { ...metadata, mediaIndex: media.length - 1 };
          })
        };
      }
    } else {
      if (seedAudio) throw new Error('invalid_ark_audio_output');
      const bytes = Buffer.from(await new Response(result.body).arrayBuffer());
      if (!bytes.length) throw new Error('empty_model_media_response');
      media.push({
        type: mime.startsWith('audio/') ? 'audio' : mime.startsWith('image/') ? 'image' : 'file',
        source: { kind: 'inline', mediaType: mime, data: bytes.toString('base64') }
      });
      output = { mediaType: mime, byteSize: bytes.length };
    }
    if (!media.length) return output;
    if (seedAudio) await validateInput?.(run, input);
    const stored = await write(
      actor,
      { content: null, toolCalls: [], contentParts: media },
      signal
    );
    return { ...output, modelContentParts: stored.contentParts };
  };
}

/**
 * Validates the tool's arguments for a host speech synthesis, synthesizes, and
 * stores the audio as an attachment labelled with what the protocol produced,
 * the same way the OpenAI-compatible path does. The model sees one kind of answer.
 */
async function synthesizeSpeech(
  actor: ModelPrincipal,
  input: ModelMediaRequest,
  protocol: HostSpeechProtocol,
  speechSynthesizer: SpeechSynthesizer | undefined,
  write: ModelOutputWriter,
  validate: (() => Promise<void>) | undefined,
  signal?: AbortSignal
): Promise<Record<string, unknown>> {
  if (!speechSynthesizer) throw new Error('speech_gateway_unavailable');
  if (input.files?.length) throw new Error('model_operation_does_not_accept_multipart');
  // A host protocol speaks its own request format; the OpenAI speech parameters
  // (response_format, speed and the like) have no meaning for it.
  for (const key of Object.keys(input.parameters))
    if (!SPEECH_KEYS.has(key)) throw new Error('invalid_speech_parameters');
  const text = input.parameters['text'];
  const voice = input.parameters['voice'];
  if (typeof text !== 'string' || !text.trim()) throw new Error('invalid_speech_parameters');
  if (typeof voice !== 'string' || !SPEECH_VOICE.test(voice))
    throw new Error('invalid_speech_parameters');
  const maxChars = HOST_SPEECH_MAX_CHARS[protocol];
  if (maxChars !== undefined && [...text].length > maxChars)
    throw new Error('model_operation_text_too_long');
  await validate?.();
  let speech: { audio: Uint8Array; mediaType: string };
  try {
    speech = await speechSynthesizer(actor, {
      protocol,
      modelIdentifier: input.model,
      text,
      voice,
      ...(signal ? { signal } : {})
    });
  } catch (cause) {
    // The upstream states the text is too long in its own vocabulary, which the
    // speech port keeps on the diagnostic it attaches to the error.
    const reason = (cause as { speechDiagnostic?: { reason?: unknown } } | null)?.speechDiagnostic
      ?.reason;
    if (reason === '40402003') throw new Error('model_operation_text_too_long', { cause });
    throw cause;
  }
  await validate?.();
  const { audio: bytes, mediaType } = speech;
  if (!bytes.length) throw new Error('empty_model_media_response');
  const media: ModelContentPart[] = [
    {
      type: 'audio',
      source: {
        kind: 'inline',
        mediaType,
        data: Buffer.from(bytes).toString('base64')
      }
    }
  ];
  const stored = await write(actor, { content: null, toolCalls: [], contentParts: media }, signal);
  return {
    mediaType,
    byteSize: bytes.length,
    modelContentParts: stored.contentParts
  };
}
