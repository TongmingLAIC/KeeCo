import { z } from 'zod';
import { projectFilePathSchema, type NativeToolDispatchReference } from '@keeco/contracts';
import type { BuiltinToolContribution } from '../types.js';
import type { ExecutionGrant, SessionScope } from '../execution.js';

const waitMs = z.number().int().min(0).max(10_000).optional();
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
} from '../execution.js';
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

const definitions = [
  {
    id: 'shell.run',
    sideEffect: 'external-unknown',
    activity: 'command',
    effects: { network: 'httpsHosts' },
    description:
      '在当前会话的工作范围内执行命令或脚本，改动直接保存。Execute a POSIX shell script (terminal, bash, git clone, build, test) in the scope of this session. The host chooses the scope: the local folder of the session project, the local folder selected for the session, or otherwise the working directory KeeCo keeps for this session. The receipt names the scope that was used, and for the session working directory its path. Paths are relative to its root. Besides it, only folders the user granted to the session are reachable, by their absolute paths, and only as granted; installed toolchains (Xcode tools, Homebrew, rustup, Go, Python, Java and others found on the host) run read-only. HOME is a fresh temporary directory, so caches and user configuration start empty. For a requested public HTTPS clone or package download, pass the exact hostnames in httpsHosts. Use POSIX shell commands and pipelines. In a project or selected folder the root .git is protected; use the Git tools for its metadata. Output, memory and the number of processes are bounded; a run that exceeds its memory ends with status limit_exceeded. If running, use shell.wait with executionId until a terminal status and inspect exitCode. Do not launch a second copy.',
    schema: shellRunSchema
  },
  {
    id: 'shell.wait',
    sideEffect: 'none',
    description:
      'Read bounded stdout/stderr and current exit status of a shell execution in this session. waitMs controls only this poll. Pass the previous nextCursor as after to receive only new output. Omit after to read retained output.',
    schema: shellWaitSchema
  },
  {
    id: 'shell.stop',
    sideEffect: 'idempotent',
    description:
      'Stop an existing shell execution in this session and return its final status. Files already written remain in the scope.',
    schema: shellStopSchema
  }
] as const;
export type ShellCapability = (typeof definitions)[number]['id'];

export function shellTools(shell: Shell): BuiltinToolContribution[] {
  return definitions.map((definition) => ({
    ...definition,
    async run(_input, run, signal, dispatch) {
      const native = dispatch?.native;
      if (!native || native.runId !== run.id || native.callId !== 'tool:' + dispatch?.callId)
        throw Error('shell_dispatch_invalid');
      return { ...(await shell.invoke(definition.id, native, signal)) };
    }
  }));
}
