import { describe, expect, it, vi } from 'vitest';
import {
  AgentRunService,
  InMemoryRunStore,
  LocalTrustedTarget,
  buildExecutionBinding,
  applyModelResponse,
  applyToolReceipts,
  initialDriverState,
  nextDriverAction,
  type AgentRunServiceOptions,
  type ModelClient,
  type ExecutionBinding,
  type ExecutionPrincipal,
  type ModelGenerateRequest,
  type ToolCapability
} from '@keeco/agent-runtime';
import { NativeAgentTools } from '@keeco/execution-plane';
import { catalogSearchTools } from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import { runApproval } from './helpers/permission-policy.js';

const principal: ExecutionPrincipal = {
  tenantId: 'local',
  workspaceId: 'default',
  subject: { kind: 'user', id: 'owner' },
  source: 'http-session',
  delegatedBy: null
};
const toolCall = (name: string, input: unknown = {}, id = name) => ({
  content: null,
  toolCalls: [{ id, name, arguments: JSON.stringify(input) }]
});
const answer = (content = '你好') => ({ content, toolCalls: [] });

function setup(
  model: ModelClient,
  external: ToolCapability[] = [],
  agent: ExecutionBinding['agent'] = null
) {
  const store = new InMemoryRunStore();
  const native = new NativeAgentTools({ store });
  const targets = [new LocalTrustedTarget(model, external), native];
  const options: AgentRunServiceOptions = {
    store,
    approvalPolicy: runApproval(store),
    targets,
    scope: principal,
    authority: 'test',
    resolver: {
      async resolveForSubmission({ submission }) {
        return {
          ok: true,
          binding: buildExecutionBinding({
            principal,
            agent,
            model: null,
            tools: (submission.tools ?? []).map((capability) => {
              const sessionRole = native.describeCapability(capability)?.sessionRole;
              return {
                capability,
                capabilityVersion: '1.0.0',
                plugin: null,
                operations: [],
                ...(sessionRole ? { sessionRole } : {})
              };
            }),
            skills: [],
            budget: { maxCalls: 50, maxAttemptsPerCall: 2, runDeadlineMs: 60000 },
            compilerVersion: 'test/v1',
            targetRequirements: {
              networkPolicy: null,
              deploymentTarget: null,
              sandboxProvider: null
            }
          })
        };
      }
    },
    revalidator: {
      async revalidateForDispatch() {
        return { ok: true };
      }
    }
  };
  const service = new AgentRunService(options);
  const submit = async (
    key: string,
    tools = [...native.capabilities, ...external.map((t) => t.id)]
  ) => {
    const submitted = await service.submit(
      { idempotencyKey: key, prompt: key, tools, approvalMode: 'full_access' },
      { principal }
    );
    if (submitted.outcome !== 'created') throw new Error('submit failed');
    return submitted.run.id;
  };
  return { service, native, store, options, submit };
}

