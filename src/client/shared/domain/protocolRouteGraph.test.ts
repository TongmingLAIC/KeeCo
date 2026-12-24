import { describe, expect, it } from 'vitest';
import {
  PROTOCOL_ROUTE_PROTOCOLS,
  ensureProviderBaseApiVersion,
  editedProtocolRouteGraph,
  defaultRejectProtocolRouteEdges,
  changedOpenProtocolRoutePairs,
  createCatalogProtocolSeedFromRouteEdges,
  hasCodingAgentNativeReady,
  hasOpenProtocolRoute,
  isGenerativeProtocolRouteProtocol,
  isHostSpeechProtocol,
  isNativeChannelReady,
  isValidProtocolRouteEdge,
  nativeProtocolRouteProtocols,
  normalizeProtocolRouteProtocol,
  openProtocolRouteEdges,
  openUpstreamProtocolRouteProtocols,
  protocolRouteIngressEndpoint,
  protocolRouteProtocolLabel,
  protocolRouteStrategyLabel,
  protocolRouteSummary,
  protocolRouteUpstreamEndpoint,
  protocolRouteVerifyMarkerLabel,
  shouldAutoVerifyProtocolRouteChange,
  SPEECH_SYNTHESIS_FORMATS,
  validateProtocolRouteGraph
} from './protocolRouteGraph';

