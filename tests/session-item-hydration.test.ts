import { withSessionProcess } from '@keeco/session/process-projection';
import { describe, expect, it, vi } from 'vitest';
import type { RunRecord } from '@keeco/agent-runtime';
import type { SessionItemView } from '@keeco/contracts';
import type { CallCorrelationRecord } from '@keeco/harness';
import type { SessionInputRecord } from '@keeco/session';
import type { SqlAgentPlatformStore } from '@keeco/plugins/agents';
import { hydrateSessionMessages } from '../packages/execution-plane/src/session-item-hydration.js';
import { readWorkMessages } from '../packages/plugins/src/modules/work-management/work-content.js';
import {
  hydrateSessionItems,
  localSessionAgentProfile
} from '../apps/api/src/session-item-hydration.js';

const scope = { tenantId: 'tenant' };
const run = (id = 'run', tenantId = 'tenant', sessionId = 'session') =>
  ({
    id,
    tenantId,
    input: { sessionContext: { sessionId } },
    output: 'final',
    status: 'succeeded'
  }) as RunRecord;
const item = (callId: string, runId = 'run'): SessionItemView => ({
  itemId: `message:${runId}:${callId}`,
  sessionId: 'session',
  kind: 'agent_message',
  parentItemId: null,
  revision: 1,
  throughCursor: 'cursor',
  audience: 'members',
  payload: { runId, callId }
});
const call = (callId: string, text: string): CallCorrelationRecord => ({
  runId: 'run',
  callId,
  attemptId: 'attempt',
  kind: 'model',
  providerOrTool: 'provider',
  dispatchState: 'completed',
  intentRecordedAt: '2026-10-03T00:00:00Z',
  receipt: {
    outcome: 'succeeded',
    blocks: [
      { type: 'text', text },
      { type: 'reasoning', text: 'actual summary' }
    ]
  }
});
function sources() {
  return {
    runs: { getRun: vi.fn(async (id: string) => run(id)), listCalls: vi.fn(async () => []) },
    ledger: {
      loadCorrelations: vi.fn(async (_id: string): Promise<readonly CallCorrelationRecord[]> => [])
    },
    admission: { getInput: vi.fn(async () => null) },
    resources: { getSurface: vi.fn(async () => null) },
    runBelongsToSession: vi.fn(async () => false)
  };
}

