import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  repositoryPushReviewSchema,
  repositoryFetchRequestSchema,
  type RemoteRepositoryView,
  type RepositoryFetchResult,
  type RepositoryFetchRequest
} from '@keeco/contracts';
import { ProjectError, type ProjectGitIndexPort } from '@keeco/session';

export interface RepositoryFetchTransport {
  /** Imports only objects, never working files, index, local branches or Git configuration. */
  fetch(branch: string): Promise<string>;
}
const oid = (text: string) => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(text);
const unavailable = () =>
  new ProjectError('project_unavailable', '无法完整核验获取的分支历史，请检查仓库后重试。');
/** Managed observation references are not local branches or Git upstream configuration. */
export function repositoryTrackingRef(repository: RemoteRepositoryView, branch: string) {
  repositoryPushReviewSchema.shape.branch.parse(branch);
  const identity = createHash('sha256')
    .update(JSON.stringify([repository.provider, repository.externalId, repository.fullName]))
    .digest('hex');
  // Hash the branch alias too: a deleted `topic` must not obstruct later `topic/sub`.
  const branchKey = createHash('sha256').update(branch).digest('hex');
  return `refs/keeco/remotes/${identity}/${branchKey}`;
}
export class RepositoryFetch {
  constructor(
    private readonly repository: RemoteRepositoryView,
    private readonly source: ProjectGitIndexPort,
    private readonly remote: RepositoryFetchTransport,
    private readonly validate: () => Promise<void>,
    private readonly verifyRepository: () => Promise<void>
  ) {}
  private async command(args: string[]) {
    await this.validate();
    await this.source.validate();
    const result = await this.source.run(['--no-replace-objects', ...args]);
    await this.validate();
    await this.source.validate();
    return result;
  }
  private async validateObservationPath(ref: string) {
    const common = this.source.commonDir ?? this.source.gitDir;
    for (const parts of [ref.split('/'), ['logs', ...ref.split('/')]]) {
      let path = common;
      for (let index = 0; index < parts.length; index++) {
        path = join(path, parts[index]!);
        try {
          const entry = await lstat(path);
          if (
            entry.isSymbolicLink() ||
            (index < parts.length - 1 ? !entry.isDirectory() : !entry.isFile()) ||
            (!entry.isDirectory() && entry.nlink !== 1)
          )
            throw unavailable();
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') break;
          throw error;
        }
      }
    }
    await this.source.validate();
  }
  async fetch(raw: RepositoryFetchRequest): Promise<RepositoryFetchResult> {
    const request = repositoryFetchRequestSchema.parse(raw);
    if (
      request.expectedRepositoryId !== this.repository.externalId ||
      request.owner !== this.repository.owner ||
      request.repo !== this.repository.name
    )
      throw unavailable();
    const shallow = await this.command(['rev-parse', '--is-shallow-repository']);
    if (shallow.exitCode !== 0 || shallow.text.trim() !== 'false')
      throw new ProjectError(
        'project_unavailable',
        '当前仓库历史不完整，请先使用 Git 补全浅克隆历史。'
      );
    const ref = repositoryTrackingRef(this.repository, request.branch);
    await this.validateObservationPath(ref);
    const symbolic = await this.command(['symbolic-ref', '--quiet', ref]);
    if (symbolic.exitCode !== 1) throw unavailable();
    const before = await this.command(['rev-parse', '--verify', '--quiet', ref]);
    if (![0, 1].includes(before.exitCode) || (before.exitCode === 0 && !oid(before.text.trim())))
      throw unavailable();
    const prior = before.exitCode === 0 ? before.text.trim() : null;
    const commit = await this.remote.fetch(request.branch);
    await this.verifyRepository();
    if (!oid(commit)) throw unavailable();
    const type = await this.command(['cat-file', '-t', commit]);
    if (type.exitCode !== 0 || type.text.trim() !== 'commit') throw unavailable();
    const head = await this.command(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
    if (![0, 1].includes(head.exitCode) || (head.exitCode === 0 && !oid(head.text.trim())))
      throw unavailable();
    const localCommit = head.exitCode === 0 ? head.text.trim() : null;
    let ahead: number | null = null,
      behind: number | null = null,
      related: boolean | null = null;
    if (localCommit) {
      const base = await this.command(['merge-base', localCommit, commit]);
      if (![0, 1].includes(base.exitCode)) throw unavailable();
      related = base.exitCode === 0;
      const counts = await this.command([
        'rev-list',
        '--left-right',
        '--count',
        `${localCommit}...${commit}`,
        '--'
      ]);
      if (counts.exitCode !== 0 || !/^\d+\s+\d+$/.test(counts.text.trim())) throw unavailable();
      [ahead, behind] = counts.text.trim().split(/\s+/).map(Number) as [number, number];
    }
    const log = await this.command([
      'log',
      '--no-show-signature',
      '--max-count=101',
      '--format=%H%x00%s%x00',
      localCommit ? `${localCommit}..${commit}` : commit,
      '--'
    ]);
    if (log.exitCode !== 0) throw unavailable();
    const entries = log.text.split('\0'),
      commits: RepositoryFetchResult['commits'] = [];
    for (let i = 0; i + 1 < entries.length; i += 2) {
      if (!oid(entries[i]!.trim())) throw unavailable();
      commits.push({ commit: entries[i]!.trim(), subject: entries[i + 1]!.slice(0, 1000) });
    }
    // --no-deref prevents a concurrent symbolic ref from redirecting this write to HEAD.
    await this.validateObservationPath(ref);
    const updated = await this.command([
      'update-ref',
      '--no-deref',
      ref,
      commit,
      prior ?? '0'.repeat(commit.length)
    ]);
    if (updated.exitCode !== 0)
      throw new ProjectError('project_conflict', '远端观察记录已变化，请重新获取更新。');
    return {
      projectId: request.projectId,
      provider: this.repository.provider,
      repository: this.repository.fullName,
      externalRepositoryId: this.repository.externalId,
      branch: request.branch,
      commit,
      previousCommit: prior,
      localCommit,
      ahead,
      behind,
      related,
      commits: commits.slice(0, 100),
      truncated: commits.length > 100,
      fetchedAt: new Date().toISOString()
    };
  }
}