describe('protocolRouteGraph helpers', () => {
  it('creates only declared protocol pairs when editing an unconfigured graph', () => {
    const chat = 'openai.chat';
    const messages = 'anthropic.messages';
    const first = editedProtocolRouteGraph({ modelId: 'm', protocols: [], edges: [] }, [
      { ingressProtocol: chat, upstreamProtocol: chat, strategy: 'reject' }
    ]);
    expect(first.protocols).toEqual([chat]);
    expect(first.edges).toHaveLength(1);
    expect(validateProtocolRouteGraph(first.edges, first.protocols)).toEqual({ valid: true });
    expect(validateProtocolRouteGraph(first.edges, []).valid).toBe(false);
    const next = editedProtocolRouteGraph(first, [
      ...first.edges,
      { ingressProtocol: chat, upstreamProtocol: messages, strategy: 'pass' }
    ]);
    expect(next.protocols).toEqual([chat, messages]);
    expect(next.edges).toHaveLength(4);
    expect(next.edges.filter((edge) => edge.strategy !== 'reject')).toEqual([
      { ingressProtocol: chat, upstreamProtocol: messages, strategy: 'pass' }
    ]);
    expect(validateProtocolRouteGraph(next.edges, next.protocols)).toEqual({ valid: true });
  });

  it('labels verification deny marker without treating it as a strategy', () => {
    expect(protocolRouteVerifyMarkerLabel('deny')).toBe('Deny');
    expect(protocolRouteStrategyLabel('reject')).toBe('拒绝');
    expect(protocolRouteStrategyLabel('deny')).toBe('deny');
  });

  it('names every declared protocol and an unknown protocol in Chinese', () => {
    for (const protocol of PROTOCOL_ROUTE_PROTOCOLS)
      expect(protocolRouteProtocolLabel(protocol), protocol).not.toBe(protocol);
    expect(protocolRouteProtocolLabel('jina.embeddings')).toBe('Jina 向量');
    expect(protocolRouteProtocolLabel('volcengine.tts.http')).toBe('火山引擎 2.0');
    expect(protocolRouteProtocolLabel('future_protocol')).toBe('其他协议');
  });

  it('normalizes underscore protocol aliases', () => {
    expect(normalizeProtocolRouteProtocol('openai_chat')).toBe('openai.chat');
    expect(normalizeProtocolRouteProtocol('openai.chat')).toBe('openai.chat');
    expect(normalizeProtocolRouteProtocol('ark_chat')).toBe('ark.chat');
    expect(normalizeProtocolRouteProtocol('ark.chat')).toBe('ark.chat');
  });

  it('matches public Gemini routing and Cohere version defaults', () => {
    expect(protocolRouteIngressEndpoint('gemini.generate_content')).toBe(
      `${window.location.origin}/api/llm/v1/models/{model}:generateContent`
    );
    expect(ensureProviderBaseApiVersion('https://provider.example', 'cohere.rerank')).toBe(
      'https://provider.example/v2'
    );
    expect(ensureProviderBaseApiVersion('https://provider.example/v1', 'cohere.rerank')).toBe(
      'https://provider.example/v1'
    );
  });

  it('builds a full reject matrix', () => {
    expect(defaultRejectProtocolRouteEdges()).toHaveLength(PROTOCOL_ROUTE_PROTOCOLS.length ** 2);
  });

  it('validates native, pass, and reject edges', () => {
    expect(
      isValidProtocolRouteEdge({
        ingressProtocol: 'openai.chat',
        upstreamProtocol: 'openai.chat',
        strategy: 'native'
      })
    ).toBe(true);
    expect(
      isValidProtocolRouteEdge({
        ingressProtocol: 'openai.chat',
        upstreamProtocol: 'anthropic.messages',
        strategy: 'pass'
      })
    ).toBe(true);
    expect(
      isValidProtocolRouteEdge({
        ingressProtocol: 'openai.chat',
        upstreamProtocol: 'openai.embeddings',
        strategy: 'pass'
      })
    ).toBe(false);
    expect(
      isValidProtocolRouteEdge({
        ingressProtocol: 'openai.chat',
        upstreamProtocol: 'ark.chat',
        strategy: 'pass'
      })
    ).toBe(true);
    expect(
      isValidProtocolRouteEdge({
        ingressProtocol: 'openai.embeddings',
        upstreamProtocol: 'ark.chat',
        strategy: 'pass'
      })
    ).toBe(false);
  });

  it('detects coding-agent readiness from backend flag', () => {
    expect(
      isNativeChannelReady(
        { codingAgentReady: true, nativeProtocols: ['openai.responses'] },
        'openai.responses'
      )
    ).toBe(true);
    expect(
      isNativeChannelReady(
        { codingAgentReady: true, nativeProtocols: ['openai.chat'] },
        'openai.responses'
      )
    ).toBe(false);
    expect(isNativeChannelReady({ codingAgentReady: false }, 'openai.responses')).toBe(false);
    expect(
      hasCodingAgentNativeReady({
        codingAgentReady: true,
        nativeProtocols: ['openai.responses']
      })
    ).toBe(true);
    expect(hasCodingAgentNativeReady({ codingAgentReady: false })).toBe(false);
  });

  it('validates a complete graph', () => {
    const edges = defaultRejectProtocolRouteEdges();
    edges[0] = {
      ingressProtocol: 'openai.chat',
      upstreamProtocol: 'openai.chat',
      strategy: 'native'
    };
    expect(validateProtocolRouteGraph(edges)).toEqual({ valid: true });
  });

  it('summarizes a route edge in Chinese', () => {
    expect(protocolRouteSummary('openai_chat', 'anthropic.messages', 'pass')).toBe(
      '客户端 OpenAI Chat → 边[通路] → 上游 Anthropic Messages'
    );
  });

  it('treats embeddings as non-generative', () => {
    expect(isGenerativeProtocolRouteProtocol('openai.embeddings')).toBe(false);
    expect(isGenerativeProtocolRouteProtocol('openai.chat')).toBe(true);
    expect(isGenerativeProtocolRouteProtocol('ark.chat')).toBe(true);
  });

  it('detects open routes and when auto-verify should run', () => {
    const closed = defaultRejectProtocolRouteEdges();
    expect(hasOpenProtocolRoute(closed)).toBe(false);
    expect(openProtocolRouteEdges(closed)).toEqual([]);

    const opened = closed.map((edge) =>
      edge.ingressProtocol === 'openai.chat' && edge.upstreamProtocol === 'openai.chat'
        ? { ...edge, strategy: 'native' as const }
        : edge
    );
    expect(hasOpenProtocolRoute(opened)).toBe(true);
    expect(changedOpenProtocolRoutePairs(closed, opened)).toEqual([
      { ingressProtocol: 'openai.chat', upstreamProtocol: 'openai.chat' }
    ]);
    expect(shouldAutoVerifyProtocolRouteChange(closed, opened)).toBe(true);
    expect(shouldAutoVerifyProtocolRouteChange(opened, closed)).toBe(false);

    const pass = opened.map((edge) =>
      edge.ingressProtocol === 'openai.chat' && edge.upstreamProtocol === 'anthropic.messages'
        ? { ...edge, strategy: 'pass' as const }
        : edge
    );
    expect(changedOpenProtocolRoutePairs(opened, pass)).toEqual([
      { ingressProtocol: 'openai.chat', upstreamProtocol: 'anthropic.messages' }
    ]);
    expect(shouldAutoVerifyProtocolRouteChange(opened, pass)).toBe(true);
  });

  it('maps protocol ids to full gateway and upstream endpoint URLs', () => {
    expect(
      protocolRouteIngressEndpoint('openai.chat', { origin: 'https://platform.example.com' })
    ).toBe('https://platform.example.com/api/llm/v1/chat/completions');
    expect(
      protocolRouteIngressEndpoint('anthropic.messages', {
        origin: 'https://platform.example.com/'
      })
    ).toBe('https://platform.example.com/api/llm/anthropic/v1/messages');
    expect(
      protocolRouteUpstreamEndpoint('openai.responses', {
        baseUrl: 'https://api.provider.example/v1'
      })
    ).toBe('https://api.provider.example/v1/responses');
    expect(
      protocolRouteUpstreamEndpoint('openai.chat', {
        baseUrl: 'https://api.provider.example'
      })
    ).toBe('https://api.provider.example/v1/chat/completions');
    expect(protocolRouteUpstreamEndpoint('unknown')).toBeUndefined();
    expect(
      protocolRouteUpstreamEndpoint('ark.chat', {
        baseUrl: 'https://ark.cn-beijing.volces.com/api/v3'
      })
    ).toBe('https://ark.cn-beijing.volces.com/api/v3/chat/completions');
    expect(
      protocolRouteIngressEndpoint('ark.chat', { origin: 'https://platform.example.com' })
    ).toBeUndefined();
    expect(protocolRouteProtocolLabel('ark_chat')).toBe('Ark Chat');
  });

  it('derives create seed from native edges within provider scope', () => {
    const edges = defaultRejectProtocolRouteEdges().map((edge) =>
      edge.ingressProtocol === 'openai.chat' && edge.upstreamProtocol === 'openai.chat'
        ? { ...edge, strategy: 'native' as const }
        : edge.ingressProtocol === 'anthropic.messages' && edge.upstreamProtocol === 'openai.chat'
          ? { ...edge, strategy: 'pass' as const }
          : edge
    );
    expect(nativeProtocolRouteProtocols(edges)).toEqual(['openai.chat']);
    expect(openUpstreamProtocolRouteProtocols(edges)).toEqual(['openai.chat']);
    expect(createCatalogProtocolSeedFromRouteEdges(edges)).toEqual({
      ok: true,
      nativeProtocol: 'openai.chat',
      supportedProtocols: ['openai.chat'],
      translatedLaneOnly: false
    });
  });

  it('derives create seed from translated-lane-only graphs', () => {
    const edges = defaultRejectProtocolRouteEdges().map((edge) =>
      edge.ingressProtocol === 'openai.chat' && edge.upstreamProtocol === 'ark.chat'
        ? { ...edge, strategy: 'pass' as const }
        : edge
    );
    expect(nativeProtocolRouteProtocols(edges)).toEqual([]);
    expect(openUpstreamProtocolRouteProtocols(edges)).toEqual(['ark.chat']);
    expect(createCatalogProtocolSeedFromRouteEdges(edges)).toEqual({
      ok: true,
      nativeProtocol: undefined,
      supportedProtocols: ['ark.chat'],
      translatedLaneOnly: true
    });
  });

  it('rejects create seed when no edge is open', () => {
    expect(createCatalogProtocolSeedFromRouteEdges(defaultRejectProtocolRouteEdges())).toEqual({
      ok: false,
      reason: '请至少开通一条原生协议边或转换通路边'
    });
  });
});