describe('Session item fact hydration', () => {
  it('reads only human text and the delivered reply across timeline pages', async () => {
    const input: SessionItemView = {
      ...item('unused'),
      kind: 'user_message',
      itemId: 'input:question',
      throughCursor: '3',
      payload: { inputId: 'question', excerpt: '摘要', attachmentVersionIds: ['private'] }
    };
    const timelineAt = '2026-12-21T09:00:00.000Z';
    const answer = {
      ...item('answer'),
      payload: { runId: 'run', callId: 'answer', timelineAt, reasoning: '私有推理' }
    };
    const end: SessionItemView = {
      ...answer,
      kind: 'notice',
      itemId: 'run:run',
      payload: {
        lastEventType: 'run.settled',
        status: 'succeeded',
        sourceInputSeq: 3,
        resultItemId: answer.itemId
      }
    };
    const reads = sources();
    const loadProgressCorrelations = vi.fn(async () => [call('answer', '正式回复')]);
    const listItems = vi.fn(async () => [end]);
    const read = (limit = 50) =>
      readWorkMessages(
        scope,
        'session',
        { audience: 'members', historyFromInputSeq: 3 },
        [
          input,
          { ...input, itemId: 'input:service', payload: { text: '非用户消息' } },
          item('progress'),
          { ...answer, kind: 'call', payload: { text: '工具原文' } },
          answer
        ],
        { listItems },
        limit,
        (scope, items) =>
          hydrateSessionMessages(scope, items, {
            runs: { getSessionItemRun: async () => run(), listCalls: reads.runs.listCalls },
            ledger: { ...reads.ledger, loadProgressCorrelations },
            admission: {
              getSessionItemInput: async (scope, sessionId, id) =>
                ({
                  ...scope,
                  sessionId,
                  id,
                  actorType: id === 'question' ? 'human' : 'service',
                  status: 'processed',
                  content: { text: '问题全文', path: '/private' }
                }) as SessionInputRecord
            }
          })
      );
    const question = {
      itemId: input.itemId,
      kind: 'user_message',
      throughCursor: '3',
      content: '问题全文',
      truncated: false
    };
    expect(await read(1)).toEqual({ items: [question], resumeAfter: 3 });
    expect((await read()).items).toEqual([
      question,
      {
        ...question,
        itemId: answer.itemId,
        throughCursor: answer.throughCursor,
        kind: 'agent_message',
        content: '正式回复',
        timelineAt
      }
    ]);
    expect(listItems).toHaveBeenCalledWith(scope, 'session', { itemIds: ['run:run'], limit: 1 });
    expect(loadProgressCorrelations).toHaveBeenCalledWith('run', ['answer']);
    listItems.mockResolvedValue([{ ...end, audience: 'owner' }]);
    expect((await read()).items).toEqual([question]);
    expect(loadProgressCorrelations).toHaveBeenCalledTimes(1);
  });

  it('hydrates only the linked native text continuation across pages', async () => {
    const reads = sources();
    const prefix = call('first', '第一段，\n');
    const answer = call('second', ' 第二段');
    const first = {
      ...prefix,
      receipt: {
        ...prefix.receipt!,
        blocks: [
          ...prefix.receipt!.blocks!,
          { type: 'reasoning', publicSummary: true, text: '核对资料。' } as const
        ],
        result: { finish: { kind: 'max-tokens' }, toolCalls: [] }
      }
    };
    const second = {
      ...answer,
      receipt: {
        ...answer.receipt!,
        result: { finish: { kind: 'stop' }, toolCalls: [], continuedFromCallId: 'first' }
      }
    };
    const loadProgressCorrelations = vi.fn(async (_id: string, ids: readonly string[]) =>
      [first, second].filter((row) => ids.includes(row.callId))
    );
    const source = item('second');
    const [reply] = await hydrateSessionItems(scope, [source], {
      ...reads,
      ledger: { ...reads.ledger, loadProgressCorrelations }
    });
    expect(loadProgressCorrelations.mock.calls).toEqual([
      ['run', ['second']],
      ['run', ['first']]
    ]);
    expect(reads.ledger.loadCorrelations).not.toHaveBeenCalled();
    expect(source.payload).toEqual({ runId: 'run', callId: 'second' });
    expect(reply?.payload).toMatchObject({
      text: '第一段，\n 第二段',
      reasoningSummary: '核对资料。',
      reasoning: '',
      continuedFromItemId: 'message:run:first'
    });
    expect(JSON.stringify(reply)).not.toContain('actual summary');
    reads.ledger.loadCorrelations.mockResolvedValue([first, second]);
    const together = await hydrateSessionItems(scope, [item('first'), source], reads);
    expect(together[1]).toEqual(reply);
    expect(together[0]?.payload).toMatchObject({ text: '第一段，\n' });
    for (const records of [
      [{ ...first, requestPurpose: 'tool-review' }, second],
      [{ ...first, runId: 'other' }, second],
      [first, call('intervening', 'progress'), second],
      [prefix, second],
      [first, answer],
      [
        first,
        {
          ...second,
          receipt: {
            ...second.receipt,
            result: {
              ...second.receipt.result,
              toolCalls: [{ name: 'tools.load' }]
            }
          }
        }
      ]
    ]) {
      reads.ledger.loadCorrelations.mockResolvedValue(records);
      const [unlinked] = await hydrateSessionItems(scope, [reply!], reads);
      expect(unlinked?.payload).not.toHaveProperty('continuedFromItemId');
      expect(unlinked?.payload).not.toHaveProperty('reasoningSummary');
      expect(unlinked?.payload).toMatchObject({ text: ' 第二段' });
    }
  });

  it('joins adjacent ordinary receipts without trimming or repeating a full restart', async () => {
    const reads = sources();
    const first = {
      id: 'first',
      kind: 'model',
      status: 'failed',
      error: { code: 'provider_truncated', message: 'limit' },
      result: {
        termination: 'max-tokens',
        toolCalls: [],
        content: 'one, two, three, ',
        reasoningSummary: 'Read sources.'
      }
    } as const;
    const second = {
      id: 'second',
      kind: 'model',
      status: 'succeeded',
      error: null,
      result: {
        continuedFromCallId: 'first',
        toolCalls: [],
        content: 'four',
        reasoningSummary: 'Compare results.'
      }
    } as const;
    const hydrate = async (
      before: Record<string, unknown> = first.result,
      after: Record<string, unknown> = second.result
    ) => {
      const [reply] = await hydrateSessionItems(scope, [item('second')], {
        ...reads,
        runs: {
          ...reads.runs,
          listCalls: async () => [
            { ...first, result: before },
            { ...second, result: after }
          ]
        }
      });
      return reply?.payload;
    };
    expect(await hydrate()).toMatchObject({
      text: 'one, two, three, four',
      reasoningSummary: 'Read sources.\n\nCompare results.',
      continuedFromItemId: 'message:run:first'
    });
    expect(
      await hydrate(first.result, {
        ...second.result,
        content: first.result.content + 'four',
        reasoningSummary: 'Read sources. Compare results.'
      })
    ).toMatchObject({
      text: 'one, two, three, four',
      reasoningSummary: 'Read sources. Compare results.'
    });
    expect(await hydrate({ ...first.result, truncatedToolCall: true })).not.toHaveProperty(
      'continuedFromItemId'
    );
    expect(await hydrate({ ...first.result, content: ' ' })).toMatchObject({ text: 'four' });
    expect(second.result.content).toBe('four');
  });

  it('batches only this page’s bound receipts and keeps tool reviews private', async () => {
    const reads = sources();
    const loadProgressCorrelations = vi.fn(async () => [
      call('reply', 'visible'),
      { ...call('review', 'private review'), requestPurpose: 'tool-review' }
    ]);
    const items = await hydrateSessionItems(
      scope,
      [
        item('reply'),
        item('review'),
        { ...item('foreign'), sessionId: 'other' },
        { ...item('mismatch'), itemId: 'message:other:mismatch' },
        {
          ...item('delivery'),
          payload: { runId: 'run', callId: 'delivery', lastEventType: 'plugin.delivery' }
        }
      ],
      { ...reads, ledger: { ...reads.ledger, loadProgressCorrelations } }
    );
    expect(loadProgressCorrelations).toHaveBeenCalledExactlyOnceWith('run', ['reply', 'review']);
    expect(reads.ledger.loadCorrelations).not.toHaveBeenCalled();
    expect(reads.runs.listCalls).not.toHaveBeenCalled();
    expect(items[0]?.payload).toMatchObject({ text: 'visible' });
    expect(items[1]?.payload).toMatchObject({ text: '', status: 'unknown' });
    expect(JSON.stringify(items)).not.toContain('private review');
  });

  it('recovers the title of an older scheduler handoff only from its admitted input', async () => {
    const text = '定时任务「到期跟进」已触发。现在执行这一次任务，按下列要求交付本期结果。';
    const input = {
      id: 'legacy-input',
      tenantId: 'tenant',
      sessionId: 'session',
      actorType: 'service',
      actorId: 'execution-entry',
      authorityCeiling: { onBehalfOf: { source: 'automation' } },
      content: { text }
    } as SessionInputRecord;
    const row = {
      ...item('reply'),
      kind: 'user_message' as const,
      itemId: 'input:' + input.id,
      payload: {}
    };
    const getInput = vi.fn(async () => input);
    const read = async () =>
      (await hydrateSessionItems(scope, [row], { ...sources(), admission: { getInput } }))[0]
        ?.payload;
    expect(await read()).toMatchObject({
      origin: 'scheduled-task',
      scheduledTask: { name: '到期跟进' },
      text
    });
    getInput.mockResolvedValue({ ...input, authorityCeiling: {} });
    expect(await read()).not.toHaveProperty('scheduledTask');
    getInput.mockResolvedValue({ ...input, actorType: 'human' });
    expect(await read()).not.toHaveProperty('scheduledTask');
  });
  it('marks historical scheduled replies from the bound run in the same session', async () => {
    const reads = sources();
    const scheduled = { ...run(), binding: { principal: { source: 'automation' } } } as RunRecord;
    const reply = item('summary');
    reads.runs.getRun.mockResolvedValue(scheduled);
    expect((await hydrateSessionItems(scope, [reply], reads))[0]?.payload).toMatchObject({
      automationReply: true
    });
    reads.runs.getRun.mockResolvedValue(run());
    expect((await hydrateSessionItems(scope, [reply], reads))[0]?.payload).not.toHaveProperty(
      'automationReply'
    );
    reads.runs.getRun.mockResolvedValue({ ...scheduled, tenantId: 'another-tenant' });
    expect((await hydrateSessionItems(scope, [reply], reads))[0]?.payload).not.toHaveProperty(
      'automationReply'
    );
  });
  it('recovers review for historical tools only from an admitted call in the same session', async () => {
    const reads = sources();
    const declaration = {
      id: 'declaration',
      capability: 'workspace.files.read',
      destination: '本机项目与代码'
    };
    const correlation = {
      ...call('read', ''),
      kind: 'tool' as const,
      receipt: { outcome: 'failed' as const },
      intent: {
        schemaDigest: 'schema',
        arguments: {},
        sideEffect: 'none' as const,
        applicationDeclaration: declaration
      }
    };
    const records: CallCorrelationRecord[] = [
      correlation,
      {
        ...correlation,
        callId: 'refused',
        intent: { ...correlation.intent, notDispatched: true }
      }
    ];
    reads.ledger.loadCorrelations.mockResolvedValue(records);
    const oldDetail = JSON.stringify({
      applicationDeclaration: declaration,
      output: '记录的输出'
    });
    const oldCall = (callId: string): SessionItemView => ({
      ...item(callId),
      itemId: `native-call:run:${callId}`,
      kind: 'call',
      payload: { runId: 'run', callId, kind: 'tool', detail: oldDetail }
    });
    const read = oldCall('read');
    const page = [
      read,
      oldCall('refused'),
      oldCall('waiting'),
      { ...read, sessionId: 'other' },
      { ...read, itemId: 'native-call:run:another' }
    ];
    const full = await hydrateSessionItems(scope, page, reads);
    const loadProgressCorrelations = vi.fn(async () => records);
    const projected = await hydrateSessionItems(scope, page, {
      ...reads,
      ledger: { ...reads.ledger, loadProgressCorrelations }
    });
    expect(loadProgressCorrelations).toHaveBeenCalledExactlyOnceWith('run', [
      'read',
      'refused',
      'waiting'
    ]);
    expect(projected).toEqual(full);
    const [admitted, refused, waiting, foreign, unbound] = projected;
    expect(admitted?.payload).toMatchObject({
      detail: JSON.stringify({
        applicationDeclaration: declaration,
        output: '记录的输出',
        permissionReview: 'passed'
      })
    });
    for (const result of [refused, waiting, foreign, unbound])
      expect(result?.payload).toMatchObject({ detail: oldDetail });
    expect(reads.ledger.loadCorrelations).toHaveBeenCalledTimes(1);
    expect(read.payload).toMatchObject({ detail: oldDetail });
  });

  it('opens only the authorized child call’s public reply in its member timeline', async () => {
    const reads = sources();
    reads.runs.getRun.mockResolvedValue({ ...run(), runRole: 'child' });
    const loadProgressCorrelations = vi.fn(async () => [call('price', '净价 107')]);
    const located: SessionItemView = {
      ...item('price'),
      kind: 'call',
      parentItemId: 'delegation:bid',
      itemId: 'native-call:run:price',
      payload: { kind: 'model', runId: 'run', callId: 'price', memberMessage: 'unverified' }
    };
    const [valid, foreign, wrongCall] = await hydrateSessionItems(
      scope,
      [
        located,
        { ...located, sessionId: 'other' },
        { ...located, itemId: 'native-call:another:price' }
      ],
      { ...reads, ledger: { ...reads.ledger, loadProgressCorrelations } }
    );
    expect(loadProgressCorrelations).toHaveBeenCalledExactlyOnceWith('run', ['price']);
    expect(valid?.payload).toMatchObject({ memberMessage: '净价 107' });
    expect(foreign?.payload).not.toHaveProperty('memberMessage');
    expect(wrongCall?.payload).not.toHaveProperty('memberMessage');
  });
  it('links a visible initiating human input to a pinned Agent answer using separate native receipts', async () => {
    const s = sources();
    const agent = { agentId: 'reporter', revisionId: 'revision', revisionDigest: 'digest' };
    const actualRun = {
      ...run(),
      sessionId: 'session',
      runRole: 'root',
      binding: { agent }
    } as RunRecord;
    type Revision = NonNullable<Awaited<ReturnType<SqlAgentPlatformStore['getRevision']>>>;
    const revision = {
      id: 'revision',
      tenantId: 'tenant',
      agentId: 'reporter',
      revisionDigest: 'digest',
      canonicalSpec: { metadata: { name: { zh: '校稿助手', en: 'Proofreader' } } }
    } as Revision;
    const store = { getRevision: vi.fn(async () => revision) };
    const profile = await localSessionAgentProfile(actualRun, store);
    expect(store.getRevision).toHaveBeenCalledWith('tenant', 'revision');
    expect(profile?.name).toBe('校稿助手');
    store.getRevision.mockResolvedValue({ ...revision, revisionDigest: 'other-digest' });
    expect((await localSessionAgentProfile(actualRun, store))?.name).toBe('智能体');
    s.runs.getRun.mockResolvedValue({ ...actualRun, agentProfile: profile } as RunRecord);
    s.ledger.loadCorrelations.mockResolvedValue([call('proof', '原稿缺少签收日期。')]);
    const input = {
      id: 'task',
      tenantId: 'tenant',
      sessionId: 'session',
      actorType: 'human',
      actorId: 'editor',
      kind: 'advance',
      content: '核对签收日期',
      status: 'processed',
      claim: { claimedByRun: 'run', requestRef: 'session-input:task' }
    } as SessionInputRecord;
    const getInput = vi.fn(async () => input);
    const reads = { ...s, admission: { getInput } };
    const request = {
      ...item('proof'),
      kind: 'user_message' as const,
      itemId: 'input:task',
      payload: {}
    };
    const [human, answer] = await hydrateSessionItems(scope, [request, item('proof')], reads);
    expect(human?.requestedExecution).toEqual({ runId: 'run', actorId: 'editor' });
    expect(answer?.contribution).toEqual({ ...profile, runId: 'run' });
    expect(JSON.stringify(answer)).not.toContain('核对签收日期');
    expect(JSON.stringify(answer)).not.toContain('editor');
    getInput.mockResolvedValue({ ...input, kind: 'steer' });
    expect(
      (await hydrateSessionItems(scope, [human!], reads))[0]?.requestedExecution
    ).toBeUndefined();
    getInput.mockResolvedValue({
      ...input,
      claim: { claimedByRun: 'run', requestRef: 'session-input:other' }
    });
    expect(
      (await hydrateSessionItems(scope, [request], reads))[0]?.requestedExecution
    ).toBeUndefined();
    expect(
      (await hydrateSessionItems(scope, [{ ...answer!, itemId: 'message:other:proof' }], reads))[0]
        ?.contribution
    ).toBeUndefined();
    s.ledger.loadCorrelations.mockResolvedValue([]);
    expect((await hydrateSessionItems(scope, [answer!], reads))[0]?.contribution).toBeUndefined();
  });
  it.each(['application.delivery', 'plugin.delivery'])(
    'preserves host-owned %s alongside the model receipt',
    async (lastEventType) => {
      const s = sources();
      const delivery = {
        ...item('app-call'),
        itemId: 'application-delivery:app-call',
        payload: {
          runId: 'run',
          callId: 'app-call',
          lastEventType,
          text: '真实简报\n![来源配图](/api/v1/agent-attachments/download?attachmentId=image)',
          status: 'succeeded',
          // The structured copy the conversation lays out rides beside the Markdown text.
          document: { kind: 'brief', title: '科技趣闻日报', items: [] }
        }
      };
      expect((await hydrateSessionItems(scope, [delivery], s))[0]?.payload).toMatchObject(
        delivery.payload
      );
      expect(s.ledger.loadCorrelations).not.toHaveBeenCalled();
    }
  );
  it('decodes a graph string result for display without altering the authoritative output', async () => {
    const s = sources();
    const text = '计算结果是 391。\n"引号"仍是正文';
    const graphRun = {
      ...run(),
      output: JSON.stringify(text),
      binding: { graph: {} }
    } as RunRecord;
    s.runs.getRun.mockResolvedValue(graphRun);
    const completion = { ...item('completion'), payload: { runId: 'run' } };
    expect((await hydrateSessionItems(scope, [completion], s))[0]?.payload).toMatchObject({ text });
    expect(graphRun.output).toBe(JSON.stringify(text));
    s.runs.getRun.mockResolvedValue({ ...graphRun, tenantId: 'other-tenant' });
    expect(await hydrateSessionItems(scope, [completion], s)).toEqual([
      withSessionProcess(completion)
    ]);
    s.runs.getRun.mockResolvedValue({
      ...graphRun,
      input: { sessionContext: { sessionId: 'other-session' } }
    } as RunRecord);
    expect(await hydrateSessionItems(scope, [completion], s)).toEqual([
      withSessionProcess(completion)
    ]);
  });

  it.each(['{"answer":391}', '[391]', '391', 'null', 'legacy plain text', '"unfinished'])(
    'retains structured and legacy graph output %s verbatim',
    async (output) => {
      const s = sources();
      s.runs.getRun.mockResolvedValue({ ...run(), output, binding: { graph: {} } } as RunRecord);
      const completion = { ...item('completion'), payload: { runId: 'run' } };
      expect((await hydrateSessionItems(scope, [completion], s))[0]?.payload).toMatchObject({
        text: output
      });
    }
  );

  it('preserves intentional quotes in ordinary output and existing historical messages', async () => {
    const s = sources();
    s.runs.getRun.mockResolvedValue({ ...run(), output: '"quoted answer"' });
    const completion = { ...item('completion'), payload: { runId: 'run' } };
    expect((await hydrateSessionItems(scope, [completion], s))[0]?.payload).toMatchObject({
      text: '"quoted answer"'
    });
    s.runs.getRun.mockResolvedValue({
      ...run(),
      output: '"new graph output"',
      binding: { graph: {} }
    } as RunRecord);
    const historical = {
      ...completion,
      payload: { runId: 'run', historical: true, text: 'old content' }
    };
    expect((await hydrateSessionItems(scope, [historical], s))[0]?.payload).toMatchObject(
      historical.payload
    );
  });

  it('hydrates a terminal completion from its pinned control receipt', async () => {
    const s = sources();
    const finish: CallCorrelationRecord = {
      ...call('finish', ''),
      kind: 'tool',
      providerOrTool: 'agent.finish',
      intent: {
        arguments: {},
        schemaDigest: 'finalization',
        sideEffect: 'none',
        executionPin: { capability: 'agent.finish' }
      },
      receipt: {
        outcome: 'succeeded',
        result: {
          isError: false,
          concludesTurn: true,
          value: { status: 'completed', summary: '已核验的结果。' }
        }
      }
    };
    s.ledger.loadCorrelations.mockResolvedValue([finish]);
    expect((await hydrateSessionItems(scope, [item('finish')], s))[0]?.payload).toMatchObject({
      text: '已核验的结果。',
      status: 'succeeded'
    });
    s.ledger.loadCorrelations.mockResolvedValue([
      { ...finish, intent: { ...finish.intent!, executionPin: { capability: 'plugin.finish' } } }
    ]);
    expect((await hydrateSessionItems(scope, [item('finish')], s))[0]?.payload).toMatchObject({
      text: '',
      status: 'unknown'
    });
  });
  it('removes historical unexecuted approval intents only when their authorized run is terminal', async () => {
    const s = sources();
    const pending = {
      ...item('tool'),
      kind: 'call' as const,
      payload: { runId: 'run', callId: 'tool', status: 'intended', approval: { status: 'pending' } }
    };
    expect((await hydrateSessionItems(scope, [pending], s))[0]?.payload).toMatchObject({
      status: 'canceled'
    });
    s.runs.getRun.mockResolvedValue({ ...run(), status: 'running' });
    expect((await hydrateSessionItems(scope, [pending], s))[0]?.payload).toMatchObject({
      status: 'intended'
    });
    s.runs.getRun.mockResolvedValue(run('run', 'foreign'));
    expect(await hydrateSessionItems(scope, [pending], s)).toEqual([withSessionProcess(pending)]);
  });
  it('hydrates the sealed agent identity for both live tool activity and the final message', async () => {
    const s = sources();
    const agentProfile = { agentId: 'report-agent', name: '行业报告' };
    s.runs.getRun.mockResolvedValue({ ...run(), agentProfile } as ReturnType<typeof run>);
    const activity = { ...item('tool'), kind: 'call' as const };
    const result = await hydrateSessionItems(scope, [activity, item('reply')], s);
    expect(
      result.map((entry) => (entry.payload as { agentProfile: unknown }).agentProfile)
    ).toEqual([agentProfile, agentProfile]);
    expect(s.runs.getRun).toHaveBeenCalledTimes(1);
    s.runs.getRun.mockResolvedValue(run());
    expect((await hydrateSessionItems(scope, [item('reply')], s))[0]?.payload).toMatchObject({
      agentProfile: null
    });
  });
  it('reads each run and modern ledger once per page, retaining every distinct reply in order', async () => {
    const s = sources();
    const items = Array.from({ length: 200 }, (_, i) => item(`call-${i}`));
    s.ledger.loadCorrelations.mockResolvedValue(
      items.map((_, i) => call(`call-${i}`, `reply ${i}`))
    );
    const result = await hydrateSessionItems(scope, items, s);
    expect(result.map((value) => (value.payload as { text: string }).text)).toEqual(
      items.map((_, i) => `reply ${i}`)
    );
    expect(result[0]?.payload).toMatchObject({ reasoning: '' });
    expect(s.runs.getRun).toHaveBeenCalledTimes(1);
    expect(s.ledger.loadCorrelations).toHaveBeenCalledTimes(1);
    expect(s.runs.listCalls).not.toHaveBeenCalled();
    s.ledger.loadCorrelations.mockResolvedValue([call('call-0', 'new receipt')]);
    expect((await hydrateSessionItems(scope, [items[0]!], s))[0]?.payload).toMatchObject({
      text: 'new receipt'
    });
    expect(s.ledger.loadCorrelations).toHaveBeenCalledTimes(2);
  });

  it('bounds outstanding reads and preserves order even when reads complete out of order', async () => {
    const s = sources();
    let active = 0;
    let peak = 0;
    s.runs.getRun.mockImplementation(async (id) => {
      peak = Math.max(peak, ++active);
      await new Promise((resolve) => setTimeout(resolve, id === 'r0' ? 10 : 1));
      active--;
      return run(id);
    });
    const items = Array.from({ length: 12 }, (_, i) => ({
      ...item('call', `r${i}`),
      payload: { runId: `r${i}` }
    }));
    const result = await hydrateSessionItems(scope, items, s);
    expect(peak).toBe(2);
    expect(result.map((value) => value.itemId)).toEqual(items.map((value) => value.itemId));
  });

  it('keeps tenant/session and exact message identity checks ahead of receipt reads', async () => {
    const s = sources();
    s.runs.getRun.mockResolvedValue(run('run', 'other-tenant'));
    expect(await hydrateSessionItems(scope, [item('call')], s)).toEqual([
      withSessionProcess(item('call'))
    ]);
    expect(s.ledger.loadCorrelations).not.toHaveBeenCalled();
    s.runs.getRun.mockResolvedValue(run('run', 'tenant', 'other-session'));
    expect(await hydrateSessionItems(scope, [item('call')], s)).toEqual([
      withSessionProcess(item('call'))
    ]);
    expect(s.runBelongsToSession).toHaveBeenCalledWith('run', 'session');
    expect(s.ledger.loadCorrelations).not.toHaveBeenCalled();
    s.runBelongsToSession.mockResolvedValue(true);
    const mismatched = { ...item('call'), itemId: 'message:other:call' };
    expect((await hydrateSessionItems(scope, [mismatched], s))[0]?.payload).toMatchObject({
      text: '',
      status: 'unknown'
    });
    expect(s.ledger.loadCorrelations).not.toHaveBeenCalled();
    expect(s.runs.listCalls).not.toHaveBeenCalled();
  });

  it('queries legacy records only for missing modern receipts and propagates read failures', async () => {
    const s = sources();
    await hydrateSessionItems(scope, [item('a'), item('b')], s);
    expect(s.runs.listCalls).toHaveBeenCalledTimes(1);
    s.ledger.loadCorrelations.mockRejectedValue(new Error('database unavailable'));
    await expect(hydrateSessionItems(scope, [item('a')], s)).rejects.toThrow(
      'database unavailable'
    );
  });

  it('still hydrates other item kinds when they also carry a run reference', async () => {
    const surface = { sessionId: 'session', id: 'surface' };
    const s = sources();
    const result = await hydrateSessionItems(
      scope,
      [{ ...item('surface'), kind: 'surface', payload: { runId: 'run', surfaceId: 'surface' } }],
      {
        ...s,
        resources: {
          getSurface: async () =>
            surface as unknown as NonNullable<
              Awaited<ReturnType<import('@keeco/genui').GenuiStore['getSurface']>>
            >
        }
      }
    );
    expect(result[0]?.payload).toMatchObject({ surface, agentProfile: null });
  });
});

