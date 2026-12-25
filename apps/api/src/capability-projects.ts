import { createHash } from 'node:crypto';
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { projectIdSchema } from '@keeco/contracts';
import type { RunRecord as SessionRun, RunStore } from '@keeco/agent-runtime';
import type { Context } from '@keeco/cordis';
import type { CapabilityPermissions } from '@keeco/execution-plane';
import { resourceOperation } from '@keeco/plugins/composition/resource-policy';
import {
  caseFromRun,
  hasIsolation,
  loadProject,
  projectNamePattern,
  projectTemplate,
  runCase,
  runOperation,
  writeProjectFiles,
  type CapabilityProject,
  type OperationRun,
  type ProjectFile
} from '@keeco/developer';
import { newEntityId } from '@keeco/ids';
import { ProjectError, type ProjectActor, type ProjectRepository } from '@keeco/session';
import { z } from 'zod';
import {
  capabilitySource,
  capabilitySourceFiles,
  type CapabilityAssets
} from './capability-source.js';

type Action = 'init' | 'check' | 'run' | 'test' | 'save' | 'trial';
interface ProjectFolders {
  ownerId(actor: ProjectActor, id: string): Promise<string>;
  sessionFolder(actor: ProjectActor, id: string): Promise<unknown>;
}
interface ProjectAuthority {
  open(
    actor: ProjectActor,
    projectId: string,
    action: Action
  ): Promise<{
    path: string;
    revision: number;
    validate(): Promise<void>;
  }>;
  checkSession(
    actor: ProjectActor,
    ownerId: string,
    sessionId: string
  ): Promise<{ nextInputSeq: number } | null>;
}
type Scope = { projectId: string; ownerId: string; tenantId: string; revision: number };
interface Trial extends Scope {
  firstInputSeq: number;
  digest: string;
  origins: string[];
  stop: AbortController;
}
interface RunRecord extends Scope {
  id: string;
  createdAt: string;
  sessionId?: string;
  run: OperationRun;
  size: number;
}

const sameScope = (a: Scope, b: Scope) =>
  a.projectId === b.projectId &&
  a.tenantId === b.tenantId &&
  a.ownerId === b.ownerId &&
  a.revision === b.revision;

const originList = z.array(z.string().max(2048)).max(32).default([]);
const caseName = z.string().trim().min(1).max(200);
const initBody = z.strictObject({
  name: z.string().max(63).regex(projectNamePattern),
  source: capabilitySource.optional(),
  title: z.string().trim().min(1).max(120).optional(),
  description: z.string().max(2000).optional()
});
const runBody = z.strictObject({
  operation: z.string().min(1),
  input: z.record(z.string(), z.unknown()),
  allowedOrigins: originList
});
const trialBody = z.strictObject({
  sessionId: projectIdSchema,
  enabled: z.boolean(),
  allowedOrigins: originList
});
const invalid = (message: string) => new ProjectError('project_environment_invalid', message);

function digestOf(project: Pick<CapabilityProject, 'files'>) {
  const hash = createHash('sha256');
  for (const { path, content } of project.files)
    hash.update(JSON.stringify([path, content.byteLength])).update(content);
  return hash.digest('hex');
}

type SnapshotFiles = Pick<Context['workspaceFiles'], 'snapshot'>;
const pageSize = 20;
const verifiedPage = z.object({
  mode: z.literal('test'),
  ok: z.literal(true),
  cases: z.int().positive(),
  results: z
    .array(z.object({ ok: z.literal(true) }))
    .min(1)
    .max(pageSize),
  nextOffset: z.int().positive().optional(),
  verification: z.object({
    digest: z.string().length(64),
    revision: z.int().nonnegative()
  })
});

