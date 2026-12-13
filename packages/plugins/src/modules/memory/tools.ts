import { z } from 'zod';
import { memoryEntryChangeSchema } from '@keeco/contracts';
import type { RunRecord } from '@keeco/agent-runtime/portable';
import type { MemoryCommands, MemoryWriteTarget } from '@keeco/memory/portable';
import type { BuiltinToolContribution } from '../types.js';
import { readAgentMemory, type AgentMemoryContexts, type AgentMemorySource } from './context.js';
import { memoryManagement } from './public.js';
import { memoryWriteGuidance } from './write-context.js';

/** The memory capability ids this module owns in the single tool inventory. */
export const memoryCapabilityIds = ['memory.read', 'memory.write'] as const;

const empty = z.strictObject({});

/**
 * memory.write input schema (review 2026-10-09 #1): the tool parses its own
 * input through this schema instead of casting — the narrow `MemoryWriteTarget`
 * port type is built field by field, never asserted from a raw record.
 */
export const memoryWriteToolSchema = z
  .strictObject({
    intent: z
      .enum(['explicit', 'preference'])
      .describe('explicit saves something the user stated; preference saves a standing preference.')
      .default('explicit'),
    scope: z
      .enum(['global', 'team', 'personal', 'project', 'agent'])
      .describe(
        'Destination memory scope; write destinations are listed in keeco.memory-write-policy.'
      )
      .default('personal'),
    scopeId: z
      .string()
      .describe('Identifies the scope when the policy lists several; otherwise omit.')
      .optional(),
    text: z
      .string()
      .max(1_000_000)
      .describe('The Markdown memory to save. Required unless forget is true.')
      .optional(),
    forget: z
      .boolean()
      .describe(
        'Remove the memory of the selected scope instead of saving; requires intent=explicit.'
      )
      .default(false),
    entry: memoryEntryChangeSchema
      .describe(
        'Create, correct, or revoke one personal memory entry. For corrections and revocations use the current id and revision from memory.read.'
      )
      .optional()
  })
  .superRefine((value, ctx) => {
    // Mirrors the memory port's refusals (memory_text_required,
    // explicit_forget_required) so an invalid write fails with a readable field
    // violation before dispatch.
    if (value.entry) {
      if (value.scope !== 'personal' || value.text !== undefined || value.forget)
        ctx.addIssue({
          code: 'custom',
          path: ['entry'],
          message:
            'Entry operations require the personal scope and no document text or document forget flag.'
        });
      if (value.entry.operation === 'revoke' && value.intent !== 'explicit')
        ctx.addIssue({
          code: 'custom',
          path: ['intent'],
          message: 'Revoking a memory entry requires intent=explicit.'
        });
      return;
    }
    if (value.text === undefined && value.forget !== true)
      ctx.addIssue({
        code: 'custom',
        path: ['text'],
        message: 'Supply the memory text, or set forget=true to remove matching memories.'
      });
    if (value.forget === true && value.intent === 'preference')
      ctx.addIssue({
        code: 'custom',
        path: ['intent'],
        message: 'Forgetting requires intent=explicit.'
      });
  });

/**
 * Memory tools stay behind the resource owner: every read re-resolves the
 * current authorized materials, every write goes through the idempotent
 * command port. Neither tool accepts identity from model arguments.
 */
export function memoryTools(options: {
  memory?: () => AgentMemorySource | null;
  memoryContexts?: AgentMemoryContexts;
  memoryCommands?: () => MemoryCommands | null;
}): BuiltinToolContribution[] {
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
            async run(_input: Record<string, unknown>, run: RunRecord, signal?: AbortSignal) {
              const memory = options.memory?.();
              if (!memory) throw new Error('memory_unavailable');
              const principal = run.input.principal;
              if (!principal || principal.subject.kind !== 'user')
                throw new Error('native_tool_user_required');
              return {
                text:
                  (await readAgentMemory(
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
                    options.memoryContexts
                  )) ?? ''
              };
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
              dispatch?: {
                readonly callId: string;
                readonly native?: import('@keeco/contracts').NativeToolDispatchReference;
              }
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
                ...(parsed.entry ? { entry: parsed.entry } : {}),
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
