import { describe, expect, it, vi } from 'vitest';
import type { ContextSection } from '@keeco/session';
import {
  createSessionAutoCompaction,
  sessionCompactionPlan,
  type SessionAutoCompactionInput
} from '../packages/execution-plane/src/session-auto-compaction.js';
import { sessionCompactionEvents } from '../packages/execution-plane/src/context-compaction-progress.js';

const section = (seq: number, role: ContextSection['role'], text: string): ContextSection => ({
  seq,
  role,
  text,
  sourceItemId: `item:${seq}`,
  inputId: null,
  runId: null,
  adoptedByRequest: null
});
function input(sections: ContextSection[]): SessionAutoCompactionInput {
  return {
    snapshot: {
      sections,
      digest: 'source',
      accounting: {
        inputs: { included: 0, droppedByBudget: 0 },
        agent: { included: 0, droppedByBudget: 0 },
        notices: 0,
        summaries: 0,
        compactedThroughSeq: 0
      }
    },
    principal: {
      tenantId: 'tenant',
      subject: { kind: 'user', id: 'user' }
    } as SessionAutoCompactionInput['principal'],
    model: {
      identifier: 'model',
      modelCatalogId: 'catalog',
      semanticDigest: 'sealed'
    } as SessionAutoCompactionInput['model'],
    prompt: '继续当前任务',
    sessionId: 'session',
    validate: vi.fn(async () => {}),
    persist: vi.fn(async () => {})
  };
}
const capacity = async () => ({
  modelId: 'catalog',
  routeId: 'route',
  protocol: 'openai.chat',
  upstreamModelId: 'model',
  contextWindowTokens: 32_768,
  maxOutputTokens: 8_192
});
const history = () => [
  section(1, 'input', '创建智能体'),
  section(2, 'notice', '实际测试失败；草稿 draft-id；'.repeat(5000)),
  section(3, 'input', '只修复失败的智能体'),
  section(4, 'agent', '尚未发布')
];