// The compiled package omits tests and fixtures. A workspace snapshot omits installed dependencies.
async function verificationDigest(
  workspace: SnapshotFiles,
  actor: ProjectActor,
  scope: Scope,
  sessionId: string,
  project: CapabilityProject,
  files: ProjectFile[]
) {
  const snapshot = await workspace.snapshot(actor, scope.projectId);
  if (
    snapshot.version !== 'code-tree-v2' ||
    snapshot.folderRevision !== scope.revision ||
    !snapshot.digest
  )
    return;
  return createHash('sha256')
    .update(
      JSON.stringify([
        scope.tenantId,
        scope.ownerId,
        actor.userId,
        sessionId,
        scope.projectId,
        scope.revision,
        snapshot.version,
        snapshot.digest,
        digestOf({ files }),
        digestOf(project)
      ])
    )
    .digest('hex');
}

function view({ id, createdAt, sessionId, run }: RunRecord) {
  return {
    id,
    createdAt,
    ...(sessionId ? { sessionId } : {}),
    ...run,
    http: run.http.map(({ body, ...exchange }) => ({
      ...exchange,
      bytes: body.byteLength,
      ...(/json|^text\//.test(exchange.type)
        ? { text: new TextDecoder().decode(body.subarray(0, 16_384)) }
        : {})
    }))
  };
}

const hosts = new WeakMap<ProjectFolders, CapabilityProjects>();
export function hasCapabilityTrial(
  folders: ProjectFolders | undefined,
  sessionId: string,
  answeringInputSeq: number | undefined
): boolean {
  return !!folders && !!hosts.get(folders)?.hasTrial(sessionId, answeringInputSeq);
}

export function trialForSession(
  actor: ProjectActor,
  sessionId: string,
  folders: ProjectFolders | undefined
) {
  return folders ? (hosts.get(folders)?.trial(actor, sessionId) ?? null) : null;
}

export async function verificationForSession(
  actor: ProjectActor,
  sessionId: string,
  folders: ProjectFolders,
  workspace?: () => SnapshotFiles
) {
  return (
    (await hosts
      .get(folders)
      ?.verification(actor, sessionId, workspace)
      .catch(() => null)) ?? null
  );
}

export async function verifiedProjectCases(
  run: SessionRun,
  rootId: string,
  {
    folders,
    files,
    runs,
    permissions
  }: {
    folders: ProjectFolders | undefined;
    files: SnapshotFiles | undefined;
    runs: Pick<RunStore, 'listNativeToolResults' | 'revalidateSessionRun'>;
    permissions: Pick<CapabilityPermissions, 'assertCall'> | undefined;
  }
) {
  const host = folders && hosts.get(folders);
  const principal = run.input.principal;
  const sessionId = run.input.sessionContext?.sessionId;
  if (
    !host ||
    !files ||
    !permissions ||
    !sessionId ||
    !principal?.localOwnerAuthentication ||
    principal.subject.kind !== 'user' ||
    principal.tenantId !== run.tenantId ||
    principal.peerAccess
  )
    return false;
  const actor = { tenantId: run.tenantId, userId: principal.subject.id };
  const tool = resourceOperation('verifyProjectCases');
  const calls = await runs.listNativeToolResults?.(run.id, [tool]);
  if (!calls?.length) return false;
  const pages: Array<{
    call: (typeof calls)[number];
    cases: number;
    verification: z.infer<typeof verifiedPage>['verification'];
  }> = [];
  let expectedEnd: number | undefined;
  // The ledger returns successful dispatches newest first. Accept one complete, contiguous suite.
  for (const call of calls) {
    const args = call.arguments;
    if (call.tool !== tool || args.mode !== 'test') continue;
    if (!call.callId.startsWith('tool:') || call.callId.length === 5) return false;
    if (args.caseName !== undefined) {
      if (!z.object({ ok: z.literal(true) }).safeParse(call.value).success) return false;
      continue;
    }
    const page = verifiedPage.safeParse(call.value);
    const offset = args.offset ?? 0;
    if (!page.success || typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0)
      return false;
    const { cases, verification, nextOffset, results } = page.data;
    const end = offset + results.length;
    const last = pages[0];
    if (
      end !== (expectedEnd ?? cases) ||
      nextOffset !== expectedEnd ||
      (last &&
        (last.cases !== cases ||
          last.verification.digest !== verification.digest ||
          last.verification.revision !== verification.revision))
    )
      return false;
    pages.push({ call, cases, verification });
    expectedEnd = offset;
    if (!offset) break;
  }
  const first = pages[0];
  if (!first || expectedEnd !== 0) return false;
  const target = { rootId, revision: first.verification.revision };
  const authorize = async () => {
    if (!(await runs.revalidateSessionRun?.(run.id, sessionId))?.ok)
      throw new Error('session_authorization_revoked');
    for (const { call } of pages) {
      await permissions.assertCall(
        run,
        tool,
        call.arguments,
        call.callId.slice(5),
        undefined,
        target
      );
    }
  };
  return host
    .matchesVerification(
      actor,
      sessionId,
      principal.localOwnerAuthentication.ownerId,
      target,
      files,
      first.cases,
      first.verification.digest,
      authorize
    )
    .catch(() => false);
}

