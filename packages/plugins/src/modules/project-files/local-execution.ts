import { chmod, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { newEntityId } from '@keeco/ids';
import type { SqliteDatabase } from '@keeco/storage/local';
import { ProjectError, type ProjectActor } from '../sessions/index.js';
import { LocalCodeFiles, allowedCodePath } from './local-files.js';
import { commandDiagnostics } from './command-diagnostics.js';
import type { LocalProjectEnvironments, ProjectDependencySnapshot } from './local-environments.js';
import {
  normalizeProjectSourcePaths,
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
type SuiteRecord = Omit<CodeExecutionRecord, 'excluded' | 'result'> & {
  result: Omit<CodeCommandResult, 'stdout' | 'stderr'> | null;
};
type SourceCheckIssue = {
  reason: 'missing-full' | 'failed' | 'stale' | 'unknown' | 'inputs';
  executionId?: string;
};

function suiteFailure({ status, failureStage, result, sourceDigest }: SuiteRecord) {
  if (
    status === 'failed' &&
    !result &&
    (failureStage === 'snapshot' || failureStage === 'dependencies')
  )
    return 'inputs';
  if (
    status !== 'completed' ||
    !result ||
    result.signal != null ||
    result.timedOut ||
    result.canceled ||
    !Number.isSafeInteger(result.exitCode)
  )
    return 'unknown';
  if (result.exitCode !== 0) return 'failed';
  if (!sourceDigest || result.verifiedSourceDigest !== sourceDigest) return 'unknown';
}

function ensureSameFolder(revision: number, current?: number) {
  if (revision !== current)
    throw new ProjectError('project_unavailable', '运行目录已变化，请重新核对当前文件。');
}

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
    sourcePaths?: string[];
    verifyBehavior?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
    validate: () => Promise<void>;
  }) {
    const job = this.execute({
      ...input,
      command: [...input.command],
      ...(input.sourcePaths !== undefined ? { sourcePaths: [...input.sourcePaths] } : {})
    });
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
      (input.verifyBehavior !== undefined &&
        (!input.verifyBehavior.trim() || input.verifyBehavior.length > 200)) ||
      (input.cwd && !allowedCodePath(`${input.cwd}/_`))
    )
      throw new Error('invalid_project_command');
    const sourcePaths =
      input.sourcePaths === undefined ? undefined : normalizeProjectSourcePaths(input.sourcePaths);
    const requestDigest = createHash('sha256')
      .update(
        JSON.stringify([
          input.projectId,
          input.sessionId,
          input.command,
          input.cwd ?? '',
          input.timeoutMs ?? 60_000,
          ...(input.sourcePaths ? [input.sourcePaths] : []),
          ...(input.verifyBehavior ? [input.verifyBehavior] : [])
        ])
      )
      .digest('hex');
    return this.db.coordinate(`local-execution:${input.projectId}`, async () => {
      const controller = new AbortController();
      let revision: number | undefined;
      const checkRevision = (current?: number) => {
        if (current === undefined || (revision !== undefined && current !== revision)) {
          const error = new ProjectError(
            'project_unavailable',
            '执行目录已变更，请重新核对工作区。'
          );
          controller.abort(error);
          throw error;
        }
        revision = current;
        return current;
      };
      const validate = async () => {
        await input.validate();
        // Both grants and the materialized snapshot must refer to the same directory revision.
        checkRevision(await this.files.currentFolderRevision(input.actor, input.projectId));
        return checkRevision(
          await this.files.currentFolderRevision(input.actor, input.projectId, 'projects.execute')
        );
      };
      const folderRevision = await validate();
      const prior = (
        await this.db.query(
          'SELECT digest,record FROM local_code_executions WHERE run_id=? AND call_id=?',
          [input.runId, input.callId]
        )
      ).rows[0];
      if (prior) {
        if (prior.digest !== requestDigest) throw new Error('execution_invocation_conflict');
        const receipt = JSON.parse(String(prior.record)) as CodeExecutionRecord;
        if (receipt.folderRevision !== undefined) checkRevision(receipt.folderRevision);
        else if (!(await this.files.acceptsLegacyRevision(input.projectId, folderRevision)))
          throw new Error('execution_invocation_conflict');
        await this.refreshSources(input.actor, input.projectId, [receipt], checkRevision);
        return receipt;
      }
      const record: CodeExecutionRecord = {
        id: newEntityId(),
        projectId: input.projectId,
        sessionId: input.sessionId,
        folderRevision,
        command: [...input.command],
        cwd: input.cwd ?? '',
        ...(sourcePaths ? { sourcePaths } : {}),
        ...(input.verifyBehavior ? { verifyBehavior: input.verifyBehavior } : {}),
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
      const effective = AbortSignal.any([signal, controller.signal]);
      let checking = false;
      const timer = setInterval(() => {
        if (checking) return;
        checking = true;
        void validate()
          .catch((error) => controller.abort(error))
          .finally(() => {
            checking = false;
          });
      }, 500);
      timer.unref();
      let stage: NonNullable<CodeExecutionRecord['failureStage']> = 'snapshot';
      try {
        const snapshot = await this.files.snapshot(input.actor, input.projectId, input.sourcePaths);
        checkRevision(snapshot.folderRevision);
        record.sourceDigest = snapshot.digest;
        record.sourceSnapshotVersion = snapshot.version;
        record.excluded = snapshot.excluded;
        if (sourcePaths && input.cwd && !snapshot.directories.includes(input.cwd))
          throw new ProjectError(
            'project_file_not_found',
            '运行输入没有包含工作目录，请核对 cwd 和 sourcePaths。'
          );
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
        await validate();
        effective.throwIfAborted();
        stage = 'dependencies';
        const dependencies = await this.environments?.forCommand(
          input.actor,
          input.projectId,
          input.cwd ?? '',
          snapshot
        );
        await validate();
        effective.throwIfAborted();
        stage = 'execution';
        record.result = await this.sandbox.run({
          directory: staging,
          expectedSourceDigest: snapshot.digest,
          command: input.command,
          cwd: input.cwd ?? '',
          timeoutMs: Math.max(1000, Math.min(input.timeoutMs ?? 60_000, 600_000)),
          signal: effective,
          ...(dependencies ? { dependencies } : {})
        });
        stage = 'verification';
        record.status = 'completed';
        await validate();
        const diagnostics = commandDiagnostics(record.result, snapshot, record.cwd);
        if (diagnostics) record.diagnostics = diagnostics;
        await this.refreshSources(input.actor, input.projectId, [record], checkRevision);
        effective.throwIfAborted();
        const retry = await this.compareRetry(input.runId, record);
        if (retry) record.retry = retry;
      } catch (error) {
        record.failureStage = stage;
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
              : '无法完成隔离执行，请检查本机沙箱、命令和运行环境。');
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
          delete record.retry;
          record.failureStage = 'cleanup';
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
  private async compareRetry(
    runId: string,
    record: CodeExecutionRecord
  ): Promise<CodeExecutionRecord['retry']> {
    if (!record.result || record.sourceCurrent !== true || record.folderRevision === undefined)
      return;
    const failure = suiteFailure(record);
    if (failure && failure !== 'failed') return;
    const prior = (
      await this.db.query(
        `SELECT id, json_extract(record,'$.sourceDigest') AS source,
          json_extract(record,'$.result.image') AS image,
          json_extract(record,'$.result.dependencySnapshot.digest') AS dependencies,
          json_extract(record,'$.diagnostics.failureKey') AS failure,
          json_extract(record,'$.status') AS status
        FROM local_code_executions
        WHERE project_id=? AND session_id=? AND run_id=?
          AND json_extract(record,'$.folderRevision')=?
          AND json_extract(record,'$.command')=? AND json_extract(record,'$.cwd')=?
          AND json_extract(record,'$.sourcePaths') IS ?
          AND json_type(record,'$.result')='object'
        ORDER BY rowid DESC LIMIT 1`,
        [
          record.projectId,
          record.sessionId,
          runId,
          record.folderRevision,
          JSON.stringify(record.command),
          record.cwd,
          record.sourcePaths ? JSON.stringify(record.sourcePaths) : null
        ]
      )
    ).rows[0];
    if (prior?.status !== 'completed' || !prior.failure) return;
    return {
      previousExecutionId: String(prior.id),
      inputsChanged:
        prior.source !== record.sourceDigest ||
        prior.image !== record.result.image ||
        prior.dependencies !== (record.result.dependencySnapshot?.digest ?? null),
      outcome: !failure
        ? 'passed'
        : prior.failure === record.diagnostics?.failureKey
          ? 'same-failure'
          : 'different-failure'
    };
  }
  async sessionCheckpoint(
    actor: ProjectActor,
    rootId: string,
    sessionId: string,
    additional?: { edits: number; commands: number; folderRevision?: number }
  ) {
    const revision = await this.files.currentFolderRevision(actor, rootId);
    if (additional?.folderRevision !== undefined && revision !== additional.folderRevision)
      throw new ProjectError('project_unavailable', '运行目录已变化，请重新核对当前文件。');
    const legacy = (await this.files.acceptsLegacyRevision(rootId, revision)) ? revision : null;
    const extra = (count = 0) =>
      Number.isSafeInteger(count) ? Math.min(32, Math.max(0, count)) : 0;
    const writes = await this.db.query(
      `WITH scoped AS (
      SELECT rowid AS position,call_id,run_id,
      json_extract(json_extract(evidence,'$.scope'),'$[4]') AS path,
      json_extract(file_result,'$.version') AS version,file_result IS NOT NULL AS committed
      FROM local_folder_write_evidence
      WHERE run_id IN (SELECT id FROM agent_runs WHERE tenant_id=? AND session_id=?)
      AND json_extract(json_extract(evidence,'$.scope'),'$[0]')=?
      AND json_extract(json_extract(evidence,'$.scope'),'$[1]')=?
      AND json_extract(json_extract(evidence,'$.scope'),'$[2]')=?
      AND json_extract(json_extract(evidence,'$.scope'),'$[3]')=?
      AND json_extract(evidence,'$.edit.cancelled') IS NOT 1
      AND coalesce(json_extract(evidence,'$.folderRevision'),json_extract(json_extract(evidence,'$.scope'),'$[8]'),?)=?
      ), ranked AS (
        SELECT *,row_number() OVER (PARTITION BY path,committed ORDER BY position DESC) AS rank
        FROM scoped
      )
      SELECT * FROM ranked WHERE rank=1 ORDER BY committed,position DESC LIMIT ?`,
      [
        actor.tenantId,
        sessionId,
        actor.tenantId,
        actor.userId,
        sessionId,
        rootId,
        legacy,
        revision,
        6 + extra(additional?.edits)
      ]
    );
    const canReadCommands = async () =>
      (await this.files
        .currentFolderRevision(actor, rootId, 'projects.execute')
        .catch(() => null)) === revision;
    const commands = (await canReadCommands())
      ? (
          await this.db.query(
            `SELECT id,run_id,json_extract(record,'$.status') AS status,json_extract(record,'$.result.exitCode') AS exit_code
            FROM local_code_executions WHERE project_id=? AND session_id=?
            AND coalesce(json_extract(record,'$.folderRevision'),?)=? ORDER BY id DESC LIMIT ?`,
            [rootId, sessionId, legacy, revision, 4 + extra(additional?.commands)]
          )
        ).rows
      : [];
    if (commands.length && !(await canReadCommands())) commands.length = 0;
    if ((await this.files.currentFolderRevision(actor, rootId)) !== revision)
      throw new ProjectError('project_unavailable', '运行目录已变化，请重新核对当前文件。');
    return {
      edits: writes.rows.map((r) => ({
        runId: String(r.run_id),
        callId: String(r.call_id),
        path: String(r.path),
        ...(Number.isSafeInteger(r.version) ? { version: Number(r.version) } : {}),
        status: r.committed ? 'committed' : 'inspect-before-retrying'
      })),
      commands: commands.map((r) => ({
        executionId: String(r.id),
        runId: String(r.run_id),
        status: String(r.status),
        exitCode: r.exit_code
      }))
    };
  }
  /** Recompute each distinct scope once, retaining only its digest, never a page of source trees. */
  private async refreshSources(
    actor: ProjectActor,
    projectId: string,
    records: Pick<
      CodeExecutionRecord,
      'sourceSnapshotVersion' | 'sourceDigest' | 'sourcePaths' | 'sourceCurrent' | 'folderRevision'
    >[],
    checkRevision?: (current: number) => void
  ) {
    if (!records.length) return '';
    const revision = await this.files.currentFolderRevision(actor, projectId);
    checkRevision?.(revision);
    const legacyRoot =
      records.some((r) => r.folderRevision === undefined) &&
      (await this.files.acceptsLegacyRevision(projectId, revision));
    const digests = new Map<string, string | null>();
    for (const record of records) {
      record.sourceCurrent = null;
      if (record.sourceSnapshotVersion !== 'code-tree-v2' || !record.sourceDigest) continue;
      if (record.folderRevision === undefined ? !legacyRoot : record.folderRevision !== revision) {
        record.sourceCurrent = false;
        continue;
      }
      const key = JSON.stringify(record.sourcePaths ?? []);
      if (!digests.has(key)) {
        try {
          const snapshot = await this.files.snapshot(actor, projectId, record.sourcePaths);
          ensureSameFolder(revision, snapshot.folderRevision);
          digests.set(key, snapshot.digest);
        } catch (error) {
          if (!(error instanceof ProjectError)) throw error;
          if (record.sourcePaths && error.code === 'project_file_not_found') digests.set(key, '');
          else if (
            [
              'project_file_quota',
              'project_file_too_large',
              'project_file_version_conflict',
              'project_file_invalid_path'
            ].includes(error.code)
          )
            digests.set(key, null);
          else throw error;
        }
      }
      const digest = digests.get(key);
      if (digest != null) record.sourceCurrent = record.sourceDigest === digest;
    }
    return digests.get('[]') ?? '';
  }
  async verifyTestedSource(
    actor: ProjectActor,
    rootId: string,
    sessionId: string,
    runId: string,
    required = false
  ) {
    return (await this.reviewTestedSource(actor, rootId, sessionId, runId, required)).ok;
  }
  /** Each distinct suite must still describe the current inputs, including earlier passes. */
  async reviewTestedSource(
    actor: ProjectActor,
    rootId: string,
    sessionId: string,
    runId: string,
    required = false
  ) {
    const rows = (
      await this.db.query(
        `SELECT id, json_remove(record, '$.result.stdout', '$.result.stderr', '$.diagnostics', '$.excluded', '$.error') AS summary
         FROM local_code_executions WHERE project_id=? AND session_id=? AND run_id=? ORDER BY rowid`,
        [rootId, sessionId, runId]
      )
    ).rows;
    const revision = rows.length ? await this.files.currentFolderRevision(actor, rootId) : null;
    const latest = new Map<string, SuiteRecord>();
    const missingInputs = new Map<string, string>();
    for (const row of rows) {
      const record = JSON.parse(String(row.summary)) as SuiteRecord;
      record.id = String(row.id);
      const command = JSON.stringify([record.cwd, record.command]);
      const target = JSON.stringify([record.cwd, record.command, record.sourcePaths ?? null]);
      if (
        !isTestCommand(record.command) &&
        !record.verifyBehavior &&
        !latest.has(target) &&
        !missingInputs.has(command)
      )
        continue;
      // A corrected selection can start a suite whose original inputs could not be
      // built. Once the sandbox ran, its failure stays bound to the exact scope.
      const failure = suiteFailure(record);
      if (record.sourcePaths && failure === 'inputs') {
        missingInputs.set(command, record.id);
        continue;
      }
      if (!failure) missingInputs.delete(command);
      latest.set(target, record);
    }
    const issues: SourceCheckIssue[] = [];
    const verifiedExecutionIds: string[] = [];
    const checks = [...latest.values()];
    if (required && !checks.some((record) => !record.sourcePaths && isTestCommand(record.command)))
      issues.push({ reason: 'missing-full' });
    for (const executionId of missingInputs.values())
      issues.push({ reason: 'inputs', executionId });
    await this.refreshSources(
      actor,
      rootId,
      checks.filter((record) => !suiteFailure(record))
    );
    for (const record of checks) {
      const failure = suiteFailure(record);
      if (failure || record.sourceCurrent !== true)
        issues.push({
          reason: failure ?? (record.sourceCurrent === false ? 'stale' : 'unknown'),
          executionId: record.id
        });
      else if (!record.sourcePaths && isTestCommand(record.command))
        verifiedExecutionIds.push(record.id);
    }
    if (revision !== null)
      ensureSameFolder(revision, await this.files.currentFolderRevision(actor, rootId));
    return { ok: !issues.length, issues, verifiedExecutionIds };
  }
  async review(
    actor: ProjectActor,
    projectId: string,
    input: ProjectExecutionQuery = {}
  ): Promise<ProjectExecutionReview> {
    const query = projectExecutionQuerySchema.parse(input);
    const revision = await this.files.currentFolderRevision(actor, projectId);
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
    const executions = rows
      .slice(0, 20)
      .map((row) => JSON.parse(String(row.record)) as CodeExecutionRecord);
    const sourceDigest = await this.refreshSources(actor, projectId, executions);
    ensureSameFolder(revision, await this.files.currentFolderRevision(actor, projectId));
    return {
      sourceDigest,
      nextCursor: rows.length > 20 ? executions[19]!.id : null,
      executions,
      executionPolicy:
        '断网运行，生成文件不回写原目录。sourceCurrent 按各次命令的输入范围核对，含 sourcePaths 的结果只适用于所选范围。'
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
