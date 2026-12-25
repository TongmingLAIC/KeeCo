import { expect, it } from 'vitest';
import { z } from 'zod';
import { attachmentToolNames } from '@keeco/plugins/composition/session-policy';
import { personalTodoToolDefinitions } from '../packages/plugins/src/modules/personal-todos/tools.js';
import { projectTextWindow } from '@keeco/session';
import {
  attachmentReadGuidance,
  legacyToolEvidence,
  nativeToolReceiptLocator,
  SESSION_TOOL_RESULT_BYTES
} from '@keeco/agent-runtime/portable';
import { historyContentDigest } from '@keeco/agent-runtime';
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

async function read(
  value: Record<string, unknown>,
  readback = true,
  id = 'workspace.files.read',
  outputSchema?: Record<string, unknown>,
  readResult?: import('@keeco/contracts').ReadResultPolicy
) {
  const [definition] = defineNativeToolDefinitions({
    specs: [
      {
        id,
        description: 'read',
        schema: {},
        sideEffect: 'none',
        ...(readResult ? { readResult } : {}),
        ...(outputSchema ? { outputSchema } : {})
      }
    ],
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
  expect(Buffer.byteLength(body)).toBeGreaterThan(8 * 1024);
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

it('shows how to reference the original image on upload and on follow-up turns', () => {
  const source = {
    kind: 'attachment' as const,
    attachmentId: '01900000-0000-7000-8000-000000000001',
    mediaType: 'image/jpeg'
  };
  const upload = {
    role: 'user' as const,
    content: '',
    contentParts: [{ type: 'image' as const, source }]
  };
  const receipt = {
    role: 'tool' as const,
    content: JSON.stringify({ outcome: 'succeeded', result: { preview: source } })
  };
  const followUp = { role: 'user' as const, content: '能显示出来这几个图片吗' };
  const photo = {
    ...receipt,
    toolName: 'device.photo.fetch',
    content: JSON.stringify({ status: 'completed', attachmentId: source.attachmentId })
  };
  for (const image of [upload, receipt, photo]) {
    expect(attachmentReadGuidance([image, followUp]).join('')).toContain(
      '![简短说明](/api/v1/agent-attachments/download?attachmentId=UUID)'
    );
  }
  expect(attachmentReadGuidance([{ ...receipt, isError: true }, followUp])).toEqual([]);
  const listed = {
    ...receipt,
    toolCallId: callId,
    content: JSON.stringify({ records: [{ kind: 'photo', ref: 'opaque' }] })
  };
  const preview = attachmentReadGuidance([
    {
      role: 'assistant',
      content: '',
      toolCalls: [{ id: callId, name: 'device.photos.read', arguments: '{}' }]
    },
    listed,
    followUp
  ]).join('');
  expect(preview).toContain('![简短说明](#photo/REF)');
  expect(preview).not.toContain('attachmentId=');
  expect(
    attachmentReadGuidance([
      {
        ...receipt,
        toolName: 'files.list',
        content: JSON.stringify({
          data: [{ id: source.attachmentId, mediaType: source.mediaType, localFile: true }]
        })
      },
      followUp
    ]).join('')
  ).toContain('/api/v1/files/local-content?id=UUID');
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
  const source =
    'header\n'.repeat(480) +
    `const value = "${'模型窗口的精确值😀'.repeat(20)}\\n";\r\n`.repeat(101);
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
  const source = '😀'.repeat(15_000) + '\r\nend';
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
  const raw = { ...page('code'), instructions: [{ path: 'AGENTS.md', text: 'a'.repeat(45_000) }] };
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

it('shows the declared fields of a large result, how much of it is shown and where the rest is', async () => {
  const row = (index: number) => ({ id: `event-${index}`, title: '周会'.repeat(250) });
  const value = {
    events: Array.from({ length: 50 }, (_, index) => ({ ...row(index), raw: 'x'.repeat(400) })),
    coverage: { total: 61, returned: 50 },
    nextCursor: 'event-49'
  };
  const text = { type: 'string' };
  const count = { type: 'integer' };
  const { visible, body } = await read(value, true, 'agenda.events.read', {
    type: 'object',
    properties: {
      events: {
        type: 'array',
        items: { type: 'object', properties: { id: text, title: text }, required: ['id'] }
      },
      coverage: { type: 'object', properties: { total: count, returned: count } },
      nextCursor: text
    },
    required: ['events', 'coverage']
  });
  const shown = (visible![0] as { text: string }).text;
  expect(Buffer.byteLength(shown)).toBeLessThanOrEqual(SESSION_TOOL_RESULT_BYTES);
  const view = JSON.parse(shown);
  expect(view.historicalEvidence.read).toMatchObject({
    tool: 'agent.result',
    expectedDigest: historyContentDigest(body)
  });
  const rows = view.result.events.length;
  expect(rows).toBeGreaterThan(20);
  expect(rows).toBeLessThan(50);
  expect(view.result).toEqual({
    events: Array.from({ length: rows }, (_, index) => row(index)),
    coverage: { total: 61, returned: 50, shown: rows },
    nextCursor: 'event-49'
  });
});

it('keeps every edit reference from the named list and leaves unshown details recoverable', async () => {
  const tool = personalTodoToolDefinitions.find((entry) => entry.id === 'todos.read')!;
  const schema = z.toJSONSchema(tool.outputSchema, { io: 'input' });
  const rows = Array.from({ length: 50 }, (_, i) => ({
    id: 'item-' + i,
    revision: 7,
    title: '计划' + i,
    completed: false,
    updatedAt: 'today',
    details: {
      status: 'pending',
      priority: 'high',
      start: null,
      due: null,
      timeZone: 'UTC',
      list: 'tasks',
      tags: ['x'.repeat(900)],
      recurrence: null
    }
  }));
  const result = { todos: rows, coverage: { total: 72, returned: 50 }, nextCursor: 'end' };
  const { visible, body } = await read(result, true, tool.id, schema, tool.readResult);
  const text = (visible![0] as { text: string }).text;
  const view = JSON.parse(text);
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(SESSION_TOOL_RESULT_BYTES);
  expect(view.result.coverage).toEqual({ total: 72, returned: 50, shown: 50 });
  expect(view.result.todos.at(-1)).toEqual({
    id: 'item-49',
    revision: 7,
    title: '计划49',
    completed: false
  });
  expect(view.historicalEvidence.rowPath).toBe('/todos/{index}');
  expect(view.historicalEvidence.read.expectedDigest).toBe(historyContentDigest(body));
  expect(JSON.parse(body)).toEqual(result);
  const unavailable = await read(result, false, tool.id, schema, tool.readResult);
  expect(unavailable.visible![0]).toEqual({ type: 'text', text: body });
  await expect(
    read(result, true, tool.id, schema, { list: { field: 'todos', columns: ['secret'] } })
  ).rejects.toThrow('native_tool_read_fields_undeclared');
});

it('locates omitted rows using owner-selected columns without disclosing undeclared fields', async () => {
  const rows = Array.from({ length: 40 }, (_, i) => ({
    title: 'row-' + i,
    time: i,
    body: 'x'.repeat(1500),
    hidden: 'private'
  }));
  const output = z.toJSONSchema(
    z.object({ rows: z.array(z.object({ title: z.string(), time: z.number(), body: z.string() })) })
  );
  const { visible } = await read({ rows }, true, 'test.list', output, {
    list: { field: 'rows', columns: ['title', 'time', 'body'], indexBy: ['title', 'time'] }
  });
  const text = (visible![0] as { text: string }).text;
  const view = JSON.parse(text);
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(SESSION_TOOL_RESULT_BYTES);
  expect(view.result.coverage.shown).toBeLessThan(40);
  expect(view.historicalEvidence.rowIndex.entries.at(-1)).toEqual([39, 'row-39', 39]);
  expect(text).not.toContain('private');
  await expect(
    read({ rows }, true, 'test.list', output, {
      list: { field: 'rows', columns: ['title'], indexBy: ['hidden'] }
    })
  ).rejects.toThrow('native_tool_read_fields_undeclared');
});

it('suggests the owner entry point for a supported attachment without matching arbitrary text', () => {
  expect(
    attachmentToolNames(
      'Application/Vnd.Openxmlformats-Officedocument.PresentationML.Presentation; version=1'
    )
  ).toContain('office.open');
  expect(attachmentToolNames('text/plain; charset=utf-8')).not.toContain('office.open');
  expect(attachmentToolNames('application/octet-stream')).not.toContain('office.open');
});
