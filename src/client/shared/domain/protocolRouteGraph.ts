import { matchModelServiceRoute } from '@keeco/contracts/omniroute/model-service-setup';
import type { ProtocolRouteEdge, ProtocolRouteGraph, ProtocolRouteStrategy } from '../api/types';

export const PROTOCOL_ROUTE_PROTOCOLS = [
  'openai.chat',
  'openai.responses',
  'anthropic.messages',
  'gemini.generate_content',
  'openai.embeddings',
  'multimodal.embeddings',
  'ark.multimodal.embeddings',
  'jina.embeddings',
  'gemini.embeddings',
  'llamacpp.embeddings',
  'video.generations',
  'omniroute.video-job',
  'runway.video',
  'ark.video',

  'ark.chat',
  'cohere.rerank',
  'openai.images.generations',
  'openai.images.edits',
  'openai.images.variations',
  'openai.audio.speech',
  'ark.audio.generations',
  'volcengine.tts.http',
  'volcengine.tts-3.http',
  'dashscope.audio-tts.http',
  'dashscope.tts.http',
  'openai.audio.transcriptions',
  'dashscope.asr.realtime',
  'openai.audio.translations',
  'model.extension',
  'model.realtime'
] as const;

export type ProtocolRouteProtocol = (typeof PROTOCOL_ROUTE_PROTOCOLS)[number];

/**
 * The wire formats one catalog type can be added as. Speech synthesis is one
 * type with several formats: the OpenAI-compatible endpoint, or a vendor's own
 * HTTPS protocol (called by the trusted host, so it has no gateway ingress).
 */
export const SPEECH_SYNTHESIS_PROTOCOL = 'openai.audio.speech' as const;
export const SPEECH_SYNTHESIS_FORMATS = [
  { value: 'openai.audio.speech', label: 'OpenAI 兼容' },
  { value: 'volcengine.tts.http', label: '火山引擎 2.0' },
  { value: 'volcengine.tts-3.http', label: '火山引擎 3.0' },
  { value: 'dashscope.audio-tts.http', label: '阿里云 Qwen-Audio-TTS' },
  { value: 'dashscope.tts.http', label: '阿里云 Qwen-TTS' }
] as const satisfies readonly { value: ProtocolRouteProtocol; label: string }[];
export type SpeechSynthesisFormat = (typeof SPEECH_SYNTHESIS_FORMATS)[number]['value'];

export function isSpeechSynthesisFormat(value: unknown): value is SpeechSynthesisFormat {
  return SPEECH_SYNTHESIS_FORMATS.some((format) => format.value === value);
}

/**
 * A speech protocol the host calls directly: no model-list endpoint, so ids
 * are typed by hand.
 */
export const isHostSpeechProtocol = (value: unknown): boolean =>
  value === 'volcengine.tts.http' ||
  value === 'volcengine.tts-3.http' ||
  value === 'dashscope.audio-tts.http' ||
  value === 'dashscope.tts.http';

const PROTOCOL_ALIAS: Record<string, ProtocolRouteProtocol> = Object.fromEntries(
  PROTOCOL_ROUTE_PROTOCOLS.flatMap((protocol) => [
    [protocol, protocol],
    [protocol.replace(/\./g, '_'), protocol]
  ])
);

export function normalizeProtocolRouteProtocol(
  value?: string | null
): ProtocolRouteProtocol | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  return PROTOCOL_ALIAS[trimmed] ?? PROTOCOL_ALIAS[trimmed.replace(/\./g, '_')];
}

export function isProtocolRouteProtocol(value?: string | null): value is ProtocolRouteProtocol {
  return normalizeProtocolRouteProtocol(value) != null;
}

export function isGenerativeProtocolRouteProtocol(value?: string | null): boolean {
  const protocol = normalizeProtocolRouteProtocol(value);
  return (
    protocol != null &&
    [
      'openai.chat',
      'openai.responses',
      'anthropic.messages',
      'gemini.generate_content',
      'ark.chat'
    ].includes(protocol)
  );
}

export function defaultRejectProtocolRouteEdges(): ProtocolRouteEdge[] {
  const edges: ProtocolRouteEdge[] = [];
  for (const ingressProtocol of PROTOCOL_ROUTE_PROTOCOLS) {
    for (const upstreamProtocol of PROTOCOL_ROUTE_PROTOCOLS) {
      edges.push({
        ingressProtocol,
        upstreamProtocol,
        strategy: 'reject'
      });
    }
  }
  return edges;
}

