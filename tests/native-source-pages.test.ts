import { expect, it } from 'vitest';
import { projectTextWindow } from '@keeco/session';
import {
  attachmentReadGuidance,
  legacyToolEvidence,
  nativeToolReceiptLocator,
  SESSION_TOOL_RESULT_BYTES
} from '@keeco/agent-runtime/portable';
import { attachmentTextWindow } from '../packages/execution-plane/src/attachment-text-window.js';
import { budgetedRunResultView } from '../packages/execution-plane/src/tool-result-preview.js';
import type { ToolRunContext } from '@keeco/harness/runtime/tools';
import {
  defineNativeToolDefinitions,
  enableSessionContinuity
} from '../packages/execution-plane/src/harness/native-tool-bridge.js';

const callId = 'read-源码-' + 'c'.repeat(84);
const file = { path: 'src/page.ts', version: 7, digest: 'a'.repeat(64) };
const instructions = [{ path: 'AGENTS.md', text: 'A'.repeat(4222) }];
const page = (source: string, offset = 0, lines?: { start: number; count: number }) => ({
  file,
  fileId: 'source',
  projectId: 'project',
  formatClass: 'text',
  ...projectTextWindow(source, offset, lines),
  instructions
});

async function read(value: Record<string, unknown>, readback = true, id = 'workspace.files.read') {
  const [definition] = defineNativeToolDefinitions({
    specs: [{ id, description: 'read', schema: {}, sideEffect: 'none' }],
    invoke: async () => value,
    runFor: async () => ({}) as never
  });
  const agent = {
    id: 'session',
    session: { requestHeader: () => ({ tools: readback ? [{ name: 'agent.result' }] : [] }) }
  } as unknown as NonNullable<ToolRunContext['agent']>;
  enableSessionContinuity(agent);
  const exec = { agent, callId, signal: new AbortController().signal } as unknown as ToolRunContext;
  const saved = (await definition!.execute({}, exec)) as ReturnType<typeof page>;
  const body = JSON.stringify(saved);
  const visible = definition!.projectContent!(exec, {
    isError: false,
    value: saved,
    content: [{ type: 'text', text: body }]
  });
  return { saved, visible, body };
}

it('delivers the full attachment window and its next cursor in both loops', async () => {
  const capabilityId = 'session.attachment.read';
  const source = {
    attachmentId: 'attached',
    contentDigest: 'sha256:' + 'a'.repeat(64),
    format: 'text',
    name: 'note.txt',
    coverage: 'complete' as const,
    text: '段落😀'.repeat(6_000)
  };
  const result = attachmentTextWindow(source, { offset: 400 });
  const { visible, body } = await read(result, true, capabilityId);
  expect(Buffer.byteLength(body)).toBeGreaterThan(SESSION_TOOL_RESULT_BYTES);
  expect(result.nextOffset).toBe(400 + result.text.length);
  expect(visible).toEqual([
    { type: 'text', text: body },
    { type: 'text', text: nativeToolReceiptLocator(callId) }
  ]);
  const call = { id: callId, capabilityId, input: {}, result };
  const evidence = legacyToolEvidence(call);
  expect(evidence.result).toEqual({ encoding: 'stored-json', content: body });
  expect(budgetedRunResultView(evidence)).toBeNull();
  expect(
    legacyToolEvidence({ ...call, capabilityId: 'other', result: { text: 'ok' } }).result
  ).toEqual({ encoding: 'text', content: 'ok' });
});

it('finds the exact remaining range even after a seek to the end of a document', () => {
  const source = {
    attachmentId: 'attached',
    contentDigest: 'sha256:' + 'a'.repeat(64),
    format: 'text',
    name: 'note.txt',
    coverage: 'complete' as const,
    text: 'a'.repeat(90) + '\n' + 'b'.repeat(109)
  };
  const segment = (offset: number, maxCharacters: number, native = false) => ({
    role: 'tool' as const,
    toolCallId: callId,
    content:
      JSON.stringify(attachmentTextWindow(source, { offset, maxCharacters })) +
      (native ? nativeToolReceiptLocator(callId) : '')
  });
  const start = segment(0, 20);
  const tail = segment(100, 100, true);
  const other = {
    ...segment(20, 80),
    content: segment(20, 80).content.replace(source.contentDigest, 'sha256:' + 'b'.repeat(64))
  };
  expect(attachmentReadGuidance([start, other, tail])[0]).toContain(
    'target.offset=20 and target.maxCharacters=80'
  );
  expect(attachmentReadGuidance([start, tail, segment(20, 80)])).toEqual([]);
  expect(attachmentReadGuidance([{ ...tail, role: 'user' }])).toEqual([]);
});

it('keeps a contiguous source window in the native receipt and resumes on the next whole line', async () => {
  const source = 'header\n'.repeat(480) + 'const value = "模型窗口的精确值😀\\n";\r\n'.repeat(101);
  const raw = page(source, 0, { start: 481, count: 80 });
  const { saved, visible, body } = await read(raw);
  expect(saved.file).toEqual(file);
  expect(saved.instructions).toEqual(instructions);
  expect(saved.lineRange!.end).toBeGreaterThanOrEqual(504);
  expect(saved.lineRange!.end).toBeLessThan(560);
  expect(saved.nextLine).toBe(saved.lineRange!.end + 1);
  expect(saved.text).toBe(source.slice(raw.offset, saved.nextOffset!));
  expect(saved.text.endsWith('\r\n')).toBe(true);
  const locator = nativeToolReceiptLocator(callId);
  expect(Buffer.byteLength(body + locator)).toBeLessThanOrEqual(SESSION_TOOL_RESULT_BYTES);
  expect(visible).toEqual([
    { type: 'text', text: body },
    { type: 'text', text: locator }
  ]);
  const rest = page(source, 0, { start: saved.nextLine!, count: 80 });
  expect(rest.offset).toBe(saved.nextOffset);
  expect((await read(rest)).saved).toEqual(rest);
  expect((await read(raw, false)).saved).toEqual(raw);
  const { instructions: _, ...managed } = raw;
  expect((await read(managed)).saved).toEqual(managed);
});

it('continues inside a long line by UTF-16 offset without splitting an emoji or losing text', async () => {
  const source = '😀'.repeat(4500) + '\r\nend';
  let next = page(source, 0, { start: 1, count: 1 });
  let restored = '';
  for (let i = 0; i < 10; i++) {
    const { saved, body } = await read(next);
    expect(Buffer.byteLength(body + nativeToolReceiptLocator(callId))).toBeLessThanOrEqual(
      SESSION_TOOL_RESULT_BYTES
    );
    expect(saved.text.length).toBeGreaterThan(0);
    expect(saved.text).not.toMatch(/[\uD800-\uDBFF]$/u);
    expect(saved.nextLine).toBeUndefined();
    restored += saved.text;
    if (saved.nextOffset === null) break;
    expect(saved.nextOffset).toBe(restored.length);
    next = page(source, saved.nextOffset);
  }
  expect(restored).toBe(source);
});

it('keeps oversized directory instructions available through the original receipt', async () => {
  const raw = { ...page('code'), instructions: [{ path: 'AGENTS.md', text: 'a'.repeat(9000) }] };
  const { saved, visible } = await read(raw);
  expect(saved).toEqual(raw);
  expect(visible).toHaveLength(1);
  expect(
    visible?.[0]?.type === 'text' && JSON.parse(visible[0].text).historicalEvidence.read
  ).toMatchObject({
    tool: 'agent.result',
    callId: 'tool:' + callId
  });
});