// Speech synthesis is one catalog type offered in several wire formats. The
// vendor-native ones are called by the trusted host, which has no model-list
// endpoint to discover from, so their ids are always typed by hand.
describe('speech synthesis formats', () => {
  it('offers the OpenAI-compatible endpoint and each host-called vendor protocol', () => {
    expect(SPEECH_SYNTHESIS_FORMATS.map(({ value }) => value)).toEqual([
      'openai.audio.speech',
      'volcengine.tts.http',
      'volcengine.tts-3.http',
      'dashscope.audio-tts.http',
      'dashscope.tts.http'
    ]);
    for (const { value } of SPEECH_SYNTHESIS_FORMATS)
      expect(PROTOCOL_ROUTE_PROTOCOLS).toContain(value);
  });

  it('treats every vendor-native speech protocol as typed by hand, and no other', () => {
    for (const value of [
      'volcengine.tts.http',
      'volcengine.tts-3.http',
      'dashscope.audio-tts.http',
      'dashscope.tts.http'
    ])
      expect(isHostSpeechProtocol(value)).toBe(true);
    expect(isHostSpeechProtocol('openai.audio.speech')).toBe(false);
    expect(isHostSpeechProtocol('openai.chat')).toBe(false);
    expect(isHostSpeechProtocol(undefined)).toBe(false);
  });
});
