import { expect, it, vi } from 'vitest';
import { InMemoryRunStore, type ExecutionTarget, type RunRecord } from '@keeco/agent-runtime';
import type { ToolDefinition } from '@keeco/harness/runtime/tools';
import { defineNativeTargetToolDefinitions } from '../packages/execution-plane/src/harness/native-tool-bridge.js';
import { NativeAgentTools } from '../packages/execution-plane/src/native-agent-tools.js';
import { notificationTools } from '../packages/plugins/src/modules/notifications/tools.js';
import { personalTodoTools } from '../packages/plugins/src/modules/personal-todos/tools.js';
import { projectContextTools } from '../packages/plugins/src/modules/projects/tools.js';
import { websearchTools } from '../packages/plugins/src/modules/websearch/tools.js';
import { workManagementToolsFor } from '../packages/plugins/src/modules/work-management/specs.js';

it('schedules only independent reads, and web reads during the model response, on both native registration paths', async () => {
  const authorize = vi.fn().mockRejectedValue(new Error('authorization_required'));
  const target = new NativeAgentTools({
    store: new InMemoryRunStore(),
    coreToolIds: ['agent.finish', 'workspace.files.read', 'workspace.files.write'],
    contributions: [
      ...websearchTools({ web: () => null }),
      ...workManagementToolsFor('session', () => undefined),
      ...workManagementToolsFor('project', () => undefined),
      ...projectContextTools(() => null),
      ...personalTodoTools(() => undefined, authorize, '待办'),
      ...notificationTools(() => undefined, authorize)
    ]
  });
  const runFor = vi.fn().mockRejectedValue(new Error('session_authorization_revoked'));
  const registered: ToolDefinition[] = [];
  try {
    target.registerCapabilities({
      register: (tools) => {
        registered.push(...tools);
        return () => {};
      },
      runFor
    });
    const selected = registered.flatMap(({ name }) =>
      defineNativeTargetToolDefinitions({ target, capabilityId: name, runFor })
    );
    for (const tools of [registered, selected]) {
      const parallel = tools.filter((tool) => tool.isConcurrencySafe?.({}));
      expect(parallel.map((tool) => tool.name)).toEqual([
        'workspace.files.read',
        'web.search',
        'web.fetch',
        'session.current',
        'session.search',
        'session.read',
        'session.status',
        'project.search',
        'project.read',
        'project.materials.list',
        'project.sessions.search',
        'todos.read',
        'notifications.read'
      ]);
      expect(tools.filter((tool) => tool.streamingRead).map((tool) => tool.name)).toEqual([
        'web.search',
        'web.fetch'
      ]);
    }
    expect(runFor).not.toHaveBeenCalled();
    expect(authorize).not.toHaveBeenCalled();
  } finally {
    await target.close();
  }
});

it('keeps selected native capabilities on their native authority path and propagates revocation', async () => {
  const invokeTool = vi.fn().mockResolvedValue({ documentId: 'saved-by-owner' });
  const execute = vi.fn().mockRejectedValue(new Error('legacy_dispatch_must_not_run'));
  const target = {
    id: 'native',
    kind: 'local-trusted',
    execute,
    invokeTool,
    describeCapability: () => ({
      id: 'office.use',
      version: '1.0.0',
      sideEffect: 'idempotent',
      inputSchema: { type: 'object', properties: { operation: { type: 'string' } } }
    })
  } as unknown as ExecutionTarget;
  const run = {
    binding: { tools: [{ capability: 'office.use', capabilityVersion: '1.0.0' }] }
  } as unknown as RunRecord;
  const resolve = vi.fn().mockResolvedValue(run);
  const [definition] = defineNativeTargetToolDefinitions({
    target,
    capabilityId: 'office.use',
    runFor: resolve
  });
  const controller = new AbortController();
  const context = {
    callId: 'native-call',
    signal: controller.signal,
    agent: { id: 'native-session' }
  } as unknown as Parameters<NonNullable<ToolDefinition['execute']>>[1];
  const args = { operation: 'create' };
  await expect(definition!.execute!(args, context)).resolves.toEqual({
    documentId: 'saved-by-owner'
  });
  expect(resolve).toHaveBeenCalledWith(
    expect.objectContaining({ runtimeSessionId: 'native-session', callId: 'native-call' })
  );
  expect(invokeTool).toHaveBeenCalledWith('office.use', args, run, controller.signal, {
    callId: 'native-call'
  });
  expect(execute).not.toHaveBeenCalled();
  invokeTool.mockRejectedValueOnce(new Error('session_authorization_revoked'));
  await expect(definition!.execute!(args, context)).rejects.toThrow(
    'session_authorization_revoked'
  );
  expect(execute).not.toHaveBeenCalled();
  resolve.mockResolvedValueOnce({ ...run, binding: { ...run.binding, tools: [] } });
  await expect(definition!.execute!(args, context)).rejects.toThrow('native_target_not_bound');
  expect(invokeTool).toHaveBeenCalledTimes(2);
});
