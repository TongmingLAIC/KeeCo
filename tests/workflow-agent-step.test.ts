import { describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import {
  AgentRunService,
  InMemoryRunStore,
  LocalTrustedTarget,
  EchoModelAdapter,
  passthroughAgentContextComposer,
  measureModelInputSize,
  type ModelInputSizeRequest,
  type CallRecord,
  type RunRecord,
  type ToolCapability
} from '@keeco/agent-runtime';
import {
  GRAPH_DRIVER_VERSION,
  parseGraphValue,
  type GraphNodeRequest
} from '@keeco/agent-runtime/graph';
import {
  NativeGraphExecutionPort,
  WorkflowGraphExecutionPort,
  type WorkflowExecutionRecord
} from '@keeco/execution-plane';

/** Explicit adapter fixtures. Publication/credential proof is covered by the
 * authority suites; these exercise the production node/context implementations. */
function fixture(dropSkillInstructions = false) {
  const revision = `sha256:${'a'.repeat(64)}`;
  const tool = {
    capability: 'fixture.office',
    capabilityVersion: '1.0.0',
    operations: ['inspect', 'write'],
    plugin: { resolutionDigest: 'resolution', provider: { definitionRevisionDigest: revision } }
  };
  const run = {
    id: 'run-fixture',
    tenantId: 'tenant',
    workspaceId: 'workspace',
    idempotencyKey: 'workflow:fixture',
    binding: {
      graph: {},
      tools: [tool],
      skills: [],
      targetRequirements: {
        deploymentTarget: 'platform',
        networkPolicy: 'isolated',
        sandboxProvider: null
      }
    },
    input: {
      tools: [],
      sessionContext: { sections: [{ role: 'agent', text: 'previous real answer' }] }
    }
  } as unknown as RunRecord;
  const request = {
    key: 'fixture-agent-request',
    node: {
      id: 'agent',
      kind: 'AgentStep',
      inputs: [],
      outputs: [{ name: 'response' }],
      config: {
        agentStep: {
          modelDependencyId: 'model',
          instructions: 'Node instructions',
          tools: [
            { pluginBindingId: 'office', operation: 'inspect', description: 'Inspect a document' }
          ]
        }
      }
    },
    input: parseGraphValue('{"messages":[{"role":"user","content":"Read the document"}]}')
  } as unknown as GraphNodeRequest;
  const capability: ToolCapability = {
    id: tool.capability,
    version: tool.capabilityVersion,
    sideEffect: 'none',
    inputSchema: {
      type: 'object',
      properties: { operation: { type: 'string', enum: ['inspect', 'write'] } }
    },
    async run() {
      throw new Error('Unit fixture must not invoke a tool');
    }
  };
  const instructions = vi.fn(async () => ({
    ok: true as const,
    instructions: [{ revisionId: 'skill-revision', text: 'Verified fixture skill bytes' }]
  }));
  const service = new AgentRunService({
    store: new InMemoryRunStore(),
    authority: 'fixture',
    scope: { tenantId: 'tenant', workspaceId: 'workspace' },
    targets: [new LocalTrustedTarget(new EchoModelAdapter(), [capability])],
    ...(dropSkillInstructions
      ? {
          context: {
            assemble: async (
              input: Parameters<typeof passthroughAgentContextComposer.assemble>[0]
            ) => ({
              ...(await passthroughAgentContextComposer.assemble(input)),
              instructions: []
            })
          }
        }
      : {}),
    instructions: { instructionsFor: instructions }
  });
  const execution = {
    id: 'fixture',
    tenantId: run.tenantId,
    agentRunId: run.id,
    workflowId: 'office-workflow',
    runtimeAuthority: 'production',
    runtimeRevisionId: 'sealed-revision'
  } as WorkflowExecutionRecord;
  const port = new NativeGraphExecutionPort({
    interactions: { poll: async () => null },
    artifacts: {
      execution: async (tenantId, executionId, runId) =>
        tenantId === execution.tenantId &&
        executionId === execution.id &&
        runId === execution.agentRunId
          ? execution
          : null,
      pluginDigest: async (reference, bindingId) =>
        reference === execution && bindingId === 'office' ? 'resolution' : undefined,
      sealedSpec: async () => null,
      agentPluginDigest: async () => undefined,
      agentDebugPluginDigest: async () => undefined
    },
    agentPins: null,
    prepareAgentModel: (...args) => service.prepareGraphAgentModel(...args)
  });
  port.load = async () => ({
    plan: {
      definition: {
        instructions: { system: 'Published instructions' },
        pluginBindings: [
          { id: 'office', pluginDependencyId: 'office-dep', operations: ['inspect', 'write'] }
        ],
        dependencyRequirements: [{ id: 'office-dep', revisionDigest: revision }]
      }
    } as never,
    input: request.input
  });
  const call = (
    sequence: number,
    kind: 'model' | 'tool',
    input: Record<string, unknown>,
    result: Record<string, unknown>
  ) =>
    ({
      kind,
      status: 'succeeded',
      capabilityId: kind === 'model' ? 'model.generate' : tool.capability,
      input: { ...input, graphRequest: { sequence } },
      result
    }) as unknown as CallRecord;
  return { run, request, port, call, instructions, service };
}

describe('production graph AgentStep port', () => {
  it('adapts scheduled natural language to the published input schema without relaxing structured callers', async () => {
    const plan = {
      digest: 'sealed-plan',
      definition: {
        interface: { inputSchemaRef: '#/schemas/request' },
        graph: {
          schemas: [
            {
              name: 'request',
              schema: {
                type: 'object',
                properties: [{ name: 'question', schema: { type: 'string' } }]
              }
            }
          ]
        }
      }
    };
    const port = new WorkflowGraphExecutionPort({
      pool: {} as Pool,
      agentPins: { resolveInstalledRelease: async () => ({ graph: { plan } }) } as never
    });
    const run = {
      idempotencyKey: 'automation:occurrence',
      tenantId: 'tenant',
      binding: {
        agent: { agentId: 'installed' },
        graph: { planDigest: 'sealed-plan' },
        tools: [],
        principal: { source: 'automation' }
      },
      input: { prompt: '请整理过去七天的 Agent 进展' }
    } as unknown as RunRecord;
    expect((await port.load(run))?.input).toEqual(
      parseGraphValue(JSON.stringify({ question: run.input.prompt }))
    );
    const structured = {
      ...run,
      binding: {
        ...run.binding!,
        principal: { ...run.binding!.principal, source: 'http-session' as const }
      }
    };
    await expect(port.load(structured)).rejects.toThrow('图 Agent 运行提示不是有效的图输入值。');
    structured.input = { ...run.input, prompt: '{"question":"structured request"}' };
    expect((await port.load(structured))?.input).toEqual(parseGraphValue(structured.input.prompt));
  });
  it('refuses tools when the execution does not belong to the recovering run', async () => {
    const f = fixture();
    await expect(
      f.port.advance(f.request, { ...f.run, id: 'other-run' }, [])
    ).rejects.toMatchObject({
      code: 'plugin_operation_revoked'
    });
  });
  it('does not prepare a model command when recovery is canceled', async () => {
    const f = fixture();
    const controller = new AbortController();
    controller.abort(new Error('recovery canceled'));
    expect(await f.port.advance(f.request, f.run, [], { signal: controller.signal })).toEqual({
      kind: 'waiting'
    });
  });

  it('refuses to claim adoption if context assembly drops the supplement', async () => {
    const f = fixture();
    f.run.driverState = {
      version: GRAPH_DRIVER_VERSION,
      steers: [{ inputId: 's1', text: 'Read page two.', requestKey: f.request.key }]
    } as never;
    const prepare = f.service.prepareGraphAgentModel.bind(f.service);
    vi.spyOn(f.service, 'prepareGraphAgentModel').mockImplementation(async (...args) => {
      const input = await prepare(...args);
      return input ? { ...input, transcript: [] } : undefined;
    });
    expect(await f.port.advance(f.request, f.run, [])).toMatchObject({
      kind: 'ready',
      outcome: 'failed',
      code: 'graph_steer_context_unavailable'
    });
  });

  it('adds only this node supplement to the actual assembled model input', async () => {
    const f = fixture();
    const supplement = { inputId: 's1', text: 'Read the second page too.' };
    f.run.driverState = {
      version: GRAPH_DRIVER_VERSION,
      steers: [
        { ...supplement, requestKey: f.request.key },
        { inputId: 'other', text: 'Another node only', requestKey: 'other-node' }
      ]
    } as never;
    const answer = f.call(0, 'model', { round: 0 }, { content: 'First answer', toolCalls: [] });
    const next = await f.port.advance(f.request, f.run, [answer]);
    expect(next).toMatchObject({
      kind: 'call',
      sequence: 1,
      call: {
        input: {
          steerInputs: [supplement],
          transcript: [
            { role: 'assistant', content: 'previous real answer' },
            { role: 'user', content: 'Read the document' },
            { role: 'assistant', content: 'First answer' },
            { role: 'user', content: supplement.text }
          ]
        }
      }
    });
    if (!next || next.kind !== 'call') throw new Error('expected model call');
    const final = f.call(1, 'model', next.call.input, {
      content: 'Both pages read.',
      toolCalls: []
    });
    expect(await f.port.advance(f.request, f.run, [answer, final])).toMatchObject({
      kind: 'ready',
      outcome: 'succeeded'
    });
    final.input.steerInputs = [{ ...supplement, text: 'tampered' }];
    expect(await f.port.advance(f.request, f.run, [answer, final])).toMatchObject({
      kind: 'ready',
      outcome: 'failed',
      code: 'graph_receipt_invalid'
    });
  });

  it('carries steer attachment parts through the assembled model input and refuses a receipt that drops them', async () => {
    const f = fixture();
    const parts = [
      {
        type: 'image',
        source: {
          kind: 'attachment',
          attachmentId: 'att_workflow',
          mediaType: 'image/png',
          byteSize: 8,
          digest: 'sha256:att_workflow'
        },
        name: 'att_workflow.png'
      }
    ] as never;
    const supplement = { inputId: 's-parts', text: '看这张标注截图。', parts };
    f.run.driverState = {
      version: GRAPH_DRIVER_VERSION,
      steers: [{ ...supplement, requestKey: f.request.key, ready: true }]
    } as never;
    const answer = f.call(0, 'model', { round: 0 }, { content: 'First answer', toolCalls: [] });
    const next = await f.port.advance(f.request, f.run, [answer]);
    expect(next).toMatchObject({
      kind: 'call',
      call: {
        input: {
          steerInputs: [supplement]
        }
      }
    });
    if (!next || next.kind !== 'call') throw new Error('expected model call');
    expect(next.call.input.transcript).toContainEqual({
      role: 'user',
      content: supplement.text,
      contentParts: parts
    });
    const final = f.call(1, 'model', next.call.input, {
      content: 'Marked target handled.',
      toolCalls: []
    });
    expect(await f.port.advance(f.request, f.run, [answer, final])).toMatchObject({
      kind: 'ready',
      outcome: 'succeeded'
    });
    // A receipt that kept the text but dropped the parts diverges from the
    // accepted supplement — the reducer refuses it as tampered evidence.
    const dropped = f.call(1, 'model', structuredClone(next.call.input), {
      content: 'Marked target handled.',
      toolCalls: []
    });
    (dropped.input.steerInputs as { parts?: unknown }[])[0]!.parts = undefined;
    expect(await f.port.advance(f.request, f.run, [answer, dropped])).toMatchObject({
      kind: 'ready',
      outcome: 'failed',
      code: 'graph_receipt_invalid'
    });
  });

  it('refuses to claim adoption when context assembly keeps the supplement text but drops its parts', async () => {
    const f = fixture();
    const parts = [
      {
        type: 'image',
        source: {
          kind: 'attachment',
          attachmentId: 'att_context',
          mediaType: 'image/png',
          byteSize: 8,
          digest: 'sha256:att_context'
        },
        name: 'att_context.png'
      }
    ] as never;
    f.run.driverState = {
      version: GRAPH_DRIVER_VERSION,
      steers: [
        { inputId: 's-ctx', text: '看这张截图。', parts, requestKey: f.request.key, ready: true }
      ]
    } as never;
    const answer = f.call(0, 'model', { round: 0 }, { content: 'First answer', toolCalls: [] });
    const prepare = f.service.prepareGraphAgentModel.bind(f.service);
    vi.spyOn(f.service, 'prepareGraphAgentModel').mockImplementation(async (...args) => {
      const input = await prepare(...args);
      return input
        ? {
            ...input,
            transcript: (input.transcript as { contentParts?: unknown }[]).map((entry) => {
              const { contentParts: _dropped, ...rest } = entry;
              return rest;
            })
          }
        : undefined;
    });
    expect(await f.port.advance(f.request, f.run, [answer])).toMatchObject({
      kind: 'ready',
      outcome: 'failed',
      code: 'graph_steer_context_unavailable'
    });
  });

  it('uses Session context and verified skill instructions with the node tool subset', async () => {
    const f = fixture();
    f.run.binding = {
      ...f.run.binding!,
      skills: [{ skillId: 'skill', revisionId: 'skill-revision' } as never]
    };
    const next = await f.port.advance(f.request, f.run, []);
    expect(next).toMatchObject({
      kind: 'call',
      sequence: 0,
      call: {
        kind: 'model',
        input: {
          context: { appliedSkills: [{ skillId: 'skill', revisionId: 'skill-revision' }] },
          transcript: [
            { role: 'assistant', content: 'previous real answer' },
            { role: 'user', content: 'Read the document' }
          ],
          instructions: expect.arrayContaining([
            'Published instructions',
            'Node instructions',
            'Verified fixture skill bytes'
          ]),
          tools: [
            {
              id: 'fixture.office',
              inputSchema: { properties: { operation: { enum: ['inspect'] } } }
            }
          ]
        }
      }
    });
    expect(f.instructions).toHaveBeenCalledWith(
      f.run.binding,
      expect.objectContaining({ runId: f.run.id, signal: expect.any(AbortSignal) })
    );
    if (next?.kind !== 'call') throw new Error('expected model call');
    expect(next.call.input.context).toMatchObject({
      inputSize: measureModelInputSize(next.call.input as unknown as ModelInputSizeRequest)
    });
  });

  it('does not record adoption when the assembled model input omits the verified document', async () => {
    const f = fixture(true);
    f.run.binding = {
      ...f.run.binding!,
      skills: [{ skillId: 'skill', revisionId: 'skill-revision' } as never]
    };
    const next = await f.port.advance(f.request, f.run, []);
    expect(next?.kind).toBe('call');
    if (!next || next.kind !== 'call') throw new Error('expected model call');
    expect(next.call.input.context).not.toHaveProperty('appliedSkills');
    expect(next.call.input.instructions).not.toContain('Verified fixture skill bytes');
  });

  it('continues from actual model/tool receipts and preserves intermediate prose', async () => {
    const f = fixture();
    const args = '{"operation":"inspect"}';
    const model = f.call(
      0,
      'model',
      { round: 0 },
      {
        content: 'I will read the document.',
        toolCalls: [{ id: 'm1', name: 'fixture.office', arguments: args }]
      }
    );
    expect(await f.port.advance(f.request, f.run, [model])).toMatchObject({
      kind: 'call',
      sequence: 1,
      call: { kind: 'tool', input: { operation: 'inspect', toolCallId: 'm1', rawArguments: args } }
    });
    const tool = f.call(
      1,
      'tool',
      { round: 1, toolCallId: 'm1', rawArguments: args },
      { title: 'Actual document' }
    );
    const next = await f.port.advance(f.request, f.run, [model, tool]);
    expect(next).toMatchObject({
      kind: 'call',
      sequence: 2,
      call: {
        kind: 'model',
        input: {
          transcript: expect.arrayContaining([
            expect.objectContaining({ role: 'assistant', content: 'I will read the document.' }),
            {
              role: 'tool',
              content: '{"title":"Actual document"}',
              toolCallId: 'm1',
              toolName: 'fixture.office'
            }
          ])
        }
      }
    });
    const answer = f.call(
      2,
      'model',
      { round: 2 },
      { content: 'The document is ready.', toolCalls: [] }
    );
    expect(await f.port.advance(f.request, f.run, [model, tool, answer])).toMatchObject({
      kind: 'ready',
      outcome: 'succeeded',
      outputs: { fields: { response: { fields: { text: { value: 'The document is ready.' } } } } }
    });
  });

  it('records refusal of an operation outside the node even when the run permits it', async () => {
    const f = fixture();
    const model = f.call(
      0,
      'model',
      { round: 0 },
      {
        content: null,
        toolCalls: [{ id: 'm1', name: 'fixture.office', arguments: '{"operation":"write"}' }]
      }
    );
    expect(await f.port.advance(f.request, f.run, [model])).toMatchObject({
      kind: 'call',
      call: { input: { admission: { code: 'graph_tool_not_allowed' } } }
    });
  });

  it('leaves node parameters to the sealed dispatch boundary rather than copying them into untrusted call input', async () => {
    const f = fixture();
    if (f.request.node.kind !== 'AgentStep') throw new Error('Agent node expected');
    f.request.node.config.agentStep.parameters = { temperatureMilli: 200 };
    const next = await f.port.advance(f.request, f.run, []);
    expect(next).toMatchObject({ kind: 'call', call: { capabilityId: 'model.generate' } });
    if (next?.kind !== 'call') throw new Error('Expected model call');
    expect(next.call.input).not.toHaveProperty('parameters');
    expect(next.call.input).not.toHaveProperty('modelGenerationParameters');
  });
});
