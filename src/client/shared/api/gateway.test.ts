import { afterEach, describe, expect, it, vi } from 'vitest';
import { maasGatewayApi } from './gateway';
import type { ChatCompletionRequest } from './types';

const request: ChatCompletionRequest = {
  model: 'model-1',
  messages: [{ role: 'user', content: 'hello' }],
  stream: true
};

function streamResponse(events: string[]): Response {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream({
      start(controller) {
        events.forEach((event) => controller.enqueue(encoder.encode(event)));
        controller.close();
      }
    }),
    {
      headers: {
        'content-type': 'text/event-stream',
        'x-request-id': 'chat-request-1'
      }
    }
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('maasGatewayApi.selfChatCompletionsStream', () => {
  it('preserves an upstream error body and adds the gateway classification separately', async () => {
    const upstream = {
      error: {
        message: 'private upstream failure',
        code: 'upstream_busy'
      }
    };
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify(upstream), {
          status: 503,
          statusText: 'Service Unavailable',
          headers: {
            'content-type': 'application/json',
            'x-request-id': 'upstream-request-1',
            'x-tl-error-code': 'E200006'
          }
        })
      )
    );

    await expect(maasGatewayApi.selfChatCompletions(request)).rejects.toMatchObject({
      status: 503,
      originalMessage: 'private upstream failure',
      body: upstream,
      requestId: 'upstream-request-1',
      gatewayCode: 'E200006'
    });
  });

  it('localizes an unstructured gateway failure instead of exposing the HTTP status text', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response('', { status: 404, statusText: 'Not Found' }))
    );

    let error: unknown;
    try {
      await maasGatewayApi.selfChatCompletions(request);
    } catch (cause) {
      error = cause;
    }
    expect(error).toMatchObject({ status: 404, originalMessage: '网关请求失败 (404)' });
    expect((error as Error).message).not.toContain('Not Found');
  });

  it('keeps an in-band upstream stream error separate from its gateway classification', async () => {
    const upstream = {
      error: {
        message: 'stream capacity unavailable',
        code: 'upstream_overloaded'
      }
    };
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(streamResponse([`event: error\ndata: ${JSON.stringify(upstream)}\n\n`]))
    );

    await expect(maasGatewayApi.selfChatCompletionsStream(request)).rejects.toMatchObject({
      status: 502,
      originalMessage: 'stream capacity unavailable',
      body: upstream,
      requestId: 'chat-request-1',
      gatewayCode: 'E200006'
    });
  });

  it('rejects clean EOF before the OpenAI Chat terminal marker', async () => {
    const onContent = vi.fn();
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          streamResponse([
            'data: {"id":"chat-1","choices":[{"delta":{"content":"partial"},"finish_reason":null}]}\n\n'
          ])
        )
    );

    await expect(
      maasGatewayApi.selfChatCompletionsStream(request, { onContent })
    ).rejects.toMatchObject({
      status: 502,
      body: {
        code: 'incomplete_gateway_stream',
        protocol: 'openai.chat',
        request_id: 'chat-request-1'
      }
    });
    expect(onContent).toHaveBeenCalledWith('partial');
  });

  it('accepts an OpenAI Chat stream with a DONE marker', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          streamResponse([
            'data: {"id":"chat-1","choices":[{"delta":{"content":"complete"},"finish_reason":null}]}\n\n',
            'data: [DONE]\n\n'
          ])
        )
    );

    await expect(maasGatewayApi.selfChatCompletionsStream(request)).resolves.toMatchObject({
      id: 'chat-1',
      choices: [{ message: { content: 'complete' } }]
    });
  });

  it('rejects a malformed chunk even when a later DONE marker arrives', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(streamResponse(['data: {not-json}\n\n', 'data: [DONE]\n\n']))
    );

    await expect(maasGatewayApi.selfChatCompletionsStream(request)).rejects.toMatchObject({
      status: 502,
      body: {
        code: 'incomplete_gateway_stream',
        protocol: 'openai.chat',
        request_id: 'chat-request-1'
      }
    });
  });

  it('consumes CRLF-delimited chunks before the stream closes', async () => {
    const encoder = new TextEncoder();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const response = new Response(
      new ReadableStream<Uint8Array>({
        start(value) {
          controller = value;
        }
      }),
      {
        headers: {
          'content-type': 'text/event-stream',
          'x-request-id': 'chat-request-1'
        }
      }
    );
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));
    const onContent = vi.fn();
    const pending = maasGatewayApi.selfChatCompletionsStream(request, { onContent });

    controller.enqueue(
      encoder.encode(
        'data: {"id":"chat-1","choices":[{"delta":{"content":"early"},"finish_reason":null}]}\r\n\r\n'
      )
    );
    await vi.waitFor(() => expect(onContent).toHaveBeenCalledWith('early'));

    controller.enqueue(encoder.encode('data: [DONE]\r\n\r\n'));
    controller.close();
    await expect(pending).resolves.toMatchObject({
      choices: [{ message: { content: 'early' } }]
    });
  });
});
