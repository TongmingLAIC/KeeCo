import { migrateLocalOwnerTables } from '@keeco/identity/portable';
import { AsyncResource } from 'node:async_hooks';
import { mkdir, open, rm, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join } from 'node:path';
import { newEntityId } from '@keeco/ids';
import type { SqliteDatabase } from '@keeco/storage/local';
import {
  projectEnvironmentQuerySchema,
  projectEnvironmentPrepareSchema,
  projectEnvironmentStartSchema,
  type ProjectEnvironmentCache,
  type ProjectEnvironmentRecord,
  type ProjectEnvironmentReview
} from '@keeco/contracts';
import { ProjectError, type ProjectActor } from '../sessions/index.js';
import type { LocalCodeFiles, CodeSnapshot } from './local-files.js';

interface DependencyInputs {
  root: string;
  packageJson: Uint8Array;
  lockfile: Uint8Array;
}
interface DependencyArchive {
  integrity: string;
  bytes: Uint8Array;
}
interface DependencyPlan {
  root: string;
  packageDigest: string;
  lockDigest: string;
  digest: string;
  packages: readonly { integrity: string; url: string }[];
}
export interface ProjectDependencySnapshot extends Omit<DependencyPlan, 'packages'> {
  archives: readonly DependencyArchive[];
}
export interface ProjectDependencyRuntimePort {
  inspect(input: DependencyInputs): DependencyPlan;
  bind(
    input: DependencyInputs & { archives: readonly DependencyArchive[] }
  ): ProjectDependencySnapshot;
  download(input: {
    tenantId: string;
    plan: DependencyPlan;
    signal: AbortSignal;
    validate(): Promise<void>;
  }): Promise<readonly DependencyArchive[]>;
  close(): Promise<void>;
}
interface StoredEnvironment {
  record: ProjectEnvironmentRecord;
  packages: { integrity: string; size: number }[];
  cacheId: string;
}
const unavailable = (message: string) => new ProjectError('project_unavailable', message);
const invalid = (message: string) => new ProjectError('project_environment_invalid', message);
const stale = () =>
  new ProjectError('project_conflict', '项目依赖清单已变化，请先查看并更新依赖环境。');

/** Owns account/project-scoped archive records. Ordinary execution never downloads. */
export class LocalProjectEnvironments {
  private readonly manualJobs = new AsyncResource('keeco-project-environment-owner');
  private readonly lifetime = new AbortController();
  private readonly jobs = new Set<Promise<unknown>>();
  private readonly active = new Map<string, AbortController>();
  constructor(
    private readonly db: SqliteDatabase,
    private readonly files: LocalCodeFiles,
    private readonly directory: string,
    private readonly runtime: ProjectDependencyRuntimePort,
    private readonly cacheLimitBytes = 1024 * 1024 * 1024
  ) {}