it('recovers automatic goal provenance for old projections from the authoritative input', async () => {
  const s = sources();
  const input = {
    id: 'automatic',
    sessionId: 'session',
    actorType: 'service',
    actorId: 'goal-continuation',
    content: { text: '[goal continuation 1] 检查项目' },
    attachmentVersionIds: [],
    status: 'processed'
  };
  s.admission.getInput.mockResolvedValue(input as never);
  const old = {
    ...item('old'),
    itemId: 'input:automatic',
    kind: 'user_message' as const,
    payload: {}
  };
  expect((await hydrateSessionItems(scope, [old], s))[0]?.payload).toMatchObject({
    origin: 'goal-continuation'
  });
  s.admission.getInput.mockResolvedValue({
    ...input,
    actorType: 'human',
    actorId: 'owner'
  } as never);
  expect((await hydrateSessionItems(scope, [old], s))[0]?.payload).not.toHaveProperty(
    'origin',
    'goal-continuation'
  );
});

it('preserves the external presentation owner instead of replacing every message with the run answer', async () => {
  const s = sources();
  const external = {
    ...item('external'),
    itemId: 'external-item',
    payload: {
      runId: 'run',
      lastEventType: 'external.message.updated',
      externalActivity: { provider: 'codex' },
      text: 'progress',
      phase: 'commentary',
      status: 'running'
    }
  };
  expect((await hydrateSessionItems(scope, [external], s))[0]?.payload).toMatchObject({
    text: 'progress',
    status: 'running'
  });
  expect(s.ledger.loadCorrelations).not.toHaveBeenCalled();
});

