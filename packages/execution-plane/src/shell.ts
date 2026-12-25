import { setTimeout as delay } from 'node:timers/promises';
import type { Context, Plugin } from '@keeco/cordis';
import type { SqliteDatabase } from '@keeco/storage/local';
import { executionValueDigest } from '@keeco/agent-runtime';
import { newEntityId } from '@keeco/ids';
import type { NativeToolDispatchReference } from '@keeco/contracts';
import {
  shellRunSchema,
  shellWaitSchema,
  shellStopSchema,
  type ShellCapability,
  type ShellRequest,
  type ShellScope,
  type ShellOutputCursor
} from '@keeco/plugins/composition/libraries/workspace/shell';
import { ShellOutput, shellOutputAfter, type ShellOutputSnapshot } from './shell-output.js';
import { runShell, type ShellExit } from './shell-sandbox.js';
import type { ShellNetworkOptions } from './shell-network.js';
export { hasShellSandbox, shellSandboxAvailability } from './shell-sandbox.js';

interface LiveShell {
  controller: AbortController;
  stdout: ShellOutput;
  stderr: ShellOutput;
  done: Promise<void>;
}

type SourceFiles = Readonly<Record<string, string>>;

/** The files a command added, and the ones it modified or removed. */
function sourceChanges(before: SourceFiles, after: SourceFiles) {
  return {
    added: Object.keys(after).filter((path) => !Object.hasOwn(before, path)),
    altered: Object.keys(before).filter((path) => before[path] !== after[path])
  };
}

