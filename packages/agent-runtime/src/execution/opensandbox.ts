import {
  Sandbox,
  type SandboxCreateOptions,
  type RunCommandOpts
} from '@alibaba-group/opensandbox';
import { z } from 'zod';
import { utf8BytePrefix } from './process-lifecycle.js';
import { SANDBOX_RESOURCE_PROBE } from './sandbox-resource-profile.js';
import type { ExecutionCommand, ExecutionReceipt } from '@keeco/contracts';
import type { ExecutionRuntimeContext, ExecutionTarget, ToolCapability } from './target.js';

export interface OpenSandboxOptions {
  domain: string;
  apiKey: string;
  protocol: 'http' | 'https';
  image: string;
  timeoutSeconds: number;
  commandTimeoutMs: number;
  readyTimeoutSeconds: number;
  maxOutputBytes: number;
  maxSandboxes: number;
  modelTarget: ExecutionTarget;
  isRunActive: (runId: string) => Promise<boolean>;
  /** Refuse to silently replace lost workspace state after an API restart. */
  canCreateWorkspace?: (runId: string) => Promise<boolean>;
  onEvent?: (name: string, message: string) => void;
}

const inputs = {
  'sandbox.exec': z.object({ command: z.string().min(1).max(32_768) }),
  'sandbox.read_file': z.object({ path: z.string().min(1).max(1024) }),
  'sandbox.write_file': z.object({
    path: z.string().min(1).max(1024),
    content: z.string().max(131_072)
  })
};
type ToolId = keyof typeof inputs;
const descriptions: Record<ToolId, string> = {
  'sandbox.exec':
    'Run a shell command in the isolated Linux workspace /workspace. Python is available. Network is disabled. Files persist within this run. Return bounded stdout and stderr.',
  'sandbox.read_file': 'Read a UTF-8 text file inside /workspace in this run’s isolated sandbox.',
  'sandbox.write_file':
    'Write a UTF-8 text file inside /workspace in this run’s isolated sandbox. Create parent directories with sandbox.exec when needed.'
};
const invocationSchema = z.object({
  runId: z.string().min(1),
  callId: z.string(),
  attemptId: z.string(),
  generation: z.number(),
  principal: z.object({ tenantId: z.string(), workspaceId: z.string(), subjectId: z.string() })
});
type Entry = {
  owner: string;
  sandbox: Promise<Sandbox>;
  expiresAt: number;
  releasing?: Promise<void>;
};

/** execd's completion event is authoritative; proxy keep-alive is not. */
async function runCommand(
  sandbox: Sandbox,
  command: string,
  opts: RunCommandOpts,
  signal: AbortSignal,
  output: (text: string, channel: 'stdout' | 'stderr') => void = () => {}
) {
  let exitCode = 0;
  for await (const event of sandbox.commands.runStream(command, opts, signal)) {
    if (event.type === 'stdout' || event.type === 'stderr') output(event.text ?? '', event.type);
    if (event.type === 'error') {
      const value = event.error?.value;
      if (typeof value !== 'string' || !/^\d+$/.test(value))
        throw new Error('sandbox_command_failed');
      exitCode = Number(value);
    }
    if (event.type === 'execution_complete') {
      signal.throwIfAborted();
      return exitCode;
    }
  }
  throw new Error('sandbox_incomplete_response');
}

/** A run owns one remote workspace. No user-selected IDs, mounts or credentials
 * cross this adapter. The server's finite TTL also cleans up after API crashes. */
export class OpenSandboxExecutionTarget implements ExecutionTarget {
  readonly id = 'opensandbox';
  readonly kind = 'sandbox' as const;
  readonly trusted = false;
  readonly capabilityIds = Object.keys(inputs);
  private ready = false;
  private closed = false;
  private readonly entries = new Map<string, Entry>();
  private readonly retired = new Set<string>();
  private retiredSaturated = false;
  private retire(runId: string): void {
    if (this.retired.size >= 4096) {
      if (this.options.canCreateWorkspace) this.retired.delete(this.retired.values().next().value!);
      else {
        this.retiredSaturated = true;
        return;
      }
    }
    this.retired.add(runId);
  }
  private timer: ReturnType<typeof setInterval> | undefined;
  private sweeping = false;

  constructor(
    private readonly options: OpenSandboxOptions,
    private readonly create: (options: SandboxCreateOptions) => Promise<Sandbox> = (options) =>
      Sandbox.create(options)
  ) {}

  get osIsolationActive(): boolean {
    return this.ready && !this.closed;
  }
  canExecute(id: string): boolean {
    return id === 'model.generate' || Object.hasOwn(inputs, id);
  }
  describeCapability(id: string): ToolCapability | null {
    if (!Object.hasOwn(inputs, id)) return null;
    const key = id as ToolId;
    return {
      id,
      version: '1.0.0',
      sideEffect: 'external-unknown',
      description: descriptions[key],
      inputSchema: z.toJSONSchema(inputs[key]),
      run: async () => {
        throw new Error('sandbox_invocation_required');
      }
    };
  }

