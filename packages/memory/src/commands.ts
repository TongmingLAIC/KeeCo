import { memoryScopeRefSchema, type MemoryEntryChange, type MemoryScope } from '@keeco/contracts';
import { z } from 'zod';
import type { ResourceMemoryRequest } from './materials.js';

/**
 * Scoped Markdown write target for one CoreMemory command; the concrete target scope is resolved and authorized by the
 * implementation, never trusted from the caller.
 */
export interface MemoryWriteTarget {
  /** Records whether the user requested the update or the agent judged it useful; neither grants write access. */
  readonly intent?: 'explicit' | 'preference';
  readonly scope: MemoryScope;
  readonly scopeId?: string;
  /** Complete current Markdown for this scope, including unchanged content. */
  readonly text?: string;
  /** Optional optimistic lock; external writers must supply the revision they read. */
  readonly expectedRevision?: number;
  /** Captured by the host even if the model omitted an unambiguous scope id. */
  readonly expectedScopeId?: string;
  readonly expectedRecordId?: string;
  readonly forget: boolean;
  readonly entry?: MemoryEntryChange;
}

/** Host-resolved write destinations, including empty Markdown documents. */
export const memoryWritePolicySchema = z.strictObject({
  scopes: z
    .array(
      z.strictObject({
        ...memoryScopeRefSchema.shape,
        enabled: z.boolean(),
        /** No body parts are required for a new, cleared or previously forgotten document. */
        document: z
          .strictObject({
            recordId: z.string().min(1).optional(),
            revision: z.number().int().nonnegative(),
            parts: z.number().int().nonnegative()
          })
          .refine(({ recordId, revision, parts }) =>
            revision === 0 ? !recordId && !parts : !!recordId
          )
          .optional()
      })
    )
    .readonly()
});
export type MemoryWritePolicy = z.infer<typeof memoryWritePolicySchema>;

export interface MemoryWritePolicySource {
  writePolicy(request: ResourceMemoryRequest): Promise<MemoryWritePolicy>;
}

export interface MemoryCommandReceipt {
  readonly id: string;
  readonly revision: number;
  /** True when the commandId already applied; the replay returns the same receipt. */
  readonly replayed: boolean;
}

/**
 * Narrow write port for trusted callers (page actions, the memory.write
 * tool). Implementations own destination policy and one CoreMemory current-content/
 * update-log/command transaction; write authorization is checked at the owner
 * boundary separately from `ResourceMemoryProvider` reads, and consumers
 * never receive the engine, pool or scope authority.
 */
export interface MemoryCommands {
  command(
    request: ResourceMemoryRequest,
    input: MemoryWriteTarget,
    commandId: string
  ): Promise<MemoryCommandReceipt>;
}
