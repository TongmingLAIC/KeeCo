import { describe, expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { z } from 'zod';
import type { ModelGenerateRequest, RunRecord } from '@keeco/agent-runtime';
import type { ToolApprovalMode } from '@keeco/contracts';
import { toolReviewApprovalPrefix } from '@keeco/contracts';
import { LlmAdapter } from '@keeco/harness/runtime/models';
import {
  createUserMessage,
  type GenerateOptions,
  type StreamChunk
} from '@keeco/harness/runtime/types';
import type { BridgedToolApprovalRecord, RunToolApprovalPort } from '@keeco/harness';
import { TOOL_RUNTIME_SCHEDULER } from '@keeco/harness/runtime/tools';
import type { ToolDefinition } from '@keeco/harness/runtime/tools';
import { standardMcpPluginKey } from '@keeco/protocol-mcp';
import {
  AgentRunBridge,
  GovernedLlmAdapter,
  type CapabilityPermissions,
  HarnessBootstrap,
  createRunToolApprovalPolicy,
  createSessionApprovalPolicy,
  defineNativeToolDefinitions,
  defineOperationTool,
  readSessionModelMessage,
  startMcpDshToolSync
} from '@keeco/execution-plane';
import {
  FixtureSessionTable,
  MemoryRunLedger,
  createMemoryPersistencePlugin,
  fixtureResolver,
  until
} from './fixtures/dsh-run-path/helpers.js';
import { permissionControl } from './helpers/permission-policy.js';
import { agentRuntimeTools } from '@keeco/plugins/sessions';
import { runScript } from '../packages/execution-plane/src/script-sandbox.js';

/** In-memory approval transport; the real bridge/runtime still decide when
 * requests are required and whether a tool body may run. No network or DB. */
class Approvals implements RunToolApprovalPort {
  rows = new Map<string, BridgedToolApprovalRecord>();
  decision: 'approved' | 'rejected' | null = null;
  waiters: (() => void)[] = [];
  async recordPendingApproval(input: Parameters<RunToolApprovalPort['recordPendingApproval']>[0]) {
    const previous = this.rows.get(input.callId);
    if (previous) {
      if (
        previous.argumentsDigest !== input.argumentsDigest ||
        previous.toolName !== input.toolName
      )
        return { outcome: 'refused' as const, reason: 'digest-mismatch' as const };
      return {
        outcome: previous.status === 'pending' ? ('resumed' as const) : ('replay' as const),
        record: previous
      };
    }
    const record: BridgedToolApprovalRecord = {
      ...input,
      status: input.reviewedDecision ? 'approved' : 'pending',
      expiresAt: input.expiresAt.toISOString(),
      requestedAt: new Date().toISOString(),
      decidedAt: null,
      decidedBy: input.reviewedDecision
        ? toolReviewApprovalPrefix(input.policyRevision!, input.reviewedDecision.authorityDigest) +
          input.reviewedDecision.id
        : null
    };
    this.rows.set(input.callId, record);
    return { outcome: 'recorded' as const, record };
  }
  async awaitApproval(
    _runId: string,
    callId: string,
    signal: AbortSignal
  ): ReturnType<RunToolApprovalPort['awaitApproval']> {
    if (!this.decision && !signal.aborted)
      await new Promise<void>((resolve) => {
        const finish = () => {
          signal.removeEventListener('abort', finish);
          resolve();
        };
        this.waiters.push(finish);
        signal.addEventListener('abort', finish, { once: true });
      });
    if (signal.aborted) return 'cancelled' as const;
    const record = this.rows.get(callId)!;
    this.rows.set(callId, { ...record, status: this.decision! });
    return this.decision!;
  }
  decide(decision: 'approved' | 'rejected') {
    this.decision = decision;
    this.waiters.splice(0).forEach((wake) => wake());
  }
  async decideApproval(
    input: Parameters<RunToolApprovalPort['decideApproval']>[0]
  ): ReturnType<RunToolApprovalPort['decideApproval']> {
    if (input.decidedBy !== 'policy:denied:TOOL_INPUT_CHANGED')
      throw new Error('Use decide in this fixture');
    const record = {
      ...this.rows.get(input.callId)!,
      status: input.decision,
      decidedBy: input.decidedBy
    };
    this.rows.set(input.callId, record);
    this.decide(input.decision);
    return { outcome: 'decided', record };
  }
  async listApprovals() {
    return [...this.rows.values()];
  }
  async cancelPendingApprovals() {
    return 0;
  }
}

async function fixture(
  mode?: ToolApprovalMode,
  permissions?: Pick<CapabilityPermissions, 'offer' | 'allows'>,
  { policyAvailable = true, decision }: { policyAvailable?: boolean; decision?: boolean } = {}
) {
  const table = new FixtureSessionTable(),
    ledger = new MemoryRunLedger({ table });
  const id = newEntityId(),
    tenantId = newEntityId(),
    sessionId = newEntityId();
  ledger.seedRun(id);
  const record = {
    id,
    tenantId,
    workspaceId: newEntityId(),
    status: 'running',
    barrier: { active: false },
    input: {
      prompt: '',
      tools: [],
      ...(mode ? { approvalMode: mode } : {}),
      principal: {
        tenantId,
        workspaceId: 'workspace',
        subject: { kind: 'user', id: newEntityId() },
        source: 'http-session',
        delegatedBy: null
      }
    },
    binding: null,
    leaseGeneration: 1
  } as unknown as RunRecord;
  const store = {
    getRun: vi.fn(async () => record),
    revalidateSessionRun: vi.fn(async () => ({ ok: true as const }))
  };
  const waivers = createSessionApprovalPolicy({ createdInSession: async () => false });
  const port = new Approvals();
  const host = new HarnessBootstrap({ role: 'api', ownerId: 'approval-test' });
  const generation = await host.mount({
    role: 'api',
    ownerId: 'approval-test',
    publicationId: 'approval-test',
    ...(decision !== undefined ? { spec: { decision } } : {}),
    entries: [{ id: 'persistence', name: 'persistence' }],
    moduleResolver: fixtureResolver(
      new Map([['persistence', createMemoryPersistencePlugin('persistence', [], table)]])
    )
  });
  const preview = vi.fn();
  const committedModel = vi.fn(async () => {});
  const bridge = new AgentRunBridge(
    generation,
    ledger,
    {
      port,
      ...(policyAvailable
        ? { policy: createRunToolApprovalPolicy(store, waivers, permissions, permissionControl) }
        : {})
    },
    { publish: preview },
    undefined,
    undefined,
    committedModel
  );
  const run = await bridge.start({
    ownership: {
      tenantId,
      runId: id,
      conversationId: sessionId,
      runtimeSessionId: sessionId,
      publicationId: 'approval-test',
      generationId: generation.id,
      createdAt: new Date().toISOString()
    },
    agentOptions: { provider: 'unused', model: 'unused' },
    resume: false
  });
  const tools = generation.internalContext().tools;
  return {
    record,
    store,
    waivers,
    port,
    ledger,
    preview,
    committedModel,
    generation,
    run,
    tools,
    deliver: (text: string, mode?: 'steer') => bridge.deliver(run, newEntityId(), text, mode),
    execute: (name: string, args = {}, signal = new AbortController().signal, callId = 'call') =>
      tools.execute({ name, arguments: args, signal, callId: callId as never, agent: run.agent }),
    close: async () => {
      await bridge.dispose();
      await host.close();
    }
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
function native(
  h: Fixture,
  effect: ToolDefinition['sideEffect'] = 'idempotent',
  id = 'files.write',
  properties: Record<string, unknown> = {}
) {
  const body = vi.fn(async () => ({ done: true }));
  const [tool] = defineNativeToolDefinitions({
    specs: [{ id, description: id, schema: { type: 'object', properties }, sideEffect: effect! }],
    runFor: async () => h.record,
    invoke: body
  });
  h.tools.register(tool!);
  return { name: tool!.name, body };
}

function plugin(h: Fixture) {
  const body = vi.fn(async () => ({ done: true }));
  const operation = { name: 'write', sideEffect: 'idempotent' as const, handler: body };
  const { definition } = defineOperationTool(
    {
      pluginKey: 'approval-plugin',
      version: '1',
      operations: [operation],
      inputSchema: { type: 'object', properties: {} }
    } as never,
    operation,
    async () =>
      ({
        invocation: {},
        attempt: {},
        installation: null,
        signal: new AbortController().signal,
        release: async () => {}
      }) as never
  );
  h.tools.register(definition);
  return { name: definition.name, body };
}

function mcp(h: Fixture, readOnly = false) {
  const installationId = newEntityId();
  const component = {
    tenantId: h.record.tenantId,
    principal: {
      tenantId: h.record.tenantId,
      workspaceId: h.record.input.principal!.workspaceId,
      subjectId: h.record.input.principal!.subject.id,
      subjectKind: 'user',
      source: 'http-session'
    },
    installationId,
    packageKey: 'approval-mcp',
    packageDigest: 'sha256:fixture',
    componentId: 'server',
    controlVersion: 1,
    tools: [
      {
        name: 'write',
        description: 'Write',
        inputSchema: { type: 'object', properties: {} },
        ...(readOnly ? { annotations: { readOnlyHint: true } } : {})
      }
    ]
  };
  const capability = `plugin.${standardMcpPluginKey(component.packageKey, component.componentId)}`;
  h.record.binding = {
    principal: h.record.input.principal,
    tools: [
      {
        capability,
        capabilityVersion: '1',
        operations: ['write'],
        plugin: {
          installationId,
          packageKey: component.packageKey,
          packageDigest: component.packageDigest,
          installationControlVersion: 1,
          provider: {
            kind: 'package',
            protocol: 'mcp',
            sourceId: installationId,
            sourceRevisionId: 'server'
          }
        }
      }
    ]
  } as unknown as NonNullable<RunRecord['binding']>;
  const body = vi.fn(async () => ({
    replay: false,
    record: {
      id: newEntityId(),
      state: 'succeeded',
      failure: null,
      sendAttempts: 1,
      wireRequestIds: ['wire-call'],
      cancelRequested: false,
      result: { content: [] }
    }
  }));
  let components = [component];
  const sync = startMcpDshToolSync({
    owner: { readyComponents: () => components, call: body } as never,
    runFor: async () => h.record,
    pollMs: 0,
    register: (definitions) => {
      const disposers = definitions.map((definition) => h.tools.register(definition));
      return () => disposers.forEach((dispose) => dispose());
    }
  });
  sync.resync();
  return {
    name: 'mcp.approval-mcp.server.write',
    body,
    withdraw: () => {
      components = [];
    }
  };
}

function registerReviewer(h: Fixture) {
  const requests: GenerateOptions[] = [];
  class Reviewer extends LlmAdapter {
    async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
      requests.push(options);
      const text = '{"choice":"allow","reason":"The task requests this exact change."}';
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield { type: 'text-delta', index: 0, text };
      yield { type: 'block-end', index: 0, block: { type: 'text', text } };
      yield { type: 'finish', reason: { kind: 'stop' } };
    }
  }
  h.generation.internalContext().llm.registerAdapter(['unused'], new Reviewer());
  return requests;
}

function script(h: Fixture, bound = ['web.search', 'web.fetch']) {
  h.record.binding = {
    principal: h.record.input.principal,
    tools: ['tools.script', ...bound].map((capability) => ({ capability }))
  } as unknown as NonNullable<RunRecord['binding']>;
  const tool = agentRuntimeTools({
    store: { listCalls: async () => [] },
    catalog: { describeCapability: () => null },
    script: { run: runScript }
  }).find((entry) => entry.id === 'tools.script')!;
  const [definition] = defineNativeToolDefinitions({
    specs: [
      {
        id: tool.id,
        description: tool.description,
        schema: z.toJSONSchema(tool.schema) as Record<string, unknown>,
        sideEffect: 'none'
      }
    ],
    runFor: async () => h.record,
    invoke: (_id, input, run, signal, dispatch) => tool.run(input, run, signal, dispatch)
  });
  h.tools.register(definition!);
  return (source: string) => h.execute('tools.script', { script: source });
}

describe('a script calls tools as the model would', () => {
  it('gives each read its own approval check and receipt, and returns only its value', async () => {
    const h = await fixture('on_demand');
    try {
      const search = native(h, 'none', 'web.search', { n: { type: 'number' } });
      search.body.mockImplementation(async () => ({ results: ['a', 'b'] }) as never);
      const write = native(h, 'idempotent', 'files.write');
      const run = script(h);
      const done = await run(
        "const all = await Promise.all([1, 2].map((n) => call('web_search', { n }))); return all.flatMap((r) => r.results).length;"
      );
      expect(done).toMatchObject({
        isError: false,
        value: { result: 4, calls: [{ tool: 'web_search' }, { tool: 'web_search' }] }
      });
      const receipts = await h.ledger.loadCorrelations(h.record.id);
      expect(
        receipts.map((call) => [call.callId, call.providerOrTool, call.receipt?.outcome])
      ).toEqual(
        expect.arrayContaining([
          ['tool:call', 'tools.script', 'succeeded'],
          ['tool:call.1', 'web.search', 'succeeded'],
          ['tool:call.2', 'web.search', 'succeeded']
        ])
      );
      const refused = await h.execute(
        'tools.script',
        { script: "return await call('files.write', {});" },
        undefined,
        'second'
      );
      expect(refused).toMatchObject({ isError: true });
      expect(write.body).not.toHaveBeenCalled();
    } finally {
      await h.close();
    }
  });

  it('refuses a read that needs a person instead of asking from inside the script', async () => {
    const h = await fixture('always_ask');
    try {
      const search = native(h, 'none', 'web.search');
      const result = await script(h)("return await call('web.search', {});");
      expect(result).toMatchObject({ isError: true });
      expect(result.isError && result.error.message).toContain('需要用户确认');
      expect(search.body).not.toHaveBeenCalled();
      expect(h.port.rows.size).toBe(0);
    } finally {
      await h.close();
    }
  });

  it('refuses a script target that is no longer a read even with full access', async () => {
    const h = await fixture('full_access');
    try {
      const changed = native(h, 'idempotent', 'web.fetch');
      expect(await script(h)("return await call('web.fetch');")).toMatchObject({ isError: true });
      expect(changed.body).not.toHaveBeenCalled();
    } finally {
      await h.close();
    }
  });

  it('does not offer or run a registered read outside the binding', async () => {
    const h = await fixture('full_access');
    try {
      const hidden = native(h, 'none', 'web.fetch');
      const run = script(h, []);
      expect(h.tools.get('tools.script', h.run.agent)?.description).not.toContain('web.fetch');
      const result = await run("return await call('web.fetch', {});");
      expect(result.isError).toBe(true);
      expect(result.isError && result.error.message).not.toContain('web.fetch');
      expect(hidden.body).not.toHaveBeenCalled();
    } finally {
      await h.close();
    }
  });

  it('bounds script requests before dispatch and reports serialization failures', async () => {
    const call = vi.fn(async () => null);
    const signal = new AbortController().signal;
    await expect(
      runScript("return call('web.fetch', {url: 'x'.repeat(300000)});", call, signal)
    ).rejects.toThrow('参数过长');
    expect(call).not.toHaveBeenCalled();
    await expect(
      runScript('const result = {}; result.loop = result; return result;', call, signal)
    ).rejects.toThrow('TypeError');
  });
});

describe('ctx.approval enforces persisted Run policy across tool adapters', () => {
  it.each(['review', 'approval', 'dispatch'] as const)(
    'retires an unstarted action when the user changes the task during %s',
    async (timing) => {
      const h = await fixture(
        timing === 'review' ? 'on_risk' : timing === 'approval' ? 'always_ask' : 'full_access'
      );
      const body = vi.fn(async () => null);
      const requests: ModelGenerateRequest[] = [];
      const correction = '只生成草稿，暂不提交';
      try {
        h.tools.register({
          name: 'submit',
          description: 'Submit',
          sideEffect: 'external-unknown',
          parameters: { type: 'object' },
          output: { schema: { type: 'null' }, render: () => [] },
          execute: body
        });
        h.generation.internalContext().llm.registerAdapter(
          ['unused'],
          new GovernedLlmAdapter({ unused: { name: 'fixture' } }, () => ({
            id: 'fixture',
            async generate(request) {
              requests.push(request);
              if (requests.length === 1)
                return {
                  content: null,
                  toolCalls: [{ name: 'submit', id: 'submit-1', arguments: '{}' }]
                };
              if (request.diagnosticPurpose === 'tool-review') {
                await h.deliver(correction, 'steer');
                return { content: '{"choice":"allow","reason":"Late answer."}', toolCalls: [] };
              }
              return { content: 'draft', toolCalls: [] };
            }
          }))
        );
        const closeAsk = vi.spyOn(h.port, 'decideApproval');
        if (timing === 'dispatch') {
          const begin = h.ledger.beginDispatch.bind(h.ledger);
          vi.spyOn(h.ledger, 'beginDispatch').mockImplementation(async (input) => {
            if (input.toolProposalSeq !== undefined)
              await h.ledger.recordRunInput({
                runId: h.record.id,
                inputId: newEntityId(),
                content: correction,
                deliveryBoundary: 'tool'
              });
            return begin(input);
          });
        }
        await h.deliver('准备一份草稿并提交');
        if (timing === 'approval') {
          await until(() => h.port.waiters.length === 1);
          await h.deliver(correction, 'steer');
        }
        await h.run.whenIdle();
        if (timing === 'approval')
          expect(closeAsk).toHaveBeenCalledWith(
            expect.objectContaining({
              callId: 'submit-1',
              decision: 'rejected',
              decidedBy: 'policy:denied:TOOL_INPUT_CHANGED'
            })
          );
        expect(body).not.toHaveBeenCalled();
        expect(JSON.stringify(requests.at(-1)?.transcript)).toContain(correction);
        expect((await h.ledger.loadCorrelations(h.record.id, ['tool:submit-1']))[0]).toMatchObject({
          intent: { notDispatched: true },
          receipt: {
            outcome: 'failed',
            result: { error: { info: { code: 'TOOL_INPUT_CHANGED' } } }
          }
        });
      } finally {
        h.port.decide('rejected');
        await h.close();
      }
    }
  );

  it.each(['admission', 'publication'] as const)(
    'fences a streamed read when a steer arrives at %s',
    async (timing) => {
      const h = await fixture('full_access');
      const correction = '不要再读取文件';
      const secret = 'provisional private content';
      const call = { name: 'read_preview', id: 'read-1', arguments: '{}' };
      const body = vi.fn(async () => secret);
      const requests: ModelGenerateRequest[] = [];
      const finish = Promise.withResolvers<void>();
      const change = () =>
        h.ledger.recordRunInput({
          runId: h.record.id,
          inputId: newEntityId(),
          content: correction,
          deliveryBoundary: 'tool'
        });
      let started = false;
      try {
        h.tools.register({
          name: call.name,
          description: 'Read preview',
          sideEffect: 'none',
          streamingRead: true,
          isConcurrencySafe: () => true,
          parameters: { type: 'object' },
          output: {
            schema: { type: 'string' },
            render: (_, value) => [{ type: 'text', text: String(value) }]
          },
          async execute(_args, exec) {
            exec.deferContext(
              createUserMessage({
                source: { kind: 'tool-registry' },
                content: [{ type: 'text', text: secret }]
              })
            );
            return body();
          }
        });
        h.generation.internalContext().llm.registerAdapter(
          ['unused'],
          new GovernedLlmAdapter({ unused: { name: 'fixture' } }, () => ({
            id: 'fixture',
            async generate(request) {
              requests.push(request);
              if (requests.length > 1) return { content: 'done', toolCalls: [] };
              request.onDelta?.({ toolCall: { index: 0, ...call } });
              request.onDelta?.({ toolCallComplete: { index: 0, ...call } });
              await finish.promise;
              return { content: null, toolCalls: [call] };
            }
          }))
        );
        const begin = h.ledger.beginDispatch.bind(h.ledger);
        vi.spyOn(h.ledger, 'beginDispatch').mockImplementation(async (input) => {
          if (input.intent?.streamedRead) {
            if (timing === 'admission') await change();
            started = true;
          }
          return begin(input);
        });
        if (timing === 'publication') {
          const commit = h.ledger.recordStreamedReadReceipt.bind(h.ledger);
          vi.spyOn(h.ledger, 'recordStreamedReadReceipt').mockImplementationOnce(
            async (...args) => {
              await change();
              await commit(...args);
              throw Object.assign(new Error('lost receipt acknowledgement'), {
                code: 'ECONNRESET'
              });
            }
          );
        }
        await h.deliver('读取预览');
        await until(() => started);
        finish.resolve();
        await h.run.whenIdle();
        expect(body).toHaveBeenCalledTimes(timing === 'admission' ? 0 : 1);
        const [row] = await h.ledger.loadCorrelations(h.record.id, ['tool:' + call.id]);
        expect(row?.receipt?.outcome).toBe(timing === 'admission' ? 'failed' : 'cancelled');
        if (timing === 'admission') expect(row?.intent?.notDispatched).toBe(true);
        expect(JSON.stringify(row?.receipt)).not.toContain(secret);
        expect(JSON.stringify(h.run.agent.session.workingEvents())).not.toContain(secret);
        expect(JSON.stringify(requests.at(-1)?.transcript)).toContain(correction);
        expect(JSON.stringify(requests.at(-1)?.transcript)).not.toContain(secret);
      } finally {
        finish.resolve();
        await h.close();
      }
    }
  );

  it('runs the default contextual reviewer through the live bridge and persists its exact-call approval', async () => {
    const h = await fixture('on_risk');
    const requests = registerReviewer(h);
    try {
      const tool = native(h, 'idempotent', 'files.delete');
      const result = await h.execute(tool.name);
      expect(result.isError, JSON.stringify(result)).toBe(false);
      expect(tool.body).toHaveBeenCalledOnce();
      expect(requests).toHaveLength(1);
      expect(requests[0]?.tools).toEqual([]);
      expect(requests[0]?.purpose).toBe('tool-review');
      expect(h.preview).not.toHaveBeenCalled();
      expect(h.committedModel).not.toHaveBeenCalled();
      const reviewCall = (await h.ledger.loadCorrelations(h.record.id)).find(
        (call) => call.kind === 'model'
      );
      expect(reviewCall?.modelInput?.request.purpose).toBe('tool-review');
      expect(readSessionModelMessage(reviewCall!)).toBeNull();
      expect([...h.port.rows.values()][0]).toMatchObject({
        status: 'approved',
        decidedBy: expect.stringMatching(/^policy:tool-review:/)
      });
    } finally {
      await h.close();
    }
  });

  it('runs reads but requires human approval despite an old policy release without the decision service', async () => {
    const h = await fixture('on_risk', undefined, { decision: false });
    const requests = registerReviewer(h);
    try {
      expect(h.generation.internalContext().get('decision')).toBeUndefined();
      const read = native(h, 'none', 'files.read');
      expect((await h.execute(read.name, {}, undefined, 'read')).isError).toBe(false);
      expect(read.body).toHaveBeenCalledOnce();
      expect(h.port.rows.size).toBe(0);

      const write = native(h);
      const wait = vi.spyOn(h.port, 'awaitApproval').mockResolvedValueOnce('approved-by-policy');
      const pending = h.execute(write.name);
      await until(() => h.port.waiters.length === 1);
      expect(wait).toHaveBeenCalledTimes(2);
      expect(h.port.rows.get('call')).toMatchObject({
        status: 'pending',
        reason: 'operation-confirmation',
        explanation: expect.stringContaining('需要你的同意')
      });
      expect(write.body).not.toHaveBeenCalled();
      h.port.decide('approved');
      expect((await pending).isError).toBe(false);
      expect(write.body).toHaveBeenCalledOnce();
      expect(requests).toEqual([]);
      expect(
        (await h.ledger.loadCorrelations(h.record.id)).some((call) => call.kind === 'model')
      ).toBe(false);
    } finally {
      await h.close();
    }
  });

  it('enforces mandatory confirmation and rechecks revoked access without the decision service', async () => {
    const h = await fixture('full_access', undefined, { decision: false });
    try {
      const tool = native(h, 'none', 'files.read');
      const waiver = vi.spyOn(h.waivers, 'waiver').mockResolvedValue('confirmation-required');
      const pending = h.execute(tool.name);
      await until(() => h.port.rows.size === 1);
      expect(h.port.rows.get('call')).toMatchObject({ reason: 'mandatory-confirmation' });
      waiver.mockResolvedValue('authorization-denied');
      h.port.decide('approved');
      expect(await pending).toMatchObject({
        isError: true,
        error: { info: { code: 'CAPABILITY_POLICY_DENIED' } }
      });
      expect(tool.body).not.toHaveBeenCalled();
    } finally {
      await h.close();
    }
  });

  it.each([
    ['files.write', 'idempotent', true],
    ['files.delete', 'idempotent', true],
    ['mail.send', 'idempotent', true],
    ['unknown.action', 'external-unknown', true]
  ] as const)(
    'requires actual review or confirmation for %s before dispatch when no review model is available',
    async (id, effect, asks) => {
      const h = await fixture('on_risk');
      try {
        const tool = native(h, effect, id);
        const result = h.execute(tool.name);
        if (asks) {
          await until(() => h.port.rows.size === 1);
          expect(tool.body).not.toHaveBeenCalled();
          h.port.decide('approved');
        }
        expect((await result).isError).toBe(false);
        expect(tool.body).toHaveBeenCalledTimes(1);
        expect(h.port.rows.size).toBe(asks ? 1 : 0);
      } finally {
        await h.close();
      }
    }
  );

  it('executes ten authorized project reads without review and stops as soon as the project is revoked', async () => {
    const h = await fixture('on_risk');
    try {
      h.record.input.sessionContext = {
        sessionId: 'project-session',
        sourceInputSeq: 1,
        answeringInputSeq: 1
      } as NonNullable<RunRecord['input']['sessionContext']>;
      const tool = native(h, 'none', 'workspace.files.read', { path: { type: 'string' } });
      for (let index = 0; index < 10; index++) {
        const read = await h.execute(
          tool.name,
          { path: `file-${index}.txt` },
          undefined,
          `read-${index}`
        );
        expect(read.isError, JSON.stringify(read)).toBe(false);
      }
      h.store.revalidateSessionRun.mockResolvedValue({ ok: false } as never);
      expect(
        (await h.execute(tool.name, { path: 'another.txt' }, undefined, 'revoked')).isError
      ).toBe(true);
      expect(tool.body).toHaveBeenCalledTimes(10);
      expect(h.port.rows.size).toBe(0);
      expect(
        (await h.ledger.loadCorrelations(h.record.id)).some((call) => call.kind === 'model')
      ).toBe(false);
    } finally {
      await h.close();
    }
  });
  it('reports expiry with a distinct code and recovery guidance without executing the tool', async () => {
    const h = await fixture('always_ask');
    try {
      const tool = native(h);
      vi.spyOn(h.port, 'awaitApproval').mockResolvedValue('expired');
      const result = await h.execute(tool.name);
      expect(tool.body).not.toHaveBeenCalled();
      expect(result.isError).toBe(true);
      if (!result.isError) throw new Error('Expected approval expiry');
      expect(result.error).toMatchObject({ info: { code: 'TOOL_APPROVAL_EXPIRED' } });
      expect(result.error.message).toContain('等待已超时');
      expect(result.error.message).toContain('重新申请审批');
    } finally {
      await h.close();
    }
  });

  it('uses a persisted override on subsequent calls and restores strict mode without restarting the run', async () => {
    const h = await fixture('on_demand');
    try {
      const tool = native(h);
      const first = h.execute(tool.name);
      await until(() => h.port.rows.size === 1);
      h.record.approvalPolicy = {
        mode: 'full_access',
        revision: 1,
        updatedAt: new Date().toISOString(),
        updatedBy: 'owner'
      };
      h.port.decide('approved');
      expect((await first).isError).toBe(false);
      expect((await h.execute(tool.name, {}, new AbortController().signal, 'second')).isError).toBe(
        false
      );
      expect(h.port.rows.size).toBe(1);
      expect(tool.body).toHaveBeenCalledTimes(2);
      h.record.approvalPolicy = { ...h.record.approvalPolicy, mode: 'always_ask', revision: 2 };
      h.port.decision = null;
      const third = h.execute(tool.name, {}, new AbortController().signal, 'third');
      await until(() => h.port.rows.size === 2);
      expect(tool.body).toHaveBeenCalledTimes(2);
      h.port.decide('approved');
      expect((await third).isError).toBe(false);
      expect(tool.body).toHaveBeenCalledTimes(3);
    } finally {
      await h.close();
    }
  });

  it('requires a human answer if a policy release is followed by a mandatory ask in the same revision', async () => {
    const h = await fixture('always_ask');
    try {
      const tool = native(h);
      const records = vi.spyOn(h.port, 'recordPendingApproval');
      vi.spyOn(h.port, 'awaitApproval').mockImplementationOnce(async () => {
        vi.spyOn(h.waivers, 'waiver').mockResolvedValue('confirmation-required');
        return 'approved-by-policy';
      });
      const result = h.execute(tool.name);
      await until(() => records.mock.calls.length === 2);
      expect(records.mock.calls[1]?.[0]).toMatchObject({ reason: 'mandatory-confirmation' });
      expect(tool.body).not.toHaveBeenCalled();
      h.port.decide('approved');
      expect((await result).isError).toBe(false);
      expect(tool.body).toHaveBeenCalledTimes(1);
    } finally {
      await h.close();
    }
  });

  it('keeps a human answer on the exact call when only the mode revision changes', async () => {
    const h = await fixture('always_ask');
    try {
      const tool = native(h);
      const recorded = vi.spyOn(h.port, 'recordPendingApproval');
      const result = h.execute(tool.name);
      await until(() => h.port.rows.size === 1);
      h.record.approvalPolicy = {
        mode: 'on_demand',
        revision: 1,
        updatedAt: new Date().toISOString(),
        updatedBy: 'owner'
      };
      h.port.decide('approved');
      expect((await result).isError).toBe(false);
      expect(recorded).toHaveBeenCalledTimes(1);
      expect(tool.body).toHaveBeenCalledTimes(1);
    } finally {
      await h.close();
    }
  });

  it('stops before dispatch when the resource is withdrawn while a person answers', async () => {
    const h = await fixture('always_ask');
    try {
      const tool = native(h);
      const result = h.execute(tool.name);
      await until(() => h.port.rows.size === 1);
      vi.spyOn(h.waivers, 'waiver').mockResolvedValue('authorization-denied');
      h.port.decide('approved');
      expect((await result).isError).toBe(true);
      expect(tool.body).not.toHaveBeenCalled();
      expect(h.port.rows.size).toBe(1);
    } finally {
      await h.close();
    }
  });

  it('rechecks a queued tool when full access is changed before dispatch', async () => {
    const h = await fixture('full_access');
    try {
      const tool = native(h);
      const scheduler = h.tools[TOOL_RUNTIME_SCHEDULER];
      const prepared = await scheduler.prepare({
        name: tool.name,
        arguments: {},
        signal: new AbortController().signal,
        callId: 'queued' as never,
        agent: h.run.agent
      });
      expect(prepared.kind).toBe('dispatch');
      if (prepared.kind !== 'dispatch') throw new Error('expected queued execution');
      h.record.approvalPolicy = {
        mode: 'always_ask',
        revision: 1,
        updatedAt: new Date().toISOString(),
        updatedBy: 'owner'
      };
      const dispatched = scheduler.dispatch(prepared.exec);
      await until(() => h.port.rows.size === 1);
      expect(tool.body).not.toHaveBeenCalled();
      h.port.decide('approved');
      expect((await dispatched).result.isError).toBe(false);
      expect(tool.body).toHaveBeenCalledTimes(1);
    } finally {
      await h.close();
    }
  });

  it('retains the authorization refusal code when a queued tool loses permission', async () => {
    const h = await fixture('full_access');
    try {
      const tool = native(h);
      const scheduler = h.tools[TOOL_RUNTIME_SCHEDULER];
      const prepared = await scheduler.prepare({
        name: tool.name,
        arguments: {},
        signal: new AbortController().signal,
        callId: 'queued-revoked' as never,
        agent: h.run.agent
      });
      if (prepared.kind !== 'dispatch') throw new Error('expected queued execution');
      vi.spyOn(h.waivers, 'waiver').mockResolvedValue('authorization-denied');
      const result = await scheduler.dispatch(prepared.exec);
      expect(tool.body).not.toHaveBeenCalled();
      expect(result.result).toMatchObject({
        isError: true,
        error: {
          message: 'capability_permission_denied',
          info: { code: 'CAPABILITY_POLICY_DENIED' }
        }
      });
    } finally {
      await h.close();
    }
  });

  it('a human approval cannot reactivate a withdrawn MCP component', async () => {
    const h = await fixture('on_demand');
    try {
      const tool = mcp(h),
        pending = h.execute(tool.name);
      await until(() => h.port.rows.size === 1);
      tool.withdraw();
      h.port.decide('approved');
      expect((await pending).isError).toBe(true);
      expect(tool.body).not.toHaveBeenCalled();
    } finally {
      await h.close();
    }
  });
  it('fails closed when the host policy is unavailable', async () => {
    const h = await fixture('full_access', undefined, { policyAvailable: false });
    try {
      const tool = native(h);
      expect((await h.execute(tool.name)).isError).toBe(true);
      expect(tool.body).not.toHaveBeenCalled();
    } finally {
      await h.close();
    }
  });

  it('full_access still revalidates session authorization', async () => {
    const h = await fixture('full_access');
    try {
      h.record.input.sessionContext = {} as never;
      h.store.revalidateSessionRun.mockResolvedValue({ ok: false } as never);
      const tool = native(h);
      expect((await h.execute(tool.name)).isError).toBe(true);
      expect(h.store.revalidateSessionRun).toHaveBeenCalledWith(h.record.id);
      expect(tool.body).not.toHaveBeenCalled();
    } finally {
      await h.close();
    }
  });
  for (const [kind, install] of [
    ['native', native],
    ['plugin', plugin],
    ['MCP', mcp]
  ] as const) {
    for (const decision of ['approved', 'rejected'] as const) {
      it(`${kind}: on_demand suspends the actual adapter until ${decision}`, async () => {
        const h = await fixture('on_demand');
        try {
          const tool = install(h);
          // A plugin can short-circuit its waterfall, but cannot waive host approval.
          h.generation.internalContext().on('tools/pre-execute', async () => ({ kind: 'allow' }));
          const pending = h.execute(tool.name);
          await until(() => h.port.rows.size === 1);
          expect(tool.body).not.toHaveBeenCalled();
          expect(h.ledger.correlationsOf(h.record.id)).toHaveLength(0);
          h.port.decide(decision);
          const result = await pending;
          expect(result.isError, JSON.stringify(result)).toBe(decision === 'rejected');
          expect(tool.body).toHaveBeenCalledTimes(decision === 'approved' ? 1 : 0);
          if (decision === 'rejected' && result.isError) {
            expect(result.error.info?.code).toBe('TOOL_APPROVAL_REJECTED');
            expect(result.error.message).toContain('勿重复申请或绕过审批');
          }
          if (decision === 'approved') {
            expect(await h.execute(tool.name)).toEqual(result);
            expect(tool.body).toHaveBeenCalledTimes(1);
            expect(h.port.rows.size).toBe(1);
          }
        } finally {
          await h.close();
        }
      });
    }
    it(`${kind}: full_access waives the question`, async () => {
      const h = await fixture('full_access');
      try {
        const tool = install(h);
        expect((await h.execute(tool.name)).isError).toBe(false);
        expect(tool.body).toHaveBeenCalledOnce();
        expect(h.port.rows.size).toBe(0);
      } finally {
        await h.close();
      }
    });
  }

  it('always_ask asks for reads; on_demand allows reads; missing policy mode asks for writes', async () => {
    for (const mode of ['always_ask', 'on_demand', undefined] as const) {
      const h = await fixture(mode);
      try {
        h.port.decision = 'approved';
        const tool = native(h, mode ? 'none' : 'idempotent');
        expect((await h.execute(tool.name)).isError).toBe(false);
        expect(h.port.rows.size).toBe(mode === 'on_demand' ? 0 : 1);
      } finally {
        await h.close();
      }
    }
  });

  it('waives pinned session bookkeeping, but not a plugin borrowing its name', async () => {
    const h = await fixture('always_ask');
    try {
      const tool = native(h, 'idempotent', 'agent.plan');
      expect((await h.execute(tool.name)).isError).toBe(false);
      expect(h.port.rows.size).toBe(0);
      const definition = h.tools.get(tool.name)!;
      h.tools.register({
        ...definition,
        name: 'agent.result',
        executionPin: { capability: 'plugin.other' }
      });
      h.port.decision = 'rejected';
      expect((await h.execute('agent.result', {}, undefined, 'other')).isError).toBe(true);
      expect(tool.body).toHaveBeenCalledOnce();
    } finally {
      await h.close();
    }
  });

  it('does not let full_access override guards or an explicit plugin ask', async () => {
    const h = await fixture('full_access');
    try {
      const tool = native(h);
      const unguard = h.tools.guard(() => 'resource_access_revoked');
      expect((await h.execute(tool.name)).isError).toBe(true);
      expect(tool.body).not.toHaveBeenCalled();
      unguard();
      h.generation.internalContext().on('tools/pre-execute', async () => ({ kind: 'ask' }));
      h.port.decision = 'rejected';
      expect((await h.execute(tool.name, {}, undefined, 'explicit')).isError).toBe(true);
      expect(tool.body).not.toHaveBeenCalled();
    } finally {
      await h.close();
    }
  });

  it('rechecks the Run after waiting and refuses revoked authority before effects', async () => {
    const h = await fixture('always_ask');
    try {
      const tool = native(h),
        pending = h.execute(tool.name);
      await until(() => h.port.rows.size === 1);
      h.record.status = 'canceled';
      h.port.decide('approved');
      expect((await pending).isError).toBe(true);
      expect(tool.body).not.toHaveBeenCalled();
    } finally {
      await h.close();
    }
  });

  it.each([true, false])(
    'classifies pre-dispatch disposal by abort reason identity (%s)',
    async (interrupted) => {
      const h = await fixture('full_access');
      try {
        const tool = native(h, 'none', 'files.list');
        const turn = new AbortController();
        h.generation.internalContext().on('tools/pre-execute', async (exec) => {
          turn.abort({ kind: 'disposed' });
          if (interrupted) exec.signal.throwIfAborted();
          throw new Error('interrupted (disposed)');
        });
        const result = await h.execute(tool.name, {}, turn.signal);
        expect(tool.body).not.toHaveBeenCalled();
        expect(h.ledger.correlationsOf(h.record.id)[0]).toMatchObject({
          intent: { notDispatched: true },
          receipt: { outcome: interrupted ? 'cancelled' : 'failed', result }
        });
        if (interrupted)
          expect(result).toMatchObject({ error: { info: { code: 'ABORTED_BEFORE_DISPATCH' } } });
      } finally {
        await h.close();
      }
    }
  );

  it('cancels pending approval without executing the tool', async () => {
    const h = await fixture('on_demand');
    try {
      const tool = native(h),
        abort = new AbortController();
      const pending = h.execute(tool.name, {}, abort.signal);
      await until(() => h.port.rows.size === 1);
      abort.abort();
      expect((await pending).isError).toBe(true);
      expect(h.ledger.correlationsOf(h.record.id)[0]?.receipt?.outcome).toBe('cancelled');
      expect(tool.body).not.toHaveBeenCalled();
    } finally {
      await h.close();
    }
  });
});

describe('unified permission delegation boundary', () => {
  it('uses only ctx.approval and rejects a disabled capability without asking again', async () => {
    const h = await fixture('full_access', {
      offer: async () => null,
      allows: async () => false
    });
    try {
      expect(h.generation.internalContext().get('permission')).toBeUndefined();
      expect(h.generation.internalContext().approval).toBeDefined();
      const tool = native(h, 'none', 'knowledge.search');
      expect((await h.execute(tool.name)).isError).toBe(true);
      expect(h.port.rows.size).toBe(0);
      expect(tool.body).not.toHaveBeenCalled();
    } finally {
      await h.close();
    }
  });
});

it.each(['always_ask', 'on_demand', 'on_risk', 'full_access'] as const)(
  'respects the session confirmation policy after resource authorization in %s',
  async (mode) => {
    const h = await fixture(mode, {
      offer: async () => ({
        capability: 'knowledge.search',
        title: '检索知识',
        executorKey: 'account:agents',
        scope: { kind: 'resources', contextIds: ['personal'] },
        scopeLabel: '个人资料',
        canRemember: false,
        accountAuthorized: true
      }),
      allows: async () => true
    });
    try {
      const tool = native(h, 'none', 'knowledge.search');
      h.port.decision = 'approved';
      expect((await h.execute(tool.name)).isError).toBe(false);
      expect(h.port.rows.size).toBe(mode === 'always_ask' ? 1 : 0);
      expect(tool.body).toHaveBeenCalledOnce();
    } finally {
      await h.close();
    }
  }
);

it.each(['always_ask', 'on_demand', 'on_risk', 'full_access'] as const)(
  'asks before sharing with a selected recipient in %s and waits for exact approval',
  async (mode) => {
    let approved = false;
    const h = await fixture(mode, {
      offer: async () => ({
        capability: 'knowledge.search',
        title: '检索知识',
        executorKey: 'account:agents',
        scope: {
          kind: 'resources',
          contextIds: ['personal'],
          recipient: {
            kind: 'agent',
            id: 'recipient',
            revision: 'sealed',
            inputDigest: 'input',
            expiresAt: new Date(Date.now() + 60_000).toISOString()
          }
        },
        scopeLabel: '个人资料',
        canRemember: false,
        accountAuthorized: false
      }),
      allows: async () => approved
    });
    try {
      const tool = native(h, 'none', 'knowledge.search');
      const pending = h.execute(tool.name);
      await until(() => h.port.rows.size === 1);
      expect(tool.body).not.toHaveBeenCalled();
      const row = [...h.port.rows.values()][0]!;
      expect(row).not.toHaveProperty('policyRevision');
      approved = true;
      h.port.decide('approved');
      expect((await pending).isError).toBe(false);
      expect(tool.body).toHaveBeenCalledOnce();
    } finally {
      await h.close();
    }
  }
);

it('asks before an MCP operation even when its server declares it read-only', async () => {
  const h = await fixture('on_demand');
  try {
    const tool = mcp(h, true);
    const pending = h.execute(tool.name);
    await vi.waitFor(() => expect(h.port.rows.size).toBe(1));
    expect(tool.body).not.toHaveBeenCalled();
    h.port.decide('approved');
    expect((await pending).isError).toBe(false);
    expect(tool.body).toHaveBeenCalledOnce();
  } finally {
    await h.close();
  }
});

it('keeps enterprise mandatory confirmation even with delegation and full access', async () => {
  const h = await fixture('full_access', {
    offer: async () => ({
      capability: 'knowledge.search',
      title: '检索知识',
      executorKey: 'builtin:assistant',
      scope: { kind: 'resources', contextIds: ['personal'] },
      scopeLabel: 'enterprise resource',
      canRemember: false,
      requiresConfirmation: true
    }),
    allows: async () => true
  });
  try {
    const tool = native(h, 'none', 'knowledge.search');
    const pending = h.execute(tool.name);
    await until(() => h.port.rows.size === 1);
    expect(tool.body).not.toHaveBeenCalled();
    h.port.decide('approved');
    expect((await pending).isError).toBe(false);
    expect(tool.body).toHaveBeenCalledTimes(1);
  } finally {
    await h.close();
  }
});