  /** Real create/execute/policy/readiness check, not a configuration boolean. */
  async initialize(): Promise<void> {
    const sandbox = await this.createSandbox('startup');
    this.options.onEvent?.('sandbox.verified', 'OpenSandbox 环境校验通过');
    await this.destroy(sandbox);
    this.ready = true;
    this.timer = setInterval(() => void this.sweep(), 5_000);
    this.timer.unref();
  }

  private async createSandbox(runId: string): Promise<Sandbox> {
    const sandbox = await this.create({
      connectionConfig: {
        domain: this.options.domain,
        protocol: this.options.protocol,
        apiKey: this.options.apiKey,
        useServerProxy: true,
        requestTimeoutSeconds: this.options.readyTimeoutSeconds
      },
      image: this.options.image,
      timeoutSeconds: this.options.timeoutSeconds,
      readyTimeoutSeconds: this.options.readyTimeoutSeconds,
      resource: { cpu: '1', memory: '1Gi' },
      metadata: { application: 'keeco', run: runId },
      networkPolicy: { defaultAction: 'deny', egress: [] }
    });
    try {
      const policy = await sandbox.getEgressPolicy();
      if (policy.defaultAction !== 'deny' || policy.egress?.some((rule) => rule.action === 'allow'))
        throw new Error('sandbox_network_policy_mismatch');
      const exitCode = await runCommand(
        sandbox,
        'set -e\n' +
          SANDBOX_RESOURCE_PROBE +
          '\nmkdir -p /workspace && chown 1000:1000 /workspace && chmod 700 /workspace',
        { timeoutSeconds: 10 },
        AbortSignal.timeout(15_000)
      );
      if (exitCode !== 0) throw new Error('sandbox_setup_failed');
      this.options.onEvent?.('sandbox.workspace_ready', 'OpenSandbox 工作区已初始化');
      return sandbox;
    } catch (error) {
      await this.destroy(sandbox);
      throw error;
    }
  }

  private async destroy(sandbox: Sandbox): Promise<void> {
    try {
      await sandbox.kill();
    } catch (error) {
      // Another cancellation or server TTL may already have removed it.
      if (!(error instanceof Error) || !('statusCode' in error) || error.statusCode !== 404)
        throw error;
    }
    await sandbox.close();
  }

  private async release(runId: string): Promise<void> {
    const entry = this.entries.get(runId);
    if (!entry) return;
    if (entry.releasing) return entry.releasing;
    this.retire(runId);
    entry.releasing = (async () => {
      try {
        await this.destroy(await entry.sandbox);
        this.entries.delete(runId);
      } catch {
        // Retain the entry for another cleanup attempt; the server TTL is the
        // final bound if transport remains unavailable.
        this.options.onEvent?.(
          'sandbox.cleanup_failed',
          'OpenSandbox cleanup will retry; server TTL remains active'
        );
      } finally {
        delete entry.releasing;
      }
    })();
    return entry.releasing;
  }

