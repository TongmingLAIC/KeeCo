import {
  repositoryPushLookupSchema,
  type RemoteRepositoryView,
  type RepositoryPushLookup
} from '@keeco/contracts';
import { ProjectError } from '@keeco/session';
import { RepositoryPushStore, type RepositoryPushAccess } from './repository-push-store.js';

/** Read an exact remote ref and retain the observation separately from the original write. */
export class RepositoryPushVerifier {
  constructor(private readonly store: RepositoryPushStore) {}
  async verify(
    access: RepositoryPushAccess,
    repository: RemoteRepositoryView,
    raw: RepositoryPushLookup,
    readHead: (branch: string) => Promise<string>
  ) {
    const request = repositoryPushLookupSchema.parse(raw);
    await access.validate();
    const [record] = await this.store.list(access, repository.provider, request);
    if (!record || repository.owner !== request.owner || repository.name !== request.repo)
      throw new ProjectError('project_denied', '推送记录不存在或不可访问。');
    if (!record.externalRepositoryId || record.externalRepositoryId !== repository.externalId)
      throw new ProjectError(
        'project_conflict',
        '仓库身份无法与原推送记录核对，请检查仓库是否迁移或重建。'
      );
    const observedCommit = await readHead(record.branch);
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(observedCommit))
      throw new ProjectError('project_unavailable', '远端未返回可核验的分支提交。');
    await access.validate();
    return this.store.observe(access, record, observedCommit);
  }
}