describe('session automatic compaction', () => {
  it('defers a paid summary in the middle band while accounting for the output reservation', () => {
    const sections = [section(1, 'input', 'x'.repeat(72000)), section(2, 'input', 'next')];
    expect(sessionCompactionPlan(sections, 32768, 'recall', undefined, 2048)).toBeNull();
    expect(sessionCompactionPlan(sections, 32768, 'recall', undefined, 12000)).not.toBeNull();
  });

  it('does not treat serialized bytes as tokens when planning automatic pressure', () => {
    for (const text of ['x'.repeat(40_000), '汉🙂\\"'.repeat(4_000)]) {
      const sections = [section(1, 'input', text), section(2, 'input', '继续')];
      expect(sessionCompactionPlan(sections, 32_768, '继续')).toBeNull();
    }
    expect(
      sessionCompactionPlan(
        [section(1, 'input', '汉🙂\\"'.repeat(12_000)), section(2, 'input', '继续')],
        32_768,
        '继续'
      )
    ).not.toBeNull();
  });
  it('uses one safe request for history that fits after reserving summary and output', async () => {
    const request = input([section(1, 'input', 'x'.repeat(70_000))]);
    request.trigger = 'manual';
    const calls: Parameters<Parameters<typeof createSessionAutoCompaction>[0]>[0][] = [];
    await createSessionAutoCompaction(
      async (args) => {
        calls.push(args);
        return { content: '历史事实', modelFingerprint: 'sealed' };
      },
      async () => ({ ...(await capacity()), contextWindowTokens: 128_000 })
    )(request);
    expect(calls).toHaveLength(1);
    expect(
      Buffer.byteLength(
        JSON.stringify({
          instructions: calls[0]!.generate.instructions,
          transcript: calls[0]!.generate.transcript,
          tools: calls[0]!.generate.tools
        })
      )
    ).toBeLessThan(128_000 - 8_192);
  });
  it('bounds escaped multilingual history and prior summaries without losing source text', async () => {
    const source = section(1, 'input', '汉🙂\n\t\\"\u0000'.repeat(6_000));
    const request = input([source]);
    request.trigger = 'manual';
    const original = structuredClone(request.snapshot);
    const fragments: string[] = [];
    await createSessionAutoCompaction(async ({ generate }) => {
      const payload = {
        instructions: generate.instructions,
        transcript: generate.transcript,
        tools: generate.tools
      };
      expect(Buffer.byteLength(JSON.stringify(payload))).toBeLessThan(32_768 - 8_192);
      expect(generate.transcript.at(-1)).toMatchObject({
        role: 'user',
        content: expect.stringContaining('历史资料到此结束')
      });
      fragments.push(String((generate.transcript[2] as { content: string }).content));
      return { content: '汉🙂\\"'.repeat(500), modelFingerprint: 'sealed' };
    }, capacity)(request);
    expect(fragments.length).toBeGreaterThan(1);
    expect(fragments.join('')).toBe(JSON.stringify(source) + '\n');
    expect(request.snapshot).toEqual(original);
    expect(request.persist).toHaveBeenCalledOnce();
  });
  it('defers a competing process without another inference call', async () => {
    const call = vi.fn();
    const release = vi.fn();
    const query = vi.fn(async () => ({ rows: [{ acquired: false }] }));
    const pool = { connect: async () => ({ query, release }) } as never;
    expect(await createSessionAutoCompaction(call, capacity, pool)(input(history()))).toEqual({
      pending: true
    });
    expect(call).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledOnce();
  });
  it('holds the session lock through persistence and releases it on model failure', async () => {
    const operations: string[] = [];
    const pool = {
      connect: async () => ({
        query: async (sql: string) => {
          operations.push(sql.includes('try_advisory') ? 'lock' : 'unlock');
          return { rows: [{ acquired: true }] };
        },
        release: () => {
          operations.push('release');
        }
      })
    } as never;
    const request = input(history());
    request.persist = async () => {
      operations.push('persist');
    };
    await createSessionAutoCompaction(
      async () => ({ content: '未发布，草稿保留。', modelFingerprint: 'sealed' }),
      capacity,
      pool
    )(request);
    expect(operations).toEqual(['lock', 'persist', 'unlock', 'release']);
    operations.length = 0;
    await expect(
      createSessionAutoCompaction(
        async () => {
          throw new Error('provider failed');
        },
        capacity,
        pool
      )(request)
    ).rejects.toThrow('provider failed');
    expect(operations).toEqual(['lock', 'unlock', 'release']);
  });
  it.each(['manual', undefined] as const)(
    'uses normal accounting without a published window (%s)',
    async (trigger) => {
      const request = { ...input(history()), ...(trigger ? { trigger } : {}) };
      const call = vi.fn(async (args) => {
        expect(args.generate.callBudget).toBeUndefined();
        return { content: '已记录用户目标。', modelFingerprint: 'm' };
      });
      await createSessionAutoCompaction(call, async () => ({
        ...(await capacity()),
        contextWindowTokens: null,
        maxRequestBytes: 100_000
      }))(request);
      expect(call).toHaveBeenCalled();
      expect(request.persist).toHaveBeenCalledOnce();
    }
  );
  it('skips compaction when the window cannot plan safely instead of refusing the input', async () => {
    const call = vi.fn();
    const tiny = async () => ({
      modelId: 'catalog',
      routeId: 'route',
      protocol: 'openai.chat',
      upstreamModelId: 'model',
      contextWindowTokens: 4_096,
      maxOutputTokens: 4_096
    });
    // run-14 lesson: a throw here becomes a TERMINAL refusal of the user's
    // input, and retrying can never succeed — the history only grows.
    expect(await createSessionAutoCompaction(call, tiny)(input(history()))).toBeNull();
    expect(call).not.toHaveBeenCalled();
  });
  it('skips compaction when the history exceeds the 64-chunk pass bound', async () => {
    const call = vi.fn();
    const huge = [
      section(1, 'input', '创建智能体'),
      section(2, 'notice', 'x'.repeat(2_000_000)),
      section(3, 'input', '继续当前任务')
    ];
    expect(await createSessionAutoCompaction(call, capacity)(input(huge))).toBeNull();
    expect(call).not.toHaveBeenCalled();
  });
  it('leaves small histories intact and preserves the latest complete turn in large histories', () => {
    expect(sessionCompactionPlan([section(1, 'input', '你好')], 32_768, '继续')).toBeNull();
    const plan = sessionCompactionPlan(history(), 32_768, '继续')!;
    expect(plan.throughSeq).toBe(2);
    expect(plan.covered.map((s) => s.seq)).toEqual([1, 2]);
  });
  it('does not silently discard media or compact an only turn', () => {
    expect(sessionCompactionPlan(history().slice(0, 2), 32_768, '')).toBeNull();
    const sections = history();
    sections[1] = { ...sections[1]!, contentParts: [{ type: 'image', url: 'test' }] as never };
    expect(sessionCompactionPlan(sections, 32_768, '')).toBeNull();
  });
  it('includes inherited fork history and an existing summary at event zero', () => {
    const sections = [section(0, 'summary', '原有目标和失败事实'), ...history()];
    expect(sessionCompactionPlan(sections, 32_768, '')!.covered[0]?.text).toBe(
      '原有目标和失败事实'
    );
  });
  it('chunks all historical text, pins the model and principal, and keeps summaries untrusted', async () => {
    const call = vi.fn(async () => ({
      content: '智能体测试失败，待修复；草稿 draft-id，未发布。',
      modelFingerprint: 'sealed'
    }));
    const request = input(history());
    const original = structuredClone(request.snapshot);
    const result = await createSessionAutoCompaction(call, capacity)(request);
    expect(result).toMatchObject({ throughSeq: 2, modelId: 'catalog' });
    expect(call.mock.calls.length).toBeGreaterThan(1);
    const calls = call.mock.calls as unknown as Array<
      [
        Parameters<
          ReturnType<
            typeof import('../packages/execution-plane/src/model-governance.js').createGovernedAdHocModelCall
          >
        >[0]
      ]
    >;
    const assembled = calls
      .map(([args]) => {
        expect(args.expectedModelFingerprint).toBe('sealed');
        expect(args.modelCatalogId).toBe('catalog');
        expect(args.generate.callBudget?.outputReservationTokens).toBe(8192);
        expect(args.tenantId).toBe('tenant');
        expect(args.userId).toBe('user');
        expect(args.generate.tools).toEqual([]);
        expect(args.generate.auditRequestId).toMatch(/^[0-9a-f-]{36}$/);
        expect(
          Buffer.byteLength(
            JSON.stringify({
              instructions: args.generate.instructions,
              transcript: args.generate.transcript,
              tools: args.generate.tools
            })
          )
        ).toBeLessThan(32_768 - 8_192);
        return (args.generate.transcript[2] as { content: string }).content;
      })
      .join('');
    expect(assembled).toBe(
      history()
        .slice(0, 2)
        .map((s) => JSON.stringify(s) + '\n')
        .join('')
    );
    expect(request.snapshot).toEqual(original);
    expect(request.validate).toHaveBeenCalled();
  });
  it('stops before model dispatch when source authorization changes', async () => {
    const call = vi.fn();
    const request = input(history());
    request.validate = async () => {
      throw new Error('revoked');
    };
    await expect(createSessionAutoCompaction(call, capacity)(request)).rejects.toThrow('revoked');
    expect(call).not.toHaveBeenCalled();
  });
  it('reports each reduction as a started phase followed by its outcome, as timeline rows', async () => {
    type Row = {
      itemId: string;
      type: string;
      payload: { status: string; compaction: Record<string, unknown> };
    };
    const appended: Row[] = [];
    const observe = sessionCompactionEvents({
      appendEvents: (async (_scope: unknown, _session: unknown, events: Row[]) => {
        appended.push(...events);
      }) as never
    });
    const run = async (content: string) => {
      const call = vi.fn(async () => ({ content, modelFingerprint: 'sealed' })) as never;
      return createSessionAutoCompaction(
        call,
        capacity,
        undefined,
        undefined,
        observe
      )(input(history())).catch(() => null);
    };
    const phases = (phase: string) =>
      appended.filter((event) => event.payload.compaction.phase === phase);
    expect(await run('目标：修复智能体；测试失败，尚未发布。')).not.toBeNull();
    expect(await run('')).toBeNull();
    await vi.waitFor(() => expect(phases('finished')).toHaveLength(2));
    expect(appended.every((event) => event.type === 'context.compaction')).toBe(true);
    const [succeeded, failed] = phases('finished');
    expect(phases('started').map((event) => event.itemId)).toEqual([
      succeeded!.itemId,
      failed!.itemId
    ]);
    expect(succeeded!.itemId).not.toBe(failed!.itemId);
    expect(phases('progress').length).toBeGreaterThan(0);
    expect(phases('progress').every((event) => event.payload.status === 'running')).toBe(true);
    expect(succeeded!.payload).toMatchObject({
      status: 'succeeded',
      compaction: { scope: 'session', trigger: 'pressure', outcome: 'compacted' }
    });
    expect(succeeded!.payload.compaction.resultBytes).toBeLessThan(
      succeeded!.payload.compaction.sourceBytes as number
    );
    expect(failed!.payload).toMatchObject({ status: 'failed', compaction: { outcome: 'failed' } });
    // The row reports sizes and outcome, never history or summary text.
    expect(JSON.stringify(appended)).not.toContain('draft-id');
    expect(JSON.stringify(appended)).not.toContain('修复智能体');
  });
  it('does not persist an empty or tool-calling summary', async () => {
    for (const response of [{ content: '' }, { content: '摘要', toolCalls: [{ id: 'call' }] }]) {
      const call = vi.fn(async () => ({ ...response, modelFingerprint: 'sealed' })) as never;
      await expect(createSessionAutoCompaction(call, capacity)(input(history()))).rejects.toThrow(
        '有效摘要'
      );
    }
  });
});

