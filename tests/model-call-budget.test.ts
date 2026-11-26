import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createProviderModelClient, validateModelCallBudget } from '@keeco/agent-runtime';

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        })
    )
  );
});
async function fixture() {
  const requests: { method: string; body: Record<string, unknown> }[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      requests.push({
        method: req.method ?? '',
        body: chunks.length
          ? (JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>)
          : {}
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify(
          req.method === 'GET'
            ? { max_tokens: 8192 }
            : {
                choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
                output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }],
                status: 'completed',
                content: [{ type: 'text', text: 'ok' }],
                stop_reason: 'end_turn',
                candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }]
              }
        )
      );
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { requests, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` };
}

describe('explicit host-owned model call budgets', () => {
  it.each([
    'openai.chat',
    'ark.chat',
    'openai.responses',
    'anthropic.messages',
    'gemini.generate_content'
  ])('maps the explicit output budget and the shared default for %s', async (protocol) => {
    const f = await fixture();
    const client = createProviderModelClient({
      protocol,
      baseUrl: f.baseUrl,
      model: 'fixture',
      apiKey: 'fixture-key',
      maxTokens: 3
    });
    const input = {
      transcript: [{ role: 'user' as const, content: 'test' }],
      tools: [],
      stream: false
    };
    await client.generate({ ...input, callBudget: { maxInputTokens: 100, maxOutputTokens: 50 } });
    expect(f.requests).toHaveLength(1); // bounded Anthropic does not need a capacity GET
    const bounded = f.requests[0]!.body;
    const field =
      protocol === 'openai.responses'
        ? 'max_output_tokens'
        : protocol === 'gemini.generate_content'
          ? 'generationConfig.maxOutputTokens'
          : 'max_tokens';
    expect(bounded).toHaveProperty(field, 50);
    expect(bounded).not.toHaveProperty('max_completion_tokens');
    for (let turn = 0; turn < 2; turn++) {
      await client.generate(input);
      const ordinary = f.requests.at(-1)!.body;
      expect(ordinary).toHaveProperty(field, 25_600);
    }
  });
  it.each([
    'openai.chat',
    'ark.chat',
    'openai.responses',
    'anthropic.messages',
    'gemini.generate_content'
  ])('retains the shared default for %s below a larger catalog capacity', async (protocol) => {
    const f = await fixture();
    const client = createProviderModelClient({
      protocol,
      baseUrl: f.baseUrl,
      model: 'fixture',
      apiKey: 'key',
      modelOutputCapacity: 512000
    });
    const input = { transcript: [{ role: 'user' as const, content: 'long output' }], tools: [] };
    await client.generate(input);
    await client.generate(input);
    await client.generate({
      ...input,
      callBudget: { maxInputTokens: 100, maxOutputTokens: 600000 }
    });
    const field =
      protocol === 'openai.responses'
        ? 'max_output_tokens'
        : protocol === 'gemini.generate_content'
          ? 'generationConfig.maxOutputTokens'
          : 'max_tokens';
    expect(f.requests).toHaveLength(3);
    for (const request of f.requests.slice(0, 2))
      expect(request.body).toHaveProperty(field, 25_600);
    expect(f.requests[2]!.body).toHaveProperty(field, 512000);
  });
  it.each([0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
    'rejects an invalid token bound %s',
    (value) => {
      expect(() => validateModelCallBudget({ maxInputTokens: value, maxOutputTokens: 1 })).toThrow(
        'model_call_budget_invalid'
      );
      expect(() => validateModelCallBudget({ maxInputTokens: 1, maxOutputTokens: value })).toThrow(
        'model_call_budget_invalid'
      );
    }
  );
});
