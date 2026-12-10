import type { Context, Plugin } from '@keeco/cordis';
import { HarnessError } from '@keeco/harness/runtime/types';
import type { SqliteDatabase } from '@keeco/storage/local';
import { executionValueDigest } from '@keeco/agent-runtime';
import { newEntityId } from '@keeco/ids';
import type { NativeToolDispatchReference } from '@keeco/contracts';
import {
  shellRunSchema,
  shellWaitSchema,
  shellStopSchema,
  type ShellCapability,
  type ProjectShellRequest,
  type ProjectShellScope,
  type ShellOutputCursor
} from '@keeco/plugins/project-files';
import { ShellOutput, shellOutputAfter, type ShellOutputSnapshot } from './project-shell-output.js';
import { runProjectShell, type ShellExit } from './project-shell-sandbox.js';
import type { ShellNetworkOptions } from './project-shell-network.js';
export {
  hasProjectShellSandbox,
  projectShellSandboxAvailability
} from './project-shell-sandbox.js';

interface LiveShell {
  controller: AbortController;
  stdout: ShellOutput;
  stderr: ShellOutput;
  done: Promise<void>;
}

export class LocalProjectShell {
  private readonly jobs = new Map<string, LiveShell>();
  private closed = false;
  constructor(
    private readonly db: SqliteDatabase,
    private readonly network: ShellNetworkOptions = {}
  ) {}
  async initialize() {
    await this.db.migrate('project-shell', 1, [
      {
        sql: `CREATE TABLE project_shell_executions(
        id TEXT PRIMARY KEY, scope TEXT NOT NULL, run_id TEXT NOT NULL, call_id TEXT NOT NULL,
        digest TEXT NOT NULL, status TEXT NOT NULL, result TEXT, UNIQUE(run_id,call_id))`
      }
    ]);
    // The independent supervisor stops its group on IPC loss. Never replay
    // a command whose write effects could have preceded the host crash.
    await this.db.query(
      "UPDATE project_shell_executions SET status='interrupted' WHERE status='running'"
    );
  }
  private scopeKey(scope: ProjectShellScope) {
    return executionValueDigest([
      scope.actor.tenantId,
      scope.actor.userId,
      scope.projectId,
      scope.sessionId,
      scope.root,
      scope.folderRevision
    ]);
  }
  async run(scope: ProjectShellScope, request: ProjectShellRequest, signal?: AbortSignal) {
    const digest = executionValueDigest(request);
    const scopeKey = this.scopeKey(scope);
    const id = await this.db.coordinate('project-shell-admission', async () => {
      await scope.validate();
      signal?.throwIfAborted();
      if (this.closed) throw Error('项目 shell 已关闭。');
      const previous = (
        await this.db.query(
          'SELECT id, scope, digest FROM project_shell_executions WHERE run_id=? AND call_id=?',
          [scope.runId, scope.callId]
        )
      ).rows[0];
      if (previous) {
        if (previous.scope !== scopeKey || previous.digest !== digest)
          throw Error('shell_invocation_conflict');
        return String(previous.id);
      }
      if (this.jobs.size >= 8) throw Error('已有 8 项命令运行中，请等待或停止已有命令。');
      const id = newEntityId();
      await this.db.query("INSERT INTO project_shell_executions VALUES(?,?,?,?,?,'running',NULL)", [
        id,
        scopeKey,
        scope.runId,
        scope.callId,
        digest
      ]);
      const job: LiveShell = {
        controller: new AbortController(),
        stdout: new ShellOutput(),
        stderr: new ShellOutput(),
        done: Promise.resolve()
      };
      this.jobs.set(id, job);
      job.done = this.execute(id, scope, request, job, signal).finally(() => this.jobs.delete(id));
      // A failed journal write leaves an uncertain record. Later reads of that
      // record report interruption, never readmission.
      void job.done.catch(() => {});
      return id;
    });
    return this.wait(scope, id, request.waitMs);
  }
  private async execute(
    id: string,
    scope: ProjectShellScope,
    input: ProjectShellRequest,
    job: LiveShell,
    caller?: AbortSignal
  ) {
    const signal = caller
      ? AbortSignal.any([caller, job.controller.signal])
      : job.controller.signal;
    let checking = false;
    const timer = setInterval(() => {
      if (checking || signal.aborted) return;
      checking = true;
      void scope
        .validate()
        .catch((error) => job.controller.abort(error))
        .finally(() => {
          checking = false;
        });
    }, 500);
    let status: string;
    let exit: ShellExit | undefined;
    let before: string | undefined;
    let error: string | undefined;
    try {
      before = await scope.sourceDigest?.().catch(() => undefined);
      exit = await runProjectShell(
        scope.root,
        input,
        signal,
        scope.validate,
        (stream, chunk) => job[stream].push(chunk),
        this.network
      );
      await scope.validate();
      signal.throwIfAborted();
      status = exit.timedOut ? 'timed_out' : exit.exitCode === 0 ? 'completed' : 'failed';
    } catch (cause) {
      status = signal.aborted ? 'interrupted' : 'failed';
      error = cause instanceof Error ? cause.message : '命令未完成。';
    } finally {
      clearInterval(timer);
    }
    const after = before && (await scope.sourceDigest?.().catch(() => undefined));
    const sourceChanged = before && after ? before !== after : null;
    await this.db.query('UPDATE project_shell_executions SET status=?, result=? WHERE id=?', [
      status,
      JSON.stringify({
        ...exit,
        error,
        sourceChanged,
        stdout: job.stdout.finish(),
        stderr: job.stderr.finish()
      }),
      id
    ]);
  }
  private async lookup(scope: ProjectShellScope, id: string) {
    await scope.validate();
    const row = (
      await this.db.query(
        'SELECT status,result FROM project_shell_executions WHERE id=? AND scope=?',
        [id, this.scopeKey(scope)]
      )
    ).rows[0];
    if (!row) throw Error('当前项目会话中没有这项命令。');
    return row;
  }
  async wait(
    scope: ProjectShellScope,
    id: string,
    waitMs = 1000,
    after: ShellOutputCursor = { stdout: 0, stderr: 0 }
  ) {
    await this.lookup(scope, id);
    const job = this.jobs.get(id);
    if (job && waitMs) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          job.done,
          new Promise((resolve) => {
            timer = setTimeout(resolve, waitMs);
          })
        ]);
      } finally {
        clearTimeout(timer);
      }
    }
    const row = await this.lookup(scope, id);
    type StoredResult = Partial<ShellExit> & {
      error?: string;
      stdout: ShellOutputSnapshot;
      stderr: ShellOutputSnapshot;
    };
    const running = this.jobs.get(id);
    const result: StoredResult | null = row.result
      ? JSON.parse(String(row.result))
      : running
        ? { stdout: running.stdout.snapshot(), stderr: running.stderr.snapshot() }
        : null;
    if (!result)
      return { executionId: id, status: 'interrupted', error: '命令结果未知，请核验项目文件。' };
    return {
      ...result,
      executionId: id,
      status: String(row.status),
      nextCursor: { stdout: result.stdout.nextOffset, stderr: result.stderr.nextOffset },
      stdout: shellOutputAfter(result.stdout, after.stdout),
      stderr: shellOutputAfter(result.stderr, after.stderr)
    };
  }
  async stop(scope: ProjectShellScope, id: string) {
    await this.lookup(scope, id);
    const job = this.jobs.get(id);
    if (job) {
      job.controller.abort(new Error('命令已停止。'));
      await job.done;
    }
    return this.wait(scope, id, 0);
  }
  async close() {
    this.closed = true;
    await this.db.coordinate('project-shell-admission', async () => {
      for (const job of this.jobs.values()) job.controller.abort(new Error('项目 shell 已关闭。'));
      await Promise.allSettled([...this.jobs.values()].map((job) => job.done));
    });
  }
}
export function createProjectShellPlugin(
  db: SqliteDatabase,
  network: ShellNetworkOptions,
  resolve: (
    capability: ShellCapability,
    native: NativeToolDispatchReference
  ) => Promise<{
    scope: ProjectShellScope;
    args: Record<string, unknown>;
  }>
): Plugin.Object {
  return {
    name: 'keeco-project-shell',
    provide: ['shell'],
    async apply(ctx: Context) {
      const shell = new LocalProjectShell(db, network);
      await shell.initialize();
      ctx.effect(() => () => shell.close());
      ctx.provide('shell', {
        async invoke(capability, native, signal) {
          const { scope, args } = await resolve(capability, native);
          switch (capability) {
            case 'project.shell.run': {
              const request = shellRunSchema.parse(args);
              if (
                (request.fileRootId ?? request.projectId) !== scope.projectId ||
                request.folderRevision !== scope.folderRevision
              )
                throw new HarnessError(
                  '项目或绑定目录已变化，命令尚未执行。请读取当前项目上下文后重新确认命令。',
                  'DISPATCH_REFUSED'
                );
              return shell.run(scope, request, signal);
            }
            case 'project.shell.wait': {
              const request = shellWaitSchema.parse(args);
              return shell.wait(scope, request.executionId, request.waitMs, request.after);
            }
            case 'project.shell.stop':
              return shell.stop(scope, shellStopSchema.parse(args).executionId);
            default:
              throw Error('project_shell_dispatch_invalid');
          }
        }
      });
    }
  };
}
