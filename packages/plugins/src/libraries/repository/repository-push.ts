import { createHash } from 'node:crypto';
import {
  repositoryBranchNameSchema,
  repositoryPushRequestSchema,
  type RemoteRepositoryView,
  type RepositoryPushRequest,
  type RepositoryPushReview
} from '@keeco/contracts';
import {
  ProjectError,
  type ProjectGitIndexPort,
  type ProjectGitCommandResult
} from '@keeco/session';
import { RepositoryPushStore, type RepositoryPushAccess } from './repository-push-store.js';

const oid = (value: string) => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
const stale = () =>
  new ProjectError('project_conflict', '本地或远端分支已变化，请重新审阅推送范围。');
export interface RepositoryPushTransport {
  /** Fixed, credential-scoped repository. Null means a confirmed absent branch. */
  head(branch: string): Promise<string | null>;
  /** Send exactly these Git push arguments to the fixed repository; never append user flags. */
  send(input: {
    commit: string;
    branch: string;
    expectedRemote: string | null;
  }): Promise<ProjectGitCommandResult>;
}
/** An exact lease guards the reviewed remote value; ancestry is checked separately.
 * This is not permission to rewrite history, delete refs, push tags or mirror a repository. */
export function repositoryPushArguments(
  commit: string,
  branch: string,
  expectedRemote: string | null,
  remote: string
) {
  repositoryBranchNameSchema.parse(branch);
  if (!oid(commit) || (expectedRemote !== null && !oid(expectedRemote))) throw stale();
  return [
    'push',
    '--porcelain',
    '--no-follow-tags',
    '--recurse-submodules=no',
    `--force-with-lease=refs/heads/${branch}:${expectedRemote ?? ''}`,
    '--',
    remote,
    `${commit}:refs/heads/${branch}`
  ];
}
export function repositoryPushOutcome(
  result: ProjectGitCommandResult,
  branch: string,
  commit: string
): 'succeeded' | 'rejected' | 'unknown' {
  const rows = result.text.split('\n').filter((line) => /^[ *=+!-]\t/.test(line));
  if (rows.length !== 1) return 'unknown';
  const row = rows[0]!.split('\t');
  if (row.length !== 3 || row[1] !== `${commit}:refs/heads/${branch}`) return 'unknown';
  if (row[0] === '!') return 'rejected';
  return result.exitCode === 0 && [' ', '*', '='].includes(row[0]!) ? 'succeeded' : 'unknown';
}

