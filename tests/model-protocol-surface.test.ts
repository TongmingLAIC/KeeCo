import { describe, expect, it } from 'vitest';
import {
  KNOWN_PROTOCOLS,
  codingAgentNativeProtocol,
  inspectRequest,
  lookupProtocol,
  planProtocolExecution,
  prepareNativeInvocation,
  protocolIds,
  ProviderHttpError
} from '@keeco/agent-runtime';

/**
 * Production MaaS / Coding Agent wire contracts. These are not the internal
 * agent-loop transcript adapters: Codex, Claude Code and Cursor already send
 * native protocol bodies, including image parts and reasoning items.
 */

const CODEX_RESPONSES_BODY = {
  model: 'client-alias',
  stream: true,
  input: [
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'fix the test' }] },
    {
      type: 'reasoning',
      id: 'rs_1',
      summary: [{ type: 'summary_text', text: 'need the failing spec' }]
    },
    {
      type: 'function_call',
      call_id: 'call_read',
      name: 'read_file',
      arguments: '{"path":"src/app.ts"}'
    }
  ],
  tools: [{ type: 'function', name: 'read_file', parameters: { type: 'object' } }],
  vendor_extension: { store: true }
};

const CLAUDE_MESSAGES_BODY = {
  model: 'claude-alias',
  max_tokens: 4096,
  messages: [
    {
      role: 'user',
      content: [
        {
          type: 'image',
          source: { type: 'base64', media_type: 'image/png', data: 'aaa' }
        },
        { type: 'text', text: 'what is on this screenshot?' }
      ]
    },
    {
      role: 'assistant',
      content: [
        { type: 'text', text: 'I will inspect it.' },
        { type: 'tool_use', id: 'toolu_1', name: 'Read', input: { path: 'README.md' } }
      ]
    }
  ]
};

