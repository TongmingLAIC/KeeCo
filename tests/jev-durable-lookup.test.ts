import { buildExecutionBinding } from '@keeco/agent-runtime';
import type { ToolDefinition } from '@keeco/harness/runtime/tools';
import { newEntityId } from '@keeco/ids';
import { expect, it, onTestFinished, vi } from 'vitest';
import { HarnessBootstrap } from '../packages/execution-plane/src/harness/bootstrap.js';
import { runtimeDecisionPlugin } from '../packages/execution-plane/src/harness/strategy-decisions.js';
import { createReferenceAssembly } from '@keeco/agent-protocol';
import { memoryMaterialDigest } from '@keeco/plugins/memory/materials';
import { registerReferenceComposer } from '../packages/execution-plane/src/harness/context.js';
import { AgentRunOrchestrator } from '../packages/execution-plane/src/harness/run-orchestrator.js';
import {
  registerDiscoveryFilter,
  registerSessionInitialTools,
  registerRuntimeCatalog
} from '../packages/execution-plane/src/harness/tool-visibility.js';
import {
  createMemoryPersistencePlugin,
  fixtureResolver,
  invocationFor,
  MemoryRunLedger,
  ScriptedGovernedClient
} from './fixtures/dsh-run-path/helpers.js';

async function firstStep(
  mode: 'bound' | 'disabled' | 'unbound' | 'hidden',
  text = '找上回聊的内容',
  strategy?: 'tools' | 'bound' | 'unbound' | 'uncertain' | 'revoked'
) {
  const trace: string[] = [];
  const client = new ScriptedGovernedClient(trace);
  const ledger = new MemoryRunLedger();
  const host = { role: 'api' as const, ownerId: 'lookup' };
  const bootstrap = new HarnessBootstrap(host);
  const orchestrator = new AgentRunOrchestrator({ bootstrap, ledger });
  onTestFinished(async () => {
    await orchestrator.dispose();
    await bootstrap.close();
  });
  const modelId = newEntityId();
  const sent: string[] = [];
  const skills = ['Alpha', 'Beta'].map((name) => ({
    kind: 'skill' as const,
    name,
    description: '数据分析',
    id: name,
    digest: 'v1'
  }));

  bootstrap.registerDecisionPlugin(
    runtimeDecisionPlugin({
      resolve: async () =>
        mode === 'unbound'
          ? undefined
          : {
              readSourceModel: modelId,
              ...(strategy &&
                strategy !== 'unbound' && {
                  strategyModels: { capabilities: modelId, context: modelId, delegation: modelId }
                })
            },
      call: async ({ request }) => {
        sent.push(JSON.stringify(request.body));
        trace.push('jev');
        const response = Response.json(
          strategy
            ? {
                options: ['C1', 'C2', 'uncertain'],
                choice_index: 1,
                choice: 'C2',
                probabilities: strategy === 'uncertain' ? [0.38, 0.6, 0.02] : [0.02, 0.96, 0.02]
              }
            : {
                options: ['false', 'true'],
                choice_index: 1,
                choice: 'true',
                probabilities: [0.05, 0.95]
              }
        );
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: response.body!
        };
      }
    })
  );
  const publicationId = newEntityId();
  const generation = await bootstrap.mount({
    ...host,
    publicationId,
    entries: [{ id: 'persist', name: 'lookup-persistence' }],
    moduleResolver: fixtureResolver(
      new Map([
        [
          'lookup-persistence',
          createMemoryPersistencePlugin('lookup-persistence', [], ledger.sessionTable)
        ]
      ])
    )
  });
  if (mode === 'disabled') await bootstrap.setSystemOneEnabled(false);
  const tenantId = newEntityId(),
    workspaceId = newEntityId(),
    userId = newEntityId();
  bootstrap.registerGovernedRoutes({
    routes: { governed: { name: 'fixture' } },
    clientFor: () => client,
    resolveInvocation: async ({ sessionId, callId }) => {
      const owner = await ledger.resolveRunForSession(sessionId!);
      if (!owner) return null;
      const invocation = invocationFor(owner, callId);
      return {
        ...invocation,
        principal: { ...invocation.principal, subjectId: userId, source: 'http-session' }
      };
    }
  });
  const execute = vi.fn(async () => ({}));
  const tools =
    strategy === 'tools'
      ? ['tools.load', 'data.alpha', 'data.beta']
      : strategy
        ? ['tools.load', 'skill.read', 'session.delegate']
        : ['tools.load', 'session.search'];
  for (const name of tools) {
    const definition: ToolDefinition = {
      name,
      description: name.startsWith('data.') ? '数据分析' : name,
      sideEffect: 'none',
      executionPin: { capability: name },
      parameters: { type: 'object', properties: {} },
      output: { schema: { type: 'object' }, render: () => [] },
      execute: async () => execute()
    };
    if (name === 'tools.load')
      registerDiscoveryFilter(
        definition,
        async (_, names) => new Set(mode === 'hidden' ? [] : names)
      );
    if (name === 'tools.load' && strategy === 'tools')
      registerSessionInitialTools(definition, async () => tools.slice(1));
    else if (name === 'tools.load' && strategy)
      registerRuntimeCatalog(definition, async () => ({ catalog: skills, query: '数据分析' }));
    generation.internalContext().tools.register(definition);
  }
  const executionBinding = buildExecutionBinding({
    principal: {
      tenantId,
      workspaceId,
      subject: { kind: 'user', id: userId },
      source: 'http-session',
      delegatedBy: null
    },
    agent: null,
    model: null,
    tools: tools.map((capability) => ({
      capability,
      capabilityVersion: '1.0.0',
      plugin: null,
      operations: []
    })),
    ...(strategy &&
      strategy !== 'tools' && {
        onDemandPluginContext: true,
        catalogCandidates: skills.map(({ kind, id, digest }) => ({ kind, id, digest }))
      }),
    skills: [],
    budget: { maxCalls: 10, maxAttemptsPerCall: 2, runDeadlineMs: 60000 },
    compilerVersion: 'fixture/v1',
    targetRequirements: { networkPolicy: null, deploymentTarget: null, sandboxProvider: null }
  });
  const runId = newEntityId(),
    sessionId = newEntityId();
  if (strategy && strategy !== 'tools') {
    const materials = ['图表偏好', '统计偏好'].map((text) => ({
      source: {
        provider: 'keeco.memory',
        resourceType: 'personal',
        id: newEntityId(),
        part: 'entry',
        revision: '1',
        digest: memoryMaterialDigest(text)
      },
      label: 'personal',
      visibility: 'private',
      form: 'original',
      mediaType: 'text/plain',
      text
    }));
    const content = JSON.stringify({
      format: 'keeco.resource-memory.v1',
      scope: { kind: 'resource', tenantId, userId, sessionId },
      trust: 'reference',
      materials,
      selection: {
        policy: { id: 'selected', version: '1' },
        maxBytes: 4096,
        inputDigest: 'input',
        sourceDigest: 'memory',
        queryDigest: 'query',
        materials: materials.map(({ source }) => ({
          key: source.id,
          revision: '1',
          digest: source.digest,
          disposition: 'selected'
        }))
      }
    });
    let reads = 0;
    registerReferenceComposer(
      generation.internalContext(),
      {
        assembleReferences: async (request) =>
          createReferenceAssembly(request, [{ id: 'keeco.core-memory', version: '5', content }]),
        validateReferences: async () => {
          if (strategy === 'revoked' && ++reads === 1) throw new Error('revoked');
        }
      },
      { required: true, requestFor: async (_assembly, signal) => ({ runId, sessionId, signal }) }
    );
  }
  ledger.seedRun(runId);
  const selected = await orchestrator.selectOrCreate({
    executionBinding,
    sessionContext: {
      sessionId,
      policyRevision: 1,
      sourceInputSeq: 1,
      digest: 'fixture',
      sections: []
    },
    ownership: {
      tenantId,
      workspaceId,
      conversationId: sessionId,
      runId,
      runtimeSessionId: newEntityId(),
      publicationId,
      generationId: generation.id,
      createdAt: new Date().toISOString()
    },
    agentOptions: { provider: 'governed', model: 'fixture' },
    resume: false
  });
  if (selected.path !== 'bridge') throw Error('Expected native bridge');
  const inputId = newEntityId();
  expect(await orchestrator.deliver(runId, inputId, text)).toBe(true);
  await selected.run.whenIdle();
  const events = selected.run.agent.session.workingEvents();
  const [input] = await ledger.loadRunInputs(runId);
  expect(input?.inputId).toBe(inputId);
  expect(input?.sessionEventSeq).toBeLessThan(events.find((e) => e.type === 'turn/start')!.seq);
  expect(client.calls).toHaveLength(1);
  expect(execute).not.toHaveBeenCalled();
  return {
    trace,
    sent,
    prompt: JSON.stringify(client.calls[0]!.transcript),
    visible: client.calls[0]!.tools.map((tool) => tool.id),
    events
  };
}

