import { historyContentDigest, type RunRecord } from '@keeco/agent-runtime';
import { SESSION_TOOL_RESULT_BYTES } from '@keeco/agent-protocol';
import {
  agentRuntimeTools,
  evidenceInputSchema,
  evidencePage,
  extendEvidencePageSchema,
  recordedEvidenceParameters,
  sessionRuntimeTools,
  validateAgentResultIndex
} from '@keeco/plugins/sessions';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';

const run = {
  id: 'run',
  input: {
    principal: { subject: { kind: 'user', id: 'member' }, tenantId: 'tenant' },
    sessionContext: { sessionId: 'session' }
  },
  binding: { sessionContinuityVersion: 1 }
} as unknown as RunRecord;
const line = '汉🙂"\\\t\u0000'.repeat(5000) + '\r\n';
const value = { 'a/b': [{ '~': 'first\r\n' + line + 'last' }] };
const selection = { fieldPath: '/a~1b/0/~0', startLine: 2, endLine: 2 };
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

function resultTool() {
  const authorize = vi.fn(async () => {});
  const result = { encoding: 'stored-json' as const, content: JSON.stringify(value) };
  const tool = agentRuntimeTools({
    store: {
      listCalls: async () => [],
      readToolEvidence: async (_, callId) => ({
        callId,
        tool: 'memory.read',
        arguments: null,
        result
      }),
      readNativeToolFailure: async (_, callId) => ({
        callId,
        tool: 'project.process.run',
        arguments: null,
        result: { encoding: 'text', content: line }
      })
    },
    catalog: { describeCapability: () => null },
    resourceRunEvidence: authorize
  }).find((entry) => entry.id === 'agent.result')!;
  const schema = evidenceInputSchema(tool.id, tool.schema);
  const read = (range: Record<string, unknown>) =>
    tool.run(schema.parse({ callId: 'source', ...range }), run);
  return { authorize, read, result, schema, tool };
}

it('extends only the versioned readback contract and keeps index and pointer inputs strict', async () => {
  const { schema, tool, read } = resultTool();
  const input = { callId: 'source', ...selection, maxBytes: 1024 };
  const original = z.toJSONSchema(tool.schema, { io: 'input' });
  expect(extendEvidencePageSchema(tool.id, original)).toMatchObject({
    properties: {
      fieldPath: {},
      startLine: {},
      endLine: {},
      maxBytes: { maximum: SESSION_TOOL_RESULT_BYTES }
    }
  });
  expect(tool.schema.safeParse(input).success).toBe(false);
  expect(schema.safeParse(input).success).toBe(true);
  expect(
    evidencePage(JSON.stringify('first\r\nlast'), { fieldPath: '', startLine: 2 })
  ).toMatchObject({
    content: 'last',
    nextOffset: null,
    maxBytes: SESSION_TOOL_RESULT_BYTES
  });
  for (const invalid of [
    { ...input, fieldPath: '/bad~' },
    { ...input, maxBytes: SESSION_TOOL_RESULT_BYTES + 1 },
    { ...input, unknown: true },
    { part: 'index', startLine: 2 },
    { part: 'index', callId: 'source' },
    {}
  ])
    expect(schema.safeParse(invalid).success).toBe(false);
  for (const invalid of [
    { fieldPath: '/constructor' },
    { fieldPath: '/a~1b/length' },
    { ...selection, endLine: 1 },
    { ...selection, offset: 2 },
    { maxBytes: 1 }
  ])
    await expect(read(invalid)).rejects.toThrow('tool_result_range_invalid');
});

it('reassembles selected lines without splitting UTF-16 pairs and binds authorization to the whole source on every page', async () => {
  const { authorize, read, result } = resultTool();
  const expectedDigest = historyContentDigest(result.content);
  let text = '';
  let pages = 0;
  do {
    const input = { ...selection, maxBytes: 1024, offset: text.length, expectedDigest };
    const page = await read(input);
    expect(page).toMatchObject({
      ...selection,
      pageVersion: 1,
      totalCharacters: line.length,
      contentDigest: expectedDigest
    });
    expect(bytes(page)).toBeLessThanOrEqual(input.maxBytes);
    expect(String(page.content)).not.toMatch(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/);
    text += String(page.content);
    pages++;
    if (page.nextOffset === null) break;
    expect(page.nextOffset).toBe(text.length);
    expect(String(page.content).length).toBeGreaterThan(0);
  } while (text.length < line.length);
  expect(text).toBe(line);
  expect(pages).toBeGreaterThan(1);
  expect(authorize).toHaveBeenCalledTimes(pages);
  result.content = JSON.stringify({ ...value, other: true });
  await expect(read({ ...selection, expectedDigest })).rejects.toThrow(
    'tool_evidence_digest_mismatch'
  );
  authorize.mockRejectedValueOnce(new Error('revoked'));
  await expect(read({ ...selection, offset: 1, expectedDigest })).rejects.toThrow('revoked');
});

