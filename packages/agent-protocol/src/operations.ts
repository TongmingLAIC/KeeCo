/** Native protocol payloads stay outside the language transcript contract. */
export interface NativeModelRequest {
  protocol: string;
  operation?: string;
  body: Record<string, unknown> | FormData;
  signal?: AbortSignal;
  /** Trusted input ownership/version guard; never serialized to the provider. */
  validateInput?: (signal?: AbortSignal) => Promise<void>;
  /** Host-only route restriction, never serialized as provider input. */
  readonly expectedModel?: {
    readonly catalogId: string;
    readonly upstreamModelId: string;
    readonly serviceId: string;
    readonly endpoint: string;
  };
  /** Only protocol version/beta headers; credentials are supplied by the host. */
  headers?: Readonly<Record<string, string>>;
}

export interface NativeModelResult {
  /** Host attests the body carries live, unconverted provider item boundaries. */
  liveToolDeclarations?: true;
  /** Host attests that the actual Chat endpoint publishes its reasoning for display. */
  publishedChatReasoning?: true;
  status: number;
  headers: Readonly<Record<string, string>>;
  /** Consumption or cancellation settles metering and releases the upstream request. */
  body: ReadableStream<Uint8Array>;
}

export type NativeModelCall = (input: {
  serviceAccountId?: string;
  accountAuthentication?: import('./invocation.js').AccountSessionProof;
  tenantId: string;
  userId: string;
  modelIdentifier: string;
  /** Public model name to echo when translating a response for a catalog-bound request. */
  responseModelId?: string;
  request: NativeModelRequest;
}) => Promise<NativeModelResult>;

export type EmbeddingMediaSource =
  { type: 'base64'; media_type: string; data: string } | { type: 'url'; url: string };
export type EmbeddingContent =
  | { type: 'text'; text: string }
  | { type: 'image' | 'audio' | 'video' | 'document'; source: EmbeddingMediaSource };
/** Each top-level item produces one vector; a content group deliberately fuses its parts. */
export type MultimodalEmbeddingItem =
  EmbeddingContent | { type: 'multimodal'; content: EmbeddingContent[] };
export interface EmbeddingRequest {
  input: string | string[] | number[] | number[][] | MultimodalEmbeddingItem[];
  protocol?: 'openai.embeddings' | 'multimodal.embeddings';
  task?:
    | 'retrieval.query'
    | 'retrieval.passage'
    | 'classification'
    | 'clustering'
    | 'semantic_similarity';
  dimensions?: number;
  encodingFormat?: 'float' | 'base64';
  signal?: AbortSignal;
}

export interface EmbeddingResponse {
  model: string;
  data: Array<{ index: number; embedding: number[] | string }>;
  usage?: { inputTokens: number; totalTokens: number };
}

export interface EmbeddingClient {
  embed(request: EmbeddingRequest): Promise<EmbeddingResponse>;
}
