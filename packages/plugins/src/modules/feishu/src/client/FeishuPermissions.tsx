import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { Button, ContentState, Pagination } from '@keeco/components/basic';
import { UnifiedSearchInput } from '@keeco/components/basic/UnifiedSearchInput';
import type { AppStoreInstallation } from '@keeco/contracts';
import { useFeishuResourceClient } from '@keeco/plugins/feishu/client/useFeishuResourceClient';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { FeishuCalendarAuthorization } from './FeishuCalendarAuthorization';

const copy = (value: string) => interfaceCopy(value);
const pageSize = 20;

export function FeishuPermissions({
  installation,
  queryScope,
  onConfigure
}: {
  installation: AppStoreInstallation;
  queryScope: string[];
  onConfigure(): void;
}) {
  const api = useFeishuResourceClient();
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const facts = useQuery({
    queryKey: [
      ...queryScope,
      'feishu-platform',
      installation.id,
      installation.controlRevision,
      installation.effectiveRevisionId
    ],
    queryFn: ({ signal }) => api.feishuPlatform(installation.id, signal),
    enabled: false,
    retry: false
  });
  const ready =
    installation.realizationState === 'ready' && installation.desiredState === 'enabled';
  const data = facts.error ? undefined : facts.data;
  const scopes =
    data?.status === 'verified'
      ? data.scopes.filter((scope) =>
          scope.scopeName.toLowerCase().includes(search.trim().toLowerCase())
        )
      : [];
  const currentPage = Math.min(page, Math.max(1, Math.ceil(scopes.length / pageSize)));
  return (
    <>
      <FeishuCalendarAuthorization
        key={`${queryScope.join(':')}:${installation.id}:${installation.controlRevision}:${installation.effectiveRevisionId}`}
        installationId={installation.id}
        disabled={!ready}
      />
      <section className="plugin-resource-section">
        <h2>{copy('飞书平台权限')}</h2>
        <Button
          variant="outlined"
          loading={facts.isFetching}
          disabled={!ready || facts.isFetching}
          onClick={() => void facts.refetch()}
        >
          {copy(facts.error ? '重试检查' : facts.data ? '重新检查' : '检查平台权限')}
        </Button>
        {!ready && (
          <StatusNotice as="p" tone="neutral" role="status">
            {copy('安装尚未就绪。')}
          </StatusNotice>
        )}
        {facts.error && (
          <StatusNotice as="p" tone="warning" role="alert">
            {copy('无法核验飞书平台权限，请检查应用授权后重试。')}
          </StatusNotice>
        )}
        {data?.status === 'application-authorization-required' && (
          <>
            <StatusNotice as="p" tone="warning" role="status">
              {copy('尚未绑定应用身份授权，平台权限未核验。')}
            </StatusNotice>
            <Button type="text" onClick={onConfigure}>
              {copy('安装设置')}
            </Button>
          </>
        )}
        {data?.status === 'verified' && (
          <>
            <dl className="plugin-resource-facts">
              <div>
                <dt>{copy('飞书应用')}</dt>
                <dd>{data.clientId}</dd>
              </div>
              <div>
                <dt>{copy('检查时间')}</dt>
                <dd>{new Date(data.checkedAt).toLocaleString()}</dd>
              </div>
              <div>
                <dt>{copy('发布版本')}</dt>
                <dd>
                  {data.publication.status === 'not-queried'
                    ? copy('未核验')
                    : (data.publication.version?.version ?? copy('尚未发布'))}
                </dd>
              </div>
            </dl>
            <p>{copy('平台权限不代表用户已授权；使用时仍须通过对应应用权限和资源范围检查。')}</p>
            <UnifiedSearchInput
              value={search}
              onChange={(value) => {
                setSearch(value);
                setPage(1);
              }}
              placeholder={copy('搜索飞书权限')}
              aria-label={copy('搜索飞书权限')}
            />
            {scopes.length ? (
              <>
                <dl className="plugin-resource-permission-facts">
                  {scopes
                    .slice((currentPage - 1) * pageSize, currentPage * pageSize)
                    .map((scope) => (
                      <div key={`${scope.scopeType ?? 'unknown'}:${scope.scopeName}`}>
                        <dt>{scope.scopeName}</dt>
                        <dd>
                          {copy(
                            scope.scopeType === 'user'
                              ? '用户身份'
                              : scope.scopeType === 'tenant'
                                ? '应用身份'
                                : '身份未注明'
                          )}
                          {' · '}
                          {copy(scope.grantStatus === 1 ? '已开通' : '未开通')}
                        </dd>
                      </div>
                    ))}
                </dl>
                {scopes.length > pageSize && (
                  <Pagination
                    current={currentPage}
                    pageSize={pageSize}
                    total={scopes.length}
                    showSizeChanger={false}
                    onChange={setPage}
                  />
                )}
              </>
            ) : (
              <ContentState title={copy(search ? '没有匹配的权限' : '飞书未返回平台权限')} />
            )}
          </>
        )}
      </section>
    </>
  );
}

export { FeishuPermissions as AppStoreFeishuPermissions };