it('interrupts an in-flight summary on a persisted stop and never writes a late response', async () => {
  vi.useFakeTimers();
  try {
    let revoked = false;
    let finish!: (value: { content: string; modelFingerprint: string }) => void;
    let dispatchedSignal: AbortSignal | undefined;
    const call = vi.fn(async (args) => {
      dispatchedSignal = args.generate.signal;
      return new Promise<{ content: string; modelFingerprint: string }>((resolve) => {
        finish = resolve;
      });
    });
    const request = input(history());
    const original = structuredClone(request.snapshot);
    request.validateControl = vi.fn(async () => {
      if (revoked) throw new Error('session_auto_compaction_unauthorized');
    });
    const result = createSessionAutoCompaction(call, capacity)(request);
    const rejected = expect(result).rejects.toThrow('session_auto_compaction_unauthorized');
    await vi.advanceTimersByTimeAsync(0);
    expect(call).toHaveBeenCalledOnce();
    revoked = true;
    await vi.advanceTimersByTimeAsync(1_000);
    await rejected;
    expect(dispatchedSignal?.aborted).toBe(true);
    finish({ content: '过期摘要不得保存', modelFingerprint: 'sealed' });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(call).toHaveBeenCalledOnce();
    expect(request.persist).not.toHaveBeenCalled();
    expect(request.snapshot).toEqual(original);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});
it('bounds a stalled capacity lookup and propagates caller cancellation without inference', async () => {
  vi.useFakeTimers();
  try {
    for (const cancel of [true, false]) {
      const controller = new AbortController();
      const request = { ...input(history()), signal: controller.signal };
      const call = vi.fn();
      const slowCapacity = vi.fn(async () => new Promise<never>(() => {}));
      const running = createSessionAutoCompaction(call, slowCapacity)(request);
      const rejected = expect(running).rejects.toThrow(
        cancel ? 'caller stopped' : 'session_auto_compaction_timeout'
      );
      if (cancel) controller.abort(new Error('caller stopped'));
      else await vi.advanceTimersByTimeAsync(600_000);
      await rejected;
      expect(call).not.toHaveBeenCalled();
      expect(request.persist).not.toHaveBeenCalled();
    }
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});
it('serializes control checks and cleans the watcher after successful persistence', async () => {
  vi.useFakeTimers();
  try {
    let finish!: (value: { content: string; modelFingerprint: string }) => void;
    let completeCheck!: () => void;
    let checks = 0;
    const request = input([section(1, 'input', 'x'.repeat(20_000)), section(2, 'input', 'keep')]);
    request.trigger = 'manual';
    request.validateControl = vi.fn(async () => {
      if (++checks === 2)
        await new Promise<void>((resolve) => {
          completeCheck = resolve;
        });
    });
    const call = vi.fn(
      async () =>
        new Promise<{ content: string; modelFingerprint: string }>((resolve) => {
          finish = resolve;
        })
    );
    const result = createSessionAutoCompaction(call, capacity)(request);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(checks).toBe(2);
    completeCheck();
    // A compactable input small enough for one provider fragment.
    call.mockImplementation(async () => ({
      content: '保留目标和失败事实',
      modelFingerprint: 'sealed'
    }));
    finish({ content: '保留目标和失败事实', modelFingerprint: 'sealed' });
    await result;
    const observed = checks;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(checks).toBe(observed);
    expect(request.persist).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});
it('releases a connection that arrives after a canceled pool wait without taking a lock', async () => {
  const controller = new AbortController();
  let connect!: (client: never) => void;
  const release = vi.fn();
  const query = vi.fn();
  const pool = {
    connect: vi.fn(
      () =>
        new Promise((resolve) => {
          connect = resolve;
        })
    )
  } as never;
  const request = { ...input(history()), signal: controller.signal };
  const call = vi.fn();
  const running = createSessionAutoCompaction(call, capacity, pool)(request);
  const rejected = expect(running).rejects.toThrow('stop while connecting');
  await vi.waitFor(() => expect(connect).toBeTypeOf('function'));
  controller.abort(new Error('stop while connecting'));
  await rejected;
  connect({ release, query } as never);
  await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
  expect(query).not.toHaveBeenCalled();
  expect(call).not.toHaveBeenCalled();
});
it('distinguishes control-read failure from an optional summarizer failure', async () => {
  const request = input(history());
  request.validateControl = async () => {
    throw new Error('database unavailable');
  };
  const call = vi.fn();
  await expect(createSessionAutoCompaction(call, capacity)(request)).rejects.toThrow(
    'session_auto_compaction_control_unavailable'
  );
  expect(call).not.toHaveBeenCalled();
  expect(request.persist).not.toHaveBeenCalled();
});

describe('requested session compaction', () => {
  it('bypasses the pressure threshold and summarizes the latest completed turn too', async () => {
    const request = input([
      section(1, 'input', '保留项目约束与文件路径。'.repeat(30)),
      section(2, 'agent', '测试未通过，尚未发布。'.repeat(30))
    ]);
    request.trigger = 'manual';
    const call = vi.fn(async () => ({
      content: '保留约束；测试失败；尚未发布。',
      modelFingerprint: 'sealed'
    }));
    const result = await createSessionAutoCompaction(call, capacity)(request);
    expect(result).toMatchObject({ throughSeq: 2, summaryText: '保留约束；测试失败；尚未发布。' });
    expect(call).toHaveBeenCalledOnce();
    expect(request.persist).toHaveBeenCalledOnce();
    expect(JSON.stringify(call.mock.calls)).toContain('测试未通过');
  });

  it('reports a failed reduction instead of claiming there was no history', async () => {
    const request = input([section(1, 'agent', '短历史')]);
    request.trigger = 'manual';
    const call = vi.fn(async () => ({
      content: '冗长摘要'.repeat(200),
      modelFingerprint: 'sealed'
    }));
    await expect(createSessionAutoCompaction(call, capacity)(request)).rejects.toThrow(
      'summary_not_smaller'
    );
    expect(request.persist).not.toHaveBeenCalled();
  });

  it('does not call a model again when only an existing summary remains', async () => {
    const request = input([section(3, 'summary', '已总结')]);
    request.trigger = 'manual';
    const call = vi.fn();
    expect(await createSessionAutoCompaction(call, capacity)(request)).toBeNull();
    expect(call).not.toHaveBeenCalled();
  });

  it('allows a user-requested summary without inventing a verified model capacity', async () => {
    const request = input([section(1, 'agent', '历史事实'.repeat(100))]);
    request.trigger = 'manual';
    const call = vi.fn<Parameters<typeof createSessionAutoCompaction>[0]>(async () => ({
      content: '历史摘要',
      modelFingerprint: 'sealed'
    }));
    await createSessionAutoCompaction(call, async () => null)(request);
    expect(call.mock.calls[0]?.[0].generate.callBudget).toBeUndefined();
    expect(request.persist).toHaveBeenCalledOnce();
  });
});
