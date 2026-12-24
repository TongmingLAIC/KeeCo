import { describe, expect, it, vi } from 'vitest';
import { Context } from '@keeco/cordis';
import type { ContextCompactionProgress } from '@keeco/execution-plane';
import { contextPolicyPlugin, DEFAULT_CONTEXT_SELECTION } from '@keeco/harness';
import { Session, SessionId } from '@keeco/harness/runtime/session';
import {
  createAssistantMessage,
  createToolResultMessage,
  createUserMessage,
  ToolCallId
} from '@keeco/harness/runtime/types';
import {
  createNativeRunCompaction,
  type NativeCompactionResult,
  runCompactionSourceDigest,
  selectRunCompaction
} from '../packages/execution-plane/src/harness/run-compaction.js';
import { GoalModelBudgetError } from '../packages/execution-plane/src/goal-model-budget.js';
import { evidenceFixture } from './fixtures/session-evidence.js';
import { agentRuntimeTools } from '@keeco/plugins/sessions';
import {
  modelSemanticDigest,
  historyContentDigest,
  nativeToolReceiptLocator,
  type RunToolEvidence
} from '@keeco/agent-runtime';

const capacity = async () => ({
  modelId: 'catalog',
  routeId: 'route',
  protocol: 'openai.chat',
  upstreamModelId: 'model',
  contextWindowTokens: 32768,
  maxOutputTokens: 4096
});
const user = (text: string) =>
  createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] });

function expectDiagnosticOnly(
  session: Session,
  before: ReturnType<Session['workingEvents']>,
  reason: NativeCompactionResult['reason']
) {
  const events = session.workingEvents();
  expect(events.slice(0, before.length)).toEqual(before);
  const tail = events.slice(before.length);
  expect(tail).toHaveLength(1);
  expect(tail[0]).toMatchObject({ type: 'compaction/result', data: { reason } });
  const original = Session.create(SessionId('before-diagnostic'), before);
  const restored = Session.create(
    SessionId('after-diagnostic'),
    JSON.parse(JSON.stringify(events))
  );
  expect(session.deriveMessages()).toEqual(original.deriveMessages());
  expect(restored.deriveMessages()).toEqual(original.deriveMessages());
  return tail[0]!.data as NativeCompactionResult;
}
async function fixture(
  receipt?: (step: number) => Record<string, unknown>,
  options: {
    failedSteps?: number[];
    failureText?: string;
    runtimeSnapshots?: boolean;
    clearedContext?: boolean;
    toolNames?: Record<number, string>;
    argumentsText?: string;
    extraText?: (step: number) => string[];
    resultText?: (step: number) => string | undefined;
    reasoningText?: string;
  } = {}
) {
  const f = await evidenceFixture();
  f.run.status = 'running';
  const model = {
    identifier: 'model',
    modelCatalogId: 'catalog',
    routeId: 'route',
    providerId: 'fixture-provider',
    routeProtocol: 'openai.chat',
    upstreamModelId: 'model',
    providerBaseUrl: 'https://fixture.invalid/v1'
  };
  f.run.binding = {
    ...f.run.binding!,
    closureDigest: 'binding',
    model: { ...model, semanticDigest: modelSemanticDigest(model) }
  };
  const session = Session.create(SessionId('compaction'));
  session.append('user/message', user('只修复解析器；不要发布。'), { surfaceOp: 'append' });
  session.append('turn/start', { turn: 1 });
  session.append('request/header', {
    reason: 'initial',
    header: {
      config: { provider: 'fixture', model: 'model' },
      tools: [
        {
          name: 'agent.result',
          description: 'Read original receipt',
          parameters: { type: 'object' }
        }
      ]
    }
  });
  for (let step = 1; step <= 4; step++) {
    const callId = ToolCallId(`call-${step}`);
    session.append('step/start', { turn: 1, step });
    session.append(
      'assistant/message',
      {
        turn: 1,
        step,
        stream: [],
        message: createAssistantMessage({
          source: { provider: 'fixture', model: 'model' },
          content: [
            ...(options.reasoningText
              ? [{ type: 'reasoning' as const, text: options.reasoningText }]
              : []),
            { type: 'text', text: '检查失败原因' },
            {
              type: 'tool-call',
              id: callId,
              name: options.toolNames?.[step] ?? 'workspace.files.read',
              arguments: options.argumentsText ?? '{"path":"source.ts"}'
            }
          ]
        })
      },
      { surfaceOp: 'append' }
    );
    session.append('tool/call', {
      turn: 1,
      step,
      callId,
      name: options.toolNames?.[step] ?? 'workspace.files.read',
      arguments: options.argumentsText ?? '{"path":"source.ts"}'
    });
    session.append(
      'tool/result',
      {
        turn: 1,
        step,
        message: createToolResultMessage({
          callId,
          isError: (options.failedSteps ?? [1]).includes(step),
          content: [
            {
              type: 'text',
              text:
                step === 1 && options.failureText !== undefined
                  ? options.failureText
                  : (options.resultText?.(step) ??
                    JSON.stringify({
                      text: '源文件内容，验证失败，尚未发布。😀'.repeat(
                        options.runtimeSnapshots ? 1 : 400
                      ),
                      execution: { exitCode: step === 1 ? 2 : 0, timedOut: false },
                      ...receipt?.(step)
                    }))
            },
            ...(options.extraText?.(step) ?? []).map((text) => ({ type: 'text' as const, text }))
          ]
        })
      },
      { surfaceOp: 'append' }
    );
    session.append('step/end', { turn: 1, step });
    if (options.runtimeSnapshots)
      session.append(
        'user/message',
        createUserMessage({
          source: { kind: 'runtime-context' },
          content: [
            {
              type: 'text',
              text:
                step === 4 && options.clearedContext
                  ? 'Current runtime context: none. Earlier runtime-context snapshots no longer apply.'
                  : `Current runtime context ${step}: plan remains in progress; do not publish.\n`.repeat(
                      400
                    )
            }
          ]
        }),
        { surfaceOp: 'append' }
      );
  }
  const runs = {
    getRun: vi.fn(async () => f.run),
    revalidateSessionRun: vi.fn(async () => ({ ok: true as const }))
  };
  const call = vi.fn(
    async (_input: Parameters<Parameters<typeof createNativeRunCompaction>[1]>[0]) => ({
      modelFingerprint: 'fixture',
      content: '仍需修复 source.ts，第一轮读取失败，后续读取完成。尚未发布。',
      toolCalls: []
    })
  );
  const controller = new AbortController();
  return {
    ...f,
    runs,
    call,
    controller,
    session,
    input: { runId: f.run.id, session, signal: controller.signal }
  };
}