export function defaultProtocolRouteGraph(modelId: string): ProtocolRouteGraph {
  return {
    modelId,
    protocols: [...PROTOCOL_ROUTE_PROTOCOLS],
    edges: defaultRejectProtocolRouteEdges()
  };
}

export function isValidProtocolRouteEdge(edge: ProtocolRouteEdge): boolean {
  const ingress = normalizeProtocolRouteProtocol(edge.ingressProtocol);
  const upstream = normalizeProtocolRouteProtocol(edge.upstreamProtocol);
  if (!ingress || !upstream) return false;
  switch (edge.strategy) {
    case 'reject':
      return true;
    case 'native':
      return ingress === upstream;
    case 'pass':
      if (
        ingress === 'multimodal.embeddings' &&
        [
          'jina.embeddings',
          'gemini.embeddings',
          'llamacpp.embeddings',
          'ark.multimodal.embeddings'
        ].includes(upstream)
      )
        return true;
      if (
        ingress === 'video.generations' &&
        ['omniroute.video-job', 'runway.video', 'ark.video'].includes(upstream)
      )
        return true;
      return (
        ingress !== upstream &&
        isGenerativeProtocolRouteProtocol(ingress) &&
        isGenerativeProtocolRouteProtocol(upstream)
      );
    default:
      return false;
  }
}

/** Complete only the protocol pairs the user actually selected. New pairs are closed. */
export function editedProtocolRouteGraph(
  graph: ProtocolRouteGraph,
  edits: ProtocolRouteEdge[]
): ProtocolRouteGraph {
  const protocols = [
    ...new Set([
      ...graph.protocols,
      ...edits.flatMap((edge) => [edge.ingressProtocol, edge.upstreamProtocol])
    ])
  ];
  const edges = [...edits];
  const pairs = new Set(
    edges.map((edge) => protocolRouteEdgePairKey(edge.ingressProtocol, edge.upstreamProtocol))
  );
  for (const ingressProtocol of protocols) {
    for (const upstreamProtocol of protocols) {
      if (!pairs.has(protocolRouteEdgePairKey(ingressProtocol, upstreamProtocol))) {
        edges.push({ ingressProtocol, upstreamProtocol, strategy: 'reject' });
      }
    }
  }
  return { ...graph, protocols, edges };
}

export function validateProtocolRouteGraph(
  edges: ProtocolRouteEdge[],
  protocols: readonly string[] = PROTOCOL_ROUTE_PROTOCOLS
): { valid: true } | { valid: false; reason: string } {
  if (!protocols.length) return { valid: false, reason: '请选择协议' };
  if (
    new Set(protocols).size !== protocols.length ||
    protocols.some((p) => !isProtocolRouteProtocol(p))
  ) {
    return { valid: false, reason: '协议声明无效' };
  }
  const expected = protocols.length ** 2;
  if (edges.length !== expected) {
    return { valid: false, reason: `协议路由图需包含 ${expected} 条边` };
  }
  const seen = new Set<string>();
  for (const edge of edges) {
    const ingress = normalizeProtocolRouteProtocol(edge.ingressProtocol);
    const upstream = normalizeProtocolRouteProtocol(edge.upstreamProtocol);
    if (!ingress || !upstream) {
      return { valid: false, reason: '存在未知协议' };
    }
    const key = `${ingress}\0${upstream}`;
    if (seen.has(key)) {
      return { valid: false, reason: '存在重复边' };
    }
    seen.add(key);
    if (
      !isValidProtocolRouteEdge({ ...edge, ingressProtocol: ingress, upstreamProtocol: upstream })
    ) {
      return {
        valid: false,
        reason: `${protocolRouteProtocolLabel(ingress)} → ${protocolRouteProtocolLabel(upstream)} 的策略无效`
      };
    }
  }
  for (const ingress of protocols) {
    for (const upstream of protocols) {
      if (!seen.has(`${ingress}\0${upstream}`)) {
        return { valid: false, reason: '协议路由图不完整' };
      }
    }
  }
  return { valid: true };
}

export function protocolRouteStrategyLabel(strategy: ProtocolRouteStrategy | string): string {
  if (strategy === 'native') return '原生';
  if (strategy === 'pass') return '通路';
  if (strategy === 'reject') return '拒绝';
  return strategy;
}

/** Display-only overlay for verification failure — not a editable strategy. */
export type ProtocolRouteVerifyMarker = 'deny';

