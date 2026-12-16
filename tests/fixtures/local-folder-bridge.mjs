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
import { nativeToolResultJson } from '../../scripts/acceptance/native-tool-result.mjs';

export async function runFolderBridge({
  db,
  store,
  ledger,
  mapping,
  permissions,
  native,
  capability,
  args,
  callId,
  inputId,
  resume,
  partialRead = false,
  cancelled = false,
  retryEdit = false,
  onDispatch,
  leaseMs = 4000
}) {
  const run = await store.getRun(mapping.runId);
  assert.ok(run?.binding);
  const localEdit = capability === 'workspace.files.edit' && !args.replaceAll;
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
    const tools = defineNativeToolDefinitions({
      specs: native
        .toolSpecs()
        .filter((spec) => run.binding.tools.some((t) => t.capability === spec.id)),
      runFor: createLedgerNativeRunResolver(sqliteEngine(db), store),
      invoke: async (id, input, current, signal, dispatch) => {
        assert.ok(dispatch?.native);
        if (id === capability) await onDispatch?.(dispatch.native, current);
        return native.invokeTool(id, input, current, signal, dispatch);
      }
    });
    assert.equal(tools.length, run.binding.tools.length);
    for (const tool of tools) generation.internalContext().get('tools').register(tool);
    const writeId = retryEdit ? 'retry-' + callId : callId;
    const readId = 'read-' + writeId;
    const requests = [];
    if (!resume || retryEdit) {
      if (args.expectedVersion > 0)
        requests.push({
          id: readId,
          name: 'workspace.files.read',
          arguments: JSON.stringify({
            path: args.path,
            ...(localEdit ? { lines: { start: 2, count: 1 } } : {})
          })
        });
      requests.push({ id: writeId, name: capability, arguments: JSON.stringify(args) });
    }
    const client = {
      id: 'isolated-folder-protocol',
      generate: async ({ transcript }) => {
        let next = requests.shift();
        if (retryEdit && next?.id === readId) {
          const failure = transcript.findLast(
            (entry) => entry.role === 'tool' && entry.toolCallId === callId
          );
          assert.ok(failure?.isError);
          assert.match(nativeToolResultJson(failure.content), /编辑在替换前中断/);
        }
        if (next?.name === capability && args.expectedVersion > 0) {
          const read = transcript.findLast(
            (entry) => entry.role === 'tool' && entry.toolCallId?.startsWith(readId)
          );
          assert.ok(read);
          const page = JSON.parse(nativeToolResultJson(read.content));
          assert.equal(page.file.version, args.expectedVersion);
          assert.equal(page.offset + page.text.length, page.nextOffset ?? page.totalCharacters);
          if (localEdit) {
            assert.ok(page.offset > 0);
            assert.equal(page.nextLine, 3);
            assert.equal(page.text, args.oldString + '\r\n');
            next.arguments = JSON.stringify({
              ...args,
              oldString: page.text.slice(0, -2),
              expectedVersion: page.file.version
            });
          } else if (partialRead || args.replaceAll) assert.equal(page.nextLine, 81);
          else if (page.nextOffset !== null) {
            requests.unshift(next);
            next = {
              id: readId + '-' + page.nextOffset,
              name: 'workspace.files.read',
              arguments: JSON.stringify({
                path: args.path,
                offset: page.nextOffset,
                expectedVersion: page.file.version
              })
            };
          }
        }
        return {
          content: next ? '' : 'File result received.',
          toolCalls: next ? [next] : [],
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
    const refusal = partialRead || cancelled;
    assert.equal(
      record?.receipt?.outcome,
      refusal ? 'failed' : 'succeeded',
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
    assert.equal(results[0].data.message.isError, refusal);
    if (retryEdit) {
      const [retry] = await ledger.loadCorrelations(run.id, ['tool:' + writeId]);
      assert.equal(retry?.receipt?.outcome, 'succeeded', retry?.receipt?.reason);
      assert.equal(retry.receipt.result.value.replacements, 1);
    }
    if (refusal) {
      assert.match(
        nativeToolResultJson(results[0].data.message.content),
        cancelled
          ? /编辑在替换前中断/
          : args.replaceAll
            ? /未执行全局替换/
            : /workspace\.files\.edit/
      );
      return record;
    }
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