describe('native run compaction', () => {
  it('uses the mounted and pinned Cordis pressure strategy before paying for a summary', async () => {
    const f = await fixture();
    const ctx = new Context();
    const fiber = ctx.plugin(contextPolicyPlugin);
    await fiber;
    try {
      const pin = { id: 'fixture.no-pressure', version: '1' };
      const evaluate = vi.fn(() => 'none' as const);
      ctx.contextPolicy.registerReduction({ ...pin, evaluate });
      ctx.contextPolicy.configure({ selection: DEFAULT_CONTEXT_SELECTION, reduction: pin });
      const compact = createNativeRunCompaction(f.runs, f.call, capacity);
      expect(await compact({ ...f.input, contextPolicy: ctx.contextPolicy })).toBe(false);
      expect(evaluate).toHaveBeenCalledOnce();
      expect(f.call).not.toHaveBeenCalled();
      expect(
        f.session.workingEvents().find((event) => event.type === 'context-policy/bound')?.data
      ).toMatchObject({ reduction: pin });
    } finally {
      await fiber.dispose();
    }
  });
  it('counts definitions loaded since the last request and reports the input capacity', async () => {
    const f = await fixture();
    const ctx = new Context();
    const fiber = ctx.plugin(contextPolicyPlugin);
    await fiber;
    try {
      const pin = { id: 'fixture.no-pressure', version: '1' };
      const seen: number[] = [];
      ctx.contextPolicy.registerReduction({
        ...pin,
        evaluate: (pressure) => {
          seen.push(pressure.estimatedInputTokens);
          return 'none';
        }
      });
      ctx.contextPolicy.configure({ selection: DEFAULT_CONTEXT_SELECTION, reduction: pin });
      const onInputCapacity = vi.fn();
      const compact = createNativeRunCompaction(f.runs, f.call, capacity);
      for (const toolDefinitionGrowth of [0, 40_000])
        await compact({
          ...f.input,
          contextPolicy: ctx.contextPolicy,
          toolDefinitionGrowth,
          onInputCapacity
        });
      expect(seen[1]! - seen[0]!).toBe(10_000);
      expect(onInputCapacity).toHaveBeenLastCalledWith((32_768 - 4_096) * 4);
    } finally {
      await fiber.dispose();
    }
  });
  const evidenceReader = (session: Session) => {
    const messages = session.deriveMessages();
    return vi.fn(async (_run: string, id: string): Promise<RunToolEvidence | null> => {
      const message = messages.find((value) => value.role === 'tool' && value.toolCallId === id);
      if (!message) return null;
      return {
        callId: `tool:${id}`,
        tool: 'workspace.files.read',
        arguments: { content: '{"path":"source.ts"}', encoding: 'stored-json' as const },
        result: { content: (message.content[0] as { text: string }).text, encoding: 'stored-json' }
      };
    });
  };

  it.each(['missing', 'mismatch', 'wrong-tool', 'unavailable'] as const)(
    'keeps browsing bodies when authoritative readback is %s',
    async (mode) => {
      const f = await fixture(undefined, { failedSteps: [] });
      const before = [...f.session.workingEvents()];
      const actual = evidenceReader(f.session);
      const readToolEvidence = vi.fn(async (run: string, id: string) => {
        if (mode === 'unavailable') throw new Error('storage unavailable');
        if (mode === 'missing') return null;
        const value = (await actual(run, id))!;
        return mode === 'wrong-tool'
          ? { ...value, tool: 'workspace.files.edit' }
          : { ...value, result: { content: '{}', encoding: 'stored-json' as const } };
      });
      expect(
        await createNativeRunCompaction({ ...f.runs, readToolEvidence }, f.call, capacity)(f.input)
      ).toBe(true);
      expect(f.call).toHaveBeenCalled();
      expect(f.session.workingEvents().slice(0, before.length)).toEqual(before);
      expect(
        f.session
          .workingEvents()
          .slice(before.length)
          .filter((event) => event.type === 'tool/result')
      ).toEqual([]);
      if (mode === 'unavailable') expect(readToolEvidence).toHaveBeenCalledOnce();
    }
  );

  it('refuses result rewrites when readback changes before publication', async () => {
    const f = await fixture(undefined, { failedSteps: [] });
    const before = [...f.session.workingEvents()];
    const actual = evidenceReader(f.session);
    let reads = 0;
    const readToolEvidence = vi.fn(async (run: string, id: string) =>
      ++reads > 2 ? null : actual(run, id)
    );
    expect(
      await createNativeRunCompaction({ ...f.runs, readToolEvidence }, f.call, capacity)(f.input)
    ).toBe(false);
    expectDiagnosticOnly(f.session, before, 'source_changed');
    expect(f.call).not.toHaveBeenCalled();
  });

  it.each(['revoked', 'stopped'] as const)(
    'publishes no result rewrites after control is %s',
    async (mode) => {
      const f = await fixture(undefined, { failedSteps: [] });
      const before = [...f.session.workingEvents()];
      const actual = evidenceReader(f.session);
      const readToolEvidence = vi.fn(async (run: string, id: string) => {
        if (mode === 'revoked')
          f.runs.revalidateSessionRun.mockResolvedValue({ ok: false } as never);
        else f.controller.abort(new Error('user stopped'));
        return actual(run, id);
      });
      await expect(
        createNativeRunCompaction({ ...f.runs, readToolEvidence }, f.call, capacity)(f.input)
      ).rejects.toThrow(mode === 'revoked' ? 'run_compaction_unauthorized' : 'user stopped');
      expect(f.session.workingEvents()).toEqual(before);
      expect(readToolEvidence).toHaveBeenCalledOnce();
      expect(f.call).not.toHaveBeenCalled();
    }
  );

  it('preserves failed result bodies while pruning older successful browsing', async () => {
    const f = await fixture(undefined, {
      extraText: (step) => (step === 1 ? [] : [nativeToolReceiptLocator('call-' + step)])
    });
    const failed = f.session.deriveMessages()[2]!;
    const readToolEvidence = evidenceReader(f.session);
    expect(
      await createNativeRunCompaction({ ...f.runs, readToolEvidence }, f.call, capacity)(f.input)
    ).toBe(true);
    expect(f.session.deriveMessages()).toContainEqual(failed);
    expect(readToolEvidence.mock.calls.every(([, id]) => id !== 'call-1')).toBe(true);
    expect(f.call).not.toHaveBeenCalled();
  });

  it('keeps the fetch source, warnings and original readback when pruning an old page', async () => {
    const url = 'https://news.example.org/story';
    const argumentsText = JSON.stringify({ url });
    const details = {
      url,
      finalUrl: url + '/1',
      contentType: 'text/plain',
      statusCode: 200,
      truncated: true,
      metadata: { title: 'Story', authors: [], publishedAt: '2026-01-01', links: [] }
    };
    const body = '正文😀'.repeat(12000);
    const pages = [
      { ...details, body },
      { ...details, statusCode: 403, body: '拒绝访问'.repeat(1200) },
      { ...details, body: 'current' },
      { ...details, body: 'latest' }
    ].map((result) => JSON.stringify({ action: 'fetch', result }));
    const f = await fixture(undefined, {
      failedSteps: [],
      toolNames: { 1: 'web.fetch', 2: 'web.fetch', 3: 'web.fetch', 4: 'web.fetch' },
      argumentsText,
      extraText: (step) => [nativeToolReceiptLocator('call-' + step)],
      resultText: (step) => pages[step - 1]
    });
    f.run.binding = {
      ...f.run.binding!,
      tools: [{ capability: 'web.fetch', capabilityVersion: '1', plugin: null, operations: [] }]
    };
    const runs = {
      ...f.runs,
      readToolEvidence: async (_run: string, id: string): Promise<RunToolEvidence | null> => {
        const callId = id.replace(/^tool:/, '');
        const content = pages[Number(callId.slice(5)) - 1];
        return content
          ? {
              callId: 'tool:' + callId,
              tool: 'web.fetch',
              arguments: { content: argumentsText, encoding: 'stored-json' },
              result: { content, encoding: 'stored-json' }
            }
          : null;
      }
    };
    const before = f.session.deriveMessages();
    expect(await createNativeRunCompaction(runs, f.call, capacity)(f.input)).toBe(true);
    expect(f.call).not.toHaveBeenCalled();
    const after = f.session.deriveMessages();
    expect(after.slice(3)).toEqual(before.slice(3));
    const compacted = JSON.parse((after[2]!.content[0] as { text: string }).text);
    expect(compacted.result).toEqual(details);
    expect(compacted.historicalEvidence.preview).toMatchObject({ totalCharacters: body.length });
    expect(body.startsWith(compacted.historicalEvidence.preview.head)).toBe(true);
    expect(body.endsWith(compacted.historicalEvidence.preview.tail)).toBe(true);
    const { tool, ...locator } = compacted.historicalEvidence.read;
    expect(tool).toBe('agent.result');
    expect(locator.expectedDigest).toBe(historyContentDigest(pages[0]!));
    const reader = agentRuntimeTools({
      store: { ...runs, listCalls: async () => [] },
      catalog: { describeCapability: () => null }
    }).find((item) => item.id === tool)!;
    const page = await reader.run(reader.schema.parse(locator), f.run);
    expect(page.content).toBe(pages[0]!.slice(0, page.nextOffset as number));
  });

  it.each(['extra-text', 'wrong-locator', 'wrong-call'] as const)(
    'only removes a separate locator backed by the same ledger entry (%s)',
    async (caseName) => {
      const f = await fixture(undefined, {
        failedSteps: [],
        extraText: (step) => [
          nativeToolReceiptLocator(caseName === 'wrong-locator' ? 'another' : 'call-' + step),
          ...(caseName === 'extra-text' ? ['extra'] : [])
        ]
      });
      const actual = evidenceReader(f.session);
      const readToolEvidence = async (run: string, id: string) => {
        const evidence = await actual(run, id);
        return evidence && caseName === 'wrong-call'
          ? { ...evidence, callId: 'tool:others' }
          : evidence;
      };
      await createNativeRunCompaction({ ...f.runs, readToolEvidence }, f.call, capacity)(f.input);
      expect(
        f.session.workingEvents().filter((event) => event.type === 'tool/result')
      ).toHaveLength(4);
      if (caseName === 'wrong-call') expect(actual).toHaveBeenCalled();
      else expect(actual).not.toHaveBeenCalled();
    }
  );

  it('remeasures after result pruning and summarizes remaining history only when still under pressure', async () => {
    const f = await fixture(undefined, {
      failedSteps: [],
      reasoningText: 'Prior analysis. '.repeat(1000)
    });
    const readToolEvidence = evidenceReader(f.session);
    const before = [...f.session.workingEvents()];
    expect(
      await createNativeRunCompaction({ ...f.runs, readToolEvidence }, f.call, capacity)(f.input)
    ).toBe(true);
    expect(f.call).toHaveBeenCalled();
    const results = f.session
      .workingEvents()
      .filter((event) => event.type === 'compaction/result')
      .map((event) => event.data.reason);
    expect(results).toEqual(['pruned', 'committed']);
    expect(f.session.workingEvents().slice(0, before.length)).toEqual(before);
    const summary = JSON.parse(
      (f.session.deriveMessages()[1]!.content[0] as { text: string }).text
    );
    expect(summary.receipts[0].facts.execution).toEqual({ exitCode: 2, timedOut: false });
    expect(summary.receipts[0].read.callId).toBe('call-1');
    const restored = Session.create(
      SessionId('pruned-and-summarized'),
      JSON.parse(JSON.stringify(f.session.workingEvents()))
    );
    expect(restored.deriveMessages()).toEqual(f.session.deriveMessages());
  });

  it('replaces old browsing bodies with digest-bound receipts before paying for a summary', async () => {
    const f = await fixture(undefined, { failedSteps: [] });
    const before = f.session.deriveMessages();
    const events = [...f.session.workingEvents()];
    const evidence = new Map(
      before.flatMap((message) =>
        message.role === 'tool'
          ? [
              [
                message.toolCallId,
                {
                  callId: `tool:${message.toolCallId}`,
                  tool: 'workspace.files.read',
                  arguments: { content: '{"path":"source.ts"}', encoding: 'stored-json' as const },
                  result: {
                    content: (message.content[0] as { text: string }).text,
                    encoding: 'stored-json' as const
                  }
                }
              ] as const
            ]
          : []
      )
    );
    const readToolEvidence = vi.fn(
      async (_run: string, id: string) => evidence.get(id as never) ?? null
    );
    expect(
      await createNativeRunCompaction({ ...f.runs, readToolEvidence }, f.call, capacity)(f.input)
    ).toBe(true);
    expect(f.call).not.toHaveBeenCalled();
    const after = f.session.deriveMessages();
    expect(after).toHaveLength(before.length);
    expect(after.slice(-4)).toEqual(before.slice(-4));
    expect(after[0]).toEqual(before[0]);
    expect(f.session.workingEvents().slice(0, events.length)).toEqual(events);
    const replacements = f.session
      .workingEvents()
      .slice(events.length)
      .filter((event) => event.type === 'tool/result');
    expect(replacements).toHaveLength(2);
    for (const event of replacements) {
      if (event.type !== 'tool/result') throw new Error('missing replacement');
      expect(event.surfaceOp).toMatchObject({ op: 'replace' });
      expect(event.sourceEventSeqs).toHaveLength(1);
      const original = evidence.get(event.data.message.toolCallId)!;
      const marker = JSON.parse((event.data.message.content[0] as { text: string }).text);
      expect(marker).toMatchObject({
        execution: { exitCode: expect.any(Number), timedOut: false },
        historicalEvidence: {
          version: 'coding-current-run-v1',
          read: {
            callId: original.callId,
            expectedDigest: historyContentDigest(original.result.content)
          }
        }
      });
      expect(event.data.message.id).toBe(
        before.find(
          (message) =>
            message.role === 'tool' && message.toolCallId === event.data.message.toolCallId
        )!.id
      );
    }
    const restored = Session.create(
      SessionId('pruned-replay'),
      JSON.parse(JSON.stringify(f.session.workingEvents()))
    );
    expect(restored.deriveMessages()).toEqual(after);
    expect(
      await createNativeRunCompaction(
        { ...f.runs, readToolEvidence },
        f.call,
        capacity
      )({ ...f.input, session: restored })
    ).toBe(false);
    expect(f.call).not.toHaveBeenCalled();
  });
  it('does not treat omitted reasoning as reclaimable input under pressure from pinned human messages', async () => {
    const f = await fixture(undefined, {
      failedSteps: [],
      reasoningText: 'Private continuity. '.repeat(4000),
      resultText: () => '{"text":"small source"}'
    });
    f.session.append('user/message', user('Pinned requirements. '.repeat(6000)), {
      surfaceOp: 'append'
    });
    const original = structuredClone(f.session.workingEvents());
    expect(
      await createNativeRunCompaction(f.runs, f.call, async () => ({
        ...(await capacity()),
        assistantReasoning: 'omit'
      }))(f.input)
    ).toBe(false);
    expect(f.call).not.toHaveBeenCalled();
    expect(f.session.workingEvents()).toEqual(original);
  });

  it('summarizes the declared input projection while preserving the complete original journal and source digest', async () => {
    const reasoning = 'Omitted provider continuity. '.repeat(2000);
    const f = await fixture(undefined, { failedSteps: [], reasoningText: reasoning });
    f.session.append('user/message', user('Keep the requirements. '.repeat(4000)), {
      surfaceOp: 'append'
    });
    const before = f.session.deriveMessages();
    const events = structuredClone(f.session.workingEvents());
    const selection = selectRunCompaction(before)!;
    const source = before.slice(selection.start, selection.end + 1);
    const expected = source.map((message) =>
      message.role === 'assistant'
        ? { ...message, content: message.content.filter((block) => block.type !== 'reasoning') }
        : message
    );
    expect(
      await createNativeRunCompaction(f.runs, f.call, async () => ({
        ...(await capacity()),
        assistantReasoning: 'omit'
      }))(f.input)
    ).toBe(true);
    const fragments = f.call.mock.calls.map(([request]) => {
      const message = request.generate.transcript[2] as { content: string };
      return message.content;
    });
    expect(fragments.join('')).toBe(JSON.stringify(expected));
    expect(fragments.join('')).not.toContain(reasoning);
    const saved = f.session
      .workingEvents()
      .findLast(
        (event) => event.type === 'user/message' && event.data.source.kind === 'run-summary'
      );
    if (saved?.type !== 'user/message' || saved.data.source.kind !== 'run-summary')
      throw new Error('summary missing');
    expect(saved.data.source.sourceDigest).toBe(runCompactionSourceDigest(source));
    expect(f.session.workingEvents().slice(0, events.length)).toEqual(events);
    expect(JSON.stringify(events)).toContain(reasoning);
    const replay = Session.create(
      SessionId('projected-summary'),
      JSON.parse(JSON.stringify(f.session.workingEvents()))
    );
    expect(replay.deriveMessages()).toEqual(f.session.deriveMessages());
  });

  it.each(['omit', 'replay', undefined] as const)(
    'prices historical reasoning using the declared transport projection (%s)',
    async (assistantReasoning) => {
      const f = await fixture(undefined, {
        failedSteps: [],
        reasoningText: 'Historical provider reasoning. '.repeat(1800),
        resultText: () => '{"text":"small source"}'
      });
      const original = structuredClone(f.session.workingEvents());
      const compact = createNativeRunCompaction(f.runs, f.call, async () => ({
        ...(await capacity()),
        ...(assistantReasoning ? { assistantReasoning } : {})
      }));
      expect(await compact(f.input)).toBe(assistantReasoning !== 'omit');
      if (assistantReasoning === 'omit') {
        expect(f.call).not.toHaveBeenCalled();
        expect(f.session.workingEvents()).toEqual(original);
      } else {
        expect(f.call).toHaveBeenCalled();
        expect(f.session.workingEvents().slice(0, original.length)).toEqual(original);
      }
    }
  );

  it.each([false, true])(
    'does not pay to summarize an old checkpoint with little new work (replay=%s)',
    async (replay) => {
      const f = await fixture();
      const session = Session.create(SessionId('small-checkpoint-growth'));
      session.append('user/message', user('Keep the original requirements. '.repeat(4000)), {
        surfaceOp: 'append'
      });
      session.append(
        'user/message',
        createUserMessage({
          source: { kind: 'run-summary', sourceDigest: 'prior-source', auditRequestIds: [] },
          content: [{ type: 'text', text: 'Earlier checkpoint. '.repeat(1000) }]
        }),
        { surfaceOp: 'append' }
      );
      session.append('turn/start', { turn: 1 });
      for (let step = 1; step <= 3; step++) {
        session.append('step/start', { turn: 1, step });
        session.append(
          'assistant/message',
          {
            turn: 1,
            step,
            stream: [],
            message: createAssistantMessage({
              source: { provider: 'fixture', model: 'model' },
              content: [{ type: 'text', text: 'Continue the current task.' }]
            })
          },
          { surfaceOp: 'append' }
        );
        session.append('step/end', { turn: 1, step });
      }
      const active = replay
        ? Session.create(
            SessionId('checkpoint-replay'),
            JSON.parse(JSON.stringify(session.workingEvents()))
          )
        : session;
      const before = active.workingEvents();
      expect(selectRunCompaction(active.deriveMessages())).toBeNull();
      expect(
        await createNativeRunCompaction(f.runs, f.call, capacity)({ ...f.input, session: active })
      ).toBe(false);
      expect(f.call).not.toHaveBeenCalled();
      expect(active.workingEvents()).toEqual(before);
      // Provider overflow must still be able to reclaim the old checkpoint.
      expect(selectRunCompaction(active.deriveMessages(), true)).toEqual({ start: 1, end: 4 });
    }
  );

  it('preserves an unanswered output recovery boundary even on provider overflow', async () => {
    const f = await fixture();
    const messages = f.session.deriveMessages();
    const prefix = createAssistantMessage({
      source: { provider: 'fixture', model: 'model' },
      content: [{ type: 'text', text: 'visible prefix' }]
    });
    const notice = createUserMessage({
      source: {
        kind: 'runtime-notice',
        name: 'output-recovery',
        version: 1,
        outputRecovery: { afterMessageId: prefix.id }
      },
      content: [{ type: 'text', text: 'continue' }]
    });
    const selection = selectRunCompaction([...messages, prefix, notice], true);
    expect(selection?.end).toBe(messages.length - 1);
  });

  it('includes the old checkpoint once enough new complete exchanges have accumulated', async () => {
    const f = await fixture();
    const messages = f.session.deriveMessages();
    const checkpoint = createUserMessage({
      source: { kind: 'run-summary', sourceDigest: 'prior-source', auditRequestIds: [] },
      content: [{ type: 'text', text: 'Earlier checkpoint. '.repeat(1000) }]
    });
    expect(selectRunCompaction([messages[0]!, checkpoint, ...messages.slice(1)])).toEqual({
      start: 1,
      end: 5
    });
  });

  it.each(['result', 'arguments', 'failure'] as const)(
    'points a compacted %s page back to its original receipt',
    async (part) => {
      const page = {
        callId: 'tool:original',
        tool: 'workspace.files.read',
        part,
        ...(part === 'failure' ? { outcome: 'failed' } : {}),
        contentDigest: historyContentDigest('original source'),
        offset: 3,
        rangeUnit: 'utf16-code-units',
        content: 'source page',
        totalCharacters: 16,
        nextOffset: null
      };
      const f = await fixture(undefined, {
        failedSteps: [],
        toolNames: { 1: 'agent.result' },
        resultText: (step) => (step === 1 ? JSON.stringify(page) : undefined)
      });
      f.session.append('user/message', user('Keep these task requirements. '.repeat(2000)), {
        surfaceOp: 'append'
      });
      expect(await createNativeRunCompaction(f.runs, f.call, capacity)(f.input)).toBe(true);
      const body = JSON.parse((f.session.deriveMessages()[1]!.content[0] as { text: string }).text);
      expect(body.receipts[0].read).toEqual({
        tool: 'agent.result',
        callId: page.callId,
        part,
        expectedDigest: page.contentDigest,
        offset: page.offset,
        maxCharacters: 16_000
      });
      if (part === 'failure') expect(body.receipts[0].sourceOutcome).toBe('failed');
      const events = structuredClone(f.session.workingEvents());
      const saved = events.find(
        (event) => event.type === 'user/message' && event.data.source.kind === 'run-summary'
      );
      if (saved?.type !== 'user/message') throw new Error('summary missing');
      const legacy = structuredClone(body);
      legacy.receipts[0].read = {
        tool: 'agent.result',
        callId: legacy.receipts[0].callId,
        part: 'result'
      };
      saved.data = { ...saved.data, content: [{ type: 'text', text: JSON.stringify(legacy) }] };
      const restored = Session.create(SessionId(`legacy-copy-${part}`), events);
      for (let step = 5; step <= 7; step++) {
        restored.append('step/start', { turn: 1, step });
        restored.append(
          'assistant/message',
          {
            turn: 1,
            step,
            stream: [],
            message: createAssistantMessage({
              source: { provider: 'fixture', model: 'model' },
              content: [{ type: 'text', text: 'Continue checking.' }]
            })
          },
          { surfaceOp: 'append' }
        );
        restored.append('step/end', { turn: 1, step });
      }
      expect(
        await createNativeRunCompaction(f.runs, f.call, capacity)({ ...f.input, session: restored })
      ).toBe(true);
      const upgraded = JSON.parse(
        (restored.deriveMessages()[1]!.content[0] as { text: string }).text
      );
      expect(upgraded.receipts[0].read).toEqual(body.receipts[0].read);
    }
  );

  it('retains unsupported readback copies without advertising an unreadable copy locator', async () => {
    const f = await fixture(undefined, {
      failedSteps: [],
      toolNames: { 1: 'session.evidence.read' }
    });
    const original = f.session.deriveMessages()[2]!.content;
    f.session.append('user/message', user('Keep these task requirements. '.repeat(2000)), {
      surfaceOp: 'append'
    });
    expect(await createNativeRunCompaction(f.runs, f.call, capacity)(f.input)).toBe(true);
    const body = JSON.parse((f.session.deriveMessages()[1]!.content[0] as { text: string }).text);
    expect(body.receipts[0].read).toBeNull();
    expect(body.receipts[0].retainedContent).toEqual(original);
  });
  it('keeps a short failed receipt in the model context even when readback is available', async () => {
    const text = 'Error: could not read the selected file';
    const f = await fixture(undefined, {
      failureText: text,
      resultText: (step) =>
        step === 2 ? '源文件正文，保持现有操作范围。'.repeat(3_000) : undefined
    });
    const runs = {
      ...f.runs,
      readNativeToolFailure: vi.fn(async () => ({
        callId: 'tool:call-1',
        tool: 'workspace.files.read',
        arguments: null,
        result: { content: text, encoding: 'text' as const }
      }))
    };
    expect(await createNativeRunCompaction(runs, f.call, capacity)(f.input)).toBe(true);
    const restored = Session.create(
      SessionId('short-failure-restart'),
      structuredClone(f.session.workingEvents())
    );
    const summary = JSON.parse((restored.deriveMessages()[1]!.content[0] as { text: string }).text);
    expect(summary.receipts[0]).toMatchObject({
      callId: 'call-1',
      isError: true,
      failureContent: [{ type: 'text', text }],
      read: null
    });
    expect(runs.readNativeToolFailure).not.toHaveBeenCalled();
  });

  it('replaces a large persisted failure with exact paged readback across restart', async () => {
    const text = 'Error: command failed\n字😀\r\n'.repeat(9000);
    const f = await fixture(() => ({ text: 'small' }), { failureText: text });
    const before = structuredClone(f.session.workingEvents());
    const failure: RunToolEvidence = {
      callId: 'tool:call-1',
      tool: 'workspace.files.read',
      arguments: { content: '{"path":"source.ts"}', encoding: 'stored-json' },
      result: { content: text, encoding: 'text' }
    };
    const runs = {
      ...f.runs,
      readNativeToolFailure: vi.fn(async (_run: string, id: string) =>
        ['call-1', 'tool:call-1'].includes(id) ? structuredClone(failure) : null
      )
    };
    expect(await createNativeRunCompaction(runs, f.call, capacity)(f.input)).toBe(true);
    expect(f.session.workingEvents().slice(0, before.length)).toEqual(before);
    const restored = Session.create(
      SessionId('failure-paged-restart'),
      structuredClone(f.session.workingEvents())
    );
    const summary = JSON.parse((restored.deriveMessages()[1]!.content[0] as { text: string }).text);
    const receipt = summary.receipts[0];
    expect(receipt).not.toHaveProperty('failureContent');
    expect(receipt).toMatchObject({
      isError: true,
      read: {
        tool: 'agent.result',
        callId: failure.callId,
        part: 'failure',
        expectedDigest: historyContentDigest(text),
        maxCharacters: 16_000
      }
    });
    const reader = agentRuntimeTools({
      store: { ...runs, listCalls: async () => [] },
      catalog: { describeCapability: () => null }
    }).find((tool) => tool.id === 'agent.result')!;
    const { tool: _tool, ...locator } = receipt.read;
    let offset: number | null = 0;
    let reconstructed = '';
    do {
      const page = await reader.run(reader.schema.parse({ ...locator, offset }), f.run);
      expect(page.outcome).toBe('failed');
      reconstructed += page.content;
      offset = page.nextOffset as number | null;
    } while (offset !== null);
    expect(reconstructed).toBe(text);
    for (let step = 5; step <= 7; step++) {
      restored.append('step/start', { turn: 1, step });
      restored.append(
        'assistant/message',
        {
          turn: 1,
          step,
          stream: [],
          message: createAssistantMessage({
            source: { provider: 'fixture', model: 'model' },
            content: [{ type: 'text', text: 'Continue checking current source. '.repeat(4000) }]
          })
        },
        { surfaceOp: 'append' }
      );
      restored.append('step/end', { turn: 1, step });
    }
    expect(
      await createNativeRunCompaction(runs, f.call, capacity)({ ...f.input, session: restored })
    ).toBe(true);
    const second = JSON.parse((restored.deriveMessages()[1]!.content[0] as { text: string }).text);
    expect(second.receipts[0].read).toEqual(receipt.read);
    expect(second.receipts[0]).not.toHaveProperty('failureContent');
  });

  it.each(['missing', 'mismatch', 'changed'] as const)(
    'preserves history when failure storage is %s',
    async (mode) => {
      const text = 'Error: detailed failure\n'.repeat(15000);
      const f = await fixture(() => ({ text: 'small' }), { failureText: text });
      const before = structuredClone(f.session.workingEvents());
      const failure: RunToolEvidence = {
        callId: 'tool:call-1',
        tool: 'workspace.files.read',
        arguments: null,
        result: { content: mode === 'mismatch' ? 'different' : text, encoding: 'text' }
      };
      const lookup = vi.fn(async (): Promise<RunToolEvidence | null> =>
        mode === 'missing' ? null : failure
      );
      if (mode === 'changed')
        f.call.mockImplementation(async () => {
          lookup.mockResolvedValue(null);
          return { modelFingerprint: 'fixture', content: 'summary', toolCalls: [] };
        });
      expect(
        await createNativeRunCompaction(
          { ...f.runs, readNativeToolFailure: lookup },
          f.call,
          capacity
        )(f.input)
      ).toBe(false);
      expectDiagnosticOnly(
        f.session,
        before,
        mode === 'changed' ? 'source_changed' : 'mandatory_receipts'
      );
      if (mode !== 'changed') expect(f.call).not.toHaveBeenCalled();
    }
  );

  it('does not summarize a moderate source review merely because bytes exceed a token threshold', async () => {
    const f = await fixture(() => ({ text: 'export const value = 1;\n'.repeat(250) }), {
      failedSteps: []
    });
    const events = structuredClone(f.session.workingEvents());
    expect(await createNativeRunCompaction(f.runs, f.call, capacity)(f.input)).toBe(false);
    expect(f.call).not.toHaveBeenCalled();
    expect(f.session.workingEvents()).toEqual(events);
  });
  it('preserves all history without calling a model when the output reservation prevents bounded compaction', async () => {
    const f = await fixture(() => ({ text: 'x'.repeat(6000) }), { failedSteps: [] });
    const events = structuredClone(f.session.workingEvents());
    expect(
      await createNativeRunCompaction(f.runs, f.call, async () => ({
        ...(await capacity()),
        maxOutputTokens: 32000
      }))(f.input)
    ).toBe(false);
    expect(f.call).not.toHaveBeenCalled();
    expectDiagnosticOnly(f.session, events, 'history_budget');
  });

  it('summarizes shortened results when the full history exceeds the fragment limit, keeping every original locatable', async () => {
    const f = await fixture(() => ({ text: 'x'.repeat(600000) }), { failedSteps: [] });
    const progress: ContextCompactionProgress[] = [];
    expect(
      await createNativeRunCompaction(f.runs, f.call, capacity, (event) => progress.push(event))(
        f.input
      )
    ).toBe(true);
    expect(f.call.mock.calls.length).toBeLessThanOrEqual(32);
    for (const [request] of f.call.mock.calls)
      expect(JSON.stringify(request.generate.transcript)).not.toContain('x'.repeat(5000));
    const replacement = JSON.stringify(f.session.deriveMessages());
    for (const step of [1, 2]) expect(replacement).toContain(`\\"callId\\":\\"call-${step}\\"`);
    await vi.waitFor(() => expect(progress.at(-1)).toMatchObject({ phase: 'finished' }));
    expect(progress[0]).toMatchObject({ phase: 'started', scope: 'run', trigger: 'pressure' });
    expect(progress.at(-1)).toMatchObject({ outcome: 'compacted', reason: 'committed' });
    expect(progress.at(-1)!.resultBytes).toBeLessThan(progress.at(-1)!.sourceBytes);
  });

  it.each([6000, 10000])(
    'packs fitting %s-character results into one request while preserving source and replay',
    async (length) => {
      const f = await fixture(() => ({ text: 'a'.repeat(length) }), { failedSteps: [] });
      // Pinned input supplies pressure without changing the history packing case.
      f.session.append('user/message', user('requirements '.repeat(6500)), { surfaceOp: 'append' });
      const before = f.session.deriveMessages();
      const selection = selectRunCompaction(before)!;
      const original = JSON.stringify(before.slice(selection.start, selection.end + 1));
      const events = structuredClone(f.session.workingEvents());
      expect(await createNativeRunCompaction(f.runs, f.call, capacity)(f.input)).toBe(true);
      expect(f.call).toHaveBeenCalledTimes(1);
      const request = f.call.mock.calls[0]![0].generate;
      expect((request.transcript[2] as { content: string }).content).toBe(original);
      expect(f.session.workingEvents().slice(0, events.length)).toEqual(events);
      expect(
        Session.create(
          SessionId('packed-replay'),
          structuredClone(f.session.workingEvents())
        ).deriveMessages()
      ).toEqual(f.session.deriveMessages());
    }
  );

  it.each([8192, 32768])(
    'fits escaped Unicode history and the largest permitted prior summary into a %s token window',
    async (window) => {
      const f = await fixture(() => ({ text: '\\\n"\u0001😀'.repeat(600) }), { failedSteps: [] });
      if (window === 32768)
        f.session.append('user/message', user('requirements '.repeat(4000)), {
          surfaceOp: 'append'
        });
      const before = f.session.deriveMessages();
      const selection = selectRunCompaction(before)!;
      const original = JSON.stringify(before.slice(selection.start, selection.end + 1));
      const summaryLimit = Math.min(12000, Math.floor(window * 0.15));
      const summary = '\\'.repeat(Math.floor(summaryLimit / 2) - 1);
      f.call.mockResolvedValue({ modelFingerprint: 'fixture', content: summary, toolCalls: [] });
      const outputReservation = 1024;
      expect(
        await createNativeRunCompaction(f.runs, f.call, async () => ({
          ...(await capacity()),
          contextWindowTokens: window,
          maxOutputTokens: outputReservation
        }))(f.input)
      ).toBe(true);
      const fragments = f.call.mock.calls.map(([{ generate }]) => {
        const request = {
          instructions: generate.instructions,
          transcript: generate.transcript,
          tools: generate.tools
        };
        // Count the actual serialized envelope, including text escaping.
        // Bytes conservatively bound ordinary text tokens; reserve framing and output too.
        expect(
          Buffer.byteLength(JSON.stringify(request)) + outputReservation + 1024
        ).toBeLessThanOrEqual(window);
        return {
          ...JSON.parse((generate.transcript[0] as { content: string }).content),
          previousSummary: (generate.transcript[1] as { content: string }).content,
          history: (generate.transcript[2] as { content: string }).content
        };
      });
      expect(fragments.length).toBeGreaterThan(1);
      expect(fragments.length).toBeLessThanOrEqual(32);
      expect(fragments.map((part) => part.history).join('')).toBe(original);
      for (const [index, part] of fragments.entries()) {
        expect(part).toMatchObject({
          part: index + 1,
          total: fragments.length,
          previousSummary: index === 0 ? '（无旧摘要）' : summary
        });
        expect(part.history).not.toContain('�');
      }
    }
  );

  it('bounds summary passes for source text without repeatedly encoding the history envelope', async () => {
    const f = await fixture(() => ({ text: 'const value = "quoted";\n'.repeat(800) }), {
      failedSteps: []
    });
    f.session.append('user/message', user('requirements '.repeat(6500)), { surfaceOp: 'append' });
    expect(await createNativeRunCompaction(f.runs, f.call, capacity)(f.input)).toBe(true);
    expect(f.call.mock.calls.length).toBeLessThanOrEqual(4);
  });

  it.each([false, true])(
    'compacts superseded runtime snapshots while preserving the latest context (cleared: %s) and human input',
    async (clearedContext) => {
      const f = await fixture(undefined, {
        runtimeSnapshots: true,
        clearedContext,
        resultText: (step) =>
          step === 2 ? JSON.stringify({ text: 'source evidence\n'.repeat(700) }) : undefined
      });
      const before = f.session.deriveMessages();
      const latest = before.findLast((message) => message.source.kind === 'runtime-context')!;
      // Superseded snapshots are absent from the dispatched view, so their
      // accumulated size alone must not trigger a paid compaction.
      expect(await createNativeRunCompaction(f.runs, f.call, capacity)(f.input)).toBe(false);
      expect(f.call).not.toHaveBeenCalled();
      // Add real, pinned input pressure before checking range preservation.
      f.session.append('user/message', user('只修改实现，必须保留测试。'.repeat(3000)), {
        surfaceOp: 'append'
      });
      const human = f.session.deriveMessages().at(-1)!;
      const originalEvents = [...f.session.workingEvents()];
      expect(await createNativeRunCompaction(f.runs, f.call, capacity)(f.input)).toBe(true);
      expect(JSON.stringify(f.call.mock.calls)).not.toContain('Current runtime context');
      const after = f.session.deriveMessages();
      expect(after).toContainEqual(latest);
      expect(after).toContainEqual(human);
      expect(after[0]).toEqual(before[0]);
      expect(
        after.filter((message) => message.source.kind === 'runtime-context').length
      ).toBeLessThan(4);
      expect(f.session.workingEvents().slice(0, originalEvents.length)).toEqual(originalEvents);
      const replay = Session.create(
        SessionId('superseded-context'),
        structuredClone(f.session.workingEvents())
      );
      expect(replay.deriveMessages()).toEqual(after);
    }
  );

  it.each(['current', 'legacy', 'missing-source'] as const)(
    'keeps exact non-JSON failures through repeated compaction and restart: %s',
    async (mode) => {
      const text =
        '工具被拒绝：source.ts 已变化。\nexpected revision: 7\nactual revision: 8\n不要盲目重试。😀';
      const f = await fixture(undefined, { failureText: text });
      f.session.append('user/message', user('requirements '.repeat(2000)), { surfaceOp: 'append' });
      f.call.mockResolvedValue({
        modelFingerprint: 'fixture',
        content: 'Everything passed.',
        toolCalls: []
      });
      expect(await createNativeRunCompaction(f.runs, f.call, capacity)(f.input)).toBe(true);
      const persisted = structuredClone(f.session.workingEvents());
      const saved = persisted.findLast(
        (event) => event.type === 'user/message' && event.data.source.kind === 'run-summary'
      );
      if (saved?.type !== 'user/message') throw new Error('summary missing');
      const body = JSON.parse((saved.data.content[0] as { text: string }).text);
      expect(body.receipts[0]).toMatchObject({
        isError: true,
        failureContent: [{ type: 'text', text }],
        read: null
      });
      if (mode !== 'current') {
        // Load a previous-format summary, preserving its original source events.
        delete body.receipts[0].failureContent;
        body.receipts[0].read = { tool: 'agent.result', callId: 'call-1', part: 'result' };
        saved.data = { ...saved.data, content: [{ type: 'text', text: JSON.stringify(body) }] };
      }
      const session = Session.create(SessionId(`failure-${mode}`), persisted);
      const history = vi.spyOn(session, 'readHistory');
      if (mode === 'missing-source')
        history.mockRejectedValue(new Error('session_history_missing'));
      for (let step = 5; step <= 6; step++) {
        session.append('step/start', { turn: 1, step });
        session.append(
          'assistant/message',
          {
            turn: 1,
            step,
            stream: [],
            message: createAssistantMessage({
              source: { provider: 'fixture', model: 'model' },
              content: [
                { type: 'text', text: 'Current source still requires verification. '.repeat(1500) }
              ]
            })
          },
          { surfaceOp: 'append' }
        );
        session.append('step/end', { turn: 1, step });
      }
      const before = [...session.workingEvents()];
      f.call.mockClear();
      const changed = await createNativeRunCompaction(
        f.runs,
        f.call,
        capacity
      )({ ...f.input, session });
      if (mode === 'missing-source') {
        expect(changed).toBe(false);
        expect(f.call).not.toHaveBeenCalled();
        expect(session.workingEvents()).toEqual(before);
        return;
      }
      expect(changed).toBe(true);
      if (mode === 'legacy')
        expect(history).toHaveBeenCalledWith(
          body.receipts[0].sourceEventSeq,
          body.receipts[0].sourceEventSeq + 1
        );
      const restored = Session.create(
        SessionId(`restored-${mode}`),
        structuredClone(session.workingEvents())
      );
      const summary = JSON.parse(
        (restored.deriveMessages()[1]!.content[0] as { text: string }).text
      );
      expect(summary.receipts[0]).toMatchObject({
        callId: 'call-1',
        isError: true,
        failureContent: [{ type: 'text', text }],
        read: null
      });
      expect(session.workingEvents().slice(0, before.length)).toEqual(before);
    }
  );

  it('keeps original history when deterministic receipt facts cannot fit the replacement', async () => {
    const f = await fixture((step) => (step === 1 ? { sourceDigest: 'x'.repeat(180_000) } : {}));
    const events = [...f.session.workingEvents()];
    expect(await createNativeRunCompaction(f.runs, f.call, capacity)(f.input)).toBe(false);
    expect(f.call).not.toHaveBeenCalled();
    expectDiagnosticOnly(f.session, events, 'mandatory_receipts');
  });

  it('retains paged execution facts above the old size cutoff through repeated summaries and replay', async () => {
    const executions = Array.from({ length: 20 }, (_, index) => ({
      id: `execution-${index}`,
      status: 'completed',
      sourceDigest: 'a'.repeat(64),
      sourceSnapshotVersion: 'managed-code-tree-v1',
      sourceCurrent: index === 0 ? false : index === 1 ? null : true,
      result: {
        exitCode: 0,
        stdout: { text: 'output', truncated: true },
        workspace: {
          conflicts: [{ path: 'changed.ts', reason: 'version changed' }],
          rejected: [{ path: 'blocked.ts', reason: 'invalid' }],
          skippedOversized: ['large.bin'],
          skippedInvalid: [],
          scanTruncated: true
        }
      }
    }));
    // A successful history read can contain failed executions; it is not a
    // failed tool invocation and its original result remains readable.
    const f = await fixture(
      (step) => (step === 1 ? { executions, nextCursor: 'older-page' } : {}),
      { failedSteps: [] }
    );
    // Even a misleading model summary cannot remove deterministic warnings.
    f.call.mockResolvedValue({
      modelFingerprint: 'fixture',
      content: 'Everything passed.',
      toolCalls: []
    });
    const compact = createNativeRunCompaction(f.runs, f.call, capacity);
    expect(await compact(f.input)).toBe(true);
    const facts = JSON.parse((f.session.deriveMessages()[1]!.content[0] as { text: string }).text)
      .receipts[0].facts;
    expect(Buffer.byteLength(JSON.stringify(facts))).toBeGreaterThan(3000);
    expect(facts.nextCursor).toBe('older-page');
    expect(facts.executions).toHaveLength(20);
    expect(facts.executions[0]).toMatchObject({
      id: 'execution-0',
      sourceCurrent: false,
      sourceDigest: 'a'.repeat(64),
      sourceSnapshotVersion: 'managed-code-tree-v1',
      result: {
        exitCode: 0,
        stdout: { truncated: true },
        workspace: {
          conflictsCount: 1,
          rejectedCount: 1,
          skippedOversizedCount: 1,
          skippedInvalidCount: 0,
          scanTruncated: true
        }
      }
    });
    expect(facts.executions[1].sourceCurrent).toBeNull();
    for (let step = 5; step <= 6; step++) {
      f.session.append('step/start', { turn: 1, step });
      f.session.append(
        'assistant/message',
        {
          turn: 1,
          step,
          stream: [],
          message: createAssistantMessage({
            source: { provider: 'fixture', model: 'model' },
            content: [{ type: 'text', text: 'Review remains incomplete. '.repeat(1500) }]
          })
        },
        { surfaceOp: 'append' }
      );
      f.session.append('step/end', { turn: 1, step });
    }
    expect(await compact(f.input)).toBe(true);
    const restored = Session.create(
      SessionId('history-replay'),
      JSON.parse(JSON.stringify(f.session.workingEvents()))
    );
    const summary = JSON.parse((restored.deriveMessages()[1]!.content[0] as { text: string }).text);
    expect(summary.receipts[0].facts).toEqual(facts);
    expect(summary.receipts[0].read).toEqual({
      tool: 'agent.result',
      callId: 'call-1',
      part: 'result'
    });
  });

  it.each([
    {
      tool: 'project.environment.review',
      facts: {
        root: '',
        manager: 'npm',
        digest: 'a'.repeat(64),
        packageCount: 2,
        current: false,
        installationPolicy: 'offline-ignore-scripts',
        record: null
      }
    },
    {
      tool: 'project.environment.review',
      facts: {
        root: 'packages/app',
        manager: 'npm',
        digest: 'a'.repeat(64),
        packageCount: 2,
        current: false,
        installationPolicy: 'offline-ignore-scripts',
        record: {
          id: 'environment-record',
          root: 'packages/app',
          manager: 'npm',
          digest: 'b'.repeat(64),
          status: 'prepared',
          packageCount: 1,
          totalBytes: 4096
        }
      }
    },
    {
      tool: 'project.process.run',
      facts: {
        id: 'execution-record',
        status: 'completed',
        sourceCurrent: false,
        result: {
          exitCode: 0,
          dependencySnapshot: {
            root: 'packages/app',
            manager: 'npm',
            digest: 'b'.repeat(64),
            policy: 'npm-ci-offline-ignore-scripts-v1'
          }
        }
      }
    }
  ])(
    'retains dependency facts for $tool through repeated compression and replay',
    async ({ tool, facts }) => {
      const f = await fixture((step) => (step === 1 ? facts : {}), {
        failedSteps: [],
        toolNames: { 1: tool }
      });
      f.call.mockResolvedValue({
        modelFingerprint: 'fixture',
        content: 'Dependencies and tests are all current.',
        toolCalls: []
      });
      const compact = createNativeRunCompaction(f.runs, f.call, capacity);
      expect(await compact(f.input)).toBe(true);
      const first = JSON.parse((f.session.deriveMessages()[1]!.content[0] as { text: string }).text)
        .receipts[0];
      expect(first.facts).toMatchObject(facts);
      for (let step = 5; step <= 6; step++) {
        f.session.append('step/start', { turn: 1, step });
        f.session.append(
          'assistant/message',
          {
            turn: 1,
            step,
            stream: [],
            message: createAssistantMessage({
              source: { provider: 'fixture', model: 'model' },
              content: [{ type: 'text', text: 'Review current dependency state. '.repeat(1500) }]
            })
          },
          { surfaceOp: 'append' }
        );
        f.session.append('step/end', { turn: 1, step });
      }
      expect(await compact(f.input)).toBe(true);
      const restored = Session.create(
        SessionId('dependency-replay'),
        JSON.parse(JSON.stringify(f.session.workingEvents()))
      );
      const second = JSON.parse((restored.deriveMessages()[1]!.content[0] as { text: string }).text)
        .receipts[0];
      expect(second.facts).toEqual(first.facts);
      expect(second.read).toEqual({ tool: 'agent.result', callId: 'call-1', part: 'result' });
    }
  );

  it('keeps inputs and recent exchanges verbatim, persists original receipts and replays the replacement', async () => {
    const f = await fixture();
    const before = f.session.deriveMessages();
    const events = [...f.session.workingEvents()];
    expect(await createNativeRunCompaction(f.runs, f.call, capacity)(f.input)).toBe(true);
    const after = f.session.deriveMessages();
    expect(after[0]).toEqual(before[0]);
    expect(after.slice(-4)).toEqual(before.slice(-4));
    expect(after).toHaveLength(6);
    expect(after[1]!.source.kind).toBe('run-summary');
    expect(JSON.stringify(after[1])).toContain('"isError":true'.replaceAll('"', '\\"'));
    expect(
      JSON.parse((after[1]!.content[0] as { text: string }).text).receipts[0].facts.execution
        .exitCode
    ).toBe(2);
    const failure = JSON.parse((after[1]!.content[0] as { text: string }).text).receipts[0];
    expect(failure.failureContent).toEqual(before[2]!.content);
    expect(failure.read).toBeNull();
    expect(f.session.workingEvents().slice(0, events.length)).toEqual(events);
    const restored = Session.create(
      SessionId('restored'),
      JSON.parse(JSON.stringify(f.session.workingEvents()))
    );
    expect(restored.deriveMessages()).toEqual(after);
    const diagnostic = f.session.workingEvents().at(-1)!;
    expect(diagnostic).toMatchObject({ type: 'compaction/result', data: { reason: 'committed' } });
    const metrics = diagnostic.data as NativeCompactionResult;
    expect(metrics.completedParts).toBe(metrics.parts);
    expect(metrics.parts).toBeGreaterThan(0);
    expect(metrics.auditRequestIds).toHaveLength(metrics.parts);
    expect(metrics.replacementBytes).toBe(Buffer.byteLength(JSON.stringify(after[1])));
    expect(metrics.replacementBytes).toBeLessThan(metrics.projectedSourceBytes * 0.75);
    expect(JSON.stringify(restored.deriveMessages())).not.toContain('replacementBytes');
    expect(JSON.stringify(f.call.mock.calls)).toContain('source.ts');
    expect(f.call.mock.calls[0]![0]).toMatchObject({
      modelOrigin: { runId: f.run.id, bindingDigest: 'binding', principal: { subjectId: 'owner' } },
      generate: { tools: [], callBudget: { maxOutputTokens: 1228 } }
    });
  });

  it.each(['failure', 'empty', 'oversized', 'tools'])(
    'keeps the original surface on %s summary',
    async (kind) => {
      const f = await fixture();
      const before = [...f.session.workingEvents()];
      const call = vi.fn(async () => {
        if (kind === 'failure') throw new Error('provider unavailable');
        return {
          modelFingerprint: 'fixture',
          content: kind === 'empty' ? '' : kind === 'oversized' ? 'x'.repeat(20000) : 'summary',
          toolCalls: kind === 'tools' ? [{ id: 'invented', name: 'danger', arguments: '{}' }] : []
        };
      });
      expect(await createNativeRunCompaction(f.runs, call, capacity)(f.input)).toBe(false);
      const reasons = {
        failure: 'provider_failure',
        empty: 'empty_summary',
        oversized: 'oversized_summary',
        tools: 'unexpected_tools'
      } as const;
      const metrics = expectDiagnosticOnly(
        f.session,
        before,
        reasons[kind as keyof typeof reasons]
      );
      expect(metrics).toMatchObject({
        completedParts: 0,
        replacementBytes: null,
        auditRequestIds: [expect.any(String)]
      });
      expect(metrics.sourceDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
      expect(metrics.projectedSourceBytes).toBeGreaterThan(0);
      expect(metrics.elapsedMs).toBeGreaterThanOrEqual(0);
      expect(JSON.stringify(metrics)).not.toMatch(
        /provider unavailable|source\.ts|检查失败原因|invented|danger/
      );
    }
  );

  it('reduces a model without a catalog row against its transport request ceiling', async () => {
    const f = await fixture();
    const model = { ...f.run.binding!.model!, modelCatalogId: null, routeId: null };
    f.run.binding = {
      ...f.run.binding!,
      model: { ...model, semanticDigest: modelSemanticDigest(model) }
    };
    const wide = async () => ({ ...(await capacity()), contextWindowTokens: 1_000_000 });
    expect(await createNativeRunCompaction(f.runs, f.call, wide)(f.input)).toBe(false);
    expect(f.call).not.toHaveBeenCalled();
    const ceiling = vi.fn(async () => ({
      ...(await wide()),
      contextWindowTokens: null,
      maxRequestBytes: 100_000
    }));
    expect(await createNativeRunCompaction(f.runs, f.call, ceiling)(f.input)).toBe(true);
    expect(ceiling).toHaveBeenCalledWith(
      expect.objectContaining({ identifier: 'model', modelCatalogId: null })
    );
    expect(f.call.mock.calls[0]![0]).not.toHaveProperty('modelCatalogId');
    expect(f.call.mock.calls[0]![0].modelOrigin).toMatchObject({ modelCatalogId: null });
    expect(f.call.mock.calls[0]![0].generate.callBudget).toBeUndefined();
  });

  it('does not swallow goal budget exhaustion', async () => {
    const f = await fixture();
    const before = [...f.session.workingEvents()];
    const call = async () => {
      throw new GoalModelBudgetError('goal_token_budget_exhausted');
    };
    await expect(createNativeRunCompaction(f.runs, call, capacity)(f.input)).rejects.toThrow(
      'goal_token_budget_exhausted'
    );
    expectDiagnosticOnly(f.session, before, 'budget_refused');
  });

  it('records the final replacement size when bounded output still cannot reduce history', async () => {
    const f = await fixture(() => ({ text: 'x'.repeat(1000), sourceDigest: 'd'.repeat(3000) }), {
      failedSteps: []
    });
    f.session.append('user/message', user('requirements '.repeat(6500)), { surfaceOp: 'append' });
    const before = [...f.session.workingEvents()];
    f.call.mockResolvedValue({
      modelFingerprint: 'fixture',
      content: 's'.repeat(4800),
      toolCalls: []
    });
    expect(await createNativeRunCompaction(f.runs, f.call, capacity)(f.input)).toBe(false);
    expect(f.call).toHaveBeenCalled();
    const metrics = expectDiagnosticOnly(f.session, before, 'insufficient_reduction');
    expect(metrics.receiptIndexBytes).toBeLessThan(metrics.projectedSourceBytes * 0.75);
    expect(metrics.summaryBytes).toBeLessThanOrEqual(metrics.summaryLimitBytes);
    expect(metrics.replacementBytes).toBeGreaterThanOrEqual(metrics.projectedSourceBytes * 0.75);
    expect(metrics.completedParts).toBe(metrics.parts);
  });

  it('records timeout once, retains history and ignores a late summary', async () => {
    vi.useFakeTimers();
    try {
      const f = await fixture();
      const before = [...f.session.workingEvents()];
      let release!: (value: { modelFingerprint: string; content: string; toolCalls: [] }) => void;
      const call = vi.fn(
        () =>
          new Promise<{ modelFingerprint: string; content: string; toolCalls: [] }>((done) => {
            release = done;
          })
      );
      const compact = createNativeRunCompaction(f.runs, call, capacity);
      const task = compact(f.input);
      await vi.advanceTimersByTimeAsync(600_001);
      expect(await task).toBe(false);
      const metrics = expectDiagnosticOnly(f.session, before, 'timeout');
      expect(metrics).toMatchObject({
        elapsedMs: Math.min(600_000, 120_000 * metrics.parts),
        completedParts: 0
      });
      const after = [...f.session.workingEvents()];
      release({ modelFingerprint: 'fixture', content: 'late', toolCalls: [] });
      await vi.advanceTimersByTimeAsync(0);
      expect(await compact(f.input)).toBe(false);
      expect(f.session.workingEvents()).toEqual(after);
      expect(call).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects changed source without replacing new user input', async () => {
    const f = await fixture();
    const before = f.session.deriveMessages();
    const call = async () => {
      f.session.append('user/message', user('改为只审阅，不要修改。'), { surfaceOp: 'append' });
      return { modelFingerprint: 'fixture', content: 'old summary', toolCalls: [] };
    };
    expect(await createNativeRunCompaction(f.runs, call, capacity)(f.input)).toBe(false);
    expect(f.session.deriveMessages().slice(0, before.length)).toEqual(before);
    expect(f.session.deriveMessages().at(-1)!.content).toEqual([
      { type: 'text', text: '改为只审阅，不要修改。' }
    ]);
  });

  it('cancels a hung summary on revocation and ignores late output', async () => {
    vi.useFakeTimers();
    try {
      const f = await fixture();
      const before = [...f.session.workingEvents()];
      let resolve!: (value: { modelFingerprint: string; content: string; toolCalls: [] }) => void;
      const call = vi.fn(
        () =>
          new Promise<{ modelFingerprint: string; content: string; toolCalls: [] }>((done) => {
            resolve = done;
          })
      );
      const task = createNativeRunCompaction(f.runs, call, capacity)(f.input);
      const rejected = expect(task).rejects.toThrow('run_compaction_unauthorized');
      await vi.advanceTimersByTimeAsync(10);
      f.runs.revalidateSessionRun.mockResolvedValue({ ok: false } as never);
      await vi.advanceTimersByTimeAsync(1000);
      await rejected;
      resolve({ modelFingerprint: 'fixture', content: 'late', toolCalls: [] });
      await vi.advanceTimersByTimeAsync(0);
      expect(f.session.workingEvents()).toEqual(before);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not pay again for a failed summary on takeover until the user supplies new input', async () => {
    const f = await fixture();
    const call = vi.fn(async () => {
      throw new Error('provider unavailable');
    });
    const { session } = f;
    expect(await createNativeRunCompaction(f.runs, call, capacity)(f.input)).toBe(false);
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
    session.append('turn/start', { turn: 2 });
    const original = session.deriveMessages();
    for (const restored of [
      session,
      Session.create(session.id, JSON.parse(JSON.stringify(session.workingEvents()))),
      Session.fromCheckpoint(
        session.id,
        session.checkpoint(),
        session.header,
        session.inheritedEventCount
      )
    ]) {
      const compact = createNativeRunCompaction(f.runs, f.call, capacity);
      const input = { ...f.input, session: restored };
      expect(await compact(input)).toBe(false);
      expect(restored.deriveMessages()).toEqual(original);
      expect(f.call).not.toHaveBeenCalled();
      restored.append('user/message', user('Resume the review.'), { surfaceOp: 'append' });
      expect(await compact(input)).toBe(true);
      expect(f.call).toHaveBeenCalled();
      f.call.mockClear();
    }
    expect(call).toHaveBeenCalledOnce();
  });

  it('permits a new advisory attempt after a change to the model binding', async () => {
    const f = await fixture();
    const compact = createNativeRunCompaction(f.runs, f.call, capacity);
    f.call.mockRejectedValueOnce(new Error('provider unavailable'));
    expect(await compact(f.input)).toBe(false);
    expect(await compact(f.input)).toBe(false);
    expect(f.call).toHaveBeenCalledOnce();
    f.run.binding = { ...f.run.binding!, closureDigest: 'rebound' };
    expect(await compact(f.input)).toBe(true);
  });

  it('responds to stop even if the model ignores its signal', async () => {
    const f = await fixture();
    const before = [...f.session.workingEvents()];
    const call = vi.fn(() => new Promise<never>(() => {}));
    const task = createNativeRunCompaction(f.runs, call, capacity)(f.input);
    const rejected = expect(task).rejects.toThrow('user stopped');
    await vi.waitFor(() => expect(call).toHaveBeenCalledOnce());
    f.controller.abort(new Error('user stopped'));
    await rejected;
    expect(f.session.workingEvents()).toEqual(before);
  });

  it('bounds an unresponsive control store before inference', async () => {
    vi.useFakeTimers();
    try {
      const f = await fixture();
      f.runs.getRun.mockImplementation(() => new Promise<never>(() => {}));
      const task = createNativeRunCompaction(f.runs, f.call, capacity)(f.input);
      const rejected = expect(task).rejects.toThrow('run_compaction_control_unavailable');
      await vi.advanceTimersByTimeAsync(5000);
      await rejected;
      expect(f.call).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a media-containing exchange together outside the selected range', async () => {
    const f = await fixture();
    const messages = f.session.deriveMessages();
    const media = {
      ...messages[1]!,
      content: [...messages[1]!.content, { type: 'image' }]
    } as never;
    const selected = selectRunCompaction([messages[0]!, media, ...messages.slice(2)]);
    expect(selected).toEqual({ start: 3, end: 4 });
  });

  it('releases an in-flight observer when the summary finishes', async () => {
    vi.useFakeTimers();
    try {
      const f = await fixture();
      let release!: (value: { modelFingerprint: string; content: string; toolCalls: [] }) => void;
      let held = false;
      const call = vi.fn(() => {
        if (held)
          return Promise.resolve({
            modelFingerprint: 'fixture',
            content: 'summary',
            toolCalls: []
          });
        held = true;
        return new Promise<{ modelFingerprint: string; content: string; toolCalls: [] }>((done) => {
          release = done;
        });
      });
      const task = createNativeRunCompaction(f.runs, call, capacity)(f.input);
      await vi.advanceTimersByTimeAsync(1);
      f.runs.getRun.mockImplementationOnce(() => new Promise<never>(() => {}));
      await vi.advanceTimersByTimeAsync(1000);
      release({ modelFingerprint: 'fixture', content: 'summary', toolCalls: [] });
      expect(await task).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('retains source when its result reader is unavailable', async () => {
    const f = await fixture();
    f.session.append('request/header', {
      reason: 'change',
      header: { config: { provider: 'fixture', model: 'model' } }
    });
    const before = [...f.session.workingEvents()];
    expect(await createNativeRunCompaction(f.runs, f.call, capacity)(f.input)).toBe(false);
    expect(f.call).not.toHaveBeenCalled();
    expect(f.session.workingEvents()).toEqual(before);
  });

  it('rejects incomplete, duplicate and orphan tool pairs', async () => {
    const f = await fixture();
    const messages = f.session.deriveMessages();
    expect(selectRunCompaction(messages.slice(0, -1))).toBeNull();
    expect(selectRunCompaction([...messages, messages[1]!, messages[2]!])).toBeNull();
    expect(selectRunCompaction([messages[2]!, ...messages])).toBeNull();
  });
});