export function protocolRouteVerifyMarkerLabel(marker: ProtocolRouteVerifyMarker | string): string {
  if (marker === 'deny') return 'Deny';
  return marker;
}

function protocolRouteEdgePairKey(ingress: string, upstream: string): string {
  return `${ingress}\0${upstream}`;
}

/** Open edges = native / pass (anything not reject). */
export function openProtocolRouteEdges(edges: ProtocolRouteEdge[]): ProtocolRouteEdge[] {
  return edges.filter((edge) => edge.strategy === 'native' || edge.strategy === 'pass');
}

export function hasOpenProtocolRoute(edges: ProtocolRouteEdge[]): boolean {
  return openProtocolRouteEdges(edges).length > 0;
}

/** Same-protocol native edges, in PROTOCOL_ROUTE_PROTOCOLS order. */
export function nativeProtocolRouteProtocols(edges: ProtocolRouteEdge[]): ProtocolRouteProtocol[] {
  const natives: ProtocolRouteProtocol[] = [];
  for (const protocol of PROTOCOL_ROUTE_PROTOCOLS) {
    const opened = edges.some(
      (edge) =>
        edge.strategy === 'native' &&
        (normalizeProtocolRouteProtocol(edge.ingressProtocol) ?? edge.ingressProtocol) ===
          protocol &&
        (normalizeProtocolRouteProtocol(edge.upstreamProtocol) ?? edge.upstreamProtocol) ===
          protocol
    );
    if (opened) natives.push(protocol);
  }
  return natives;
}

/** Unique upstream protocols from native/pass edges (channel advertise set). */
export function openUpstreamProtocolRouteProtocols(
  edges: ProtocolRouteEdge[]
): ProtocolRouteProtocol[] {
  const upstreams: ProtocolRouteProtocol[] = [];
  const seen = new Set<ProtocolRouteProtocol>();
  for (const protocol of PROTOCOL_ROUTE_PROTOCOLS) {
    const hit = edges.some(
      (edge) =>
        (edge.strategy === 'native' || edge.strategy === 'pass') &&
        (normalizeProtocolRouteProtocol(edge.upstreamProtocol) ?? edge.upstreamProtocol) ===
          protocol
    );
    if (!hit || seen.has(protocol)) continue;
    seen.add(protocol);
    upstreams.push(protocol);
  }
  return upstreams;
}

/**
 * Derive create-seed protocols from a draft route graph.
 * Protocol policy is owned by the graph; channels are protocol-agnostic.
 * Native edges seed the native protocol list. A graph that opens only
 * translated lanes (for example openai.chat → ark.chat pass) is also
 * accepted: such models have no native edge and are addressed through the
 * OpenAI-compatible ingress skin, which the gateway translates onto the
 * upstream lane.
 */
export function createCatalogProtocolSeedFromRouteEdges(edges: ProtocolRouteEdge[]):
  | {
      ok: true;
      /** Undefined when the graph opens translated lanes only. */
      nativeProtocol: ProtocolRouteProtocol | undefined;
      /** Native protocols when present; otherwise the open upstream protocols. */
      supportedProtocols: ProtocolRouteProtocol[];
      translatedLaneOnly: boolean;
    }
  | { ok: false; reason: string } {
  const validation = validateProtocolRouteGraph(edges);
  if (!validation.valid) {
    return { ok: false, reason: validation.reason };
  }
  const natives = nativeProtocolRouteProtocols(edges);
  if (natives.length > 0) {
    return {
      ok: true,
      nativeProtocol: natives[0],
      supportedProtocols: natives,
      translatedLaneOnly: false
    };
  }
  const upstreams = openUpstreamProtocolRouteProtocols(edges);
  if (upstreams.length === 0) {
    return { ok: false, reason: '请至少开通一条原生协议边或转换通路边' };
  }
  return {
    ok: true,
    nativeProtocol: undefined,
    supportedProtocols: upstreams,
    translatedLaneOnly: true
  };
}

/** Ingress protocols available for catalog probe (same-protocol native edges). */
export function probeProtocolsFromRouteEdges(edges: ProtocolRouteEdge[]): ProtocolRouteProtocol[] {
  return nativeProtocolRouteProtocols(edges);
}

/**
 * Auto-verify after graph edits that open or change an open edge.
 * Pure reject adjustments (native/pass → reject, or reject stays reject) skip verify.
 */
export function shouldAutoVerifyProtocolRouteChange(
  previous: ProtocolRouteEdge[],
  next: ProtocolRouteEdge[]
): boolean {
  return changedOpenProtocolRoutePairs(previous, next).length > 0;
}

