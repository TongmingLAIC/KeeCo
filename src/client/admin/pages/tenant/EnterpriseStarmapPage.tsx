import { useContext } from 'react';
import { useIsFetching, useQueryClient } from '@tanstack/react-query';
import { Navigate } from 'react-router-dom';
import { ApplicationSurface } from '../../../app/plugins/runtime';
import { useAuth } from '../../../shared/auth';
import { ManagementScopeContext } from '../../../shared/auth/ManagementScopeContext';
import { isLocalOwner } from '../../../shared/auth/subject';
import DeviceConsolePage from './DeviceConsolePage';

export default function EnterpriseStarmapPage() {
  const { user } = useAuth();
  const scope = useContext(ManagementScopeContext);
  const client = useQueryClient();
  const query = { queryKey: ['starmap-agent-groups'] };
  const fetching = useIsFetching(query);
  if (!scope?.tenantId || isLocalOwner(user))
    return <Navigate to="../interaction-devices" replace />;
  return (
    <DeviceConsolePage
      title="织星"
      description="查看企业连接，管理企业的智能体群。"
      active="starmap"
      loading={Boolean(fetching)}
      onRefresh={() => void client.invalidateQueries(query)}
    >
      <ApplicationSurface
        key={scope.tenantId}
        slot="plugin.detail"
        id="starmap.detail"
        loadingScope="module"
        unavailableTitle="KeeCo 织星"
      />
    </DeviceConsolePage>
  );
}
