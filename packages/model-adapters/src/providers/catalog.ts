import type { ModelProtocol, ModelProtocolRole } from '@keeco/contracts/model-protocol';

/**
 * Single registry for wire protocols, content modalities, and the clients
 * already calling production MaaS (Codex, Claude Code, Cursor, …).
 *
 * Role is not the same as modality: openai.chat is a language protocol that
 * can still carry image parts. Media protocols (images/audio/rerank) are
 * first-class catalog rows, not deleted surfaces; they just cannot back the
 * agent-runtime ModelClient loop.
 */

export type ProtocolRole = ModelProtocolRole;
export type ContentModality = 'text' | 'image' | 'audio' | 'video' | 'document';
export type RequestEncoding = 'json' | 'multipart';
export type ResponseEncoding = 'json' | 'sse' | 'binary';
export const MULTIMODAL_EMBEDDING_PROVIDERS = [
  'jina.embeddings',
  'gemini.embeddings',
  'ark.multimodal.embeddings',
  'llamacpp.embeddings'
] as const;
export function supportsEmbeddingTranslation(ingress: string, upstream: string): boolean {
  return (
    ingress === 'multimodal.embeddings' &&
    MULTIMODAL_EMBEDDING_PROVIDERS.some((id) => id === upstream)
  );
}

export function supportsVideoTranslation(ingress: string, upstream: string): boolean {
  return ingress === 'video.generations' && Object.hasOwn(videoTaskProtocols, upstream);
}

/** Durable video task protocols: wire paths and where each reports its task facts. */
export const videoTaskProtocols = {
  'omniroute.video-job': {
    create: '/videos',
    status: '/videos',
    content: true,
    resultUrl: 'url'
  },
  'runway.video': {
    create: '/text_to_video',
    image: '/image_to_video',
    status: '/tasks',
    cancel: true,
    headers: { 'X-Runway-Version': '2024-11-06' },
    deferredStatus: true,
    resultUrl: 'output.0'
  },
  'ark.video': {
    create: '/contents/generations/tasks',
    status: '/contents/generations/tasks',
    deferredStatus: true,
    resultUrl: 'content.video_url',
    lastFrameUrl: 'content.last_frame_url',
    resultTtlMs: 24 * 60 * 60 * 1000,
    completionTokens: 'usage.completion_tokens'
  }
} as const;

export type VideoTaskProtocol = keyof typeof videoTaskProtocols;

export function videoTaskProtocol(protocol: string) {
  return Object.hasOwn(videoTaskProtocols, protocol)
    ? videoTaskProtocols[protocol as VideoTaskProtocol]
    : undefined;
}

export interface ProtocolOperation {
  readonly name: string;
  readonly path: string;
  /** false = token estimate / probe; must not be billed as a completion. */
  readonly billable: boolean;
}

export interface ProtocolIngress {
  readonly name: string;
  readonly pathPrefix: string;
  readonly path: string;
}

/**
 * How narration captions are timed for a speech-synthesis protocol. Declared
 * once here; the host speech port reads the declaration and never infers a
 * caption style from what a particular response happened to contain.
 */
export type SpeechCueStyle = 'segment-duration' | 'word-timeline';

export interface ProtocolDescriptor {
  readonly id: ModelProtocol;
  readonly registeredEndpoint?: true;
  /** The Model service operation contract a native media route implements. */
  readonly contract?: string;
  readonly transport?: 'websocket';
  readonly role: ProtocolRole;
  /** Required for `role: 'audio'` synthesis protocols; absent elsewhere. */
  readonly speechCues?: SpeechCueStyle;
  /** Path relative to the versioned provider base. Gemini uses a model verb. */
  readonly path: string;
  readonly encoding: RequestEncoding;
  readonly response: ResponseEncoding;
  readonly streaming: boolean;
  readonly nonStreaming: boolean;
  readonly tools: boolean;
  readonly modalities: readonly ContentModality[];
  readonly modelClient: boolean;
  readonly ingress: readonly ProtocolIngress[];
  readonly operations: readonly ProtocolOperation[];
  /** Production clients that must stay on native passthrough for this id. */
  readonly nativeClients: readonly string[];
}

