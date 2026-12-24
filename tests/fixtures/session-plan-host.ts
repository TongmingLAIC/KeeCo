import { z } from 'zod';
import { projectFileNativeTools } from '@keeco/plugins/workspace-files';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import {
  AgentRunService,
  LocalTrustedTarget,
  SqliteRunStore,
  buildExecutionBinding,
  executionValueDigest,
  type BoundTool,
  type CallRecord,
  type RunRecord,
  type ToolCapability
} from '@keeco/agent-runtime';
import { compileSessionPlan } from '@keeco/agent-runtime/graph';
import type { SessionPlan, SessionPlanOperations } from '@keeco/contracts';
import { NativeGraphExecutionPort } from '@keeco/execution-plane';
import { SqliteDatabase } from '@keeco/storage';

type Fields = Record<string, unknown>;
const text = { type: 'string' };
const object = (properties: Fields, optional: string[] = []) => ({
  type: 'object',
  properties,
  required: Object.keys(properties).filter((name) => !optional.includes(name))
});
const list = (items: Fields) => ({ type: 'array', items });

/** Reads with the shapes a plan has to handle: a list, pages, a versioned record and a gap. */
export const operations: SessionPlanOperations = {
  ...Object.fromEntries(
    projectFileNativeTools(() => null).flatMap((tool) =>
      tool.sideEffect === 'none' && tool.outputSchema
        ? [
            [
              tool.id,
              {
                title: tool.id,
                inputSchema: z.toJSONSchema(tool.schema, { io: 'input' }),
                outputSchema: z.toJSONSchema(tool.outputSchema, { io: 'input' })
              }
            ]
          ]
        : []
    )
  ),
  'calendar.list': {
    title: '日历列表',
    inputSchema: object({}),
    outputSchema: object({ calendars: list(object({ id: text, title: text }, ['id'])) })
  },
  'calendar.read': {
    title: '日程',
    inputSchema: object({ calendarId: text, cursor: text }, ['cursor']),
    outputSchema: object(
      {
        events: list(object({ id: text, title: text })),
        coverage: object({ total: { type: ['integer', 'null'] }, returned: { type: 'integer' } }),
        nextCursor: text
      },
      ['nextCursor']
    )
  },
  'task.list': {
    title: '任务',
    inputSchema: object({}),
    outputSchema: object({
      ids: list(text),
      tasks: list(
        object({ id: text, title: text, hours: { type: 'number' }, due: text }, ['hours', 'due'])
      )
    })
  },
  'record.read': {
    title: '记录',
    inputSchema: object({ id: text }),
    outputSchema: object({ id: text, revision: { type: 'integer' }, owner: text }, ['owner'])
  }
};

const pin = (capability: string): BoundTool => ({
  capability,
  capabilityVersion: '1.0.0',
  plugin: null,
  operations: []
});
const budget = { maxCalls: 60, maxAttemptsPerCall: 3, runDeadlineMs: 120_000 };
const scope = { tenantId: 'personal', workspaceId: 'personal' };

export type Reader = (capability: string, input: Fields) => Promise<Fields> | Fields;
/** The Run service of one process, over the ledger at `path`, answering reads through `reader`. */
export async function openPlanHost(path: string, reader: Reader, leaseTtlMs = 60_000) {
  const db = await SqliteDatabase.open(path);
  const store = await SqliteRunStore.open(db);
  const service = new AgentRunService({
    store,
    scope,
    authority: 'session-plan-test',
    leaseTtlMs,
    maxConcurrentAttempts: 2,
    graph: new NativeGraphExecutionPort({
      agentPins: null,
      interactions: { poll: async () => null }
    }),
    targets: [
      new LocalTrustedTarget(
        { generate: () => Promise.reject(new Error('no model')) } as never,
        Object.entries(operations).map(([id, operation]): ToolCapability => ({
          id,
          version: '1.0.0',
          sideEffect: 'none',
          inputSchema: operation.inputSchema,
          outputSchema: operation.outputSchema,
          run: async ({ invocation: _invocation, graphRequest: _request, ...input }) =>
            reader(id, input)
        }))
      )
    ]
  });
  return {
    db,
    store,
    async submit(proposal: SessionPlan, runId: string) {
      const compiled = compileSessionPlan(proposal, Object.keys(operations).map(pin), operations);
      const now = new Date();
      const principal = {
        ...scope,
        subject: { kind: 'user' as const, id: 'person' },
        source: 'automation' as const,
        delegatedBy: null
      };
      const binding = buildExecutionBinding({
        principal,
        compilerVersion: 'execution-binding-compiler/v2',
        agent: null,
        model: null,
        skills: [],
        tools: compiled.tools,
        targetRequirements: { networkPolicy: null, deploymentTarget: null, sandboxProvider: null },
        budget,
        graph: {
          version: 'execution-graph/v1',
          models: [],
          nodes: [],
          planDigest: compiled.plan.digest,
          definitionDigest: compiled.plan.definitionDigest,
          artifactRevisionDigest: executionValueDigest(proposal),
          fragment: {
            version: 'session-fragment/v1',
            parentRunId: 'parent',
            callId: 'plan',
            proposal,
            operations: compiled.operations,
            ...compiled.digests
          }
        }
      });
      await store.submitRun({
        ...scope,
        runId,
        taskId: runId,
        authority: 'session-plan-test',
        idempotencyKey: `delegation:${runId}`,
        idempotencyDigest: runId,
        prompt: '',
        tools: compiled.tools.map((tool) => tool.capability),
        budget,
        binding,
        principal,
        history: null,
        sessionContext: { sessionId: 'session', parentRunId: 'parent' } as never,
        executionKind: 'legacy',
        now
      });
    },
    /** Drives the Run to its end, as the host's pump does. */
    async settle(runId: string): Promise<{ run: RunRecord; calls: CallRecord[] }> {
      for (const deadline = Date.now() + 30_000; ;) {
        await service.recover();
        await service.dispatchReady();
        const run = (await store.getRun(runId))!;
        if (['succeeded', 'failed', 'canceled'].includes(run.status))
          return { run, calls: await store.listCalls(runId) };
        if (Date.now() > deadline) throw new Error(`plan run is still ${run.status}`);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    },
    async close() {
      await service.quiesce({ abort: true });
      await db.close();
    }
  };
}

// As a process of its own: reads the ledger given on the command line and never answers `hang`.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , path, log, runId, plan, hang] = process.argv;
  const host = await openPlanHost(
    path!,
    (capability, input) => {
      appendFileSync(log!, `${capability}\n`);
      if (capability === hang) {
        process.send?.('reading');
        return new Promise(() => {});
      }
      return answers(capability, input);
    },
    1500
  );
  await host.submit(JSON.parse(plan!) as SessionPlan, runId!);
  await host.settle(runId!);
}

export function answers(capability: string, input: Fields): Fields {
  if (capability === 'calendar.list')
    return { calendars: [{ id: 'team', title: '项目组' }, { title: '个人' }] };
  if (capability === 'record.read') return { id: input.id, revision: 7 };
  return input.cursor
    ? { events: [{ id: '2', title: '复盘' }], coverage: { total: 2, returned: 1 } }
    : {
        events: [{ id: '1', title: '例会' }],
        coverage: { total: 2, returned: 1 },
        nextCursor: 'next'
      };
}