describe('ordinary run tool discovery and completion', () => {
  it.each(['published-agent', 'old-discovery-schema'] as const)(
    'preserves explicit completion and tools for %s',
    async (compatibility) => {
      let round = 0;
      const fixture = setup(
        {
          id: 'compatibility',
          async generate(request) {
            expect(request.tools.some((tool) => tool.id === 'agent.result')).toBe(true);
            expect(request.tools.some((tool) => tool.id === 'agent.finish')).toBe(true);
            if (round++ === 0) return answer();
            return toolCall('agent.finish', { status: 'completed', summary: '你好' });
          }
        },
        [],
        compatibility === 'published-agent'
          ? {
              agentId: newEntityId(),
              installationId: newEntityId(),
              installationVersion: 1,
              releaseId: newEntityId(),
              revisionId: newEntityId(),
              revisionDigest: `sha256:${'a'.repeat(64)}`,
              candidateId: newEntityId(),
              candidateDigest: `sha256:${'b'.repeat(64)}`,
              behaviorDigest: `sha256:${'c'.repeat(64)}`,
              decisionId: newEntityId(),
              compilerVersion: 'fixture/v1'
            }
          : null
      );
      if (compatibility === 'old-discovery-schema') {
        const describe = fixture.native.describeCapability.bind(fixture.native);
        vi.spyOn(fixture.native, 'describeCapability').mockImplementation((id) => {
          const capability = describe(id);
          return id === 'tools.load' && capability
            ? { ...capability, inputSchema: { type: 'object', properties: {} } }
            : capability;
        });
      }
      const id = await fixture.submit(compatibility);
      await fixture.service.dispatchAll();
      expect(round).toBe(2);
      expect(await fixture.store.getRun(id)).toMatchObject({
        status: 'succeeded',
        driverState: { requireCompletion: true }
      });
      expect((await fixture.store.getRun(id))!.driverState).not.toHaveProperty('toolDiscovery');
    }
  );

  it('settles an immediately preceding public checkpoint answer without generating the text twice', async () => {
    let round = 0;
    const fixture = setup({
      id: 'checkpoint-reference',
      async generate() {
        return round++ === 0
          ? answer('Verified public answer')
          : toolCall('agent.finish', { status: 'completed', reuseCheckpointReply: true });
      }
    });
    const id = await fixture.submit('reuse checkpoint', ['agent.finish']);
    await fixture.service.dispatchAll();
    expect(round).toBe(2);
    expect(await fixture.store.getRun(id)).toMatchObject({
      status: 'succeeded',
      driverState: { finalOutput: 'Verified public answer' }
    });
  });

  it('answers a greeting once with a thin tool surface despite a large sealed catalog', async () => {
    const requests: ModelGenerateRequest[] = [];
    const external = Array.from({ length: 40 }, (_, i): ToolCapability => ({
      id: `external.tool_${i}`,
      version: '1.0.0',
      sideEffect: 'none',
      description: 'DEFERRED_DEFINITION '.repeat(200),
      inputSchema: { type: 'object', properties: {} },
      async run() {
        throw new Error('not called');
      }
    }));
    const fixture = setup(
      {
        id: 'hello',
        async generate(request) {
          requests.push(request);
          return answer();
        }
      },
      external
    );
    const id = await fixture.submit('hello');
    await fixture.service.dispatchAll();
    expect(await fixture.store.getRun(id)).toMatchObject({ status: 'succeeded', output: '你好' });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.tools.map((t) => t.id)).toEqual([
      'tools.load',
      ...catalogSearchTools,
      'agent.result',
      'agent.plan',
      'session.question'
    ]);
    expect(JSON.stringify(requests[0])).not.toContain('DEFERRED_DEFINITION');
    expect((await fixture.store.listCalls(id)).filter((c) => c.kind === 'tool')).toHaveLength(0);
    expect((await fixture.store.getRun(id))!.binding!.tools.length).toBeGreaterThan(40);
  });

  it('searches external parameter metadata, loads only matches, and allows an unplanned simple answer', async () => {
    let round = 0;
    const read = vi.fn(async () => ({ value: 42 }));
    const fixture = setup(
      {
        id: 'search',
        async generate(request) {
          if (round++ === 0) return toolCall('tools.load', { query: 'diagnosticlabel742' });
          expect(request.tools.find((t) => t.id === 'external.read')?.inputSchema).toMatchObject({
            properties: { diagnosticlabel742: { type: 'string' } }
          });
          expect(request.tools.some((t) => t.id === 'memory.write')).toBe(false);
          if (round === 2) return toolCall('external.read', { diagnosticlabel742: 'sample' });
          return answer('42');
        }
      },
      [
        {
          id: 'external.read',
          version: '1.0.0',
          sideEffect: 'none',
          description: 'Read a value',
          inputSchema: { type: 'object', properties: { diagnosticlabel742: { type: 'string' } } },
          run: read
        }
      ]
    );
    const id = await fixture.submit('read');
    await fixture.service.dispatchAll();
    expect(read).toHaveBeenCalledOnce();
    expect(round).toBe(3);
    expect(await fixture.store.getRun(id)).toMatchObject({
      status: 'succeeded',
      output: '42',
      driverState: { discoveredTools: ['external.read'] }
    });
  });

  it('keeps planned work and finalization gates after discovery, including failed premature finish', async () => {
    let round = 0;
    const write = vi.fn(async () => ({ verified: true }));
    const fixture = setup(
      {
        id: 'complex',
        async generate(request) {
          if (round++ === 0)
            return {
              content: null,
              toolCalls: [
                ...toolCall('tools.load', { names: ['external.write'] }).toolCalls,
                ...toolCall('agent.plan', {
                  steps: [{ text: 'Write and verify', status: 'in_progress' }]
                }).toolCalls
              ]
            };
          expect(request.tools.some((t) => t.id === 'agent.finish')).toBe(true);
          if (round === 2) return toolCall('external.write');
          if (round === 3) return answer('Premature completion claim');
          if (round === 4)
            return toolCall(
              'agent.finish',
              { status: 'completed', summary: 'Premature finish' },
              'premature'
            );
          expect(round).toBe(5);
          expect(write).toHaveBeenCalledOnce();
          return toolCall(
            'agent.finish',
            { status: 'completed', summary: 'Verified', completedStepIndexes: [0] },
            'verified'
          );
        }
      },
      [{ id: 'external.write', version: '1.0.0', sideEffect: 'idempotent', run: write }]
    );
    const id = await fixture.submit('complex');
    await fixture.service.dispatchAll();
    expect(await fixture.store.getRun(id)).toMatchObject({
      status: 'succeeded',
      output: 'Verified'
    });
    const finishes = (await fixture.store.listCalls(id)).filter(
      (c) => c.capabilityId === 'agent.finish'
    );
    expect(finishes.map((c) => c.status)).toEqual(['failed', 'succeeded']);
    expect(round).toBe(5);
  });

  it('refuses unavailable names and guessed unbound calls without executing them', async () => {
    let round = 0;
    const write = vi.fn(async () => ({}));
    const fixture = setup(
      {
        id: 'unauthorized',
        async generate(request) {
          expect(request.tools.some((t) => t.id === 'external.secret')).toBe(false);
          if (round++ === 0) return toolCall('tools.load', { names: ['external.secret'] });
          if (round === 2) return toolCall('external.secret');
          return answer('Unavailable');
        }
      },
      [{ id: 'external.secret', version: '1.0.0', sideEffect: 'idempotent', run: write }]
    );
    const id = await fixture.submit('unauthorized', fixture.native.capabilities);
    await fixture.service.dispatchAll();
    expect(write).not.toHaveBeenCalled();
    expect(
      (await fixture.store.listCalls(id)).filter((c) => c.kind === 'tool').map((c) => c.status)
    ).toEqual(['failed', 'failed']);
    expect((await fixture.store.getRun(id))?.driverState).toMatchObject({ discoveredTools: [] });
  });

  it('does not load the full catalog when a query has no match or lists names', async () => {
    let round = 0;
    const fixture = setup({
      id: 'empty',
      async generate(request) {
        expect(request.tools.map((t) => t.id)).toEqual([
          'tools.load',
          'agent.plan',
          'session.question'
        ]);
        if (round++ === 0) return toolCall('tools.load', { query: 'zxqv874625' });
        if (round === 2) return toolCall('tools.load');
        return answer();
      }
    });
    const id = await fixture.submit('empty');
    await fixture.service.dispatchAll();
    expect((await fixture.store.getRun(id))?.driverState).toMatchObject({ discoveredTools: [] });
  });

  it('rechecks authorization after discovery and does not execute a revoked tool', async () => {
    let round = 0;
    let revoked = false;
    const write = vi.fn(async () => ({}));
    const fixture = setup(
      {
        id: 'revoked',
        async generate(request) {
          if (round++ === 0) return toolCall('tools.load', { names: ['external.write'] });
          if (round === 2) {
            expect(request.tools.some((tool) => tool.id === 'external.write')).toBe(true);
            revoked = true;
            return toolCall('external.write');
          }
          return answer('Access was revoked');
        }
      },
      [{ id: 'external.write', version: '1.0.0', sideEffect: 'idempotent', run: write }]
    );
    const service = new AgentRunService({
      ...fixture.options,
      revalidator: {
        async revalidateForDispatch(claim) {
          return revoked && claim.call.capabilityId === 'external.write'
            ? { ok: false, reason: 'plugin_operation_revoked', message: 'revoked' }
            : { ok: true };
        }
      }
    });
    const id = await fixture.submit('revoked');
    await service.dispatchAll();
    expect(write).not.toHaveBeenCalled();
    expect(
      (await fixture.store.listCalls(id)).find((c) => c.capabilityId === 'external.write')
    ).toMatchObject({
      status: 'failed',
      error: { code: 'plugin_operation_revoked' }
    });
  });

  it('keeps approval pending after loading a write tool, without an early final answer', async () => {
    let round = 0;
    const write = vi.fn(async () => ({}));
    const fixture = setup(
      {
        id: 'approval',
        async generate() {
          if (round++ === 0) return toolCall('tools.load', { names: ['external.write'] });
          return toolCall('external.write');
        }
      },
      [{ id: 'external.write', version: '1.0.0', sideEffect: 'idempotent', run: write }]
    );
    const submitted = await fixture.service.submit(
      {
        idempotencyKey: 'approval',
        prompt: 'write',
        approvalMode: 'on_demand',
        tools: [...fixture.native.capabilities, 'external.write']
      },
      { principal }
    );
    if (submitted.outcome !== 'created') throw new Error('submit failed');
    await fixture.service.dispatchAll();
    expect(write).not.toHaveBeenCalled();
    expect(round).toBe(2);
    expect(
      (await fixture.store.listCalls(submitted.run.id)).find(
        (c) => c.capabilityId === 'external.write'
      )?.approval?.status
    ).toBe('pending');
    expect((await fixture.store.getRun(submitted.run.id))?.status).not.toBe('succeeded');
  });

  it('rebuilds discovered tools from committed receipts after restart and resets the next run', async () => {
    let round = 0;
    let available = true;
    const fixture = setup({
      id: 'recovery',
      async generate(request) {
        if (round++ === 0) return toolCall('tools.load', { names: ['agent.result'] });
        expect(request.tools.some((t) => t.id === 'agent.result')).toBe(round === 2);
        return answer();
      }
    });
    const options = { ...fixture.options, canServeRun: () => available };
    const first = new AgentRunService(options);
    const id = await fixture.submit('recovery');
    const execute = fixture.native.execute.bind(fixture.native);
    vi.spyOn(fixture.native, 'execute').mockImplementation(async (...args) => {
      const receipt = await execute(...args);
      if (args[0].capabilityId === 'tools.load') available = false;
      return receipt;
    });
    await first.dispatchAll();
    expect(round).toBe(1);
    available = true;
    const restarted = new AgentRunService(options);
    await restarted.recover();
    await restarted.dispatchAll();
    expect(await fixture.store.getRun(id)).toMatchObject({
      status: 'succeeded',
      driverState: { discoveredTools: ['agent.result'] }
    });
    await fixture.submit('new-request');
    await restarted.dispatchAll();
    expect(round).toBe(3);
  });

  it('retains strict old checkpoints and rejects failed or mixed finalization receipts', () => {
    const old = { ...initialDriverState('old task'), requireCompletion: true };
    expect(nextDriverAction(applyModelResponse(old, answer())).action).toBe('create-model-call');
    const start = {
      ...initialDriverState('task'),
      completionPolicy: 'when-planned' as const,
      plan: [{ text: 'Work', status: 'in_progress' as const }]
    };
    const mixed = applyModelResponse(start, {
      content: null,
      toolCalls: [...toolCall('agent.finish').toolCalls, ...toolCall('external.write').toolCalls]
    });
    expect(
      nextDriverAction(
        applyToolReceipts(mixed, [
          {
            toolCallId: 'agent.finish',
            succeeded: true,
            output: '{"status":"completed","summary":"Done"}'
          },
          { toolCallId: 'external.write', succeeded: true, output: '{}' }
        ])
      ).action
    ).toBe('create-model-call');
    const failed = applyToolReceipts(applyModelResponse(start, toolCall('agent.finish')), [
      {
        toolCallId: 'agent.finish',
        succeeded: false,
        output: '{"status":"completed","summary":"Done"}'
      }
    ]);
    expect(nextDriverAction(applyModelResponse(failed, answer())).action).toBe('create-model-call');
  });
});

