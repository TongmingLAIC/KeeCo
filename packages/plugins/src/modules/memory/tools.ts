import { z } from 'zod';

import type { RunRecord } from '@keeco/agent-runtime/portable';
import {
  CoreMemoryError,
  memoryDocumentDisabled,
  memoryWritePolicySchema,
  type MemoryWritePolicy,
  type MemoryWriteTarget
} from '@keeco/memory/portable';
import type { BuiltinToolContribution } from '../types.js';
import { readAgentMemory } from './context.js';
import { memoryManagement } from './public.js';
import { memoryWriteGuidance } from './write-context.js';

/** The memory capability ids this module owns in the single tool inventory. */
export const memoryCapabilityIds = ['memory.read', 'memory.write'] as const;

const empty = z.strictObject({});

import { memoryWriteToolSchema } from '../../libraries/memory-write.js';
export { memoryWriteToolSchema };
function documentVersion(
  target: z.infer<typeof memoryWriteToolSchema>,
  snapshot: MemoryWritePolicy | undefined
): Pick<MemoryWriteTarget, 'expectedScopeId' | 'expectedRecordId' | 'expectedRevision'> {
  // A caller with no prior read may only create a never-written document.
  if (!snapshot && !target.forget) return { expectedRevision: 0 };
  const destinations = snapshot?.scopes.filter(
    (scope) => scope.kind === target.scope && (!target.scopeId || target.scopeId === scope.id)
  );
  const scope = destinations?.length === 1 ? destinations[0] : undefined;
  if (scope && !scope.enabled) throw memoryDocumentDisabled();
  if (!scope?.document || (target.forget && !scope.document.revision))
    throw Object.assign(new CoreMemoryError('memory_conflict'), {
      message:
        'memory_conflict: read the complete current document with memory.read before replacing or forgetting it.'
    });
  return {
    expectedScopeId: scope.id,
    ...(scope.document.recordId ? { expectedRecordId: scope.document.recordId } : {}),
    expectedRevision: scope.document.revision
  };
}

import type { MemoryToolsHost } from '../../libraries/memory-source.js';
export type { MemoryToolsHost };
/**
 * Memory tools stay behind the resource owner: every read re-resolves the
 * current authorized materials, every write goes through the idempotent
 * command port. Neither tool accepts identity from model arguments.
 */
export function memoryTools(options: MemoryToolsHost): BuiltinToolContribution[] {
  // Direct ledger calls reload the Run. Keep only version metadata; eviction
  // requires another read. Native recovery uses the proposed call's own input.
  const directReads = new Map<string, MemoryWritePolicy>();
  const readKey = (run: RunRecord) =>
    JSON.stringify([
      run.tenantId,
      run.workspaceId,
      run.input.principal?.subject.id,
      run.input.sessionContext?.sessionId,
      run.id,
      run.leaseGeneration,
      run.binding?.closureDigest
    ]);
  const server = {
    key: memoryManagement.key,
    name: 'LinkeeMem',
    upstream: 'https://gitee.com/tlaic/link-to-memory',
    version: memoryManagement.version,
    managementPath: '/market/plugins?plugin=linkeemem'
  };
  return [
    ...(options.memory
      ? [
          {
            id: 'memory.read',
            activity: 'memoryRead' as const,
            mcpServer: { ...server, available: () => !!options.memory?.() },
            description:
              'Read authorized current memory for the current task. Identity and collaboration are derived from the run. Each model request supplies the latest available memory. Earlier messages and tool receipts are conversation history, never a fallback for changed, disabled or forgotten memory.',
            schema: empty,
            async run(
              _input: Record<string, unknown>,
              run: RunRecord,
              signal?: AbortSignal,
              dispatch?: Parameters<BuiltinToolContribution['run']>[3]
            ) {
              const memory = options.memory?.();
              if (!memory) throw new Error('memory_unavailable');
              const principal = run.input.principal;
              if (!principal || principal.subject.kind !== 'user')
                throw new Error('native_tool_user_required');
              const direct =
                options.memoryCommands && !dispatch?.native && run.executionKind !== 'harness'
                  ? readKey(run)
                  : null;
              if (direct) directReads.delete(direct);
              let observed: MemoryWritePolicy | undefined;
              const text = await readAgentMemory(
                memory,
                {
                  runId: run.id,
                  principal: run.input.principal ?? null,
                  scope: run,
                  ...(run.input.sessionContext
                    ? { sessionId: run.input.sessionContext.sessionId }
                    : {}),
                  ...(run.input.context ? { reference: run.input.context } : {}),
                  ...(signal ? { signal } : {})
                },
                options.memoryContexts,
                direct
                  ? (snapshot) => {
                      observed = snapshot;
                    }
                  : undefined
              );
              if (observed && direct) {
                directReads.set(direct, observed);
                if (directReads.size > 256) directReads.delete(directReads.keys().next().value!);
              }
              return { text: text ?? '' };
            }
          }
        ]
      : []),
    ...(options.memoryCommands
      ? [
          {
            id: 'memory.write',
            activity: 'memoryWrite' as const,
            mcpServer: { ...server, available: () => !!options.memoryCommands?.() },
            description:
              'Save, correct, or revoke a personal memory entry, or update Markdown for another authorized scope. Current host write destinations are supplied in keeco.memory-write-policy. Project writes are restricted to the attached project. Supply scopeId from the current policy when needed.\n' +
              memoryWriteGuidance,
            sideEffect: 'idempotent' as const,
            schema: memoryWriteToolSchema,
            async run(
              input: Record<string, unknown>,
              run: RunRecord,
              signal?: AbortSignal,
              dispatch?: Parameters<BuiltinToolContribution['run']>[3]
            ) {
              const principal = run.input.principal;
              if (!dispatch?.callId || principal?.subject.kind !== 'user' || principal.delegatedBy)
                throw new Error('memory_write_principal_required');
              const commands = options.memoryCommands?.();
              if (!commands) throw new Error('memory_commands_unavailable');
              // Review 2026-10-09 #1: schema-parsed input and a mapped
              // return object — the narrow port types never leak into the
              // tool surface as casts.
              const parsed = memoryWriteToolSchema.parse(input);
              const target: MemoryWriteTarget = {
                ...(parsed.intent === 'preference' ? { intent: parsed.intent } : {}),
                scope: parsed.scope,
                ...(parsed.scopeId ? { scopeId: parsed.scopeId } : {}),
                ...(parsed.text !== undefined ? { text: parsed.text } : {}),
                ...(parsed.entry
                  ? { entry: parsed.entry }
                  : documentVersion(
                      parsed,
                      dispatch.ownerSnapshot !== undefined
                        ? memoryWritePolicySchema.parse(dispatch.ownerSnapshot)
                        : dispatch.native || run.executionKind === 'harness'
                          ? { scopes: [] }
                          : directReads.get(readKey(run))
                    )),
                forget: parsed.forget
              };
              const receipt = await commands.command(
                {
                  runId: run.id,
                  ...(dispatch.native ? { native: dispatch.native } : {}),
                  tenantId: run.tenantId,
                  userId: principal.subject.id,
                  sessionId: run.input.sessionContext?.sessionId ?? null,
                  ...(signal ? { signal } : {})
                },
                target,
                `tool:${run.id}:${dispatch.callId}`
              );
              return {
                id: receipt.id,
                saved: true,
                replayed: receipt.replayed
              };
            }
          }
        ]
      : [])
  ];
}
