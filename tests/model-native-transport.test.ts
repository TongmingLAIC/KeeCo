import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { executeNativeModel, inspectRequest, type NativeReceipt } from '@keeco/model-adapters';
import { modelRouteCreateSchema } from '@keeco/model-gateway';
import { MonthlyBudgetError } from '@keeco/usage';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});
async function serve(handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(
    () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      })
  );
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe('native operation transport', () => {
  it('routes Seed-Audio and meters its billable duration from the provider receipt', async () => {
    const url = 'https://ark.cn-beijing.volces.com/api/v3';
    const settled: NativeReceipt[] = [];
    const request = { content: [{ type: 'text', text: 'fixture' }] };
    const output = await executeNativeModel({
      binding: {
        protocol: 'ark.audio.generations',
        baseUrl: url,
        model: 'doubao-seed-audio-fixture',
        apiKey: 'fixture'
      },
      request: { protocol: 'ark.audio.generations', body: request },
      beforeDispatch: async () => {},
      fetchImpl: async (target, init) => {
        expect(String(target)).toBe(`${url}/contents/generations`);
        expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer fixture');
        expect(JSON.parse(String(init?.body))).toEqual({
          ...request,
          model: 'doubao-seed-audio-fixture'
        });
        return Response.json({ usage: { duration_ms: 1660, final_duration_ms: 1000 } });
      },
      onSettled: async (receipt) => {
        settled.push(receipt);
      }
    });
    expect(await new Response(output.body).json()).toHaveProperty('usage.duration_ms', 1660);
    expect(settled).toEqual([
      expect.objectContaining({
        status: 'succeeded',
        measurements: expect.arrayContaining([{ unit: 'audio-second', quantity: '1.66' }])
      })
    ]);
  });

  it('preserves quota rejection code/status without sending or reporting provider failure', async () => {
    let calls = 0;
    const baseUrl = await serve((_request, response) => {
      calls++;
      response.end('{}');
    });
    const receipts: NativeReceipt[] = [];
    await expect(
      executeNativeModel({
        binding: { protocol: 'openai.chat', model: 'synthetic', baseUrl, apiKey: 'synthetic' },
        request: { protocol: 'openai.chat', body: {} },
        beforeDispatch: async () => {
          throw new MonthlyBudgetError('monthly_quota_exceeded');
        },
        onSettled: async (receipt) => {
          receipts.push(receipt);
        }
      })
    ).rejects.toMatchObject({ code: 'monthly_quota_exceeded', httpStatus: 402 });
    expect(calls).toBe(0);
    expect(receipts).toEqual([
      expect.objectContaining({
        dispatched: false,
        statusCode: 402,
        errorCode: 'monthly_quota_exceeded'
      })
    ]);
  });

  it('captures the provider request ID on HTTP failures before settlement', async () => {
    const baseUrl = await serve((_request, response) => {
      response.writeHead(400, { 'x-request-id': 'supplier-request' });
      response.end('{}');
    });
    const observations: string[] = [];
    await expect(
      executeNativeModel({
        binding: { protocol: 'openai.chat', model: 'synthetic', baseUrl, apiKey: 'synthetic' },
        request: { protocol: 'openai.chat', body: {} },
        beforeDispatch: async () => {},
        onResponse: async (requestId) => {
          observations.push(requestId);
        },
        onSettled: async (receipt) => {
          expect(observations).toEqual(['supplier-request']);
          expect(receipt).toMatchObject({
            dispatched: true,
            upstreamRequestId: 'supplier-request',
            statusCode: 400
          });
          expect(receipt.usage).toBeUndefined();
        }
      })
    ).rejects.toMatchObject({ code: 'provider_http_error' });
  });

  it('does not settle provisional Anthropic input usage as a final receipt on cancellation', async () => {
    const baseUrl = await serve((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(
        'data: {"type":"message_start","message":{"usage":{"input_tokens":100,"output_tokens":0}}}\n\n'
      );
    });
    const receipts: NativeReceipt[] = [];
    const result = await executeNativeModel({
      binding: { protocol: 'anthropic.messages', model: 'synthetic', baseUrl, apiKey: 'synthetic' },
      request: { protocol: 'anthropic.messages', body: { stream: true } },
      beforeDispatch: async () => {},
      onSettled: async (receipt) => {
        receipts.push(receipt);
      }
    });
    const reader = result.body.getReader();
    await reader.read();
    await reader.cancel();
    expect(receipts).toHaveLength(1);
    expect(receipts[0]!.usage).toBeUndefined();
  });
  it('preserves mixed content, tools and unknown fields, streams bytes before completion, meters once', async () => {
    let captured: unknown;
    let first!: () => void;
    const firstRead = new Promise<void>((resolve) => {
      first = resolve;
    });
    const baseUrl = await serve((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        captured = JSON.parse(Buffer.concat(chunks).toString());
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'set-cookie': 'secret=never-forward'
        });
        res.write('event: response.output_text.delta\ndata: {"delta":"hi"}\n\n');
        void firstRead.then(() =>
          res.end(
            'data: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":4,"output_tokens":2,"total_tokens":6}}}\n\ndata: [DONE]\n\n'
          )
        );
      });
    });
    const body = {
      model: 'alias',
      input: [
        {
          role: 'user',
          content: [{ type: 'input_image', image_url: 'data:image/png;base64,YQ==' }]
        }
      ],
      tools: [{ type: 'function', name: 'read' }],
      stream: true,
      vendor: { feature: 1 }
    };
    const receipts: NativeReceipt[] = [];
    let checked = 0;
    const result = await executeNativeModel({
      binding: { protocol: 'openai.responses', model: 'upstream', baseUrl, apiKey: 'test-secret' },
      request: { protocol: 'openai.responses', body },
      beforeDispatch: async () => {
        checked++;
      },
      onSettled: async (r) => {
        receipts.push(r);
      }
    });
    const reader = result.body.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain('"hi"');
    expect(receipts).toHaveLength(0);
    first();
    while (!(await reader.read()).done) {
      /* consume */
    }
    expect(captured).toEqual({ ...body, model: 'upstream' });
    expect(body.model).toBe('alias');
    expect(checked).toBe(1);
    expect(result.headers['set-cookie']).toBeUndefined();
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({
      status: 'succeeded',
      usage: { promptTokens: 4, completionTokens: 2, totalTokens: 6 }
    });
  });

  it('keeps multipart file bytes and binary output, replacing only the model', async () => {
    let received: FormData | undefined;
    const bytes = new Uint8Array([0, 255, 123, 13]);
    const baseUrl = await serve((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', async () => {
        received = await new Response(new Uint8Array(Buffer.concat(chunks)), {
          headers: { 'content-type': String(req.headers['content-type']) }
        }).formData();
        res.writeHead(200, { 'content-type': 'audio/wav' });
        res.end(bytes);
      });
    });
    const form = new FormData();
    form.set('model', 'alias');
    form.append('file', new Blob([bytes], { type: 'audio/wav' }), 'sample.wav');
    form.set('language', 'zh');
    const result = await executeNativeModel({
      binding: {
        protocol: 'openai.audio.transcriptions',
        model: 'speech-model',
        baseUrl,
        apiKey: 'test'
      },
      request: { protocol: 'openai.audio.transcriptions', body: form },
      beforeDispatch: async () => {},
      onSettled: async () => {}
    });
    expect(new Uint8Array(await new Response(result.body).arrayBuffer())).toEqual(bytes);
    expect(received?.get('model')).toBe('speech-model');
    expect(received?.get('language')).toBe('zh');
    expect(new Uint8Array(await (received!.get('file') as File).arrayBuffer())).toEqual(bytes);
    expect(form.get('model')).toBe('alias');
  });

  it('refuses revoked dispatch with zero upstream requests and settles failure', async () => {
    let calls = 0;
    const baseUrl = await serve((_req, res) => {
      calls++;
      res.end('{}');
    });
    const receipts: NativeReceipt[] = [];
    await expect(
      executeNativeModel({
        binding: { protocol: 'openai.chat', model: 'm', baseUrl, apiKey: 'test' },
        request: { protocol: 'openai.chat', body: {} },
        beforeDispatch: async () => {
          throw new Error('revoked');
        },
        onSettled: async (r) => {
          receipts.push(r);
        }
      })
    ).rejects.toThrow();
    expect(calls).toBe(0);
    expect(receipts).toHaveLength(1);
  });

  it('cancels an unfinished stream and settles exactly once', async () => {
    const baseUrl = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"delta":"a"}\n\n');
    });
    const receipts: NativeReceipt[] = [];
    const result = await executeNativeModel({
      binding: { protocol: 'openai.chat', model: 'm', baseUrl, apiKey: 'test' },
      request: { protocol: 'openai.chat', body: { stream: true } },
      beforeDispatch: async () => {},
      onSettled: async (r) => {
        receipts.push(r);
      }
    });
    const reader = result.body.getReader();
    await reader.read();
    await reader.cancel();
    expect(receipts).toHaveLength(1);
    expect(receipts[0]?.status).toBe('cancelled');
  });

  it.each(['cancel', 'abort'] as const)(
    'keeps a confirmed completed response successful after client %s',
    async (close) => {
      const baseUrl = await serve((_req, res) => {
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'x-request-id': 'supplier-final-1'
        });
        res.write(
          'data: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":7,"output_tokens":3,"total_tokens":10}}}\n\n'
        );
      });
      const receipts: NativeReceipt[] = [];
      const controller = new AbortController();
      const result = await executeNativeModel({
        binding: { protocol: 'openai.responses', model: 'm', baseUrl, apiKey: 'test' },
        request: {
          protocol: 'openai.responses',
          body: { stream: true },
          signal: controller.signal
        },
        beforeDispatch: async () => {},
        onSettled: async (r) => {
          await new Promise((r) => setTimeout(r, 10));
          receipts.push(r);
        }
      });
      const reader = result.body.getReader();
      await reader.read();
      if (close === 'abort') controller.abort();
      await reader.cancel();
      expect(receipts).toHaveLength(1);
      expect(receipts[0]).toMatchObject({
        status: 'succeeded',
        upstreamRequestId: 'supplier-final-1',
        usage: { totalTokens: 10 }
      });
      expect(receipts[0]?.errorCode).toBeUndefined();
    }
  );
  it.each(['response.in_progress', 'response.incomplete', 'response.failed'])(
    'does not mistake %s usage for successful completion',
    async (type) => {
      const baseUrl = await serve((_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          `data: ${JSON.stringify({ type, response: { status: type.slice(9), usage: { input_tokens: 7, output_tokens: 3, total_tokens: 10 } } })}\n\n`
        );
      });
      const receipts: NativeReceipt[] = [];
      const result = await executeNativeModel({
        binding: { protocol: 'openai.responses', model: 'm', baseUrl, apiKey: 'test' },
        request: { protocol: 'openai.responses', body: { stream: true } },
        beforeDispatch: async () => {},
        onSettled: async (r) => {
          receipts.push(r);
        }
      });
      const reader = result.body.getReader();
      await reader.read();
      await reader.cancel();
      expect(receipts).toHaveLength(1);
      expect(receipts[0]).toMatchObject({
        status:
          type === 'response.in_progress'
            ? 'cancelled'
            : type === 'response.incomplete'
              ? 'truncated'
              : 'failed'
      });
      if (type === 'response.incomplete')
        expect(receipts[0]?.usage).toMatchObject({
          promptTokens: 7,
          completionTokens: 3,
          totalTokens: 10
        });
      else expect(receipts[0]?.usage).toBeUndefined();
    }
  );

  it('classifies documents and Gemini MIME types without inspecting tool arguments', () => {
    expect(
      inspectRequest({ input: [{ type: 'input_file', file_id: 'file-1' }] }).modalities
    ).toEqual(['text', 'document']);
    expect(
      inspectRequest({
        contents: [
          {
            parts: [
              { inlineData: { mimeType: 'video/mp4', data: 'x' } },
              { fileData: { mimeType: 'audio/wav', fileUri: 'file:1' } }
            ]
          }
        ]
      }).modalities
    ).toEqual(['text', 'video', 'audio']);
    expect(
      inspectRequest({
        messages: [
          { content: [{ type: 'tool_use', input: { type: 'image', image_url: 'business-value' } }] }
        ]
      }).modalities
    ).toEqual(['text']);
    expect(
      modelRouteCreateSchema.parse({
        modelCatalogId: 'm',
        providerId: 'p',
        upstreamModelId: 'e',
        protocol: 'openai.embeddings'
      }).protocol
    ).toBe('openai.embeddings');
  });

  it('observes JSON usage and SSE terminal failures case-insensitively on Content-Type', async () => {
    const jsonBaseUrl = await serve((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'Application/JSON; charset=utf-8' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-mixed',
          choices: [{ message: { role: 'assistant', content: 'ok' } }],
          usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 }
        })
      );
    });
    const jsonReceipts: NativeReceipt[] = [];
    const jsonResult = await executeNativeModel({
      binding: { protocol: 'openai.chat', model: 'm', baseUrl: jsonBaseUrl, apiKey: 'test' },
      request: { protocol: 'openai.chat', body: { messages: [{ role: 'user', content: 'hi' }] } },
      beforeDispatch: async () => {},
      onSettled: async (r) => {
        jsonReceipts.push(r);
      }
    });
    await new Response(jsonResult.body).text();
    expect(jsonResult.headers['content-type']).toBe('Application/JSON; charset=utf-8');
    expect(jsonReceipts).toHaveLength(1);
    expect(jsonReceipts[0]).toMatchObject({
      status: 'succeeded',
      usage: { promptTokens: 12, completionTokens: 8, totalTokens: 20 }
    });

    const sseBaseUrl = await serve((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'Text/Event-Stream; charset=utf-8' });
      res.end(
        'data: {"type":"response.failed","response":{"status":"failed","usage":{"input_tokens":7,"output_tokens":3,"total_tokens":10}}}\n\n'
      );
    });
    const sseReceipts: NativeReceipt[] = [];
    const sseResult = await executeNativeModel({
      binding: { protocol: 'openai.responses', model: 'm', baseUrl: sseBaseUrl, apiKey: 'test' },
      request: { protocol: 'openai.responses', body: { stream: true } },
      beforeDispatch: async () => {},
      onSettled: async (r) => {
        sseReceipts.push(r);
      }
    });
    await new Response(sseResult.body).text();
    expect(sseReceipts).toHaveLength(1);
    expect(sseReceipts[0]).toMatchObject({
      status: 'failed',
      errorCode: 'provider_response_failed'
    });
    expect(sseReceipts[0]?.usage).toBeUndefined();
  });

  it('settles Anthropic SSE mid-stream error frames as failed rather than succeeded', async () => {
    const baseUrl = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      res.write(
        'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":15,"output_tokens":1}}}\n\n'
      );
      res.write(
        'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n'
      );
      res.end();
    });
    const receipts: NativeReceipt[] = [];
    const result = await executeNativeModel({
      binding: { protocol: 'anthropic.messages', model: 'm', baseUrl, apiKey: 'test' },
      request: { protocol: 'anthropic.messages', body: { stream: true } },
      beforeDispatch: async () => {},
      onSettled: async (r) => {
        receipts.push(r);
      }
    });
    await new Response(result.body).text();
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({
      status: 'failed',
      errorCode: 'provider_response_failed'
    });
    expect(receipts[0]?.usage).toBeUndefined();
  });

  it('settles OpenAI Responses SSE error events and JSON failed/incomplete envelopes accurately', async () => {
    const sseErrUrl = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      res.write(
        'event: response.created\ndata: {"type":"response.created","response":{"status":"in_progress"}}\n\n'
      );
      res.write(
        'event: error\ndata: {"type":"error","code":"server_error","message":"upstream failed"}\n\n'
      );
      res.end();
    });
    const sseReceipts: NativeReceipt[] = [];
    const sseRes = await executeNativeModel({
      binding: { protocol: 'openai.responses', model: 'm', baseUrl: sseErrUrl, apiKey: 'test' },
      request: { protocol: 'openai.responses', body: { stream: true } },
      beforeDispatch: async () => {},
      onSettled: async (r) => {
        sseReceipts.push(r);
      }
    });
    await new Response(sseRes.body).text();
    expect(sseReceipts).toHaveLength(1);
    expect(sseReceipts[0]).toMatchObject({
      status: 'failed',
      errorCode: 'provider_response_failed'
    });

    const jsonFailedUrl = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'resp_fail',
          object: 'response',
          status: 'failed',
          error: { code: 'server_error', message: 'boom' }
        })
      );
    });
    const failedReceipts: NativeReceipt[] = [];
    const failedRes = await executeNativeModel({
      binding: { protocol: 'openai.responses', model: 'm', baseUrl: jsonFailedUrl, apiKey: 'test' },
      request: { protocol: 'openai.responses', body: { input: 'hi' } },
      beforeDispatch: async () => {},
      onSettled: async (r) => {
        failedReceipts.push(r);
      }
    });
    await new Response(failedRes.body).text();
    expect(failedReceipts[0]).toMatchObject({
      status: 'failed',
      errorCode: 'provider_response_failed'
    });

    const jsonIncUrl = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'resp_inc',
          object: 'response',
          status: 'incomplete',
          error: null,
          usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 }
        })
      );
    });
    const incReceipts: NativeReceipt[] = [];
    const incRes = await executeNativeModel({
      binding: { protocol: 'openai.responses', model: 'm', baseUrl: jsonIncUrl, apiKey: 'test' },
      request: { protocol: 'openai.responses', body: { input: 'hi' } },
      beforeDispatch: async () => {},
      onSettled: async (r) => {
        incReceipts.push(r);
      }
    });
    await new Response(incRes.body).text();
    expect(incReceipts[0]).toMatchObject({
      status: 'truncated',
      errorCode: 'provider_truncated',
      usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 }
    });
  });

  it('settles mid-stream error envelopes as failed even when followed by [DONE] or message_stop', async () => {
    const chatUrl = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n');
      res.write('data: {"error":{"message":"rate limit","type":"server_error"}}\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
    });
    const chatReceipts: NativeReceipt[] = [];
    const chatRes = await executeNativeModel({
      binding: { protocol: 'openai.chat', model: 'm', baseUrl: chatUrl, apiKey: 'test' },
      request: { protocol: 'openai.chat', body: { stream: true, messages: [] } },
      beforeDispatch: async () => {},
      onSettled: async (r) => {
        chatReceipts.push(r);
      }
    });
    await new Response(chatRes.body).text();
    expect(chatReceipts[0]).toMatchObject({
      status: 'failed',
      errorCode: 'provider_response_failed'
    });

    const geminiUrl = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: {"error":{"code":500,"message":"Internal error","status":"INTERNAL"}}\n\n');
    });
    const geminiReceipts: NativeReceipt[] = [];
    const geminiRes = await executeNativeModel({
      binding: {
        protocol: 'gemini.generate_content',
        model: 'm',
        baseUrl: geminiUrl,
        apiKey: 'test'
      },
      request: { protocol: 'gemini.generate_content', body: { contents: [] } },
      beforeDispatch: async () => {},
      onSettled: async (r) => {
        geminiReceipts.push(r);
      }
    });
    await new Response(geminiRes.body).text();
    expect(geminiReceipts[0]).toMatchObject({
      status: 'failed',
      errorCode: 'provider_response_failed'
    });

    const anthropicUrl = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(
        'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":15,"output_tokens":1}}}\n\n'
      );
      res.write(
        'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n'
      );
      res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
      res.end();
    });
    const anthropicReceipts: NativeReceipt[] = [];
    const anthropicRes = await executeNativeModel({
      binding: {
        protocol: 'anthropic.messages',
        model: 'm',
        baseUrl: anthropicUrl,
        apiKey: 'test'
      },
      request: { protocol: 'anthropic.messages', body: { stream: true } },
      beforeDispatch: async () => {},
      onSettled: async (r) => {
        anthropicReceipts.push(r);
      }
    });
    await new Response(anthropicRes.body).text();
    expect(anthropicReceipts[0]).toMatchObject({
      status: 'failed',
      errorCode: 'provider_response_failed'
    });
  });
});