it('retains approved discovered tools across task answers, but not fresh or conversational requests', async () => {
  let round = 0;
  const fixture = setup(
    {
      id: 'continuation-discovery',
      async generate() {
        if (round++ === 0)
          return toolCall('tools.load', { names: ['external.read', 'external.revoked'] });
        return answer('已准备');
      }
    },
    ['external.read', 'external.revoked'].map((id): ToolCapability => ({
      id,
      version: '1.0.0',
      sideEffect: 'none',
      description: id,
      inputSchema: { type: 'object', properties: {} },
      async run() {
        return { ok: true };
      }
    }))
  );
  const approved = [...fixture.native.capabilities, 'external.read', 'external.revoked'];
  const context = {
    sessionId: 'same-session',
    policyRevision: 1,
    digest: 'fixture',
    sourceInputSeq: 1,
    answeringInputSeq: 1,
    sections: []
  };
  const submitted = await fixture.service.submit(
    { idempotencyKey: 'original', prompt: 'original', tools: approved },
    { principal }
  );
  if (submitted.outcome !== 'created') throw Error('Source submission refused');
  await fixture.service.dispatchAll();
  const original = (await fixture.store.getRun(submitted.run.id))!;
  expect(original.status, JSON.stringify(original.failure)).toBe('succeeded');
  expect(original.driverState).toMatchObject({
    discoveredTools: expect.arrayContaining(['external.read', 'external.revoked'])
  });
  // This fixture has no Session context reader. Add only the already-validated
  // source identity at the ledger seam; discovery itself above ran for real.
  const getRun = fixture.store.getRun.bind(fixture.store);
  vi.spyOn(fixture.store, 'getRun').mockImplementation(async (id) => {
    const run = await getRun(id);
    return run?.id === original.id
      ? { ...run, input: { ...run.input, sessionContext: context } }
      : run;
  });
  for (const [name, extra, expected] of [
    [
      'answer',
      { continuationRunId: original.id, questionResponseMode: 'continue' },
      ['external.read', 'tools.load']
    ],
    ['conversation', { continuationRunId: original.id, questionResponseMode: 'respond' }, []],
    ['new-request', {}, []],
    ['other-session', { continuationRunId: original.id, sessionId: 'different-session' }, []]
  ] as const) {
    const next = await fixture.service.submit(
      {
        idempotencyKey: name,
        prompt: name,
        tools: approved.filter((tool) => tool !== 'external.revoked')
      },
      { principal, sessionContext: { ...context, answeringInputSeq: 2, ...extra } }
    );
    if (next.outcome !== 'created') throw Error('Continuation submission refused');
    const state = (await fixture.store.getRun(next.run.id))!.driverState as {
      discoveredTools: string[];
    };
    expect(state.discoveredTools).toEqual(expected);
  }
});
