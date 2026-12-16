import { chmod, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { newEntityId } from '@keeco/ids';
import type { SqliteDatabase } from '@keeco/storage/local';
import { ProjectError, type ProjectActor } from '../sessions/index.js';
import { LocalCodeFiles, allowedCodePath } from './local-files.js';
import type { LocalProjectEnvironments, ProjectDependencySnapshot } from './local-environments.js';
import {
  projectExecutionQuerySchema,
  type ProjectExecutionQuery,
  type ProjectExecutionReview
} from '@keeco/contracts';

import type {
  ProjectCommandResult as CodeCommandResult,
  ProjectExecutionRecord as CodeExecutionRecord
} from '@keeco/contracts';
export type {
  ProjectCommandOutput as CodeCommandOutput,
  ProjectCommandResult as CodeCommandResult,
  ProjectExecutionRecord as CodeExecutionRecord
} from '@keeco/contracts';
/** Injected by the trusted composition root. No plugin may fall back to host execution. */
export interface CodeSandboxPort {
  readonly backend?: CodeExecutionRecord['sandboxBackend'];
  recover(directory: string, backend?: CodeExecutionRecord['sandboxBackend']): Promise<void>;
  run(input: {
    directory: string;
    command: string[];
    cwd: string;
    timeoutMs: number;
    signal: AbortSignal;
    expectedSourceDigest?: string;
    dependencies?: ProjectDependencySnapshot;
  }): Promise<CodeCommandResult>;
}
export class LocalCodeExecution {
  private readonly lifetime = new AbortController();
  private readonly jobs = new Set<Promise<unknown>>();
  constructor(
    private readonly db: SqliteDatabase,
    private readonly files: LocalCodeFiles,
    private readonly directory: string,
    private readonly sandbox: CodeSandboxPort,
    private readonly environments?: LocalProjectEnvironments
  ) {}
  async initialize() {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await this.db.coordinate('initialize-local-code-executions', async () => {
      const version = Number(
        (
          await this.db.query('SELECT version FROM keeco_schema_versions WHERE domain=?', [
            'local-code-executions'
          ])
        ).rows[0]?.version ?? 0
      );
      if (version < 2)
        await this.db.migrate('local-code-executions', 1, [
          {
            sql: `CREATE TABLE local_code_executions(id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
        session_id TEXT NOT NULL,run_id TEXT NOT NULL,call_id TEXT NOT NULL,digest TEXT NOT NULL,record TEXT NOT NULL,
        UNIQUE(run_id,call_id))`
          }
        ]);
      await this.db.migrate('local-code-executions', 2, [
        {
          sql: 'CREATE INDEX local_code_executions_project_order ON local_code_executions(project_id,id DESC)'
        }
      ]);
    });
    await this.db.migrate('local-code-execution-root-references', 1, [
      {
        sql: `CREATE TABLE local_code_executions_next(id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES local_coding_roots(id),
        session_id TEXT NOT NULL,run_id TEXT NOT NULL,call_id TEXT NOT NULL,digest TEXT NOT NULL,record TEXT NOT NULL,UNIQUE(run_id,call_id))`
      },
      { sql: 'INSERT INTO local_code_executions_next SELECT * FROM local_code_executions' },
      { sql: 'DROP TABLE local_code_executions' },
      { sql: 'ALTER TABLE local_code_executions_next RENAME TO local_code_executions' },
      {
        sql: 'CREATE INDEX local_code_executions_project_order ON local_code_executions(project_id,id DESC)'
      }
    ]);
    for (const entry of await readdir(this.directory, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^run-[0-9a-f-]{36}$/.test(entry.name)) continue;
      const directory = join(this.directory, entry.name);
      const stored = (
        await this.db.query('SELECT record FROM local_code_executions WHERE id=?', [
          entry.name.slice(4)
        ])
      ).rows[0];
      const record = stored
        ? (JSON.parse(String(stored.record)) as CodeExecutionRecord)
        : undefined;
      await this.sandbox.recover(directory, record?.sandboxBackend ?? 'docker');
      await rm(directory, { recursive: true, force: true });
    }
    for (const row of (
      await this.db.query(
        "SELECT id,record FROM local_code_executions WHERE json_extract(record, '$.status')='running'"
      )
    ).rows) {
      const record = JSON.parse(String(row.record)) as CodeExecutionRecord;
      if (record.status === 'running') {
        record.status = 'interrupted';
        record.error = '宿主重启，命令结果未知；未自动重放。';
        record.completedAt = new Date().toISOString();
        await this.db.query('UPDATE local_code_executions SET record=? WHERE id=?', [
          JSON.stringify(record),
          row.id!
        ]);
      }
    }
  }
  run(input: {
    actor: ProjectActor;
    projectId: string;
    sessionId: string;
    runId: string;
    callId: string;
    command: string[];
    cwd?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
    validate: () => Promise<void>;
  }) {
    const validate = async () => {
      await input.validate();
      // A prepared snapshot still consumes project content. Re-prove its read
      // permission at dispatch and during execution, as well as command rights.
      await this.files.validateAccess(input.actor, input.projectId, 'projects.files.read');
      await this.files.validateAccess(input.actor, input.projectId, 'projects.execute');
    };
    const job = this.execute({ ...input, validate });
    this.jobs.add(job);
    void job.finally(() => this.jobs.delete(job)).catch(() => {});
    return job;
  }
  private async execute(
    input: Parameters<LocalCodeExecution['run']>[0]
  ): Promise<CodeExecutionRecord> {
    const signal = input.signal
      ? AbortSignal.any([input.signal, this.lifetime.signal])
      : this.lifetime.signal;
    signal.throwIfAborted();
    if (!input.runId || !input.callId || !input.sessionId)
      throw new Error('trusted_execution_identity_required');
    if (
      !input.command.length ||
      input.command.length > 64 ||
      input.command.some((part) => !part || part.length > 2000 || part.includes('\0')) ||
      (input.cwd && !allowedCodePath(`${input.cwd}/_`))
    )
      throw new Error('invalid_project_command');
    const requestDigest = createHash('sha256')
      .update(
        JSON.stringify([
          input.projectId,
          input.sessionId,
          input.command,
          input.cwd ?? '',
          input.timeoutMs ?? 60_000
        ])
      )
      .digest('hex');
    return this.db.coordinate(`local-execution:${input.projectId}`, async () => {
      await input.validate();
      const prior = (
        await this.db.query(
          'SELECT digest,record FROM local_code_executions WHERE run_id=? AND call_id=?',
          [input.runId, input.callId]
        )
      ).rows[0];
      if (prior) {
        if (prior.digest !== requestDigest) throw new Error('execution_invocation_conflict');
        const receipt = JSON.parse(String(prior.record)) as CodeExecutionRecord;
        if (!receipt.sourceSnapshotVersion) return { ...receipt, sourceCurrent: null };
        const current = await this.files.snapshot(input.actor, input.projectId);
        return {
          ...receipt,
          sourceCurrent:
            receipt.sourceSnapshotVersion === current.version
              ? current.digest === receipt.sourceDigest
              : null
        };
      }
      const record: CodeExecutionRecord = {
        id: newEntityId(),
        projectId: input.projectId,
        sessionId: input.sessionId,
        command: [...input.command],
        cwd: input.cwd ?? '',
        ...(this.sandbox.backend ? { sandboxBackend: this.sandbox.backend } : {}),
        sourceDigest: '',
        excluded: [],
        status: 'running',
        startedAt: new Date().toISOString(),
        completedAt: null,
        result: null
      };
      await this.db.query('INSERT INTO local_code_executions VALUES(?,?,?,?,?,?,?)', [
        record.id,
        input.projectId,
        input.sessionId,
        input.runId,
        input.callId,
        requestDigest,
        JSON.stringify(record)
      ]);
      let staging: string | undefined;
      const controller = new AbortController();
      const effective = AbortSignal.any([signal, controller.signal]);
      let checking = false;
      const timer = setInterval(() => {
        if (checking) return;
        checking = true;
        void input
          .validate()
          .catch((error) => controller.abort(error))
          .finally(() => {
            checking = false;
          });
      }, 500);
      timer.unref();
      try {
        const snapshot = await this.files.snapshot(input.actor, input.projectId);
        record.sourceDigest = snapshot.digest;
        record.sourceSnapshotVersion = snapshot.version;
        record.excluded = snapshot.excluded;
        staging = join(this.directory, `run-${record.id}`);
        await mkdir(staging, { mode: 0o700 });
        for (const path of snapshot.directories) {
          effective.throwIfAborted();
          await mkdir(join(staging, path), { recursive: true });
        }
        for (const file of snapshot.files) {
          effective.throwIfAborted();
          const target = join(staging, file.path);
          await mkdir(dirname(target), { recursive: true });
          await writeFile(target, file.bytes, { flag: 'wx', mode: file.mode });
          await chmod(target, file.mode);
        }
        await input.validate();
        effective.throwIfAborted();
        const dependencies = await this.environments?.forCommand(
          input.actor,
          input.projectId,
          input.cwd ?? '',
          snapshot
        );
        await input.validate();
        effective.throwIfAborted();
        record.result = await this.sandbox.run({
          directory: staging,
          expectedSourceDigest: snapshot.digest,
          command: input.command,
          cwd: input.cwd ?? '',
          timeoutMs: Math.max(1000, Math.min(input.timeoutMs ?? 60_000, 600_000)),
          signal: effective,
          ...(dependencies ? { dependencies } : {})
        });
        record.status = 'completed';
        await input.validate();
        record.sourceCurrent =
          (await this.files.snapshot(input.actor, input.projectId)).digest === record.sourceDigest;
      } catch (error) {
        record.status = effective.aborted ? 'interrupted' : 'failed';
        const applicationMessage =
          error instanceof Error &&
          'applicationPublicMessage' in error &&
          typeof error.applicationPublicMessage === 'string' &&
          error.applicationPublicMessage
            ? error.applicationPublicMessage
            : undefined;
        record.error =
          applicationMessage ??
          (error instanceof ProjectError
            ? error.message
            : effective.aborted
              ? '命令已取消或项目授权失效。'
              : '隔离执行失败，请检查本机 Docker 和项目运行时镜像。');
      } finally {
        clearInterval(timer);
        record.completedAt = new Date().toISOString();
        // Commands never sync arbitrary generated files back into the user's tree.
        // The sandbox port must finish container removal before resolving.
        try {
          if (staging) {
            await this.sandbox.recover(staging, record.sandboxBackend);
            await rm(staging, { recursive: true, force: true });
          }
        } catch {
          record.status = 'interrupted';
          record.error = '隔离环境清理尚未确认，快照已保留，重启时重试清理。';
        } finally {
          await this.db.query('UPDATE local_code_executions SET record=? WHERE id=?', [
            JSON.stringify(record),
            record.id
          ]);
        }
      }
      return record;
    });
  }
  async sessionCheckpoint(
    actor: ProjectActor,
    rootId: string,
    sessionId: string,
    additional?: { edits: number; commands: number }
  ) {
    await this.files.validateAccess(actor, rootId, 'projects.files.read');
    const extra = (count = 0) =>
      Number.isSafeInteger(count) ? Math.min(32, Math.max(0, count)) : 0;
    const writes = await this.db.query(
      `SELECT call_id,run_id,
      json_extract(evidence,'$.scope') AS scope,file_result IS NOT NULL AS committed
      FROM local_folder_write_evidence
      WHERE json_extract(json_extract(evidence,'$.scope'),'$[0]')=?
      AND json_extract(json_extract(evidence,'$.scope'),'$[1]')=?
      AND json_extract(json_extract(evidence,'$.scope'),'$[2]')=?
      AND json_extract(json_extract(evidence,'$.scope'),'$[3]')=?
      ORDER BY rowid DESC LIMIT ?`,
      [actor.tenantId, actor.userId, sessionId, rootId, 6 + extra(additional?.edits)]
    );
    const canReadCommands = await this.files.validateAccess(actor, rootId, 'projects.execute').then(
      () => true,
      () => false
    );
    const commands = canReadCommands
      ? await this.db.query(
          `SELECT id,run_id,json_extract(record,'$.status') AS status,json_extract(record,'$.result.exitCode') AS exit_code
         FROM local_code_executions WHERE project_id=? AND session_id=? ORDER BY id DESC LIMIT ?`,
          [rootId, sessionId, 4 + extra(additional?.commands)]
        )
      : { rows: [] };
    await this.files.validateAccess(actor, rootId, 'projects.files.read');
    return {
      edits: writes.rows.map((r) => ({
        runId: String(r.run_id),
        callId: String(r.call_id),
        path: String(JSON.parse(String(r.scope))[4]),
        status: r.committed ? 'committed' : 'inspect-before-retrying'
      })),
      commands: commands.rows.map((r) => ({
        executionId: String(r.id),
        runId: String(r.run_id),
        status: String(r.status),
        exitCode: r.exit_code
      }))
    };
  }
  /** A successful suite observed earlier in this Run must still describe the saved tree. */
  async verifyTestedSource(
    actor: ProjectActor,
    rootId: string,
    sessionId: string,
    runId: string,
    required = false
  ) {
    const rows = (
      await this.db.query(
        'SELECT record FROM local_code_executions WHERE project_id=? AND session_id=? AND run_id=? ORDER BY rowid',
        [rootId, sessionId, runId]
      )
    ).rows;
    const suites = rows
      .map((row) => JSON.parse(String(row.record)) as CodeExecutionRecord)
      .filter((record) => isTestCommand(record.command));
    if (!suites.length) return !required;
    if (suites.at(-1)?.status !== 'completed' || suites.at(-1)?.result?.exitCode !== 0)
      return false;
    const digest = (await this.files.snapshot(actor, rootId)).digest;
    return suites.some(
      ({ status, sourceDigest, result }) =>
        status === 'completed' &&
        sourceDigest === digest &&
        result?.verifiedSourceDigest === digest &&
        result.exitCode === 0 &&
        !result.timedOut &&
        !result.canceled
    );
  }
  async review(
    actor: ProjectActor,
    projectId: string,
    input: ProjectExecutionQuery = {}
  ): Promise<ProjectExecutionReview> {
    const query = projectExecutionQuerySchema.parse(input);
    const current = await this.files.snapshot(actor, projectId).catch((error) => {
      // Keep the failed execution inspectable even when the tree still exceeds a quota.
      if (
        error instanceof ProjectError &&
        ['project_file_quota', 'project_file_too_large'].includes(error.code)
      )
        return null;
      throw error;
    });
    const rows = (
      await this.db.query(
        `SELECT record FROM local_code_executions WHERE project_id=?
         ${query.executionId ? 'AND id=?' : query.before ? 'AND id<?' : ''}
         ORDER BY id DESC LIMIT 21`,
        [
          projectId,
          ...(query.executionId || query.before ? [query.executionId ?? query.before!] : [])
        ]
      )
    ).rows;
    await this.files.validateAccess(actor, projectId);
    return {
      sourceDigest: current?.digest ?? '',
      nextCursor: rows.length > 20 ? (JSON.parse(String(rows[19]!.record)).id as string) : null,
      executions: rows.slice(0, 20).map((row) => {
        const record = JSON.parse(String(row.record)) as CodeExecutionRecord;
        return {
          ...record,
          sourceCurrent:
            current && record.sourceSnapshotVersion === current.version
              ? record.sourceDigest === current.digest
              : null
        };
      }),
      executionPolicy:
        '隔离源码快照、断网执行；生成文件不回写原目录，退出码只代表该命令的执行结果。'
    };
  }
  async dispose() {
    this.lifetime.abort();
    await Promise.allSettled([...this.jobs]);
  }
}

export function isTestCommand(argv: string[]): boolean {
  const [bin, ...args] = argv;
  const name = bin?.split('/').pop();
  if (name === 'node') return args.includes('--test');
  if (name === 'pytest' || name === 'vitest' || name === 'jest') return true;
  if (name === 'python' || name === 'python3')
    return args[0] === '-m' && (args[1] === 'unittest' || args[1] === 'pytest');
  if (name === 'npm') {
    while (args.length) {
      const flag = args[0]!;
      if (flag === '--workspaces' || /^--workspace=.+$/.test(flag)) args.shift();
      else if (['-w', '--workspace'].includes(flag) && args[1] && !args[1].startsWith('-'))
        args.splice(0, 2);
      else break;
    }
  }
  if (['npm', 'pnpm', 'yarn', 'cargo', 'go'].includes(name ?? '')) {
    if (args[0] === 'run' || args[0] === 'run-script') args.shift();
    return /^(?:test|check)(?:$|:)/.test(args[0] ?? '');
  }
  // Only one literal suite command can attest to its exit status.
  if (!['sh', 'bash', 'zsh'].includes(name ?? '') || args[0] !== '-c' || args.length !== 2)
    return false;
  const script = args[1]!.trim();
  return /^[\w./:@ =-]+$/.test(script) && isTestCommand(script.split(/ +/));
}