it('removes historic private reasoning even when the referenced run is no longer available', async () => {
  const s = sources();
  const runs = { ...s.runs, getRun: async () => null };
  const historic = {
    ...item('old'),
    payload: { runId: 'old', historical: true, text: '公开正文', reasoning: 'private-receipt' }
  };
  const [result] = await hydrateSessionItems(scope, [historic], { ...s, runs });
  expect(result?.payload).toMatchObject({ text: '公开正文', reasoning: '' });
});

it('recovers the submitter of an old resolved question within its own session', async () => {
  const getQuestion = vi.fn(
    async () =>
      ({ answeredByType: 'human', answeredById: 'recorded-user' }) as NonNullable<
        Awaited<ReturnType<import('@keeco/plugins/sessions').SessionDelegationStore['getQuestion']>>
      >
  );
  const resolved = {
    ...item('question'),
    kind: 'question' as const,
    payload: { questionId: 'q', answered: true }
  };
  const [result] = await hydrateSessionItems(scope, [resolved], {
    ...sources(),
    questions: { getQuestion }
  });
  expect(getQuestion).toHaveBeenCalledWith(scope, resolved.sessionId, 'q');
  expect(result?.payload).toMatchObject({ answeredBy: { type: 'human', id: 'recorded-user' } });
});