/** Open edges whose strategy newly became native/pass (or changed between the two). */
export function changedOpenProtocolRoutePairs(
  previous: ProtocolRouteEdge[],
  next: ProtocolRouteEdge[]
): Array<{ ingressProtocol: string; upstreamProtocol: string }> {
  const prevByKey = new Map(
    previous.map((edge) => [
      protocolRouteEdgePairKey(
        normalizeProtocolRouteProtocol(edge.ingressProtocol) ?? edge.ingressProtocol,
        normalizeProtocolRouteProtocol(edge.upstreamProtocol) ?? edge.upstreamProtocol
      ),
      edge.strategy
    ])
  );
  const changed: Array<{ ingressProtocol: string; upstreamProtocol: string }> = [];
  for (const edge of next) {
    const ingress = normalizeProtocolRouteProtocol(edge.ingressProtocol) ?? edge.ingressProtocol;
    const upstream = normalizeProtocolRouteProtocol(edge.upstreamProtocol) ?? edge.upstreamProtocol;
    const before = prevByKey.get(protocolRouteEdgePairKey(ingress, upstream));
    if (before === edge.strategy) continue;
    if (edge.strategy === 'native' || edge.strategy === 'pass') {
      changed.push({ ingressProtocol: ingress, upstreamProtocol: upstream });
    }
  }
  return changed;
}

/** Client-facing gateway path for an ingress protocol (relative). */
export const MEDIA_INFERENCE_INTERFACES = [
  { protocol: 'model.realtime', label: '实时双向流', path: '/realtime' },
  { protocol: 'video.generations', label: '视频生成', path: '/videos' },
  { protocol: 'omniroute.video-job', label: '兼容视频任务', path: '/videos' },
  { protocol: 'runway.video', label: 'Runway 视频', path: '/videos' },
  { protocol: 'ark.video', label: '方舟 Seedance 视频', path: '/videos' },

  {
    protocol: 'dashscope.asr.realtime',
    label: '实时语音识别',
    path: '/api/self/v1/asr-stream'
  },
  {
    protocol: 'cohere.rerank',
    label: '重排',
    path: '/rerank'
  },
  {
    protocol: 'openai.images.generations',
    label: '图像生成',
    path: '/images/generations'
  },
  {
    protocol: 'openai.images.edits',
    label: '图像编辑',
    path: '/images/edits'
  },
  {
    protocol: 'openai.images.variations',
    label: '图像变体',
    path: '/images/variations'
  },
  {
    protocol: 'ark.audio.generations',
    label: '方舟 Seed-Audio 音频生成',
    path: '/contents/generations'
  },
  {
    protocol: 'openai.audio.speech',
    label: '语音合成',
    path: '/audio/speech'
  },
  {
    protocol: 'openai.audio.transcriptions',
    label: '语音转写',
    path: '/audio/transcriptions'
  },
  {
    protocol: 'openai.audio.translations',
    label: '语音翻译',
    path: '/audio/translations'
  }
] as const;

export function protocolRouteIngressPath(protocol?: string | null): string | undefined {
  const media = MEDIA_INFERENCE_INTERFACES.find(
    (item) => item.protocol === normalizeProtocolRouteProtocol(protocol)
  );
  if (media?.protocol === 'dashscope.asr.realtime') return media.path;
  if (media) return '/api/llm/v1' + media.path;
  if (normalizeProtocolRouteProtocol(protocol) === 'multimodal.embeddings')
    return '/api/llm/v1/multimodal-embeddings';
  switch (normalizeProtocolRouteProtocol(protocol)) {
    case 'model.extension':
      return '/api/llm/v1/operations';
    case 'openai.chat':
      return '/api/llm/v1/chat/completions';
    case 'openai.responses':
      return '/api/llm/v1/responses';
    case 'anthropic.messages':
      return '/api/llm/anthropic/v1/messages';
    case 'gemini.generate_content':
      return '/api/llm/v1/models/{model}:generateContent';
    case 'openai.embeddings':
      return '/api/llm/v1/embeddings';
    default:
      return undefined;
  }
}