const CURSOR_CHAT_IMAGE_BODY = {
  model: 'cursor-alias',
  messages: [
    {
      role: 'user',
      content: [
        { type: 'text', text: 'explain this ui' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,aaa' } }
      ]
    }
  ],
  tools: [{ type: 'function', function: { name: 'grep' } }]
};

describe('protocol catalog', () => {
  it('keeps every known protocol as a catalog row instead of deleting media surfaces', () => {
    expect(protocolIds().sort()).toEqual([...KNOWN_PROTOCOLS].sort());
    expect(lookupProtocol('openai.embeddings')?.role).toBe('embeddings');
    expect(lookupProtocol('openai.audio.speech')?.response).toBe('binary');
    // The caption style is declared per protocol; the host never infers it.
    expect(lookupProtocol('openai.audio.speech')?.speechCues).toBe('segment-duration');
    expect(lookupProtocol('volcengine.tts.http')?.speechCues).toBe('word-timeline');
    expect(lookupProtocol('volcengine.tts-3.http')?.speechCues).toBe('word-timeline');
    expect(lookupProtocol('dashscope.audio-tts.http')?.speechCues).toBe('word-timeline');
    expect(lookupProtocol('dashscope.tts.http')?.speechCues).toBe('segment-duration');
    // Host-only: no gateway ingress, so nothing can be sent through the public gateway.
    for (const id of [
      'volcengine.tts.http',
      'volcengine.tts-3.http',
      'dashscope.audio-tts.http',
      'dashscope.tts.http'
    ]) {
      const host = lookupProtocol(id)!;
      expect(host.ingress).toEqual([]);
      expect(host.operations).toEqual([]);
      expect(host.modelClient).toBe(false);
      expect(host.role).toBe('audio');
    }
    // Qwen-Audio-TTS is read as an SSE stream; Qwen-TTS answers with one document.
    expect(lookupProtocol('dashscope.audio-tts.http')).toMatchObject({
      response: 'sse',
      streaming: true,
      nonStreaming: false
    });
    expect(lookupProtocol('dashscope.tts.http')).toMatchObject({
      response: 'json',
      streaming: false,
      nonStreaming: true
    });
    expect(lookupProtocol('openai.images.edits')?.encoding).toBe('multipart');
    expect(lookupProtocol('openai.chat')?.modelClient).toBe(true);
    expect(lookupProtocol('openai.embeddings')?.modelClient).toBe(false);
  });

  it('maps live Coding Agent clients to the ingress they already use', () => {
    expect(codingAgentNativeProtocol('codex')?.id).toBe('openai.responses');
    expect(codingAgentNativeProtocol('claude-code')?.id).toBe('anthropic.messages');
    expect(codingAgentNativeProtocol('cursor')?.id).toBe('openai.chat');
    const claude = lookupProtocol('anthropic.messages')!;
    expect(claude.ingress.some((item) => item.pathPrefix === '/api/gateway/anthropic')).toBe(true);
    expect(claude.operations).toEqual(
      expect.arrayContaining([
        { name: 'inference', path: '/v1/messages', billable: true },
        { name: 'count_tokens', path: '/v1/messages/count_tokens', billable: false }
      ])
    );
  });
});

describe('codex responses native passthrough', () => {
  it('rewrites only the platform model id and keeps reasoning, tools and extensions', () => {
    const invocation = prepareNativeInvocation({
      protocol: 'openai.responses',
      client: 'codex',
      model: 'authorized-model-id',
      body: CODEX_RESPONSES_BODY
    });
    expect(invocation.plan.mode).toBe('native');
    expect(invocation.plan.fallbackProtocols).toEqual([]);
    expect(invocation.billable).toBe(true);
    expect(invocation.path).toBe('/responses');
    expect(invocation.body['model']).toBe('authorized-model-id');
    expect(invocation.body['input']).toBe(CODEX_RESPONSES_BODY.input);
    expect(invocation.body['tools']).toBe(CODEX_RESPONSES_BODY.tools);
    expect(invocation.body['vendor_extension']).toEqual({ store: true });
    expect(inspectRequest(CODEX_RESPONSES_BODY)).toMatchObject({
      hasReasoning: true,
      hasTools: true,
      nativeRequired: true
    });
  });

  it('does not fall back to chat completions when Responses is the Codex wire', () => {
    expect(() =>
      planProtocolExecution({
        ingressProtocol: 'openai.responses',
        upstreamProtocol: 'openai.chat',
        client: 'codex',
        body: CODEX_RESPONSES_BODY
      })
    ).toThrow(ProviderHttpError);
    try {
      planProtocolExecution({
        ingressProtocol: 'openai.responses',
        upstreamProtocol: 'openai.chat',
        client: 'codex',
        body: CODEX_RESPONSES_BODY
      });
    } catch (error) {
      expect(error).toMatchObject({ code: 'provider_native_required' });
    }
  });
});

describe('claude code anthropic native passthrough', () => {
  it('keeps image blocks and tool_use history on /v1/messages', () => {
    const invocation = prepareNativeInvocation({
      protocol: 'anthropic.messages',
      client: 'claude-code',
      model: 'authorized-model-id',
      body: CLAUDE_MESSAGES_BODY
    });
    expect(invocation.path).toBe('/v1/messages');
    expect(invocation.body['messages']).toBe(CLAUDE_MESSAGES_BODY.messages);
    expect(inspectRequest(CLAUDE_MESSAGES_BODY).modalities).toEqual(
      expect.arrayContaining(['text', 'image'])
    );
  });

  it('exposes count_tokens as a non-billable estimate operation', () => {
    const invocation = prepareNativeInvocation({
      protocol: 'anthropic.messages',
      client: 'claude-code',
      operation: 'count_tokens',
      model: 'authorized-model-id',
      body: { model: 'claude-alias', messages: [{ role: 'user', content: 'hi' }] }
    });
    expect(invocation.path).toBe('/v1/messages/count_tokens');
    expect(invocation.billable).toBe(false);
  });
});

describe('cursor chat multimodal', () => {
  it('preserves image_url parts on native openai.chat', () => {
    const invocation = prepareNativeInvocation({
      protocol: 'openai.chat',
      client: 'cursor',
      model: 'authorized-model-id',
      body: CURSOR_CHAT_IMAGE_BODY
    });
    expect(invocation.path).toBe('/chat/completions');
    expect(invocation.body['messages']).toBe(CURSOR_CHAT_IMAGE_BODY.messages);
    expect(inspectRequest(CURSOR_CHAT_IMAGE_BODY).nativeRequired).toBe(true);
  });

  it('refuses to translate an image request onto another language protocol', () => {
    try {
      planProtocolExecution({
        ingressProtocol: 'openai.chat',
        upstreamProtocol: 'openai.responses',
        body: CURSOR_CHAT_IMAGE_BODY
      });
    } catch (error) {
      expect(error).toMatchObject({ code: 'provider_native_required' });
      expect((error as ProviderHttpError).message).not.toContain('data:image/png');
    }
  });
});

describe('media and embeddings stay native-only rows', () => {
  it('allows same-protocol embeddings and rejects streaming', () => {
    const plan = planProtocolExecution({
      ingressProtocol: 'openai.embeddings',
      upstreamProtocol: 'openai.embeddings',
      body: { model: 'm', input: 'hello' }
    });
    expect(plan.mode).toBe('native');
    expect(plan.fallbackProtocols).toEqual([]);
    expect(() =>
      planProtocolExecution({
        ingressProtocol: 'openai.embeddings',
        upstreamProtocol: 'openai.embeddings',
        body: { model: 'm', input: 'hello', stream: true }
      })
    ).toThrow(/does not support streaming/);
  });

  it('never translates a media protocol onto a language protocol', () => {
    try {
      planProtocolExecution({
        ingressProtocol: 'openai.images.generations',
        upstreamProtocol: 'openai.chat',
        body: { prompt: 'cat' }
      });
    } catch (error) {
      expect(error).toMatchObject({ code: 'provider_native_required' });
    }
  });
});

describe('language translation without dropping modalities', () => {
  it('allows text-only chat→responses translation and still has no fallback list', () => {
    const plan = planProtocolExecution({
      ingressProtocol: 'openai.chat',
      upstreamProtocol: 'openai.responses',
      body: { model: 'm', messages: [{ role: 'user', content: 'hello' }] }
    });
    expect(plan.mode).toBe('translated');
    expect(plan.fallbackProtocols).toEqual([]);
    expect(plan.inspection.nativeRequired).toBe(false);
  });
});
