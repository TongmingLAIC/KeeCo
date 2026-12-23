import { SlotOutlet } from '@keeco/components/advanced/PluginSurface';
import { ContentState } from '@keeco/components/basic';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { UIAvailabilityContext } from '@keeco/shared/pluginUI';
import { Link, useLocation } from 'react-router-dom';
import { useContext } from 'react';
import permissionControlProjection from '../web-ui';

export default function PermissionActivityRoute() {
  const origin = useLocation().state?.marketReturnTo;
  const fromSession =
    typeof origin?.pathname === 'string' && /^\/session\/[a-zA-Z0-9-]+$/.test(origin.pathname);
  const availability = useContext(UIAvailabilityContext);
  const loading = availability && !availability.ready && !availability.error;
  return (
    <SlotOutlet
      name="permission.records"
      entryKey="activity"
      bundledPluginKey={permissionControlProjection.key}
      owner={{ scopeKey: 'permission-activity' }}
      fallback={
        <ContentState
          layout="fill"
          title={copy(loading ? '权限许可' : '授权记录暂不可用')}
          description={copy(
            loading ? '正在读取插件状态' : '权限控制插件未启用或暂不可用，请检查插件设置。'
          )}
          actions={
            !loading && (
              <>
                <Link
                  to={fromSession ? { pathname: origin.pathname, search: origin.search } : '/'}
                  state={fromSession ? origin.state : undefined}
                >
                  {copy('返回会话')}
                </Link>
                <Link to="/market/plugins?plugin=%40keeco%2Fplugins%2Fpermission-control">
                  {copy('插件设置')}
                </Link>
              </>
            )
          }
        />
      }
    />
  );
}