export class CapabilityProjects {
  private readonly trials = new Map<string, Trial>();
  private readonly recent: RunRecord[] = [];
  private readonly closed = new AbortController();

  constructor(
    private readonly projects: Pick<
      ProjectRepository,
      'get' | 'sessionProjects' | 'withActiveProject'
    >,
    private readonly folders: ProjectFolders,
    private readonly authority: ProjectAuthority,
    private readonly assets?: CapabilityAssets
  ) {
    hosts.set(folders, this);
  }

  close() {
    this.closed.abort();
    hosts.delete(this.folders);
    for (const trial of this.trials.values()) trial.stop.abort();
    this.trials.clear();
    this.recent.length = 0;
  }

  private async access(actor: ProjectActor, projectId: string, action: Action) {
    const check = async () => {
      const project = await this.projects.get(actor, projectId);
      if (project.lifecycle !== 'active')
        throw new ProjectError('project_archived', '请先恢复已归档的项目。');
      if (!project.localFolder) throw invalid('请先为项目绑定本机文件夹。');
    };
    await check();
    const folder = await this.authority.open(actor, projectId, action);
    const ownerId = await this.folders.ownerId(actor, projectId);
    const scope = { projectId, ownerId, revision: folder.revision, tenantId: actor.tenantId };
    const validate = async () => {
      await check();
      await folder.validate();
      if ((await this.folders.ownerId(actor, projectId)) !== ownerId)
        throw new ProjectError('project_denied', '项目所有者已变更。');
    };
    const load = async () => {
      const loaded = await loadProject(folder.path);
      await validate();
      return loaded;
    };
    const write = (files: ProjectFile[], previous: readonly ProjectFile[]) =>
      this.projects.withActiveProject(actor, projectId, async () => {
        await validate();
        try {
          await writeProjectFiles(folder.path, files, { previous, validate });
        } catch (error) {
          if (error instanceof ProjectError) throw error;
          throw new ProjectError(
            'project_file_version_conflict',
            '无法安全写入项目，请检查文件是否已更改或存在链接。'
          );
        }
      });
    return { scope, load, validate, write, path: folder.path };
  }

  private record(scope: Scope, run: OperationRun, sessionId?: string) {
    const record: RunRecord = {
      projectId: scope.projectId,
      tenantId: scope.tenantId,
      ownerId: scope.ownerId,
      revision: scope.revision,
      id: newEntityId(),
      createdAt: new Date().toISOString(),
      ...(sessionId ? { sessionId } : {}),
      run,
      size:
        Buffer.byteLength(JSON.stringify({ ...run, http: undefined })) +
        run.http.reduce((bytes, entry) => bytes + entry.body.byteLength, 0)
    };
    this.recent.unshift(record);
    let bytes = 0;
    const end = this.recent.findIndex((item) => (bytes += item.size) > 32 * 1024 * 1024);
    this.recent.length = Math.min(20, end === -1 ? this.recent.length : end);
    return record;
  }