/** Upstream provider-style path relative to a versioned BaseURL (e.g. …/v1). */
export function protocolRouteUpstreamPath(protocol?: string | null): string | undefined {
  if (protocol === 'runway.video') return '/text_to_video';
  if (protocol === 'ark.video') return '/contents/generations/tasks';
  if (protocol === 'gemini.embeddings') return '/models/{route}:embedContent';
  if (protocol === 'jina.embeddings' || protocol === 'llamacpp.embeddings') return '/embeddings';
  const media = MEDIA_INFERENCE_INTERFACES.find(
    (item) => item.protocol === normalizeProtocolRouteProtocol(protocol)
  );
  if (media) return media.path;
  switch (normalizeProtocolRouteProtocol(protocol)) {
    case 'openai.chat':
      return '/chat/completions';
    case 'openai.responses':
      return '/responses';
    case 'anthropic.messages':
      return '/messages';
    case 'gemini.generate_content':
      return '/models/{route}:generateContent';
    case 'openai.embeddings':
      return '/embeddings';
    case 'ark.multimodal.embeddings':
      return '/embeddings/multimodal';
    case 'ark.chat':
      return '/chat/completions';
    default:
      return undefined;
  }
}

export function joinProtocolRouteAbsoluteUrl(
  base: string | null | undefined,
  path: string | null | undefined
): string | undefined {
  const trimmedPath = path?.trim();
  if (!trimmedPath) return undefined;
  const trimmedBase = base?.trim().replace(/\/+$/, '');
  if (!trimmedBase) return trimmedPath;
  if (/^https?:\/\//i.test(trimmedPath)) return trimmedPath;
  return `${trimmedBase}${trimmedPath.startsWith('/') ? trimmedPath : `/${trimmedPath}`}`;
}

/** Prefer versioned provider BaseURL; legacy unversioned hosts get /v1 or /v1beta. */
export function ensureProviderBaseApiVersion(
  baseUrl: string | null | undefined,
  protocol?: string | null
): string | undefined {
  const trimmed = baseUrl?.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    let pathname = parsed.pathname.replace(/\/+$/, '') || '';
    const segments = pathname.split('/').filter(Boolean);
    const hasVersion = segments.some((segment) => /^v\d/i.test(segment));
    const normalized = normalizeProtocolRouteProtocol(protocol);
    if (normalized === 'gemini.generate_content') {
      if (pathname.toLowerCase().endsWith('/openai')) {
        pathname = pathname.slice(0, -'/openai'.length);
      }
      if (pathname.toLowerCase().endsWith('/v1')) {
        pathname = `${pathname.slice(0, -'/v1'.length)}/v1beta`;
      } else if (!hasVersion) {
        pathname = `${pathname}/v1beta`;
      }
    } else if (!hasVersion) {
      pathname = `${pathname}/${normalized === 'cohere.rerank' ? 'v2' : 'v1'}`;
    }
    parsed.pathname = pathname || '/';
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return trimmed.replace(/\/+$/, '');
  }
}

function defaultGatewayOrigin(explicit?: string | null): string | undefined {
  const trimmed = explicit?.trim();
  if (trimmed) return trimmed.replace(/\/+$/, '');
  if (
    typeof window !== 'undefined' &&
    window.location?.origin &&
    window.location.origin !== 'null'
  ) {
    return window.location.origin.replace(/\/+$/, '');
  }
  return undefined;
}

/** Full client-facing gateway URL for an ingress protocol (display / verify bubble). */
export function protocolRouteIngressEndpoint(
  protocol?: string | null,
  options?: { origin?: string | null }
): string | undefined {
  const url = joinProtocolRouteAbsoluteUrl(
    defaultGatewayOrigin(options?.origin),
    protocolRouteIngressPath(protocol)
  );
  return websocketUrl(normalizeProtocolRouteProtocol(protocol), url);
}

function websocketUrl(protocol: string | null | undefined, url: string | undefined) {
  return protocol === 'model.realtime' || protocol === 'dashscope.asr.realtime'
    ? url?.replace(/^http/, 'ws')
    : url;
}

/** Full upstream provider URL for a protocol (display / verify bubble). */
export function protocolRouteUpstreamEndpoint(
  protocol?: string | null,
  options?: { baseUrl?: string | null }
): string | undefined {
  const normalized = normalizeProtocolRouteProtocol(protocol);
  const registered =
    normalized && matchModelServiceRoute(options?.baseUrl ?? undefined, normalized);
  if (registered?.adapter)
    return websocketUrl(
      normalized,
      joinProtocolRouteAbsoluteUrl(options?.baseUrl, registered.adapter.path)
    );
  return joinProtocolRouteAbsoluteUrl(
    ensureProviderBaseApiVersion(options?.baseUrl, protocol),
    protocolRouteUpstreamPath(protocol)
  );
}