export class LocalShell {
  private readonly jobs = new Map<string, LiveShell>();
  private closed = false;
  constructor(
    private readonly db: SqliteDatabase,
    private readonly network: ShellNetworkOptions = {}
  ) {}
  async initialize() {
    const version = Number(
      (
        await this.db.query('SELECT version FROM keeco_schema_versions WHERE domain=?', [
          'project-shell'
        ])
      ).rows[0]?.version ?? 0
    );
    if (version < 2)
      await this.db.migrate('project-shell', 1, [
        {
          sql: `CREATE TABLE project_shell_executions(
        id TEXT PRIMARY KEY, scope TEXT NOT NULL, run_id TEXT NOT NULL, call_id TEXT NOT NULL,
        digest TEXT NOT NULL, status TEXT NOT NULL, result TEXT, UNIQUE(run_id,call_id))`
        }
      ]);
    await this.db.migrate('project-shell', 2, [
      { sql: 'ALTER TABLE project_shell_executions RENAME TO shell_executions' }
    ]);
    // The independent supervisor stops its group on IPC loss. Never replay
    // a command whose write effects could have preceded the host crash.
    await this.db.query("UPDATE shell_executions SET status='interrupted' WHERE status='running'");
  }
  private scopeKey(scope: ShellScope) {
    return executionValueDigest([
      scope.actor.tenantId,
      scope.actor.userId,
      scope.id,
      scope.sessionId,
      scope.root,
      scope.revision
    ]);
  }
  async run(scope: ShellScope, request: ShellRequest, signal?: AbortSignal) {
    const digest = executionValueDigest(request);
    const scopeKey = this.scopeKey(scope);
    const id = await this.db.coordinate('shell-admission', async () => {
      await scope.validate();
      signal?.throwIfAborted();
      if (this.closed) throw Error('shell 已关闭。');
      const previous = (
        await this.db.query(
          'SELECT id, scope, digest FROM shell_executions WHERE run_id=? AND call_id=?',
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
      await this.db.query("INSERT INTO shell_executions VALUES(?,?,?,?,?,'running',NULL)", [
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
    return this.wait(scope, id, request.waitMs, undefined, signal);
  }
  private async execute(
    id: string,
    scope: ShellScope,
    input: ShellRequest,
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
    let before: SourceFiles | undefined;
    let error: string | undefined;
    try {
      before = await scope.sourceFiles?.().catch(() => undefined);
      if (!scope.grant) throw Error('shell_grant_missing');
      exit = await runShell(
        scope.grant,
        input,
        signal,
        scope.validate,
        (stream, chunk) => job[stream].push(chunk),
        this.network
      );
      await scope.validate();
      signal.throwIfAborted();
      status = exit.exceeded
        ? 'limit_exceeded'
        : exit.timedOut
          ? 'timed_out'
          : exit.exitCode === 0
            ? 'completed'
            : 'failed';
    } catch (cause) {
      status = signal.aborted ? 'interrupted' : 'failed';
      error = cause instanceof Error ? cause.message : '命令未完成。';
    } finally {
      clearInterval(timer);
    }
    const after = before && (await scope.sourceFiles?.().catch(() => undefined));
    const changes = before && after ? sourceChanges(before, after) : null;
    const changed = changes ? changes.added.length + changes.altered.length : null;
    await this.db.query('UPDATE shell_executions SET status=?, result=? WHERE id=?', [
      status,
      JSON.stringify({
        ...exit,
        error,
        sourceChanged: changed === null ? null : changed > 0,
        // Too long a list is left out, and the change then counts as unattributed.
        ...(changed !== null && changed <= 64 ? { sourceChanges: changes } : {}),
        stdout: job.stdout.finish(),
        stderr: job.stderr.finish()
      }),
      id
    ]);
  }
  private async lookup(scope: ShellScope, id: string) {
    await scope.validate();
    const row = (
      await this.db.query('SELECT status,result FROM shell_executions WHERE id=? AND scope=?', [
        id,
        this.scopeKey(scope)
      ])
    ).rows[0];
    if (!row) throw Error('当前会话中没有这项命令。');
    return row;
  }
  async wait(
    scope: ShellScope,
    id: string,
    waitMs = 1000,
    after: ShellOutputCursor = { stdout: 0, stderr: 0 },
    signal?: AbortSignal
  ) {
    await this.lookup(scope, id);
    const job = this.jobs.get(id);
    if (job && waitMs) {
      const stop = new AbortController();
      const cancelled = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
      try {
        await Promise.race([
          job.done,
          // Stopping the Run ends the wait at once; it returns what the command wrote so far.
          delay(waitMs, undefined, { signal: cancelled }).catch(() => {})
        ]);
      } finally {
        stop.abort();
      }
    }
    const row = await this.lookup(scope, id);
    type StoredResult = Partial<ShellExit> & {
      error?: string;
      sourceChanges?: unknown;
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
      return {
        executionId: id,
        status: 'interrupted',
        error: '命令结果未知，请核验目录中的文件。'
      };
    delete result.sourceChanges;
    return {
      ...result,
      executionId: id,
      status: String(row.status),
      nextCursor: { stdout: result.stdout.nextOffset, stderr: result.stderr.nextOffset },
      stdout: shellOutputAfter(result.stdout, after.stdout),
      stderr: shellOutputAfter(result.stderr, after.stderr)
    };
  }
  async stop(scope: ShellScope, id: string) {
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
    await this.db.coordinate('shell-admission', async () => {
      for (const job of this.jobs.values()) job.controller.abort(new Error('shell 已关闭。'));
      await Promise.allSettled([...this.jobs.values()].map((job) => job.done));
    });
  }
}
export function createShellPlugin(
  db: SqliteDatabase,
  network: ShellNetworkOptions,
  resolve: (
    capability: ShellCapability,
    native: NativeToolDispatchReference
  ) => Promise<{
    scope: ShellScope;
    args: Record<string, unknown>;
  }>
): Plugin.Object {
  return {
    name: 'keeco-shell',
    provide: ['shell'],
    async apply(ctx: Context) {
      const shell = new LocalShell(db, network);
      await shell.initialize();
      ctx.effect(() => () => shell.close());
      ctx.provide('shell', {
        async invoke(capability, native, signal) {
          const { scope, args } = await resolve(capability, native);
          switch (capability) {
            case 'shell.run':
              return {
                ...(await shell.run(scope, shellRunSchema.parse(args), signal)),
                scope: {
                  kind: scope.kind,
                  id: scope.id,
                  revision: scope.revision,
                  // KeeCo chose this directory, so the user learns where the files are from here.
                  ...(scope.kind === 'session-workspace' ? { path: scope.root } : {})
                }
              };
            case 'shell.wait': {
              const request = shellWaitSchema.parse(args);
              return shell.wait(scope, request.executionId, request.waitMs, request.after, signal);
            }
            case 'shell.stop':
              return shell.stop(scope, shellStopSchema.parse(args).executionId);
            default:
              throw Error('shell_dispatch_invalid');
          }
        }
      });
    }
  };
}