  async initialize() {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await this.db.coordinate('initialize-project-environments', async () => {
      const version = Number(
        (
          await this.db.query('SELECT version FROM keeco_schema_versions WHERE domain=?', [
            'local-project-environments'
          ])
        ).rows[0]?.version ?? 0
      );
      if (version < 2)
        await this.db.migrate('local-project-environments', 1, [
          {
            sql: `CREATE TABLE local_project_environments(
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), tenant_id TEXT NOT NULL,
        account_id TEXT NOT NULL, root TEXT NOT NULL, run_id TEXT NOT NULL, call_id TEXT NOT NULL,
        record TEXT NOT NULL, packages TEXT NOT NULL,
        UNIQUE(tenant_id,account_id,run_id,call_id))`
          },
          {
            sql: 'CREATE INDEX local_project_environments_project ON local_project_environments(project_id,tenant_id,account_id,root,id DESC)'
          }
        ]);
      if (version < 3)
        await this.db.migrate('local-project-environments', 2, [
          { sql: 'ALTER TABLE local_project_environments ADD COLUMN cache_id TEXT' },
          {
            sql: "UPDATE local_project_environments SET cache_id=id WHERE json_extract(record,'$.status')='prepared'"
          }
        ]);
      await this.db.migrate('local-project-environments', 3, [
        {
          sql: `CREATE TABLE local_project_environments_next(
          id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), tenant_id TEXT NOT NULL,
          account_id TEXT NOT NULL, root TEXT NOT NULL, run_id TEXT, call_id TEXT, command_key TEXT,
          record TEXT NOT NULL, packages TEXT NOT NULL, cache_id TEXT,
          CHECK ((run_id IS NOT NULL AND call_id IS NOT NULL AND command_key IS NULL) OR
            (run_id IS NULL AND call_id IS NULL AND command_key IS NOT NULL)),
          UNIQUE(tenant_id,account_id,run_id,call_id), UNIQUE(tenant_id,account_id,command_key))`
        },
        {
          sql: `INSERT INTO local_project_environments_next(id,project_id,tenant_id,account_id,root,run_id,call_id,record,packages,cache_id)
          SELECT id,project_id,tenant_id,account_id,root,run_id,call_id,record,packages,cache_id FROM local_project_environments`
        },
        { sql: 'DROP TABLE local_project_environments' },
        { sql: 'ALTER TABLE local_project_environments_next RENAME TO local_project_environments' },
        {
          sql: 'CREATE INDEX local_project_environments_project ON local_project_environments(project_id,tenant_id,account_id,root,id DESC)'
        }
      ]);
      await migrateLocalOwnerTables(this.db, 'project_environments', [
        { table: 'local_project_environments', legacyColumn: 'account_id', ownerColumn: 'owner_id' }
      ]);
      await this.db.migrate('local-environment-root-references', 1, [
        {
          sql: `CREATE TABLE local_project_environments_next(
          id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES local_coding_roots(id), tenant_id TEXT NOT NULL,
          owner_id TEXT NOT NULL, root TEXT NOT NULL, run_id TEXT, call_id TEXT, command_key TEXT,
          record TEXT NOT NULL, packages TEXT NOT NULL, cache_id TEXT,
          CHECK ((run_id IS NOT NULL AND call_id IS NOT NULL AND command_key IS NULL) OR
            (run_id IS NULL AND call_id IS NULL AND command_key IS NOT NULL)),
          UNIQUE(tenant_id,owner_id,run_id,call_id), UNIQUE(tenant_id,owner_id,command_key))`
        },
        {
          sql: `INSERT INTO local_project_environments_next(id,project_id,tenant_id,owner_id,root,run_id,call_id,command_key,record,packages,cache_id)
          SELECT id,project_id,tenant_id,owner_id,root,run_id,call_id,command_key,record,packages,cache_id FROM local_project_environments`
        },
        { sql: 'DROP TABLE local_project_environments' },
        { sql: 'ALTER TABLE local_project_environments_next RENAME TO local_project_environments' },
        {
          sql: 'CREATE INDEX local_project_environments_project ON local_project_environments(project_id,tenant_id,owner_id,root,id DESC)'
        }
      ]);
      const rows = await this.db.query(
        "SELECT id,record FROM local_project_environments WHERE json_extract(record,'$.status')='preparing'"
      );
      for (const row of rows.rows) {
        const record = JSON.parse(String(row.record)) as ProjectEnvironmentRecord;
        record.status = 'interrupted';
        record.completedAt = new Date().toISOString();
        record.error = '宿主重启，依赖准备未确认完成；未自动重放。';
        await this.save(record, []);
        await this.removeCache(record.id);
      }
      const cleared = await this.db.query(
        "SELECT DISTINCT cache_id FROM local_project_environments WHERE cache_id IS NOT NULL AND json_extract(record,'$.status')='cleared'"
      );
      for (const row of cleared.rows) await this.removeCache(String(row.cache_id));
    });
  }