/** Shared push admission and review. Runtime adapters own transport, credentials and process lifetime. */
export class RepositoryPush {
  private readonly identity: string;
  constructor(
    private readonly projectId: string,
    private readonly repository: RemoteRepositoryView,
    private readonly access: RepositoryPushAccess,
    private readonly source: ProjectGitIndexPort,
    private readonly remote: RepositoryPushTransport,
    private readonly store: RepositoryPushStore,
    private readonly markEffectStarted?: () => void
  ) {
    this.identity = JSON.stringify([
      repository.provider,
      repository.externalId,
      repository.fullName,
      projectId
    ]);
  }
  private async validate() {
    await this.access.validate();
    await this.source.validate();
  }
  private async command(args: string[]) {
    await this.validate();
    const result = await this.source.run(['--no-replace-objects', ...args]);
    await this.validate();
    return result;
  }
  private async localHead() {
    const branch = await this.command(['symbolic-ref', '--quiet', 'HEAD']);
    const head = await this.command(['rev-parse', '--verify', 'HEAD^{commit}']);
    const name = branch.text.trim().replace(/^refs\/heads\//, '');
    if (
      branch.exitCode !== 0 ||
      !branch.text.trim().startsWith('refs/heads/') ||
      !repositoryBranchNameSchema.safeParse(name).success
    )
      throw new ProjectError('project_conflict', '请先切换到本地分支，再推送提交。');
    if (head.exitCode !== 0 || !oid(head.text.trim()))
      throw new ProjectError('project_conflict', '请先创建提交，再推送分支。');
    return { branch: name, commit: head.text.trim() };
  }
  private async remoteHead(branch: string) {
    await this.validate();
    const head = await this.remote.head(branch);
    await this.validate();
    if (head !== null && !oid(head))
      throw new ProjectError('project_unavailable', '无法核验远端分支。');
    return head;
  }
  async review(branch: string): Promise<RepositoryPushReview> {
    repositoryBranchNameSchema.parse(branch);
    const local = await this.localHead();
    const remoteCommit = await this.remoteHead(branch);
    let unavailableReason: string | null = this.repository.archived
      ? '仓库已归档，无法推送。'
      : null;
    const replacements = await this.command([
      'for-each-ref',
      '--count=1',
      '--format=%(refname)',
      'refs/replace/'
    ]);
    const shallow = await this.command(['rev-parse', '--is-shallow-repository']);
    if (replacements.exitCode !== 0 || shallow.exitCode !== 0)
      throw new ProjectError('project_unavailable', '无法核验本地提交历史。');
    if (replacements.text.trim() || shallow.text.trim() !== 'false')
      unavailableReason = '当前仓库的提交历史不完整或已替换，请先恢复完整历史。';
    if (remoteCommit && remoteCommit !== local.commit) {
      const ancestor = await this.command([
        'merge-base',
        '--is-ancestor',
        remoteCommit,
        local.commit
      ]);
      if (ancestor.exitCode !== 0)
        unavailableReason =
          ancestor.exitCode === 1
            ? '远端分支包含尚未合入本地的提交，请先同步并合并后再推送。'
            : '本地尚未读取远端提交，请先获取远端分支后再审阅。';
    }
    const commits: RepositoryPushReview['commits'] = [];
    if (!unavailableReason && remoteCommit !== local.commit) {
      const result = await this.command([
        'log',
        '--max-count=101',
        '--format=%H%x00%s%x00',
        remoteCommit ? `${remoteCommit}..${local.commit}` : local.commit,
        '--'
      ]);
      if (result.exitCode !== 0)
        throw new ProjectError('project_unavailable', '无法读取待推送提交。');
      const records = result.text.split('\0');
      for (let index = 0; index + 1 < records.length; index += 2) {
        const commit = records[index]!.trim();
        if (!oid(commit)) throw new ProjectError('project_unavailable', '待推送提交格式无法识别。');
        commits.push({ commit, subject: records[index + 1]!.slice(0, 1000) });
      }
    }
    const after = await this.localHead();
    if (
      after.branch !== local.branch ||
      after.commit !== local.commit ||
      (await this.remoteHead(branch)) !== remoteCommit
    )
      throw stale();
    return {
      revision: createHash('sha256')
        .update(
          JSON.stringify([
            this.identity,
            this.source.identity,
            local,
            branch,
            remoteCommit,
            unavailableReason
          ])
        )
        .digest('hex'),
      projectId: this.projectId,
      provider: this.repository.provider,
      repository: this.repository.fullName,
      externalRepositoryId: this.repository.externalId,
      sourceBranch: local.branch,
      sourceCommit: local.commit,
      branch,
      remoteCommit,
      commits: commits.slice(0, 100),
      truncated: commits.length > 100,
      unavailableReason
    };
  }
  async push(raw: RepositoryPushRequest) {
    const request = repositoryPushRequestSchema.parse(raw);
    await this.validate();
    if (
      request.projectId !== this.projectId ||
      request.owner !== this.repository.owner ||
      request.repo !== this.repository.name
    )
      throw new ProjectError('project_denied', '推送目标与已授权的项目仓库不一致。');
    const prior = await this.store.find(this.access, request, this.identity);
    if (prior) {
      await this.validate();
      return prior;
    }
    let review: RepositoryPushReview;
    try {
      review = await this.review(request.branch);
      if (review.revision !== request.expectedRevision) throw stale();
      if (review.unavailableReason)
        throw new ProjectError('project_conflict', review.unavailableReason);
    } catch (error) {
      // Another copy of this same request may have completed while its peer was
      // reviewing. Return that admission before interpreting the new head as stale.
      const admitted = await this.store.find(this.access, request, this.identity);
      await this.validate();
      if (admitted) return admitted;
      throw error;
    }
    const claim = await this.store.claim(this.access, request, this.identity, review);
    if (!claim.claimed) {
      await this.validate();
      return claim.record;
    }
    const record = claim.record;
    let dispatched = false;
    try {
      const latest = await this.localHead();
      if (
        latest.branch !== review.sourceBranch ||
        latest.commit !== review.sourceCommit ||
        (await this.remoteHead(request.branch)) !== review.remoteCommit
      )
        throw stale();
      await this.validate();
      if (review.sourceCommit === review.remoteCommit) {
        record.status = 'succeeded';
        record.message = '远端分支已包含当前提交，无需再次推送。';
      } else {
        // Persist the dispatch boundary before calling the external writer. A crash
        // anywhere after this point is uncertain and cannot authorize another send.
        record.writeAttempt = 'may-have-started';
        await this.store.save(this.access, record);
        await this.validate();
        this.markEffectStarted?.();
        dispatched = true;
        const result = await this.remote.send({
          commit: review.sourceCommit,
          branch: request.branch,
          expectedRemote: review.remoteCommit
        });
        record.status = repositoryPushOutcome(result, request.branch, review.sourceCommit);
        record.writeAttempt = record.status === 'unknown' ? 'may-have-started' : 'reported';
        record.message =
          record.status === 'succeeded'
            ? null
            : record.status === 'rejected'
              ? '远端拒绝了推送，请刷新分支并检查仓库权限与分支规则。'
              : '推送结果未确认，请先检查远端分支；不会自动重复推送。';
      }
    } catch {
      record.status = dispatched ? 'unknown' : 'rejected';
      record.writeAttempt = dispatched ? 'may-have-started' : 'not-started';
      record.message = dispatched
        ? '推送结果未确认，请先检查远端分支；不会自动重复推送。'
        : '推送前检查未通过，尚未发送，请重新审阅分支与授权。';
    }
    await this.store.save(this.access, record);
    await this.validate();
    return record;
  }
}