it('preselects an authorized read tool for the first chat from an already persisted input', async () => {
  const { trace, visible, events } = await firstStep('bound');
  expect(trace).toEqual(['jev', 'provider']);
  expect(visible.sort()).toEqual(['session.search', 'tools.load']);
  expect(events.filter((e) => e.type === 'decision/consumed')).toMatchObject([
    { data: { selected: ['session.search'] } }
  ]);
});

it.each(['disabled', 'unbound', 'hidden'] as const)(
  'uses normal discovery without Jev when %s',
  async (mode) => {
    const { trace, visible } = await firstStep(mode);
    expect(trace).toEqual(['provider']);
    expect(visible).toEqual(['tools.load']);
  }
);

it.each(['你好', '别查上回聊的内容'])('skips source decisions for “%s”', async (text) => {
  const { trace, visible, events } = await firstStep('bound', text);
  expect(trace).toEqual(['provider']);
  expect(visible).toEqual(['tools.load']);
  expect(events.some((event) => event.type === 'decision/consumed')).toBe(false);
});

const comparison = '分别进行数据分析，比较结果';
it('applies only selected authorized skills, optional references and delegation guidance before the first execution step', async () => {
  const { sent, prompt, events, trace } = await firstStep('bound', comparison, 'bound');
  expect(trace).toEqual(['jev', 'jev', 'jev', 'provider']);
  expect(prompt).toContain('Establish prerequisites');
  expect(prompt).toContain('consider item 2 first');
  expect(prompt.indexOf('Beta')).toBeGreaterThan(-1);
  expect(prompt.indexOf('Beta')).toBeLessThan(prompt.indexOf('Alpha'));
  expect(sent.filter((request) => request.includes('统计偏好'))).toHaveLength(1);
  expect(sent.filter((request) => request.includes('Beta'))).toHaveLength(1);
  expect(events.filter((e) => e.type === 'decision/consumed')).toHaveLength(3);
  expect(JSON.stringify(events.filter((e) => e.type === 'decision/requested'))).not.toContain(
    '统计偏好'
  );
});

