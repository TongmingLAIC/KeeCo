import { connectMcpInMemory } from '@keeco/protocol-mcp/sdk';
import { localizedAsset, localizedText } from '@keeco/contracts';
import { approvalFromVerdict, recheckUnstartedCallApproval } from '@keeco/agent-runtime';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  SystemCapabilityCatalog,
  callBuiltinMcp,
  createBuiltinMcpServer,
  createRunToolApprovalPolicy
} from '@keeco/execution-plane';
import type { ToolDefinition } from '@keeco/harness/runtime/tools';
import { permissionControl } from './helpers/permission-policy.js';

const tool = (name: string): ToolDefinition => ({
  name,
  description: name,
  parameters: { type: 'object', properties: {}, additionalProperties: false },
  executionPin: { capability: name },
  sideEffect: 'none',
  output: { schema: { type: 'object' }, render: () => [] },
  execute: async () => ({})
});
describe('live unified system capability catalogue', () => {
  it('attributes creation and optimization tools to their distinct package identities', () => {
    const catalog = new SystemCapabilityCatalog();
    const owners = {
      agent_creator_create: '@keeco/agent-creator',
      skill_creator_test: '@keeco/skill-creator',
      agent_optimize_configure: '@keeco/agent-optimizer',
      skill_optimize_read: '@keeco/skill-optimizer',
      'agent-authoring.read': '@keeco/agent-authoring',
      'skill.read': '@keeco/skill-authoring'
    };
    catalog.register(Object.keys(owners).map(tool));
    expect(Object.fromEntries(catalog.list().map((row) => [row.id, row.provider?.id]))).toEqual(
      owners
    );
  });
  it('uses registered operation names when no central copy exists, preserving execution IDs', () => {
    const catalog = new SystemCapabilityCatalog();
    catalog.register([
      {
        ...tool('knowledge.bases.search'),
        display: { provider: '知识', operation: '查找知识库' }
      },
      {
        ...tool('mcp.pkg.custom'),
        display: {
          provider: 'Installed provider',
          operation: 'Published operation',
          i18n: {
            defaultLocale: 'en',
            translations: {
              'zh-CN': { operation: '已注册操作' },
              en: { operation: 'Published operation' }
            }
          }
        }
      }
    ]);
    const knowledge = catalog.list().find((entry) => entry.id === 'knowledge.bases.search')!;
    const installed = catalog.list().find((entry) => entry.id === 'mcp.pkg.custom')!;
    expect(localizedAsset(knowledge, 'zh-CN').name).toBe('查找知识库');
    expect(knowledge.capability).toBe('knowledge.bases.search');
    expect(localizedAsset(installed, 'zh-CN').name).toBe('已注册操作');
    expect(localizedAsset(installed, 'en').name).toBe('Published operation');
  });
  it('covers real registrations, schema replacements, removal and unavailable providers without phantom executors', () => {
    const catalog = new SystemCapabilityCatalog();
    catalog.declareUnavailable(
      [{ id: 'browser.open', description: 'Open', schema: {}, sideEffect: 'external-unknown' }],
      'provider missing'
    );
    const remove = catalog.register([
      tool('browser.open'),
      tool('workflow-authoring.read'),
      tool('agent_creator_create'),
      tool('skill_creator_create')
    ]);
    expect(catalog.list()).toHaveLength(4);
    expect(catalog.list().find((t) => t.id === 'browser.open')?.registered).toBe(true);
    remove();
    expect(catalog.list()).toMatchObject([
      { id: 'browser.open', registered: false, unavailableReason: 'provider missing' }
    ]);
    const changed = {
      ...tool('browser.open'),
      parameters: { type: 'object', properties: { url: { type: 'string' } } }
    };
    catalog.register([changed]);
    expect(catalog.list()[0]?.schema).toEqual(changed.parameters);
  });
  it('preserves operation identity and tenant visibility for installed MCP tools', () => {
    const catalog = new SystemCapabilityCatalog();
    catalog.register([
      {
        ...tool('mcp.pkg.component.search'),
        executionPin: { capability: 'plugin.pkg', operation: 'search' },
        catalogScope: { tenantId: 'enterprise-a' }
      }
    ]);
    expect(catalog.list()[0]).toMatchObject({
      id: 'mcp.pkg.component.search',
      capability: 'plugin.pkg',
      operation: 'search',
      tenantId: 'enterprise-a'
    });
  });
  it('rejects a stale trusted pin before any durable grant can authorize it', async () => {
    const policy = createRunToolApprovalPolicy(
      {
        getRun: async () =>
          ({
            id: 'run',
            tenantId: 'tenant',
            status: 'running',
            barrier: { active: false },
            input: { approvalMode: 'full_access' }
          }) as never
      },
      { waiver: async () => null },
      {
        definition: () =>
          ({
            ...tool('workflow-authoring.read'),
            id: 'workflow-authoring.read',
            title: 'read',
            domain: '工作流',
            delegated: false,
            registered: true,
            capability: 'workflow-authoring.read'
          }) as never,
        offer: vi.fn(),
        allows: vi.fn()
      },
      permissionControl
    );
    expect(
      await policy({
        runId: 'run',
        tenantId: 'tenant',
        toolName: 'workflow-authoring.read',
        capabilityId: 'spoofed',
        arguments: {},
        sideEffect: 'none',
        signal: new AbortController().signal
      })
    ).toMatchObject({ kind: 'deny' });
  });
});