  private async allocated(projectId?: string, ownerId?: string, tenantId?: string) {
    const rows = await this.db.query(
      `SELECT MAX(json_extract(record,'$.totalBytes')) AS bytes, MAX(json_array_length(packages)) AS archives
      FROM local_project_environments WHERE cache_id IS NOT NULL
      ${projectId ? 'AND project_id=? AND owner_id=? AND tenant_id=?' : ''} GROUP BY cache_id`,
      projectId ? [projectId, ownerId!, tenantId!] : []
    );
    return rows.rows.reduce<{ bytes: number; archives: number }>(
      (sum, row) => ({
        bytes: sum.bytes + Number(row.bytes),
        archives: sum.archives + Number(row.archives)
      }),
      { bytes: 0, archives: 0 }
    );
  }
  async cache(actor: ProjectActor, projectId: string): Promise<ProjectEnvironmentCache> {
    const ownerId = await this.files.ownerId(actor, projectId);
    const rows = await this.db.query(
      "SELECT record FROM local_project_environments WHERE project_id=? AND owner_id=? AND tenant_id=? AND json_extract(record,'$.status')='preparing'",
      [projectId, ownerId, actor.tenantId]
    );
    return {
      ...(await this.allocated(projectId, ownerId, actor.tenantId)),
      limitBytes: this.cacheLimitBytes,
      preparing: rows.rows.map((row) => JSON.parse(String(row.record)) as ProjectEnvironmentRecord)
    };
  }
  private async removeCache(cacheId: string) {
    await rm(this.cacheDirectory(cacheId), { recursive: true, force: true });
    await this.db.query('UPDATE local_project_environments SET cache_id=NULL WHERE cache_id=?', [
      cacheId
    ]);
  }
  async clear(actor: ProjectActor, projectId: string) {
    if ((await this.cache(actor, projectId)).preparing.length)
      throw unavailable('请先取消或等待依赖准备完成，再清理缓存。');
    return this.db.coordinate(`project-environment:${projectId}`, () =>
      this.db.coordinate('project-environment-cache', async () => {
        const ownerId = await this.files.ownerId(actor, projectId);
        const rows = await this.db.query(
          'SELECT DISTINCT cache_id FROM local_project_environments WHERE project_id=? AND owner_id=? AND tenant_id=? AND cache_id IS NOT NULL',
          [projectId, ownerId, actor.tenantId]
        );
        const ids = rows.rows.map((row) => String(row.cache_id));
        // Invalidate all aliases atomically before removing bytes; restart completes pending removals.
        await this.db.query(
          "UPDATE local_project_environments SET record=json_set(record,'$.status','cleared','$.error',?) WHERE project_id=? AND owner_id=? AND tenant_id=?",
          ['依赖缓存已清理；再次执行前请重新准备。', projectId, ownerId, actor.tenantId]
        );
        for (const id of ids) await this.removeCache(id);
        return this.cache(actor, projectId);
      })
    );
  }
  async cancel(actor: ProjectActor, projectId: string, id: string) {
    const ownerId = await this.files.ownerId(actor, projectId);
    const row = (
      await this.db.query(
        'SELECT record FROM local_project_environments WHERE id=? AND project_id=? AND owner_id=? AND tenant_id=?',
        [id, projectId, ownerId, actor.tenantId]
      )
    ).rows[0];
    if (!row) throw unavailable('依赖准备记录不可用。');
    this.active.get(id)?.abort();
    return {
      requested: (JSON.parse(String(row.record)) as ProjectEnvironmentRecord).status === 'preparing'
    };
  }
  start(
    actor: ProjectActor,
    projectId: string,
    body: { root?: string | undefined; expectedDigest: string; commandKey: string }
  ) {
    const input = projectEnvironmentStartSchema.parse(body);
    actor = { ...actor };
    return new Promise<ProjectEnvironmentRecord>((resolve, reject) => {
      // A manual job outlives its HTTP response. Its owner supplies a fresh
      // async scope; executePrepare rechecks project permissions before starting
      // and throughout the job. Native Run calls retain their original scope.
      const job = this.manualJobs.runInAsyncScope(() =>
        this.executePrepare({
          actor,
          projectId,
          expectedDigest: input.expectedDigest,
          commandKey: input.commandKey,
          ...(input.root ? { root: input.root } : {}),
          validate: async () => {
            await this.files.validateAccess(actor, projectId);
          },
          onStarted: (record) => resolve({ ...record })
        })
      );
      this.jobs.add(job);
      void job.then((record) => resolve(record), reject).finally(() => this.jobs.delete(job));
    });
  }