it.each(['unbound', 'uncertain', 'disabled'] as const)(
  'keeps the original execution context for %s strategies',
  async (mode) => {
    const { sent, prompt } = await firstStep(
      mode === 'disabled' ? 'disabled' : 'bound',
      comparison,
      mode === 'disabled' ? 'bound' : mode
    );
    expect(sent).toHaveLength(mode === 'uncertain' ? 3 : 0);
    expect(prompt).not.toContain('Establish prerequisites');
    expect(prompt).not.toContain('consider item 2 first');
    expect(prompt.indexOf('Alpha')).toBeLessThan(prompt.indexOf('Beta'));
  }
);

it('rechecks the memory source before sending any excerpts and isolates rejection from other decisions', async () => {
  const { sent, prompt } = await firstStep('bound', comparison, 'revoked');
  expect(sent).toHaveLength(2);
  expect(JSON.stringify(sent)).not.toContain('统计偏好');
  expect(prompt).not.toContain('consider item 2 first');
  expect(prompt).toContain('Establish prerequisites');
});

it('moves only the preferred authorized tool ahead without hiding the alternatives', async () => {
  const { trace, visible } = await firstStep('bound', '进行数据分析', 'tools');
  expect(trace).toEqual(['jev', 'provider']);
  expect(visible[0]).toBe('data.beta');
  expect(visible.sort()).toEqual(['data.alpha', 'data.beta', 'tools.load']);
  const denied = await firstStep('hidden', '进行数据分析', 'tools');
  expect(denied.sent).toEqual([]);
  expect(denied.visible).toEqual(['tools.load']);
});
