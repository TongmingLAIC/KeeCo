import { createHash } from 'node:crypto';
import {
  repositoryIntegrateReviewSchema,
  repositoryIntegrateSchema,
  type RemoteRepositoryView,
  type RepositoryIntegrateReviewRequest,
  type RepositoryIntegrateRequest,
  type RepositoryIntegrateReview,
  type RepositoryIntegrateResult
} from '@keeco/contracts';
import { ProjectError, ProjectGitOperation, type ProjectGitIndexPort } from '@keeco/session';
import { RepositoryComparisonReader } from './repository-comparison.js';
const stale = () =>
  new ProjectError('project_conflict', '合入范围或项目状态已变化，请重新获取并审阅。');
/** Apply one reviewed commit with native Git, then reuse the shared operation lifecycle. */
export class RepositoryIntegration {
  constructor(
    private readonly repository: RemoteRepositoryView,
    private readonly source: ProjectGitIndexPort,
    private readonly validate: () => Promise<void>,
    private readonly markEffectStarted?: () => void
  ) {}
  private async snapshot(input: RepositoryIntegrateReviewRequest) {
    await this.validate();
    const { expectedComparisonRevision, ...request } = repositoryIntegrateReviewSchema.parse(input);
    const comparison = await new RepositoryComparisonReader(
      this.repository,
      this.source,
      this.validate
    ).compare(request);
    if (comparison.revision !== expectedComparisonRevision) throw stale();
    const operation = await new ProjectGitOperation(this.source).prepareMerge(request.remoteCommit);
    let unavailableReason = operation.continueUnavailable;
    if (comparison.mode !== 'incoming')
      unavailableReason =
        comparison.mode === 'unrelated'
          ? '两端没有共同历史，不能在此直接合入。'
          : '项目尚无提交，请先初始化项目或从远端克隆。';
    if (comparison.truncated)
      unavailableReason = '文件审阅范围不完整，请使用 Git 查看完整变更后处理。';
    let mode: RepositoryIntegrateReview['mode'] = 'unavailable';
    if (!unavailableReason && request.localCommit) {
      const ancestor = async (from: string, to: string) => {
        const result = await this.source.run([
          '--no-replace-objects',
          'merge-base',
          '--is-ancestor',
          from,
          to
        ]);
        if (![0, 1].includes(result.exitCode)) throw stale();
        return result.exitCode === 0;
      };
      mode = (await ancestor(request.remoteCommit, request.localCommit))
        ? 'current'
        : (await ancestor(request.localCommit, request.remoteCommit))
          ? 'fast-forward'
          : 'merge';
    }
    await this.validate();
    await this.source.validate();
    const revision = createHash('sha256')
      .update(
        JSON.stringify([
          this.source.identity,
          comparison.revision,
          operation.revision,
          mode,
          unavailableReason
        ])
      )
      .digest('hex');
    return {
      operation,
      view: {
        revision,
        localBranch: operation.branch,
        localCommit: request.localCommit,
        remoteCommit: request.remoteCommit,
        mode,
        affectedPaths: operation.affectedPaths,
        ...(unavailableReason ? { unavailableReason } : {})
      } satisfies RepositoryIntegrateReview
    };
  }
  async review(input: RepositoryIntegrateReviewRequest) {
    return (await this.snapshot(input)).view;
  }
  async integrate(raw: RepositoryIntegrateRequest): Promise<RepositoryIntegrateResult> {
    const { expectedRevision, confirm: _confirm, ...input } = repositoryIntegrateSchema.parse(raw);
    const before = (await this.snapshot(input)).view;
    if (before.revision !== expectedRevision) throw stale();
    if (before.unavailableReason || before.mode === 'unavailable')
      throw new ProjectError('project_conflict', before.unavailableReason ?? '当前不能合入。');
    if (before.mode === 'current') return { state: 'complete', notice: '项目已包含此远端提交。' };
    if ((await this.review(input)).revision !== expectedRevision) throw stale();
    await this.validate();
    await this.source.validate();
    let ok = false;
    this.markEffectStarted?.();
    try {
      const result = await this.source.run([
        '--no-replace-objects',
        '-c',
        'rerere.enabled=false',
        'merge',
        '--no-autostash',
        '--no-overwrite-ignore',
        '--no-edit',
        '--no-stat',
        '--no-log',
        ...(before.mode === 'fast-forward'
          ? ['--ff-only']
          : ['--no-ff', '--no-commit', '--strategy=ort']),
        input.remoteCommit
      ]);
      ok = result.exitCode === 0;
    } catch {
      await this.validate();
    }
    try {
      await this.validate();
      const operation = await new ProjectGitOperation(this.source).review();
      const head = await this.source.run(['rev-parse', '--verify', 'HEAD']);
      const mergeHead =
        operation.kind === 'merge'
          ? await this.source.run(['--no-replace-objects', 'rev-parse', '--verify', 'MERGE_HEAD'])
          : null;
      if (
        operation.kind === 'merge' &&
        operation.branch === before.localBranch &&
        head.exitCode === 0 &&
        head.text.trim() === input.localCommit &&
        mergeHead?.exitCode === 0 &&
        mergeHead.text.trim() === input.remoteCommit
      )
        return {
          state: 'paused',
          notice: operation.conflicts.length
            ? '合入停在文件冲突处，请在源代码管理中解决并继续，或取消合并。'
            : '合并结果已生成，请在源代码管理中审阅并完成合并提交。'
        };
      if (
        ok &&
        before.mode === 'fast-forward' &&
        !operation.kind &&
        operation.branch === before.localBranch &&
        head.exitCode === 0 &&
        head.text.trim() === input.remoteCommit
      )
        return { state: 'complete', notice: '已将项目分支快进到已审阅的远端提交。' };
    } catch {
      await this.validate();
    }
    return {
      state: 'unknown',
      notice: '合入结果尚未确认，请打开源代码管理核对文件与提交。不要直接重复执行。'
    };
  }
}
