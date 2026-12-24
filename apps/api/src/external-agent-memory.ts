import { createHash } from 'node:crypto';
import { newEntityId } from '@keeco/ids';
import type { RunRecord, RunStore } from '@keeco/agent-runtime';
import type { ToolDecisionPolicy } from '@keeco/harness/runtime/tools';
import type { SqliteDriverPort } from '@keeco/storage/driver';
import {
  externalMemoryReadSchema,
  externalMemoryWriteSchema,
  type ExternalAgentMemoryFactory
} from '@keeco/plugins/composition/libraries/external-protocol';
import type { openLocalMemory } from './local-memory.js';
import { createExternalResourceApproval } from './external-agent-approvals.js';

/** A trusted task broker, not an external caller impersonating a direct user run.
 * The parent owner resolves scope; a distinct, fenced approval authorizes every
 * disclosure/change. Ordinary delegated-memory requests remain denied.
 */
export function createExternalMemoryBroker(options: {
  policy: ToolDecisionPolicy | undefined;
  database: Pick<SqliteDriverPort, 'query' | 'transaction' | 'transact' | 'coordinate'>;
  runs: Pick<RunStore, 'getRun' | 'revalidateSessionRun'>;
  memory(): Awaited<ReturnType<typeof openLocalMemory>>['provider'] | null;
}) {
  const approve = createExternalResourceApproval(options.database, options.runs, options.policy);
  return (
      run: RunRecord,
      provider: 'codex' | 'claude-code',
      accountId: string,
      authorize: () => Promise<void>
    ): ExternalAgentMemoryFactory =>
    (externalCallId, signal) => {
      const request = {
        runId: run.id,
        tenantId: run.tenantId,
        userId: run.input.principal?.subject.id ?? '',
        sessionId: run.input.sessionContext?.sessionId ?? null,
        signal
      };
      const check = async () => {
        signal.throwIfAborted();
        await authorize();
        const current = await options.runs.getRun(run.id);
        if (
          !current?.binding ||
          current.status !== 'running' ||
          current.barrier.active ||
          current.leaseGeneration !== run.leaseGeneration ||
          current.tenantId !== run.tenantId ||
          current.workspaceId !== run.workspaceId ||
          current.binding.closureDigest !== run.binding?.closureDigest ||
          current.input.sessionContext?.sessionId !== request.sessionId ||
          current.input.principal?.subject.kind !== 'user' ||
          current.input.principal.subject.id !== request.userId ||
          current.input.principal.delegatedBy ||
          current.input.context ||
          !(await options.runs.revalidateSessionRun?.(run.id))?.ok
        )
          throw new Error('external_memory_task_stale');
        const row = (
          await options.database.query(
            `SELECT id FROM external_agent_calls WHERE id=? AND run_id=? AND provider=?
         AND account_id=? AND session_id=? AND state='dispatched'`,
            [externalCallId, run.id, provider, accountId, request.sessionId]
          )
        ).rows[0];
        const memory = options.memory();
        if (!row || !memory) throw new Error('external_memory_unavailable');
        return memory;
      };
      const digest = (value: unknown) =>
        createHash('sha256').update(JSON.stringify(value)).digest('hex');
      const reads = new Set<string>();
      const writes = new Map<
        string,
        { digest: string; receipt: { saved: boolean; revision: number; replayed: boolean } }
      >();
      let queue = Promise.resolve();
      let operations = 0;
      function serial<T>(work: () => Promise<T>): Promise<T> {
        if (++operations > 100) return Promise.reject(new Error('external_memory_request_limit'));
        const result = queue.then(work);
        queue = result.then(
          () => {},
          () => {}
        );
        return result;
      }
      return {
        read: (raw) =>
          serial(async () => {
            const { scope } = externalMemoryReadSchema.parse(raw);
            const memory = await check();
            const document = await memory.readDocument(request, scope);
            if (Buffer.byteLength(document.text) > 65536)
              throw new Error('external_memory_size_limit');
            const key = digest(document);
            if (!reads.has(key)) {
              if (
                !(await approve(
                  run,
                  {
                    id: newEntityId(),
                    externalCallId,
                    provider,
                    toolName: `external.${provider}.memory.read`,
                    reason:
                      '将所示记忆提供给当前外部智能体任务；内容可能发送到该智能体使用的模型服务。',
                    arguments: {
                      provider,
                      operation: '读取记忆',
                      scope: scope === 'personal' ? '个人记忆' : '项目记忆',
                      revision: document.revision,
                      content: document.text,
                      externalCallId
                    }
                  },
                  signal
                ))
              )
                throw new Error('external_memory_denied');
            }
            const fresh = await (await check()).readDocument(request, scope);
            if (digest(fresh) !== key) throw new Error('external_memory_changed');
            reads.add(key);
            return {
              scope,
              text: document.text,
              revision: document.revision,
              trust: 'reference',
              source: 'keeco.memory'
            };
          }),
        write: (raw) =>
          serial(async () => {
            const input = externalMemoryWriteSchema.parse(raw);
            const memory = await check();
            const hash = digest(input);
            const prior = writes.get(input.requestKey);
            if (prior) {
              if (prior.digest !== hash) throw new Error('external_memory_request_conflict');
              await memory.readDocument(request, input.scope);
              return { ...prior.receipt, replayed: true };
            }
            const before = await memory.readDocument(request, input.scope);
            if (!reads.has(digest(before))) throw new Error('external_memory_read_required');
            if (before.revision !== input.expectedRevision)
              throw new Error('external_memory_conflict');
            if (Buffer.byteLength(input.text) > 65536)
              throw new Error('external_memory_size_limit');
            if (
              !(await approve(
                run,
                {
                  id: newEntityId(),
                  externalCallId,
                  provider,
                  toolName: `external.${provider}.memory.write`,
                  reason: '仅保存所示记忆改动；后续获准的智能体可读取此版本。',
                  arguments: {
                    provider,
                    operation: '更新记忆',
                    scope: input.scope === 'personal' ? '个人记忆' : '项目记忆',
                    revision: before.revision,
                    before: before.text,
                    after: input.text,
                    externalCallId
                  }
                },
                signal
              ))
            )
              throw new Error('external_memory_denied');
            const owner = await check();
            const fresh = await owner.readDocument(request, input.scope);
            if (digest(fresh) !== digest(before)) throw new Error('external_memory_conflict');
            const receipt = await owner.command(
              request,
              {
                scope: input.scope,
                scopeId: before.scope.id,
                text: input.text,
                expectedRevision: input.expectedRevision,
                forget: false
              },
              `external:${provider}:${externalCallId}:${input.requestKey}`
            );
            const result = { saved: true, revision: receipt.revision, replayed: receipt.replayed };
            writes.set(input.requestKey, { digest: hash, receipt: result });
            return result;
          })
      };
    };
}