  private cacheDirectory(id: string) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id))
      throw unavailable('依赖环境记录无效。');
    return join(this.directory, id);
  }
  private manifestPaths(root: string) {
    return ['package.json', 'package-lock.json', 'npm-shrinkwrap.json'].map((name) =>
      root ? `${root}/${name}` : name
    );
  }
  private async readInputs(actor: ProjectActor, projectId: string, root: string) {
    return this.inputs(
      await this.files.sourceInputs(actor, projectId, this.manifestPaths(root)),
      root
    );
  }
  private inputs(files: CodeSnapshot['files'], root: string): DependencyInputs {
    const [packageJson, lockfile, shrinkwrap] = this.manifestPaths(root).map(
      (path) => files.find((file) => file.path === path)?.bytes
    );
    if (shrinkwrap) throw invalid('当前依赖准备尚不支持 npm-shrinkwrap.json。');
    if (!packageJson || !lockfile)
      throw invalid('请先在项目中保存 package.json 和 package-lock.json。');
    return { root, packageJson, lockfile };
  }
  private inspect(inputs: DependencyInputs) {
    try {
      return this.runtime.inspect(inputs);
    } catch {
      throw invalid('依赖锁文件格式或依赖来源尚不支持，请检查项目依赖清单。');
    }
  }
  private async records(
    actor: ProjectActor,
    projectId: string,
    query: { root?: string; cwd?: string; digest?: string } = {}
  ) {
    const ownerId = await this.files.ownerId(actor, projectId);
    const rows = await this.db.query(
      `SELECT record,packages,cache_id FROM local_project_environments
      WHERE project_id=? AND tenant_id=? AND owner_id=?
      ${query.root === undefined ? '' : 'AND root=?'}
      ${query.cwd === undefined ? '' : "AND (root='' OR root=? OR substr(?,1,length(root)+1)=root||'/')"}
      ${query.digest === undefined ? '' : "AND json_extract(record,'$.digest')=? AND json_extract(record,'$.status')='prepared'"}
      ORDER BY length(root) DESC,id DESC LIMIT 1`,
      [
        projectId,
        actor.tenantId,
        ownerId,
        ...(query.root === undefined ? [] : [query.root]),
        ...(query.cwd === undefined ? [] : [query.cwd, query.cwd]),
        ...(query.digest === undefined ? [] : [query.digest])
      ]
    );
    return rows.rows.map(
      (row) =>
        ({
          record: JSON.parse(String(row.record)),
          packages: JSON.parse(String(row.packages)),
          cacheId: String(row.cache_id)
        }) as StoredEnvironment
    );
  }
  private async save(
    record: ProjectEnvironmentRecord,
    packages: StoredEnvironment['packages'],
    cacheId?: string
  ) {
    await this.db.query(
      `UPDATE local_project_environments SET record=?,packages=?${cacheId ? ',cache_id=?' : ''} WHERE id=?`,
      [JSON.stringify(record), JSON.stringify(packages), ...(cacheId ? [cacheId] : []), record.id]
    );
  }

  async review(
    actor: ProjectActor,
    projectId: string,
    query: { root?: string | undefined } = {}
  ): Promise<ProjectEnvironmentReview> {
    const root = projectEnvironmentQuerySchema.parse(query).root ?? '';
    const plan = this.inspect(await this.readInputs(actor, projectId, root));
    const stored = (await this.records(actor, projectId, { root }))[0];
    return {
      root,
      manager: 'npm',
      digest: plan.digest,
      packageCount: plan.packages.length,
      registry: 'https://registry.npmjs.org',
      record: stored?.record ?? null,
      current: stored?.record.digest === plan.digest,
      installationPolicy: 'offline-ignore-scripts'
    };
  }

  prepare(input: {
    actor: ProjectActor;
    projectId: string;
    runId: string;
    callId: string;
    root?: string;
    expectedDigest: string;
    signal?: AbortSignal;
    validate(): Promise<void>;
  }): Promise<ProjectEnvironmentRecord> {
    const job = this.executePrepare(input);
    this.jobs.add(job);
    void job.finally(() => this.jobs.delete(job)).catch(() => {});
    return job;
  }
  private async executePrepare(
    input: Omit<Parameters<LocalProjectEnvironments['prepare']>[0], 'runId' | 'callId'> & {
      runId?: string;
      callId?: string;
      commandKey?: string;
      onStarted?: (record: ProjectEnvironmentRecord) => void;
    }
  ) {
    const originalValidate = input.validate;
    input = {
      ...input,
      validate: async () => {
        await originalValidate();
        await this.files.validateAccess(input.actor, input.projectId, 'projects.execute');
      }
    };
    const parsed = projectEnvironmentPrepareSchema.parse({
      root: input.root,
      expectedDigest: input.expectedDigest
    });
    const root = parsed.root ?? '';
    if (input.commandKey ? input.runId || input.callId : !input.runId || !input.callId)
      throw unavailable('依赖准备缺少受信调用标识。');
    const controller = new AbortController();
    const signal = AbortSignal.any([
      this.lifetime.signal,
      controller.signal,
      AbortSignal.timeout(600_000),
      ...(input.signal ? [input.signal] : [])
    ]);
    return this.db.coordinate(`project-environment:${input.projectId}`, async () => {
      signal.throwIfAborted();
      await input.validate();
      const inputs = await this.readInputs(input.actor, input.projectId, root);
      const ownerId = await this.files.ownerId(input.actor, input.projectId);
      const plan = this.inspect(inputs);
      if (plan.digest !== parsed.expectedDigest) throw stale();
      const prior = (
        await this.db.query(
          `SELECT record FROM local_project_environments WHERE tenant_id=? AND owner_id=? AND ${input.commandKey ? 'command_key=?' : 'run_id=? AND call_id=?'}`,
          [
            input.actor.tenantId,
            ownerId,
            ...(input.commandKey ? [input.commandKey] : [input.runId!, input.callId!])
          ]
        )
      ).rows[0];
      if (prior) {
        const record = JSON.parse(String(prior.record)) as ProjectEnvironmentRecord;
        if (
          record.projectId !== input.projectId ||
          record.root !== root ||
          record.digest !== plan.digest
        )
          throw unavailable('同一依赖准备调用的参数不能改变。');
        return record;
      }
      const record: ProjectEnvironmentRecord = {
        id: newEntityId(),
        projectId: input.projectId,
        root,
        manager: 'npm',
        digest: plan.digest,
        status: 'preparing',
        startedAt: new Date().toISOString(),
        completedAt: null,
        packageCount: plan.packages.length,
        totalBytes: 0,
        error: null
      };
      await this.db.query(
        'INSERT INTO local_project_environments(id,project_id,tenant_id,owner_id,root,run_id,call_id,command_key,record,packages) VALUES(?,?,?,?,?,?,?,?,?,?)',
        [
          record.id,
          input.projectId,
          input.actor.tenantId,
          ownerId,
          root,
          input.runId ?? null,
          input.callId ?? null,
          input.commandKey ?? null,
          JSON.stringify(record),
          '[]'
        ]
      );
      this.active.set(record.id, controller);
      input.onStarted?.(record);
      let checking = false;
      const validate = async () => {
        signal.throwIfAborted();
        await input.validate();
        if ((await this.files.ownerId(input.actor, input.projectId)) !== ownerId)
          throw unavailable('项目账号归属已变化，请重新确认依赖环境。');
        signal.throwIfAborted();
      };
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
      try {
        const cached = (
          await this.records(input.actor, input.projectId, { root, digest: plan.digest })
        )[0];
        let existing: ProjectDependencySnapshot | undefined;
        if (cached) {
          try {
            existing = await this.db.coordinate('project-environment-cache', () =>
              this.load(cached, inputs)
            );
          } catch {
            /* Re-prepare repairs a corrupt cache. */
          }
        }
        const archives =
          existing?.archives ??
          (await this.runtime.download({
            tenantId: input.actor.tenantId,
            plan,
            signal,
            validate
          }));
        const bound = this.runtime.bind({ ...inputs, archives });
        if (bound.digest !== plan.digest) throw stale();
        if (!existing) {
          await this.db.coordinate('project-environment-cache', async () => {
            const size = archives.reduce((sum, archive) => sum + archive.bytes.length, 0);
            if ((await this.allocated()).bytes + size > this.cacheLimitBytes)
              throw unavailable('依赖缓存空间不足，请先清理不再需要的项目依赖缓存。');
            const directory = this.cacheDirectory(record.id);
            await mkdir(directory, { mode: 0o700 });
            for (const [index, archive] of archives.entries()) {
              signal.throwIfAborted();
              await writeFile(join(directory, `${index}.tgz`), archive.bytes, {
                flag: 'wx',
                mode: 0o600,
                signal
              });
            }
            // Reserve the allocation before releasing the cross-project cache lock.
            record.totalBytes = size;
            await this.save(
              record,
              archives.map((archive) => ({
                integrity: archive.integrity,
                size: archive.bytes.length
              })),
              record.id
            );
          });
        }
        await validate();
        const current = this.inspect(await this.readInputs(input.actor, input.projectId, root));
        if (current.digest !== plan.digest) throw stale();
        signal.throwIfAborted();
        record.totalBytes = archives.reduce((sum, archive) => sum + archive.bytes.length, 0);
        record.status = 'prepared';
        record.completedAt = new Date().toISOString();
        await this.save(
          record,
          archives.map((archive) => ({ integrity: archive.integrity, size: archive.bytes.length })),
          existing ? cached!.cacheId : record.id
        );
      } catch (error) {
        record.status = signal.aborted ? 'interrupted' : 'failed';
        record.error = signal.aborted
          ? '依赖准备已取消或项目授权失效。'
          : error instanceof ProjectError
            ? error.message
            : '依赖准备失败：请检查锁文件、公共 npm 来源、网络与包完整性。';
        record.completedAt = new Date().toISOString();
        await this.save(record, []);
        await rm(this.cacheDirectory(record.id), { recursive: true, force: true });
        await this.db.query('UPDATE local_project_environments SET cache_id=NULL WHERE id=?', [
          record.id
        ]);
      } finally {
        clearInterval(timer);
        this.active.delete(record.id);
      }
      return record;
    });
  }

  async forCommand(
    actor: ProjectActor,
    projectId: string,
    cwd: string,
    snapshot: CodeSnapshot
  ): Promise<ProjectDependencySnapshot | undefined> {
    return this.db.coordinate('project-environment-cache', async () => {
      // Caller already holds an authorized source snapshot; recheck project access on every use.
      await this.files.validateAccess(actor, projectId);
      const selected = (await this.records(actor, projectId, { cwd }))[0];
      if (!selected) return undefined;
      if (selected.record.status !== 'prepared')
        throw unavailable('项目依赖尚未准备完成，请先检查依赖环境状态。');
      const inputs = this.inputs(snapshot.files, selected.record.root),
        plan = this.inspect(inputs);
      if (plan.digest !== selected.record.digest) throw stale();
      return this.load(selected, inputs);
    });
  }
  private async load(
    selected: StoredEnvironment,
    inputs: DependencyInputs
  ): Promise<ProjectDependencySnapshot> {
    const archives: DependencyArchive[] = [];
    try {
      for (const [index, item] of selected.packages.entries()) {
        const file = await open(
          join(this.cacheDirectory(selected.cacheId), `${index}.tgz`),
          constants.O_RDONLY | constants.O_NOFOLLOW
        );
        try {
          const stat = await file.stat();
          if (!stat.isFile() || stat.size !== item.size || stat.size > 64 * 1024 * 1024)
            throw Error('cache invalid');
          archives.push({ integrity: item.integrity, bytes: await file.readFile() });
        } finally {
          await file.close();
        }
      }
      return this.runtime.bind({ ...inputs, archives });
    } catch {
      selected.record.status = 'failed';
      selected.record.error = '已准备的依赖缓存缺失或已损坏，请重新准备依赖。';
      await this.save(selected.record, selected.packages);
      throw unavailable('已准备的依赖缓存缺失或已损坏，请重新准备依赖。');
    }
  }
  async dispose() {
    this.lifetime.abort();
    await Promise.allSettled([...this.jobs]);
    try {
      await this.runtime.close();
    } finally {
      this.manualJobs.emitDestroy();
    }
  }
}
