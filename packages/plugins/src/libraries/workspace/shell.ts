import { z } from 'zod';
import { projectFilePathSchema, type NativeToolDispatchReference } from '@keeco/contracts';
import type { ExecutionGrant, SessionScope } from '../../modules/execution.js';

const waitMs = z.number().int().min(0).max(120_000).optional();
const host = z
  .string()
  .max(253)
  .regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/);
export const shellRunSchema = z.strictObject({
  script: z
    .string()
    .min(1)
    .max(32_768)
    .regex(/\S/, 'Supply a nonblank shell script.')
    .regex(/^[^\0]*$/, 'Shell scripts cannot contain NUL characters.'),
  cwd: projectFilePathSchema
    .optional()
    .describe('Directory relative to the root of the session scope. Omit for that root.'),
  httpsHosts: z
    .array(host)
    .min(1)
    .max(8)
    .optional()
    .describe('Exact HTTPS hostnames for this script. Omit for offline execution.'),
  timeoutMs: z.number().int().min(1000).max(600_000).optional(),
  waitMs
});
const outputOffset = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const outputCursor = z.strictObject({ stdout: outputOffset, stderr: outputOffset });
export type ShellOutputCursor = z.infer<typeof outputCursor>;
export const shellWaitSchema = z.strictObject({
  executionId: z.uuidv7(),
  waitMs,
  after: outputCursor.optional()
});
export const shellStopSchema = z.strictObject({ executionId: z.uuidv7() });
export type ShellRequest = z.infer<typeof shellRunSchema>;

export type {
  ExecutionGrant,
  ExecutionLimits,
  GrantedDirectory,
  SessionScope,
  Toolchain
} from '../../modules/execution.js';
/** One call in its scope, with the grant authorization issued for it. Shell executes; it
 * decides nothing about what the call may do. */
export interface ShellScope extends Omit<SessionScope, 'authorize'> {
  actor: { tenantId: string; userId: string };
  sessionId: string;
  runId: string;
  callId: string;
  /** Absent for a call that only reads or stops an earlier execution. */
  grant?: ExecutionGrant;
  /** Holds every authorization of this call for as long as the command runs. */
  validate(): Promise<void>;
}
export interface Shell {
  invoke(
    capability: ShellCapability,
    native: NativeToolDispatchReference,
    signal?: AbortSignal
  ): Promise<object>;
}
declare module '@keeco/cordis' {
  interface Context {
    shell: Shell;
  }
}

export type ShellCapability = 'shell.run' | 'shell.wait' | 'shell.stop';
