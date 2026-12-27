/** Prepared for unified verification: real bridge prompt assembly, no provider. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentRunBridge, HarnessBootstrap } from '@keeco/execution-plane';
import { assembleContextFor } from '@keeco/harness/runtime/agent';
import { buildExecutionBinding } from '@keeco/agent-runtime';
import type { ToolDefinition, ToolRuntime } from '@keeco/harness/runtime/tools';
import {
  FixtureSessionTable,
  MemoryRunLedger,
  createMemoryPersistencePlugin,
  fixtureResolver
} from './fixtures/dsh-run-path/helpers.js';

const silence = 60_000;
const t0 = Date.parse('2026-11-26T00:00:00.000Z');

async function fixture(parentRunId?: string) {
  const definition: ToolDefinition = {
    name: 'workspace.files.read',
    description: 'Read a project file',
    sideEffect: 'none',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    executionPin: { capability: 'workspace.files.read' },
    execute: async () => ({ text: 'source' })
  };
  const table = new FixtureSessionTable();
  const ledger = new MemoryRunLedger({ table });
  ledger.seedRun('tool-run');
  const host = new HarnessBootstrap({ role: 'api', ownerId: 'tool-test' });
  const generation = await host.mount({
    role: 'api',
    ownerId: 'tool-test',
    publicationId: 'tool-pub',
    entries: [{ id: 'persistence', name: 'tool-persistence' }],
    moduleResolver: fixtureResolver(
      new Map([['tool-persistence', createMemoryPersistencePlugin('tool-persistence', [], table)]])
    )
  });
  (generation.internalContext().get('tools') as ToolRuntime).register(definition);
  const bridge = new AgentRunBridge(generation, ledger, {
    port: { listApprovals: async () => [] } as never,
    policy: async () => ({ kind: 'allow' })
  });
  const run = await bridge.start({
    sessionContext: {
      sessionId: 'conversation',
      sourceInputSeq: 1,
      policyRevision: 1,
      digest: 'mode-test',
      sections: [],
      executionOptions: { taskMode: 'execute' },
      ...(parentRunId ? { parentRunId } : {})
    },
    executionBinding: buildExecutionBinding({
      principal: {
        tenantId: 'tenant',
        workspaceId: 'workspace',
        subject: { kind: 'user', id: 'user' },
        source: 'http-session',
        delegatedBy: null
      },
      agent: null,
      model: null,
      skills: [],
      tools: [
        {
          capability: 'workspace.files.read',
          capabilityVersion: '1.0.0',
          plugin: null,
          operations: []
        }
      ],
      budget: { maxCalls: 20, maxAttemptsPerCall: 2, runDeadlineMs: 3_600_000 },
      compilerVersion: 'task-mode-test',
      targetRequirements: {
        networkPolicy: null,
        deploymentTarget: null,
        sandboxProvider: null
      }
    }),
    ownership: {
      tenantId: 'tenant',
      conversationId: 'conversation',
      runId: 'tool-run',
      runtimeSessionId: 'tool-session',
      publicationId: 'tool-pub',
      generationId: generation.id,
      createdAt: new Date().toISOString()
    },
    executionGeneration: 0,
    agentOptions: { provider: 'not-used', model: 'not-used' },
    resume: false
  });
  return {
    ledger,
    run,
    close: async () => {
      await bridge.dispose();
      await host.close();
    }
  };
}

async function harness(parentRunId?: string) {
  const h = await fixture(parentRunId);
  const ownership = (await h.ledger.resolveRunForSession('tool-session'))!;
  const prompt = h.run.agent.ctx.systemPrompt;
  const reminders = async () =>
    (await prompt.assemble(assembleContextFor(h.run.agent))).contexts.filter(
      (item) => item.name === 'keeco-progress-reminder:tool-run'
    );
  /** One settled inference that only called a tool, or wrote `text` beside the call. */
  const round = async (id: string, text?: string) => {
    const record = {
      runId: 'tool-run',
      callId: id,
      attemptId: id,
      kind: 'model' as const,
      providerOrTool: 'fixture',
      writerFence: ownership.writerFence
    };
    await h.ledger.beginDispatch({ ...record, ownership });
    await h.ledger.recordReceipt(record, {
      outcome: 'succeeded',
      result: {
        text,
        toolCalls: [{ id: `${id}:read`, name: 'workspace.files.read', arguments: '{}' }]
      }
    });
  };
  return { ...h, reminders, round };
}

describe('progress reminder on the native bridge', () => {
  afterEach(() => vi.useRealTimers());

  it('reaches the request after a silent minute, no sooner and no more often', async () => {
    const h = await harness();
    try {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(t0);
      await h.round('model-1');
      vi.setSystemTime(t0 + silence - 1_000);
      expect(await h.reminders()).toEqual([]);
      vi.setSystemTime(t0 + silence + 1_000);
      expect(await h.reminders()).toEqual([
        expect.objectContaining({
          text: expect.stringContaining('61 seconds'),
          interpolate: false
        })
      ]);
      // The request it belongs to is assembled again as it was.
      expect(await h.reminders()).toHaveLength(1);
      await h.round('model-2');
      expect(await h.reminders()).toEqual([]);
      vi.setSystemTime(t0 + 2 * silence + 2_000);
      expect(await h.reminders()).toEqual([
        expect.objectContaining({ text: expect.stringContaining('122 seconds') })
      ]);
      vi.setSystemTime(t0 + 3 * silence);
      await h.round('model-3', '配置文件在 src/config.ts。');
      expect(await h.reminders()).toEqual([]);
    } finally {
      vi.useRealTimers();
      await h.close();
    }
  });

  it('stays out of a child run, which reports to its parent', async () => {
    const h = await harness('parent-run');
    try {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(t0);
      await h.round('model-1');
      vi.setSystemTime(t0 + silence + 1_000);
      expect(await h.reminders()).toEqual([]);
    } finally {
      vi.useRealTimers();
      await h.close();
    }
  });
});