  private async assertSession(actor: ProjectActor, scope: Scope, sessionId: string) {
    const session =
      (await this.projects.sessionProjects(actor, [sessionId]))[sessionId] === scope.projectId &&
      !(await this.folders.sessionFolder(actor, sessionId)) &&
      (await this.authority.checkSession(actor, scope.ownerId, sessionId));
    if (!session || !Number.isSafeInteger(session.nextInputSeq) || session.nextInputSeq < 1)
      throw new ProjectError('project_denied', '请选择属于该项目的已打开会话。');
    return session.nextInputSeq;
  }

  private stopTrial(id: string) {
    this.trials.get(id)?.stop.abort();
    this.trials.delete(id);
  }

  hasTrial(sessionId: string, answeringInputSeq: number | undefined) {
    const entry = this.trials.get(sessionId);
    // Re-enabling a trial must never grant an earlier queued or running input access.
    return (
      !!entry &&
      answeringInputSeq !== undefined &&
      Number.isSafeInteger(answeringInputSeq) &&
      answeringInputSeq >= entry.firstInputSeq
    );
  }

  async handle(
    actor: ProjectActor,
    projectId: string,
    action: Action,
    body: unknown,
    signal?: AbortSignal
  ) {
    const access = await this.access(actor, projectId, action);
    const { scope } = access;
    if (action === 'init') {
      const { name, title, description, source } = initBody.parse(body);
      const empty = async () => {
        if ((await readdir(access.path)).some((file) => source || !file.startsWith('.')))
          throw new ProjectError('project_file_exists', '请选择空文件夹，已有项目请直接检查。');
      };
      await empty();
      if (source) {
        if (!this.assets) throw new ProjectError('project_unavailable', '本机作品服务不可用。');
        const files = await capabilitySourceFiles(
          this.assets,
          { ...actor, ownerId: scope.ownerId },
          source,
          name
        );
        signal?.throwIfAborted();
        await access.validate();
        await empty();
        await access.write(files, []);
      } else
        await access.write(
          projectTemplate({
            name,
            ...(title ? { title } : {}),
            ...(description ? { description } : {})
          }),
          []
        );
    }
    const trial = action === 'trial' ? trialBody.parse(body) : null;
    if (trial && !trial.enabled) {
      const existing = this.trials.get(trial.sessionId);
      if (existing && sameScope(scope, existing)) this.stopTrial(trial.sessionId);
      return { enabled: false };
    }
    const { project, files, problems } = await access.load();
    const error = problems.find(({ severity }) => severity === 'error');
    if (action === 'check' || action === 'init') {
      if (action === 'check') z.strictObject({}).parse(body);
      const digest = project && digestOf(project);
      const trials: string[] = [];
      for (const [id, entry] of this.trials) {
        if (!sameScope(entry, scope)) continue;
        if (entry.digest !== digest || error) this.stopTrial(id);
        else trials.push(id);
      }
      return {
        ok: !!project && !error,
        isolated: hasIsolation(),
        project: project
          ? {
              name: project.name,
              title: project.title,
              version: project.version,
              description: project.description,
              skills: project.skills,
              network: project.network,
              operations: project.operations,
              cases: project.cases.map(({ name, path, line, operation, input }) => ({
                name,
                path,
                line,
                operation,
                input
              }))
            }
          : null,
        problems,
        recent: this.recent.filter((entry) => sameScope(entry, scope)).map(view),
        trials
      };
    }
    if (!project || error) throw invalid(error?.message ?? '请先修复项目检查问题。');
    if (action === 'save') {
      const { runId, name } = z
        .strictObject({ runId: projectIdSchema, name: caseName })
        .parse(body);
      const record = this.recent.find((entry) => entry.id === runId && sameScope(entry, scope));
      if (!record) throw invalid('这次运行已过期，请重新运行。');
      if (project.cases.some((entry) => entry.name === name)) throw invalid('已有同名用例。');
      if (!project.operations.some(({ id }) => id === record.run.operation))
        throw invalid('项目中已没有此操作。');
      let saved;
      try {
        saved = caseFromRun(files, record.run, name);
      } catch (cause) {
        throw invalid((cause as Error).message);
      }
      await access.write(saved, files);
      return { saved: saved.map(({ path }) => path) };
    }
    if (!hasIsolation()) throw new ProjectError('project_unavailable', '本机暂不支持隔离运行。');
    if (trial) {
      await access.validate();
      const firstInputSeq = await this.assertSession(actor, scope, trial.sessionId);
      this.stopTrial(trial.sessionId);
      this.trials.set(trial.sessionId, {
        ...scope,
        firstInputSeq,
        digest: digestOf(project),
        origins: trial.allowedOrigins,
        stop: new AbortController()
      });
      return { enabled: true };
    }
    const options = { files, ...(signal ? { signal } : {}) };
    if (action === 'test') {
      const { name } = z.strictObject({ name: caseName.optional() }).parse(body);
      const cases = project.cases.filter((entry) => !name || entry.name === name);
      if (name && !cases.length) throw invalid('找不到指定用例，请重新检查项目。');
      const results = [];
      for (const entry of cases) {
        signal?.throwIfAborted();
        await access.validate();
        const result = await runCase(project, entry, options);
        results.push({ ...result, run: view(this.record(scope, result.run)) });
      }
      await access.validate();
      return { results };
    }
    const { operation, input, allowedOrigins } = runBody.parse(body);
    const run = await runOperation(project, operation, input, {
      ...options,
      allowed: (origin) => origin.startsWith('https://') && allowedOrigins.includes(origin),
      authorize: access.validate
    });
    await access.validate();
    return { run: view(this.record(scope, run)) };
  }

