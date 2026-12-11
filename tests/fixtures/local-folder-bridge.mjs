// Protocol-only test adapter. The model declaration is deterministic; both
// writers use the normal SQLite bridge, approval policy and native file owner.
import assert from 'node:assert/strict';
import { ModuleResolver } from '@keeco/harness';
import {
  AgentRunBridge,
  HarnessBootstrap,
  createLedgerNativeRunResolver,
  defineNativeToolDefinitions
} from '@keeco/execution-plane';
import {
  createSessionPersistencePlugin,
  exclusiveFileSessionPersistence,
  SqlRunToolApprovalPort
} from '@keeco/plugin-platform';
import { createRunToolApprovalPolicyCore } from '../../packages/execution-plane/dist/harness/approval-core.js';
import { sqliteEngine } from '@keeco/storage';
import { nativeToolReceiptLocator } from '@keeco/agent-runtime';
import { permissionControl } from '@keeco/plugins/permission-control';

export async function runFolderBridge({
  db,
  store,
  ledger,
  mapping,
  permissions,
  native,
  args,
  callId,
  inputId,
  resume,
  onDispatch,
  leaseMs = 4000
}) {
  const run = await store.getRun(mapping.runId);
  assert.ok(run?.binding);
  const capability = 'workspace.files.write';
  const bootstrap = new HarnessBootstrap({
    role: 'worker',
    ownerId: 'isolated-folder',
    sessionPersistence: createSessionPersistencePlugin(exclusiveFileSessionPersistence(db))
  });
  let bridge;
  try {
    const generation = await bootstrap.mount({
      role: 'worker',
      ownerId: 'isolated-folder',
      publicationId: mapping.publicationId,
      entries: [],
      moduleResolver: new ModuleResolver({ mode: 'release' })
    });
    const [tool] = defineNativeToolDefinitions({
      specs: native.toolSpecs().filter((spec) => spec.id === capability),
      runFor: createLedgerNativeRunResolver(sqliteEngine(db), store),
      invoke: async (id, input, current, signal, dispatch) => {
        assert.ok(dispatch?.native);
        await onDispatch?.(dispatch.native, current);
        return native.invokeTool(id, input, current, signal, dispatch);
      }
    });
    assert.ok(tool);
    generation.internalContext().get('tools').register(tool);
    let requested = resume;
    const client = {
      id: 'isolated-folder-protocol',
      generate: async () => {
        const toolCalls = requested
          ? []
          : [{ id: callId, name: capability, arguments: JSON.stringify(args) }];
        requested = true;
        return {
          content: toolCalls.length ? '' : 'File result received.',
          toolCalls,
          usage: { promptTokens: 3, completionTokens: 2, totalTokens: 5 }
        };
      }
    };
    bootstrap.registerGovernedRoutes({
      routes: { governed: { name: 'Folder protocol fixture' } },
      clientFor: () => client,
      resolveInvocation: async ({ sessionId, callId: modelCallId }) => {
        const owner = await ledger.resolveRunForSession(sessionId);
        const current = await store.getRun(mapping.runId);
        if (!owner || !current || owner.runId !== current.id) return null;
        return {
          runId: current.id,
          callId: modelCallId,
          attemptId: 'attempt:' + modelCallId,
          generation: current.leaseGeneration,
          bindingDigest: current.binding.closureDigest,
          principal: {
            tenantId: current.tenantId,
            workspaceId: current.workspaceId,
            subjectId: current.input.principal.subject.id,
            subjectKind: 'user',
            source: 'trusted-local'
          },
          modelIdentifier: null,
          modelCatalogId: null,
          modelSemanticDigest: null,
          agentReleaseId: null,
          tool: null
        };
      }
    });
    bridge = new AgentRunBridge(generation, ledger, {
      port: new SqlRunToolApprovalPort(sqliteEngine(db)),
      policy: createRunToolApprovalPolicyCore(
        store,
        { waiver: async () => null },
        permissions,
        undefined,
        permissionControl
      )
    });
    const started = await bridge.start({
      ownership: { ...mapping, generationId: generation.id },
      executionBinding: run.binding,
      executionGeneration: run.leaseGeneration,
      sessionContext: run.input.sessionContext,
      agentOptions: { provider: 'governed', model: 'folder-protocol' },
      resume,
      leaseMs
    });
    if (!resume) await bridge.deliver(started, inputId, 'Update source.txt');
    await started.whenIdle();
    const record = (await ledger.loadCorrelations(run.id, ['tool:' + callId]))[0];
    assert.equal(
      record?.receipt?.outcome,
      'succeeded',
      JSON.stringify(
        (await ledger.loadCorrelations(run.id)).map((row) => ({
          tool: row.providerOrTool,
          reason: row.receipt?.reason
        }))
      )
    );
    const history = await started.agent.session.readHistory();
    const results = history.filter(
      (event) => event.type === 'tool/result' && event.data.message.source.callId === callId
    );
    assert.equal(results.length, 1, 'the restored tool result must be consumed exactly once');
    assert.equal(results[0].data.message.isError, false);
    assert.deepEqual(results[0].data.message.content, [
      ...record.receipt.result.content,
      { type: 'text', text: nativeToolReceiptLocator(callId) }
    ]);
    return record;
  } finally {
    await bridge?.dispose();
    await bootstrap.close();
  }
}