describe('one builtin MCP contract', () => {
  const definition = {
    id: 'workflow-authoring.read',
    description: 'Read a workflow',
    schema: z.strictObject({ id: z.string() }),
    run: async () => ({})
  };
  it('lists and calls through the same host-bound dispatch, rejecting actor injection', async () => {
    const dispatch = vi.fn(async (_name, args) => ({ found: args.id }));
    const server = createBuiltinMcpServer([definition], dispatch);
    const client = await connectMcpInMemory(server, { name: 'test', version: '1' });
    try {
      expect((await client.listTools()).tools.map((t) => t.name)).toEqual([definition.id]);
      expect(
        (await client.callTool({ name: definition.id, arguments: { id: 'wf' } })).structuredContent
      ).toEqual({ found: 'wf' });
      expect(
        (
          await client.callTool({
            name: definition.id,
            arguments: { id: 'wf', actor: 'another-user' }
          })
        ).isError
      ).toBe(true);
      expect(dispatch).toHaveBeenCalledTimes(1);
    } finally {
      await client.close();
      await server.close();
    }
  });
  it('same-process dispatch forwards cancellation and waits for the handler to stop', async () => {
    const abort = new AbortController();
    let stopped = false;
    const call = callBuiltinMcp(
      definition,
      { id: 'wf' },
      async (_name, _args, signal) => {
        abort.abort(new Error('cancelled'));
        await new Promise((resolve) => setTimeout(resolve, 10));
        stopped = true;
        signal.throwIfAborted();
        return {};
      },
      abort.signal
    );
    await expect(call).rejects.toThrow();
    expect(stopped).toBe(true);
  });
});

const legacyRun = () =>
  ({
    id: 'r',
    tenantId: 't',
    workspaceId: 'w',
    status: 'running',
    barrier: { active: false },
    leaseGeneration: 0,
    input: { approvalMode: 'full_access' },
    approvalPolicy: { mode: 'full_access', revision: 1, updatedBy: 'u' },
    createdAt: new Date(),
    budget: { runDeadlineMs: 60000 }
  }) as never;
const legacyCall = () =>
  ({
    id: 'c',
    kind: 'tool',
    status: 'intended',
    generation: 0,
    input: {},
    sideEffect: 'none',
    createdAt: new Date()
  }) as never;
const delegation = {
  kind: 'ask',
  reason: 'delegation-required',
  requiresAuthorization: true
} as const;
const approvalOf = (call: unknown) => (call as { approval: { status: string } }).approval.status;

it('explicit delegation stays pending while the policy still asks, whatever the run level', () => {
  const run = legacyRun();
  const approval = approvalFromVerdict(run, legacyCall(), delegation);
  expect(approval).toMatchObject({
    status: 'pending',
    requiresAuthorization: true,
    reason: 'delegation-required'
  });
  const pending = { ...(legacyCall() as object), approval } as never;
  // Full access on the run releases nothing by itself.
  expect(recheckUnstartedCallApproval(run, pending, delegation, new Date())).toBe(false);
  expect(approvalOf(pending)).toBe('pending');
});

it('projects concise product copy without modifying model instructions or execution identity', () => {
  const catalog = new SystemCapabilityCatalog();
  const original = {
    ...tool('tools.load'),
    description: 'Search approved tools by English keywords. INTERNAL MODEL INSTRUCTIONS'
  };
  catalog.register([original, tool('office.inspect'), tool('session.question')]);
  const rows = catalog.list();
  expect(rows.find((row) => row.id === 'tools.load')).toMatchObject({
    title: '发现可用工具',
    capability: 'tools.load'
  });
  expect(
    rows.every(
      (row) => /[\u4e00-\u9fff]/.test(row.title) && localizedText(row.description).length < 150
    )
  ).toBe(true);
  expect(JSON.stringify(rows)).not.toContain('INTERNAL MODEL INSTRUCTIONS');
  expect(original.description).toContain('INTERNAL MODEL INSTRUCTIONS');
});

it('rechecks a queued delegation on recovery without waiving a mandatory confirmation', () => {
  const now = new Date();
  const run = legacyRun();
  const pending = {
    ...(legacyCall() as object),
    approval: approvalFromVerdict(run, legacyCall(), delegation)
  } as never;
  expect(recheckUnstartedCallApproval(run, pending, delegation, now)).toBe(false);

  // The policy allowing the call releases it; nobody had to answer.
  expect(recheckUnstartedCallApproval(run, pending, { kind: 'allow' }, now)).toBe(true);
  expect((pending as { approval: unknown }).approval).toMatchObject({
    status: 'approved',
    decidedBy: 'policy:recheck:1'
  });
  // A refusal is recorded as the policy's, and is final.
  const refused = {
    ...(legacyCall() as object),
    approval: approvalFromVerdict(run, legacyCall(), delegation)
  } as never;
  expect(
    recheckUnstartedCallApproval(
      run,
      refused,
      { kind: 'deny', code: 'CAPABILITY_POLICY_DENIED', reason: 'revoked' },
      now
    )
  ).toBe(true);
  expect((refused as { approval: unknown }).approval).toMatchObject({
    status: 'rejected',
    decidedBy: 'policy:denied:CAPABILITY_POLICY_DENIED'
  });
  expect(recheckUnstartedCallApproval(run, refused, { kind: 'allow' }, now)).toBe(false);

  // A mandatory confirmation is never released without a person.
  const mandatory = {
    ...(legacyCall() as object),
    approval: approvalFromVerdict(run, legacyCall(), {
      kind: 'ask',
      reason: 'mandatory-confirmation'
    })
  } as never;
  expect(recheckUnstartedCallApproval(run, mandatory, { kind: 'allow' }, now)).toBe(false);
  expect(
    recheckUnstartedCallApproval(
      run,
      mandatory,
      { kind: 'ask', reason: 'mandatory-confirmation' },
      now
    )
  ).toBe(false);
  expect((mandatory as { approval: unknown }).approval).toMatchObject({
    status: 'pending',
    reason: 'mandatory-confirmation'
  });
});