  async matchesVerification(
    actor: ProjectActor,
    sessionId: string,
    ownerId: string,
    target: { rootId: string; revision: number },
    workspace: SnapshotFiles,
    count: number,
    digest: string,
    authorize: () => Promise<void>
  ) {
    await authorize();
    const access = await this.access(actor, target.rootId, 'test');
    if (access.scope.revision !== target.revision || access.scope.ownerId !== ownerId) return false;
    await this.assertSession(actor, access.scope, sessionId);
    const { project, files, problems } = await access.load();
    if (
      !project ||
      project.cases.length !== count ||
      problems.some(({ severity }) => severity === 'error')
    )
      return false;
    const current = await verificationDigest(
      workspace,
      actor,
      access.scope,
      sessionId,
      project,
      files
    );
    await access.validate();
    await this.assertSession(actor, access.scope, sessionId);
    await authorize();
    return current === digest;
  }

  async verification(actor: ProjectActor, sessionId: string, workspace?: () => SnapshotFiles) {
    const projectId = (await this.projects.sessionProjects(actor, [sessionId]))[sessionId];
    if (!projectId) return null;
    const access = await this.access(actor, projectId, 'test');
    await this.assertSession(actor, access.scope, sessionId);
    // Discovery checks only the marker. Compilation waits for the authorized tool call.
    const file = await lstat(join(access.path, 'keeco.yaml'));
    if (!file.isFile() || file.nlink !== 1) return null;
    return async (
      request: {
        mode: 'check' | 'test';
        caseName?: string | undefined;
        offset?: number | undefined;
      },
      authorize: (workspace: { rootId: string; revision: number }) => Promise<void>,
      signal?: AbortSignal
    ) => {
      const active = AbortSignal.any([
        this.closed.signal,
        AbortSignal.timeout(30_000),
        ...(signal ? [signal] : [])
      ]);
      const validate = async () => {
        active.throwIfAborted();
        await this.assertSession(actor, access.scope, sessionId);
        await access.validate();
        await authorize({ rootId: projectId, revision: access.scope.revision });
        active.throwIfAborted();
      };
      await validate();
      const { files, project, problems } = await access.load();
      await validate();
      const ok = !!project && !problems.some((problem) => problem.severity === 'error');
      const summary = {
        mode: request.mode,
        ok,
        operations: project?.operations.length ?? 0,
        skills: project?.skills.length ?? 0,
        cases: project?.cases.length ?? 0,
        problemCount: problems.length,
        problems: problems.slice(0, 8).map(({ severity, code, message, path, line }) => ({
          severity,
          code,
          path: path?.slice(0, 200),
          line,
          message:
            code === 'project_unreadable'
              ? '无法读取项目文件，请检查文件类型和大小。'
              : message.slice(0, 400)
        }))
      };
      if (!project || !ok || request.mode === 'check') return summary;
      if (!hasIsolation()) return { ...summary, ok: false, error: '本机不支持隔离运行。' };
      const selected = request.caseName
        ? project.cases.filter((item) => item.name === request.caseName)
        : project.cases;
      const offset = request.offset ?? 0;
      if (offset >= selected.length) return { ...summary, ok: false, error: '没有匹配的用例。' };
      const results = [];
      for (const entry of selected.slice(offset, offset + pageSize)) {
        const result = await runCase(project, entry, { files, signal: active, timeoutMs: 10_000 });
        await validate();
        this.record(access.scope, result.run, sessionId);
        results.push({
          name: entry.name.slice(0, 200),
          ok: result.ok,
          path: entry.path.slice(0, 200),
          line: entry.line,
          ...(!result.ok
            ? {
                reason: result.reason?.slice(0, 400),
                source: result.run.error?.path?.slice(0, 200),
                sourceLine: result.run.error?.line
              }
            : {})
        });
      }
      const next = offset + results.length;
      const passed = results.every((item) => item.ok);
      const digest =
        passed && request.caseName === undefined && workspace
          ? await verificationDigest(
              workspace(),
              actor,
              access.scope,
              sessionId,
              project,
              files
            ).catch(() => undefined)
          : undefined;
      await validate();
      return {
        ...summary,
        ok: passed,
        ...(digest ? { verification: { digest, revision: access.scope.revision } } : {}),
        results,
        ...(next < selected.length ? { nextOffset: next } : {})
      };
    };
  }

