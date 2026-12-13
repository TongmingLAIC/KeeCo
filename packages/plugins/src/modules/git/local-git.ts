import type {
  ProjectGitConflictResolve,
  ProjectGitOperationAction,
  ProjectGitBranchChange,
  ProjectGitIndexUpdate,
  ProjectGitCommit
} from '@keeco/contracts';
import {
  ProjectError,
  ProjectGitIndex,
  ProjectGitBranches,
  ProjectGitOperation,
  type ProjectActor
} from '../sessions/index.js';
import type { LocalProjectFolders } from '../projects/local-folders.js';
import type { LocalCodeFiles } from '../project-files/local-files.js';

/** Git operations retain owner, filesystem and plugin-lifetime checks. */
export class LocalWorkspaceGit {
  private readonly lifetime = new AbortController();
  dispose() {
    this.lifetime.abort(new ProjectError('project_unavailable', '工作区 Git 服务已停用。'));
  }
  private operationSignal(signal?: AbortSignal) {
    const combined = signal
      ? AbortSignal.any([signal, this.lifetime.signal])
      : this.lifetime.signal;
    combined.throwIfAborted();
    return combined;
  }
  constructor(
    private readonly folders: LocalProjectFolders,
    private readonly files: LocalCodeFiles
  ) {}

  status(actor: ProjectActor, id: string, signal?: AbortSignal) {
    return this.folders.status(actor, id, this.operationSignal(signal));
  }
  log(actor: ProjectActor, id: string, limit: number, path?: string, signal?: AbortSignal) {
    return this.folders.log(actor, id, limit, path, this.operationSignal(signal));
  }

  async operationReview(actor: ProjectActor, id: string, signal?: AbortSignal) {
    signal = this.operationSignal(signal);
    return this.files.db.coordinate(`local-code:${id}`, () =>
      this.folders.withGit(actor, id, (port) => new ProjectGitOperation(port).review(), signal)
    );
  }
  async operate(
    actor: ProjectActor,
    id: string,
    input: ProjectGitOperationAction,
    signal?: AbortSignal
  ) {
    signal = this.operationSignal(signal);
    return this.files.db.coordinate(`local-code:${id}`, () =>
      this.folders.withGit(
        actor,
        id,
        (port) => new ProjectGitOperation(port).act(input),
        signal,
        'projects.git'
      )
    );
  }

  async branches(actor: ProjectActor, id: string, signal?: AbortSignal) {
    signal = this.operationSignal(signal);
    return this.files.db.coordinate(`local-code:${id}`, () =>
      this.folders.withGit(actor, id, (port) => new ProjectGitBranches(port).review(), signal)
    );
  }
  async changeBranch(
    actor: ProjectActor,
    id: string,
    input: ProjectGitBranchChange,
    signal?: AbortSignal
  ) {
    signal = this.operationSignal(signal);
    return this.files.db.coordinate(`local-code:${id}`, () =>
      this.folders.withGit(
        actor,
        id,
        (port) => new ProjectGitBranches(port).change(input),
        signal,
        'projects.git'
      )
    );
  }

  async commitReview(actor: ProjectActor, id: string, signal?: AbortSignal) {
    signal = this.operationSignal(signal);
    return this.files.db.coordinate(`local-code:${id}`, () =>
      this.folders.withGit(actor, id, (port) => new ProjectGitIndex(port).commitReview(), signal)
    );
  }
  async commit(actor: ProjectActor, id: string, input: ProjectGitCommit, signal?: AbortSignal) {
    signal = this.operationSignal(signal);
    return this.files.db.coordinate(`local-code:${id}`, () =>
      this.folders.withGit(
        actor,
        id,
        (port) => new ProjectGitIndex(port).commit(input),
        signal,
        'projects.git'
      )
    );
  }
  async conflict(actor: ProjectActor, id: string, path: string, signal?: AbortSignal) {
    signal = this.operationSignal(signal);
    return this.files.db.coordinate(`local-code:${id}`, () =>
      this.folders.withGit(actor, id, (port) => new ProjectGitIndex(port).conflict(path), signal)
    );
  }
  async resolveConflict(
    actor: ProjectActor,
    id: string,
    input: ProjectGitConflictResolve,
    signal?: AbortSignal
  ) {
    signal = this.operationSignal(signal);
    return this.files.db.coordinate(`local-code:${id}`, () =>
      this.folders.withGit(
        actor,
        id,
        (port) => new ProjectGitIndex(port).resolveConflict(input),
        signal,
        'projects.git'
      )
    );
  }
  async indexReview(actor: ProjectActor, id: string, signal?: AbortSignal) {
    signal = this.operationSignal(signal);
    return this.files.db.coordinate(`local-code:${id}`, () =>
      this.folders.withGit(actor, id, (port) => new ProjectGitIndex(port).review(), signal)
    );
  }
  async updateIndex(
    actor: ProjectActor,
    id: string,
    input: ProjectGitIndexUpdate,
    signal?: AbortSignal
  ) {
    signal = this.operationSignal(signal);
    return this.files.db.coordinate(`local-code:${id}`, () =>
      this.folders.withGit(
        actor,
        id,
        (port) => new ProjectGitIndex(port).update(input),
        signal,
        'projects.git'
      )
    );
  }
  async diff(actor: ProjectActor, id: string, path?: string, staged = false, signal?: AbortSignal) {
    signal = this.operationSignal(signal);
    if (path && !staged) {
      const status = await this.folders.status(actor, id, signal);
      if (status.status.changes.some((entry) => entry.path === path && entry.untracked)) {
        const source = await this.files.read(actor, id, path);
        signal?.throwIfAborted();
        const a = JSON.stringify(`a/${path}`),
          b = JSON.stringify(`b/${path}`);
        const heading = `diff --git ${a} ${b}\n未跟踪文件（与空内容比较）\n`;
        let patch: string;
        let truncated = false;
        if (source.formatClass === 'binary') {
          patch = `${heading}Binary files /dev/null and ${b} differ\n`;
        } else {
          truncated = source.nextOffset !== null;
          const lines = source.text ? source.text.split('\n') : [];
          if (source.text.endsWith('\n')) lines.pop();
          patch = heading;
          if (lines.length) {
            patch += `--- /dev/null\n+++ ${b}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((line) => '+' + line).join('\n')}\n`;
            if (!truncated && !source.text.endsWith('\n'))
              patch += '\\ No newline at end of file\n';
          }
        }
        return {
          exitCode: 0,
          patch,
          truncated,
          totalBytes: Buffer.byteLength(patch),
          source: {
            path,
            version: source.file.version,
            digest: source.file.digest,
            sizeBytes: source.file.sizeBytes
          }
        };
      }
    }
    return this.folders.diff(actor, id, path, staged, signal);
  }
}
