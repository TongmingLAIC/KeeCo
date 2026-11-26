import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { Button, Disclosure } from '@keeco/components/basic';
import { apiGet } from '@keeco/shared/api';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import type {
  ManagedConnection,
  RemoteRepositoryView,
  RemoteTagPage,
  RemoteReleasePage
} from '@keeco/contracts';

export function RepositoryVersions({
  kind,
  connection,
  repository,
  onOpenSettings
}: {
  kind: 'tags' | 'releases';
  connection: ManagedConnection;
  repository: RemoteRepositoryView;
  onOpenSettings(): void;
}) {
  const [page, setPage] = useState(1);
  const allowed = connection.grantedOperations.includes(kind);
  const versions = useQuery({
    queryKey: ['repository-versions', kind, connection.connectionId, repository.externalId, page],
    enabled: allowed,
    retry: false,
    queryFn: ({ signal }) =>
      apiGet<RemoteTagPage | RemoteReleasePage>('/api/v1/repositories/' + kind, {
        query: {
          provider: repository.provider,
          connectionId: connection.connectionId,
          owner: repository.owner,
          repo: repository.name,
          page,
          perPage: 30
        },
        signal
      })
  });
  if (!allowed)
    return (
      <StatusNotice as="p" tone="warning">
        {copy(kind === 'tags' ? '此账号尚未授权读取版本标签。' : '此账号尚未授权读取发布版本。')}{' '}
        <Link
          to={
            '/market/plugins?plugin=' + encodeURIComponent('@keeco/plugins/' + repository.provider)
          }
          onClick={onOpenSettings}
        >
          {copy('查看账号权限')}
        </Link>
      </StatusNotice>
    );
  if (versions.isPending)
    return (
      <StatusNotice as="p" tone="loading" role="status">
        {copy('正在读取版本…')}
      </StatusNotice>
    );
  if (versions.isError)
    return (
      <LoadFailure title={versions.error.message} onRetry={versions.refetch} />
    );
  const data = versions.data;
  return (
    <section
      className="repository-browser"
      aria-label={copy(kind === 'tags' ? '版本标签' : '发布版本')}
    >
      {'tags' in data ? (
        data.tags.length ? (
          <ul className="repository-browser-branches">
            {data.tags.map((tag) => (
              <li key={tag.name}>
                <span>{tag.name}</span>
                <code title={tag.commit}>{tag.commit.slice(0, 8)}</code>
              </li>
            ))}
          </ul>
        ) : (
          <p>{copy('此页没有版本标签。')}</p>
        )
      ) : data.releases.length ? (
        <ul className="repository-release-list">
          {data.releases.map((release) => (
            <li key={release.id}>
              <strong>{release.name || release.tag}</strong>
              {release.name && release.name !== release.tag && <code>{release.tag}</code>}
              {release.prerelease && <small>{copy('预发布')}</small>}
              {release.draft && <small>{copy('草稿')}</small>}
              {release.notes && (
                <Disclosure>
                  <Disclosure.Summary>{copy('发行说明')}</Disclosure.Summary>
                  <p>
                    {release.notes}
                    {release.notesTruncated && '…'}
                  </p>
                </Disclosure>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <p>{copy('此页没有发布版本。')}</p>
      )}
      {(page > 1 || data.hasMore) && (
        <div className="repository-browser-actions">
          {page > 1 && <Button onClick={() => setPage(page - 1)}>{copy('上一页')}</Button>}
          {data.hasMore && <Button onClick={() => setPage(page + 1)}>{copy('下一页')}</Button>}
        </div>
      )}
    </section>
  );
}
