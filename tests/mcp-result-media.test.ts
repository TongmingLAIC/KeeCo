import { expect, it } from 'vitest';
import type { RunRecord } from '@keeco/agent-runtime';
import type { DocumentAttachments } from '@keeco/document';
import {
  boundedMcpModelText,
  mcpModelText,
  modelMcpResult
} from '../packages/execution-plane/src/harness/mcp-result.js';
import { ownedToolMediaBlocks } from '../packages/execution-plane/src/harness/tool-media.js';
import { documentModelOutputWriter } from '../packages/execution-plane/src/model-media.js';
import { utf8ByteLength } from '@keeco/contracts/utf8';

it('renders MCP image bytes as an owned image, never base64 text', async () => {
  const bytes = Buffer.from('fixture-image').toString('base64');
  const published: unknown[] = [];
  const value = {
    state: 'succeeded',
    result: {
      content: [
        { type: 'image', mimeType: 'image/png', data: bytes },
        {
          type: 'text',
          text: `page\n--- JSON ---\n${JSON.stringify({ screenshotDataUrl: `data:image/png;base64,${bytes}` })}`
        }
      ],
      structuredContent: { screenshotDataUrl: `data:image/png;base64,${bytes}` }
    }
  };
  const run = {
    input: { principal: { tenantId: 'tenant', subject: { kind: 'user', id: 'owner' } } }
  } as RunRecord;
  const attachments: DocumentAttachments = {
    publish: async (principal, attachment) => {
      published.push({ principal, attachment });
      return attachment;
    },
    read: async () => {
      throw new Error('unused');
    }
  };
  const output = await modelMcpResult(value, run, documentModelOutputWriter(attachments));
  expect(published).toHaveLength(1);
  expect(JSON.stringify(output)).not.toContain(bytes);
  expect(ownedToolMediaBlocks(output)).toEqual([
    expect.objectContaining({
      type: 'image',
      attachment: expect.objectContaining({ mimeType: 'image/png', byteSize: 13 })
    })
  ]);
  expect(JSON.stringify(await modelMcpResult(value, run))).not.toContain(bytes);
});

it('passes a small structured payload through verbatim without any truncation', () => {
  const value = {
    state: 'succeeded',
    intentId: 'intent',
    result: { content: [{ type: 'text', text: 'ok' }], structuredContent: { key: '语义键' } }
  };
  expect(boundedMcpModelText(value, 'tool:1')).toBeNull();
  expect(mcpModelText(value)).toBe(JSON.stringify(value));
});

it('bounds oversized MCP text honestly with a read-back locator', () => {
  const value = {
    state: 'succeeded',
    result: { content: [{ type: 'text', text: 'x'.repeat(20_000) }] }
  };
  const full = JSON.stringify(value);
  const total = utf8ByteLength(full);
  const bounded = boundedMcpModelText(value, 'tool:42');
  expect(bounded).not.toBeNull();
  // Honest head+tail: both edges survive, the omitted middle is stated in bytes.
  expect(bounded!.startsWith('{"state":"succeeded","result":')).toBe(true);
  expect(bounded!.endsWith('"}]}}')).toBe(true);
  const marker = /已截断中间 (\d+) 字节/.exec(bounded!)![1]!;
  const head = bounded!.slice(0, bounded!.indexOf('…[MCP 结果超出上限'));
  const tail = bounded!.slice(bounded!.lastIndexOf(']…') + 2);
  expect(Number(marker)).toBe(total - utf8ByteLength(head) - utf8ByteLength(tail));
  expect(utf8ByteLength(head)).toBeLessThanOrEqual(4096);
  expect(utf8ByteLength(tail)).toBeLessThanOrEqual(2048);
  // The read-back locator names the exact receipt.
  expect(bounded).toContain('agent.result');
  expect(bounded).toContain('callId=tool:42');
  expect(bounded).toContain('part="result"');
  // The bounded bytes are valid UTF-8 (no split code point).
  expect(Buffer.from(bounded!, 'utf8').toString('utf8')).toBe(bounded);
});

it('cuts CJK text on code point boundaries without inventing bytes', () => {
  const value = {
    state: 'succeeded',
    result: { content: [{ type: 'text', text: '汉'.repeat(6000) }] }
  };
  const bounded = boundedMcpModelText(value, 'c')!;
  expect(bounded).toContain('汉');
  expect(bounded).toContain('已截断中间');
  // Every kept character is intact: no U+FFFD replacement anywhere.
  expect(bounded).not.toContain('�');
});

it('renders the bounded projection for the model while the receipt keeps the envelope', () => {
  const value = {
    state: 'succeeded',
    result: { content: [{ type: 'text', text: 'x'.repeat(20_000) }] }
  };
  const bounded = boundedMcpModelText(value, 'tool:7')!;
  // Model view: the projection (never the unbounded envelope).
  expect(mcpModelText({ ...value, modelMcpText: bounded })).toBe(bounded);
  // Ledger view: the full envelope is untouched by the projection.
  expect(mcpModelText(value)).toBe(JSON.stringify(value));
  // Media rendering still sees the owned blocks beside the bounded text.
  const media = ownedToolMediaBlocks({ ...value, modelMcpText: bounded, modelContentParts: [] });
  expect(media).toEqual([]);
});