/** Host-implemented operation contracts; every contract is at version 1.0.0. */
export function protocolContracts(descriptor: ProtocolDescriptor): readonly string[] {
  if (descriptor.modelClient) return ['model.language.generate'];
  if (descriptor.role === 'embeddings') return ['model.embed'];
  if (descriptor.role === 'rerank') return ['model.rerank'];
  return descriptor.contract ? [descriptor.contract] : [];
}

export function nativeProviderWireOperation(
  descriptor: ProtocolDescriptor,
  operation: ProtocolOperation
) {
  const geminiStream = descriptor.id === 'gemini.generate_content' && operation.name === 'stream';
  const stream =
    operation.name === 'inference' &&
    descriptor.streaming &&
    descriptor.id !== 'gemini.generate_content';
  const responseEncodings: ResponseEncoding[] = [];
  if (!geminiStream && (!stream || descriptor.nonStreaming))
    responseEncodings.push(descriptor.response === 'sse' ? 'json' : descriptor.response);
  if (geminiStream || stream) responseEncodings.push('sse');
  return {
    operation: operation.name,
    method: 'POST' as const,
    path: operation.path.replace(/^\/v1\//, '/'),
    ...(geminiStream ? { query: { alt: 'sse' } } : {}),
    requestEncoding: descriptor.encoding,
    responseEncodings,
    billable: operation.billable
  };
}

const GATEWAY_V1 = '/api/gateway/v1';
const GATEWAY_ANTHROPIC = '/api/gateway/anthropic';
const SELF_GATEWAY = '/api/self/v1/gateway';

function languageIngress(path: string): ProtocolIngress[] {
  return [
    { name: 'gateway', pathPrefix: GATEWAY_V1, path },
    { name: 'self', pathPrefix: SELF_GATEWAY, path }
  ];
}

export const PROTOCOL_CATALOG: readonly ProtocolDescriptor[] = [
  {
    id: 'model.realtime',
    contract: 'model.realtime.stream',
    registeredEndpoint: true,
    role: 'realtime',
    transport: 'websocket',
    path: '/realtime',
    encoding: 'json',
    response: 'json',
    streaming: true,
    nonStreaming: false,
    tools: false,
    modalities: [],
    modelClient: false,
    ingress: languageIngress('/realtime'),
    operations: [],
    nativeClients: []
  },
  {
    id: 'dashscope.asr.realtime',
    contract: 'model.audio.transcribe.realtime',
    role: 'audio',
    transport: 'websocket',
    path: '/api-ws/v1/inference',
    encoding: 'json',
    response: 'json',
    streaming: true,
    nonStreaming: false,
    tools: false,
    modalities: ['audio', 'text'],
    modelClient: false,
    ingress: [],
    operations: [],
    nativeClients: []
  },
  {
    id: 'openai.chat',
    role: 'language',
    path: '/chat/completions',
    encoding: 'json',
    response: 'sse',
    streaming: true,
    nonStreaming: true,
    tools: true,
    modalities: ['text', 'image', 'audio', 'video', 'document'],
    modelClient: true,
    ingress: languageIngress('/chat/completions'),
    operations: [{ name: 'inference', path: '/chat/completions', billable: true }],
    nativeClients: ['cursor', 'cline', 'opencode', 'qoder', 'trae', 'codebuddy', 'other']
  },
  {
    id: 'ark.chat',
    role: 'language',
    path: '/chat/completions',
    encoding: 'json',
    response: 'sse',
    streaming: true,
    nonStreaming: true,
    tools: true,
    modalities: ['text', 'image'],
    modelClient: true,
    ingress: languageIngress('/chat/completions'),
    operations: [{ name: 'inference', path: '/chat/completions', billable: true }],
    nativeClients: []
  },
  {
    id: 'openai.responses',
    role: 'language',
    path: '/responses',
    encoding: 'json',
    response: 'sse',
    streaming: true,
    nonStreaming: true,
    tools: true,
    modalities: ['text', 'image', 'audio', 'document'],
    modelClient: true,
    ingress: languageIngress('/responses'),
    operations: [
      { name: 'inference', path: '/responses', billable: true },
      { name: 'count_tokens', path: '/responses/input_tokens', billable: false }
    ],
    nativeClients: ['codex']
  },
  {
    id: 'anthropic.messages',
    role: 'language',
    path: '/messages',
    encoding: 'json',
    response: 'sse',
    streaming: true,
    nonStreaming: true,
    tools: true,
    modalities: ['text', 'image', 'document'],
    modelClient: true,
    ingress: [
      { name: 'gateway', pathPrefix: GATEWAY_ANTHROPIC, path: '/v1/messages' },
      { name: 'self', pathPrefix: `${SELF_GATEWAY}/anthropic`, path: '/messages' }
    ],
    operations: [
      { name: 'inference', path: '/v1/messages', billable: true },
      { name: 'count_tokens', path: '/v1/messages/count_tokens', billable: false }
    ],
    nativeClients: ['claude-code']
  },
  {
    id: 'gemini.generate_content',
    role: 'language',
    path: '/models/{model}:generateContent',
    encoding: 'json',
    response: 'sse',
    streaming: true,
    nonStreaming: true,
    tools: true,
    modalities: ['text', 'image', 'audio', 'video', 'document'],
    modelClient: true,
    ingress: [
      { name: 'gateway', pathPrefix: GATEWAY_V1, path: '/models/{model}:generateContent' },
      { name: 'self', pathPrefix: SELF_GATEWAY, path: '/models/{model}:generateContent' }
    ],
    operations: [
      { name: 'inference', path: '/models/{model}:generateContent', billable: true },
      {
        name: 'stream',
        path: '/models/{model}:streamGenerateContent',
        billable: true
      }
    ],
    nativeClients: []
  },
  {
    id: 'model.extension',
    registeredEndpoint: true,
    role: 'extension',
    path: '/operations',
    encoding: 'json',
    response: 'json',
    streaming: false,
    nonStreaming: true,
    tools: false,
    modalities: [],
    modelClient: false,
    ingress: languageIngress('/operations'),
    operations: [{ name: 'inference', path: '/operations', billable: true }],
    nativeClients: []
  },
  {
    id: 'openai.embeddings',
    role: 'embeddings',
    path: '/embeddings',
    encoding: 'json',
    response: 'json',
    streaming: false,
    nonStreaming: true,
    tools: false,
    modalities: ['text'],
    modelClient: false,
    ingress: languageIngress('/embeddings'),
    operations: [{ name: 'inference', path: '/embeddings', billable: true }],
    nativeClients: []
  },
  {
    id: 'cohere.rerank',
    role: 'rerank',
    path: '/rerank',
    encoding: 'json',
    response: 'json',
    streaming: false,
    nonStreaming: true,
    tools: false,
    modalities: ['text'],
    modelClient: false,
    ingress: languageIngress('/rerank'),
    operations: [{ name: 'inference', path: '/rerank', billable: true }],
    nativeClients: []
  },
  ...(
    [
      'multimodal.embeddings',
      'jina.embeddings',
      'gemini.embeddings',
      'llamacpp.embeddings'
    ] as const
  ).map((id): ProtocolDescriptor => ({
    id,
    role: 'embeddings',
    path:
      id === 'gemini.embeddings'
        ? '/models/{model}:embedContent'
        : id === 'multimodal.embeddings'
          ? '/multimodal-embeddings'
          : '/embeddings',
    encoding: 'json',
    response: 'json',
    streaming: false,
    nonStreaming: true,
    tools: false,
    modalities: ['text', 'image', 'audio', 'video', 'document'],
    modelClient: false,
    ingress: id === 'multimodal.embeddings' ? languageIngress('/multimodal-embeddings') : [],
    operations:
      id === 'gemini.embeddings'
        ? [
            { name: 'inference', path: '/models/{model}:embedContent', billable: true },
            { name: 'batch', path: '/models/{model}:batchEmbedContents', billable: true }
          ]
        : [
            {
              name: 'inference',
              path: id === 'multimodal.embeddings' ? '/multimodal-embeddings' : '/embeddings',
              billable: true
            }
          ],
    nativeClients: []
  })),
  {
    id: 'ark.multimodal.embeddings',
    registeredEndpoint: true,
    role: 'embeddings',
    path: '/embeddings/multimodal',
    encoding: 'json',
    response: 'json',
    streaming: false,
    nonStreaming: true,
    tools: false,
    modalities: ['text', 'image', 'video'],
    modelClient: false,
    ingress: [],
    operations: [{ name: 'inference', path: '/embeddings/multimodal', billable: true }],
    nativeClients: []
  },
  ...(['video.generations', 'omniroute.video-job', 'runway.video', 'ark.video'] as const).map(
    (id): ProtocolDescriptor => ({
      id,
      ...(id === 'ark.video' || id === 'video.generations'
        ? { registeredEndpoint: true as const }
        : {}),
      contract: 'model.video.generate',
      role: 'video',
      path: id === 'ark.video' ? '/contents/generations/tasks' : '/videos',
      encoding: 'json',
      response: 'json',
      streaming: false,
      nonStreaming: true,
      tools: false,
      modalities: ['text', 'image', 'video'],
      modelClient: false,
      ingress: id === 'video.generations' ? languageIngress('/videos') : [],
      // Asynchronous operations must use the durable gateway, never synchronous inference.
      operations: [],
      nativeClients: []
    })
  ),
  {
    id: 'openai.images.generations',
    contract: 'model.image.generate',
    role: 'image',
    path: '/images/generations',
    encoding: 'json',
    response: 'json',
    streaming: false,
    nonStreaming: true,
    tools: false,
    modalities: ['image'],
    modelClient: false,
    ingress: languageIngress('/images/generations'),
    operations: [{ name: 'inference', path: '/images/generations', billable: true }],
    nativeClients: []
  },
  {
    id: 'openai.images.edits',
    contract: 'model.image.edit',
    role: 'image',
    path: '/images/edits',
    encoding: 'multipart',
    response: 'json',
    streaming: false,
    nonStreaming: true,
    tools: false,
    modalities: ['image'],
    modelClient: false,
    ingress: languageIngress('/images/edits'),
    operations: [{ name: 'inference', path: '/images/edits', billable: true }],
    nativeClients: []
  },
  {
    id: 'openai.images.variations',
    contract: 'model.image.variation',
    role: 'image',
    path: '/images/variations',
    encoding: 'multipart',
    response: 'json',
    streaming: false,
    nonStreaming: true,
    tools: false,
    modalities: ['image'],
    modelClient: false,
    ingress: languageIngress('/images/variations'),
    operations: [{ name: 'inference', path: '/images/variations', billable: true }],
    nativeClients: []
  },
  {
    id: 'ark.audio.generations',
    contract: 'model.audio.generate',
    registeredEndpoint: true,
    role: 'audio',
    path: '/contents/generations',
    encoding: 'json',
    response: 'json',
    streaming: false,
    nonStreaming: true,
    tools: false,
    modalities: ['text', 'audio', 'image', 'video'],
    modelClient: false,
    ingress: languageIngress('/contents/generations'),
    operations: [{ name: 'inference', path: '/contents/generations', billable: true }],
    nativeClients: []
  },
  {
    id: 'openai.audio.speech',
    contract: 'model.audio.synthesize',
    role: 'audio',
    speechCues: 'segment-duration',
    path: '/audio/speech',
    encoding: 'json',
    response: 'binary',
    streaming: false,
    nonStreaming: true,
    tools: false,
    modalities: ['audio', 'text'],
    modelClient: false,
    ingress: languageIngress('/audio/speech'),
    operations: [{ name: 'inference', path: '/audio/speech', billable: true }],
    nativeClients: []
  },
  {
    id: 'volcengine.tts.http',
    role: 'audio',
    speechCues: 'word-timeline',
    // Host-only: the trusted desktop boundary calls this directly and assembles
    // the streamed JSON into one MP3, so there is no gateway ingress to expose.
    path: '/api/v3/tts/unidirectional',
    encoding: 'json',
    response: 'json',
    streaming: true,
    nonStreaming: false,
    tools: false,
    modalities: ['audio', 'text'],
    modelClient: false,
    ingress: [],
    operations: [],
    nativeClients: []
  },
  {
    id: 'volcengine.tts-3.http',
    role: 'audio',
    speechCues: 'word-timeline',
    // Host-only like the 2.0 protocol above; the voice is a path segment that
    // the trusted host fills in per request.
    path: '/api/v3/text-to-speech/{voice}/streaming',
    encoding: 'json',
    response: 'json',
    streaming: true,
    nonStreaming: false,
    tools: false,
    modalities: ['audio', 'text'],
    modelClient: false,
    ingress: [],
    operations: [],
    nativeClients: []
  },
  {
    id: 'dashscope.audio-tts.http',
    role: 'audio',
    speechCues: 'word-timeline',
    // Host-only like the Volcengine protocols above: the trusted host reads the
    // SSE events and assembles them into one MP3.
    path: '/api/v1/services/audio/tts/SpeechSynthesizer',
    encoding: 'json',
    response: 'sse',
    streaming: true,
    nonStreaming: false,
    tools: false,
    modalities: ['audio', 'text'],
    modelClient: false,
    ingress: [],
    operations: [],
    nativeClients: []
  },
  {
    id: 'dashscope.tts.http',
    role: 'audio',
    speechCues: 'segment-duration',
    // Host-only as well: the answer is one JSON document naming an audio URL
    // that the trusted host downloads.
    path: '/api/v1/services/aigc/multimodal-generation/generation',
    encoding: 'json',
    response: 'json',
    streaming: false,
    nonStreaming: true,
    tools: false,
    modalities: ['audio', 'text'],
    modelClient: false,
    ingress: [],
    operations: [],
    nativeClients: []
  },
  {
    id: 'openai.audio.transcriptions',
    contract: 'model.audio.transcribe',
    role: 'audio',
    path: '/audio/transcriptions',
    encoding: 'multipart',
    response: 'json',
    streaming: false,
    nonStreaming: true,
    tools: false,
    modalities: ['audio'],
    modelClient: false,
    ingress: languageIngress('/audio/transcriptions'),
    operations: [{ name: 'inference', path: '/audio/transcriptions', billable: true }],
    nativeClients: []
  },
  {
    id: 'openai.audio.translations',
    contract: 'model.audio.translate',
    role: 'audio',
    path: '/audio/translations',
    encoding: 'multipart',
    response: 'json',
    streaming: false,
    nonStreaming: true,
    tools: false,
    modalities: ['audio'],
    modelClient: false,
    ingress: languageIngress('/audio/translations'),
    operations: [{ name: 'inference', path: '/audio/translations', billable: true }],
    nativeClients: []
  }
];

const BY_ID = new Map<string, ProtocolDescriptor>(PROTOCOL_CATALOG.map((item) => [item.id, item]));

export function lookupProtocol(protocol: string): ProtocolDescriptor | undefined {
  return BY_ID.get(protocol.trim().toLowerCase());
}

/**
 * Whether a protocol can back the agent-runtime ModelClient loop. Lives here,
 * in the pure registry (not the provider factory), so Node-free closures
 * (the mobile trusted bundle's model catalog service) get the SAME answer
 * without pulling the provider adapter factories; the factory re-exports it
 * unchanged for existing barrel consumers.
 */
export function isLanguageProtocol(protocol: string): boolean {
  return lookupProtocol(protocol)?.modelClient === true;
}

export function protocolIds(): string[] {
  return PROTOCOL_CATALOG.map((item) => item.id);
}

export function codingAgentNativeProtocol(client: string): ProtocolDescriptor | undefined {
  const wanted = client.trim().toLowerCase();
  return PROTOCOL_CATALOG.find((item) => item.nativeClients.includes(wanted));
}