it('caps both original and failure pages by default and replays the exact recorded selection', async () => {
  const { read, result } = resultTool();
  for (const part of ['result', 'failure']) {
    const source = part === 'failure' ? line : result.content;
    const input = { part, maxCharacters: 100000 };
    const first = await read(input);
    expect(first.maxBytes).toBe(SESSION_TOOL_RESULT_BYTES);
    expect(bytes(first)).toBeLessThanOrEqual(SESSION_TOOL_RESULT_BYTES);
    expect(first.nextOffset).toBe(String(first.content).length);
    if (part === 'failure') expect(first.outcome).toBe('failed');
    const header = {
      callId: 'source',
      tool: first.tool,
      part,
      ...(part === 'failure' ? { outcome: 'failed' } : {}),
      contentDigest: historyContentDigest(source),
      encoding: first.encoding,
      rangeUnit: 'utf16-code-units'
    };
    expect(
      evidencePage(source, recordedEvidenceParameters(input, first), undefined, header)
    ).toEqual(first);
    let page = first;
    let text = String(first.content);
    while (page.nextOffset !== null) {
      page = await read({ ...input, offset: page.nextOffset, expectedDigest: first.contentDigest });
      expect(bytes(page)).toBeLessThanOrEqual(SESSION_TOOL_RESULT_BYTES);
      expect(String(page.content).length).toBeGreaterThan(0);
      text += String(page.content);
    }
    expect(text).toBe(source);
  }
});

it('charges the history reference to each page and rechecks access after a partial read', async () => {
  const reference = 'item-' + '汉'.repeat(300);
  const digest = historyContentDigest('receipt');
  const content = JSON.stringify(value);
  const read = vi.fn(async () => ({ reference, digest, content, arguments: '{}' }));
  const tool = sessionRuntimeTools({
    resolve: () => ({ evidence: { read } }) as never,
    interactions: []
  }).find((entry) => entry.id === 'session.evidence.read')!;
  const schema = evidenceInputSchema(tool.id, tool.schema);
  const page = (range: Record<string, unknown>) =>
    tool.run(schema.parse({ reference, digest, ...selection, ...range }), run, undefined, {
      callId: 'read'
    });
  const first = await page({});
  expect(bytes(first)).toBeLessThanOrEqual(SESSION_TOOL_RESULT_BYTES);
  expect(first).toMatchObject({
    reference,
    digest,
    contentDigest: historyContentDigest(content),
    totalCharacters: line.length
  });
  const next = { offset: first.nextOffset, contentDigest: first.contentDigest };
  const second = await page(next);
  expect(String(first.content) + String(second.content)).toBe(
    line.slice(0, Number(second.nextOffset))
  );
  read.mockRejectedValueOnce(new Error('revoked'));
  await expect(page(next)).rejects.toThrow('revoked');
});

it('returns a smaller result index with an entry cursor when metadata alone exceeds the page', async () => {
  const entries = Array.from({ length: 50 }, (_, i) => ({
    callId: 'tool:' + i + '汉'.repeat(300),
    tool: 'project.process.run',
    arguments: {},
    value: {},
    recordedAt: new Date(1000 - i)
  }));
  const tool = agentRuntimeTools({
    store: {
      listCalls: async () => [],
      listNativeToolResults: async () => entries,
      readToolEvidence: async (_, callId) => ({
        callId,
        tool: 'project.process.run',
        arguments: null,
        result: { content: '{}', encoding: 'stored-json' }
      })
    },
    catalog: { describeCapability: () => null }
  }).find((entry) => entry.id === 'agent.result')!;
  const input = { part: 'index', limit: 50 };
  const result = await tool.run(input, run);
  expect(bytes(result)).toBeLessThanOrEqual(SESSION_TOOL_RESULT_BYTES);
  expect(result.nextOffset).toBe((result.calls as unknown[]).length);
  expect(Number(result.nextOffset)).toBeLessThan(50);
  expect(() => validateAgentResultIndex(input, { ...result, nextOffset: 50 })).toThrow(
    'tool_result_index_invalid'
  );
});