export function protocolRouteProtocolLabel(protocol: string): string {
  const media = MEDIA_INFERENCE_INTERFACES.find(
    (item) => item.protocol === normalizeProtocolRouteProtocol(protocol)
  );
  if (media) return media.label;
  switch (normalizeProtocolRouteProtocol(protocol) ?? protocol) {
    case 'model.extension':
      return '模型扩展';
    case 'openai.chat':
      return 'OpenAI Chat';
    case 'openai.responses':
      return 'OpenAI Responses';
    case 'anthropic.messages':
      return 'Anthropic Messages';
    case 'gemini.generate_content':
      return 'Gemini Generate';
    case 'openai.embeddings':
      return 'OpenAI Embeddings';
    case 'ark.multimodal.embeddings':
      return '方舟多模态向量';
    case 'multimodal.embeddings':
      return '多模态向量';
    case 'jina.embeddings':
      return 'Jina 向量';
    case 'gemini.embeddings':
      return 'Gemini 向量';
    case 'llamacpp.embeddings':
      return 'llama.cpp 向量';
    case 'volcengine.tts.http':
      return '火山引擎 2.0';
    case 'volcengine.tts-3.http':
      return '火山引擎 3.0';
    case 'dashscope.audio-tts.http':
      return '阿里云 Qwen-Audio-TTS';
    case 'dashscope.tts.http':
      return '阿里云 Qwen-TTS';
    case 'ark.chat':
      return 'Ark Chat';
    default:
      return '其他协议';
  }
}

export function protocolRouteSummary(
  ingressProtocol: string,
  upstreamProtocol: string,
  strategy: ProtocolRouteStrategy | string
): string {
  return `客户端 ${protocolRouteProtocolLabel(ingressProtocol)} → 边[${protocolRouteStrategyLabel(strategy)}] → 上游 ${protocolRouteProtocolLabel(upstreamProtocol)}`;
}

/** True when the backend marks the model ready for Coding Agent listing. */
export function isCodingAgentModelReady(model: { codingAgentReady?: boolean | null }): boolean {
  return model.codingAgentReady === true;
}

/** True when the authorized model has a native edge for the given protocol. */
export function isNativeChannelReady(
  model: { codingAgentReady?: boolean | null; nativeProtocols?: readonly string[] | null },
  protocol: string
): boolean {
  if (!isCodingAgentModelReady(model)) {
    return false;
  }
  const wanted = protocol.trim().toLowerCase();
  return (model.nativeProtocols ?? []).some((value) => value.trim().toLowerCase() === wanted);
}

/** True when any generative native protocol is ready for coding-agent use. */
export function hasCodingAgentNativeReady(model: {
  codingAgentReady?: boolean | null;
  nativeProtocols?: readonly string[] | null;
}): boolean {
  return isCodingAgentModelReady(model) && (model.nativeProtocols?.length ?? 0) > 0;
}

export function mergeProtocolRouteEdges(
  base: ProtocolRouteEdge[],
  next: ProtocolRouteEdge[]
): ProtocolRouteEdge[] {
  const lookup = new Map(
    next.map((edge) => [
      `${normalizeProtocolRouteProtocol(edge.ingressProtocol) ?? edge.ingressProtocol}\0${
        normalizeProtocolRouteProtocol(edge.upstreamProtocol) ?? edge.upstreamProtocol
      }`,
      edge
    ])
  );
  return base.map((edge) => {
    const ingress = normalizeProtocolRouteProtocol(edge.ingressProtocol) ?? edge.ingressProtocol;
    const upstream = normalizeProtocolRouteProtocol(edge.upstreamProtocol) ?? edge.upstreamProtocol;
    return lookup.get(`${ingress}\0${upstream}`) ?? edge;
  });
}

export function buildTraceHighlightGraph(
  modelId: string,
  ingressProtocol?: string | null,
  upstreamProtocol?: string | null,
  strategy?: string | null
): ProtocolRouteGraph {
  const graph = defaultProtocolRouteGraph(modelId);
  const ingress = normalizeProtocolRouteProtocol(ingressProtocol);
  const upstream = normalizeProtocolRouteProtocol(upstreamProtocol);
  if (!ingress || !upstream || !strategy) return graph;
  graph.edges = graph.edges.map((edge) =>
    edge.ingressProtocol === ingress && edge.upstreamProtocol === upstream
      ? { ...edge, strategy: strategy as ProtocolRouteStrategy }
      : edge
  );
  return graph;
}