  private async sweep(): Promise<void> {
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      for (const [runId, entry] of this.entries) {
        if (
          this.retired.has(runId) ||
          Date.now() >= entry.expiresAt ||
          !(await this.options.isRunActive(runId))
        )
          await this.release(runId);
      }
    } catch {
      /* A transient ledger failure must not erase active work. */
    } finally {
      this.sweeping = false;
    }
  }

  private async workspace(command: ExecutionCommand): Promise<{ runId: string; sandbox: Sandbox }> {
    const context = invocationSchema.parse(command.input.invocation);
    if (
      context.attemptId !== command.attemptId ||
      context.callId !== command.callId ||
      context.generation !== command.leaseGeneration ||
      context.principal.tenantId !== command.authorization.tenantId ||
      context.principal.workspaceId !== command.authorization.workspaceId
    )
      throw new Error('sandbox_invocation_mismatch');
    if (this.closed || !this.ready) throw new Error('sandbox_unavailable');
    const runId = context.runId;
    if (this.retired.has(runId)) throw new Error('sandbox_expired');
    const owner = JSON.stringify(context.principal);
    let entry = this.entries.get(runId);
    if (entry && entry.owner !== owner) throw new Error('sandbox_owner_mismatch');
    if (!entry) {
      // Without a durable workspace authority, saturated tombstones fail
      // closed instead of forgetting an expired workspace and recreating it.
      if (this.retiredSaturated) throw new Error('sandbox_retirement_authority_required');
      if (this.entries.size >= this.options.maxSandboxes)
        throw new Error('sandbox_capacity_exceeded');
      entry = {
        owner,
        // Reserve the run and capacity before the first asynchronous check.
        sandbox: (async () => {
          if (!(await this.options.isRunActive(runId))) throw new Error('sandbox_run_inactive');
          if (this.options.canCreateWorkspace && !(await this.options.canCreateWorkspace(runId)))
            throw new Error('sandbox_workspace_lost');
          return this.createSandbox(runId);
        })(),
        expiresAt: Date.now() + this.options.timeoutSeconds * 1000
      };
      this.entries.set(runId, entry);
      void entry.sandbox.catch(() => {
        this.entries.delete(runId);
        this.retire(runId);
      });
    }
    if (Date.now() >= entry.expiresAt) throw new Error('sandbox_expired');
    return { runId, sandbox: await entry.sandbox };
  }

  async execute(
    command: ExecutionCommand,
    runtime?: ExecutionRuntimeContext
  ): Promise<ExecutionReceipt> {
    const receipt = (
      outcome: ExecutionReceipt['outcome'],
      extra: Partial<ExecutionReceipt>
    ): ExecutionReceipt => ({
      attemptId: command.attemptId,
      leaseGeneration: command.leaseGeneration,
      outcome,
      ...extra
    });
    let runId: string | undefined;
    let started = false;
    const timeout = AbortSignal.timeout(
      Math.min(command.deadlineMs, this.options.commandTimeoutMs)
    );
    const signal = runtime?.signal ? AbortSignal.any([runtime.signal, timeout]) : timeout;
    try {
      signal.throwIfAborted();
      if (!this.canExecute(command.capabilityId) || command.target.id !== this.id)
        throw new Error('sandbox_capability_not_registered');
      if (command.capabilityId !== 'model.generate' && command.capabilityVersion !== '1.0.0')
        throw new Error('sandbox_capability_version_mismatch');
      const workspace = await this.workspace(command);
      runId = workspace.runId;
      const sandbox = workspace.sandbox;
      signal.throwIfAborted();
      if (command.capabilityId === 'model.generate')
        return await this.options.modelTarget.execute(command, runtime);
      const id = command.capabilityId as ToolId;
      const input = inputs[id].parse(command.input);
      // Transport cancellation alone does not stop remote processes. Remove
      // the whole run environment on abort, then refuse later calls to it.
      const abort = () => {
        void this.release(workspace.runId);
      };
      signal.addEventListener('abort', abort, { once: true });
      try {
        started = true;
        let output: Record<string, unknown>;
        if ('command' in input) {
          let stdout = '',
            stderr = '',
            remaining = this.options.maxOutputBytes;
          let truncated = false;
          const append = (text: string, channel: 'stdout' | 'stderr') => {
            const bytes = Buffer.from(text);
            const kept = remaining === Infinity ? text : utf8BytePrefix(text, remaining).text;
            truncated ||= bytes.length > remaining;
            remaining = Math.max(0, remaining - bytes.length);
            if (channel === 'stdout') stdout += kept;
            else stderr += kept;
          };
          const exitCode = await runCommand(
            sandbox,
            input.command,
            {
              workingDirectory: '/workspace',
              uid: 1000,
              gid: 1000,
              timeoutSeconds: Math.max(
                1,
                Math.ceil(Math.min(command.deadlineMs, this.options.commandTimeoutMs) / 1000)
              )
            },
            signal,
            append
          );
          output = { stdout, stderr, exitCode, truncated };
        } else {
          if (!input.path.startsWith('/workspace/') || input.path.split('/').includes('..'))
            throw new Error('sandbox_path_outside_workspace');
          const files = sandbox.filesWithIdentity(1000, 1000);
          if ('content' in input && typeof input.content === 'string') {
            if (Buffer.byteLength(input.content) > this.options.maxOutputBytes)
              throw new Error('sandbox_file_too_large');
            await files.writeFiles([{ path: input.path, data: input.content }]);
            output = { path: input.path, written: true };
          } else {
            const bytes = await files.readBytes(input.path, {
              limit: this.options.maxOutputBytes + 1
            });
            if (bytes.length > this.options.maxOutputBytes)
              throw new Error('sandbox_file_too_large');
            output = { path: input.path, content: Buffer.from(bytes).toString('utf8') };
          }
        }
        signal.throwIfAborted();
        return receipt('succeeded', {
          output,
          effectReport: { sideEffect: 'external-unknown', completed: true }
        });
      } finally {
        signal.removeEventListener('abort', abort);
      }
    } catch (error) {
      if (runId && signal.aborted) await this.release(runId);
      const code = signal.aborted
        ? runtime?.signal?.aborted
          ? 'canceled'
          : 'sandbox_timeout'
        : error instanceof Error && /^sandbox_[a-z_]+$/.test(error.message)
          ? error.message
          : 'sandbox_execution_failed';
      // Upstream exceptions may contain connection headers: never reflect them.
      return receipt(started ? 'external-unknown' : 'failed', {
        error: { code, message: `沙箱执行未完成（${code}），请重试或联系管理员。` },
        effectReport: { sideEffect: 'external-unknown', completed: false }
      });
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    clearInterval(this.timer);
    await Promise.allSettled([...this.entries.keys()].map((id) => this.release(id)));
  }
}