  async trial(actor: ProjectActor, sessionId: string) {
    const entry = this.trials.get(sessionId);
    if (!entry) return null;
    const load = async () => {
      const access = await this.access(actor, entry.projectId, 'trial');
      if (!sameScope(access.scope, entry)) throw new ProjectError('project_denied', '试用已失效。');
      const validate = async () => {
        entry.stop.signal.throwIfAborted();
        await this.assertSession(actor, entry, sessionId);
        await access.validate();
        entry.stop.signal.throwIfAborted();
      };
      await validate();
      const { files, project, problems } = await access.load();
      if (
        !project ||
        problems.some((problem) => problem.severity === 'error') ||
        digestOf(project) !== entry.digest
      ) {
        if (this.trials.get(sessionId) === entry) this.stopTrial(sessionId);
        throw invalid('项目内容已更改，请重新开启试用。');
      }
      await validate();
      return { files, project, validate };
    };
    const loaded = await load().catch(() => null);
    if (!loaded) return null;
    return {
      projectId: entry.projectId,
      operations: loaded.project.operations,
      skills: loaded.project.skills,
      invoke: async (
        operation: string,
        input: Record<string, unknown>,
        signal?: AbortSignal,
        authorize?: (workspace: { rootId: string; revision: number }) => Promise<void>
      ) => {
        const { files, project, validate } = await load();
        const workspace = { rootId: entry.projectId, revision: entry.revision };
        const active = signal ? AbortSignal.any([entry.stop.signal, signal]) : entry.stop.signal;
        const admit = async () => {
          await validate();
          await authorize?.(workspace);
          active.throwIfAborted();
        };
        await authorize?.(workspace);
        active.throwIfAborted();
        const run = await runOperation(project, operation, input, {
          files,
          signal: active,
          allowed: (origin) => origin.startsWith('https://') && entry.origins.includes(origin),
          authorize: admit
        });
        await admit();
        this.record(entry, run, sessionId);
        if (!run.ok) throw new Error(run.error!.message);
        return run.output;
      }
    };
  }
}
