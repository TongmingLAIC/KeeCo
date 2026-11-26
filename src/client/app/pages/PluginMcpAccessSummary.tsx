import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { ContentState } from '@keeco/components/basic';
import { ApiError } from '@keeco/shared/api/errors';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';

import { usePluginMcpApprovals } from '@keeco/shared/hooks/usePluginMcpApprovals';

export function PluginMcpAccessSummary({
  servers,
  installationIds,
  digest
}: {
  servers: { key: string; name: string }[];
  installationIds: string[];
  digest: string;
}) {
  const approvals = usePluginMcpApprovals(digest, installationIds);
  if (installationIds.length && approvals.isPending)
    return <ContentState busy title={copy('正在读取插件')} />;
  if (approvals.error instanceof ApiError && approvals.error.status === 403)
    return (
      <StatusNotice as="p" tone="warning">
        {copy('当前账号无权查看连接授权。')}
      </StatusNotice>
    );
  if (approvals.isError)
    return (
      <LoadFailure title={copy('无法读取连接配置')} onRetry={approvals.refetch} />
    );
  const rows = servers.map((server) => {
    const grants = (approvals.data ?? []).filter(
      (a) =>
        installationIds.includes(a.installationId) &&
        a.packageDigest === digest &&
        a.componentId === server.key &&
        a.status === 'approved'
    );
    return { ...server, grants };
  });
  return (
    <>
      <h2>{copy('连接')}</h2>
      <ul className="plugin-features">
        {rows.map((row) => (
          <li key={row.key}>
            <strong>{row.name}</strong>
            <span>{copy(row.grants.length ? '已配置连接' : '连接未配置')}</span>
          </li>
        ))}
      </ul>
      <h2>{copy('授权')}</h2>
      <ul className="plugin-features">
        {rows.map((row) => (
          <li key={row.key}>
            <strong>{row.name}</strong>
            <span>{row.grants.length ? copy('已授权') : copy('未授权')}</span>
          </li>
        ))}
      </ul>
    </>
  );
}
