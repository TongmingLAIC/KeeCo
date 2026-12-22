import { useContext, useEffect, useRef, type ReactNode } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { RefreshCw } from 'lucide-react';
import { Button, IconButton, InlineTabs, Tag } from '@keeco/components/basic';
import { PageHeader } from '@keeco/components/advanced/PageSkeletons';
import { ProPageContainer } from '@keeco/components/advanced/ProPageContainer';
import { AuthContext } from '@keeco/shared/auth/AuthContext';
import { ManagementScopeContext } from '@keeco/shared/auth/ManagementScopeContext';
import { isLocalOwner } from '@keeco/shared/auth/subject';
import { hasPermission } from '@keeco/shared/auth/rbac';
import { rebaseAdminHref, tenantRoute, useAdminRouteQuery } from '@keeco/shared/menu/consoleRoutes';
import './TenantListToolbar.css';
import './DeviceConsolePage.css';

const pages = [
  { key: 'ops', label: '浏览器与桌面', route: 'interaction-ops', protected: true },
  { key: 'endpoints', label: '浏览器端点', route: 'interaction-endpoints' },
  { key: 'devices', label: '共享设备', route: 'interaction-devices' },
  { key: 'pairing', label: '节点配对', route: 'node-pairing' },
  { key: 'computer', label: '电脑操作', route: 'computer-use-guide', protected: true },
  { key: 'starmap', label: '织星', route: 'starmap' }
] as const;

export function DeviceStatusTag({ color, children }: { color?: string; children: ReactNode }) {
  return (
    <Tag
      className="tenant-list-badge"
      data-tone={color ?? 'default'}
      variant="filled"
      color={color}
    >
      {children}
    </Tag>
  );
}

export function DeviceConsolePage({
  title,
  description,
  active,
  onRefresh,
  loading,
  primaryAction,
  children
}: {
  title: string;
  description: string;
  active: (typeof pages)[number]['key'];
  onRefresh?: () => void;
  loading?: boolean;
  primaryAction?: ReactNode;
  children: ReactNode;
}) {
  const auth = useContext(AuthContext);
  const management = useContext(ManagementScopeContext);
  const showStarmap =
    Boolean(management?.tenantId) &&
    !isLocalOwner(auth?.user) &&
    hasPermission(auth?.user?.roles ?? [], 'agent.manage');
  const { tid } = useAdminRouteQuery();
  const location = useLocation();
  const navigate = useNavigate();
  const nav = useRef<HTMLDivElement>(null);
  const canInspect = hasPermission(auth?.user?.roles ?? [], 'sandbox.read');
  useEffect(() => {
    if (location.state?.focusDeviceTab) {
      nav.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus();
    }
  }, [location.key, location.state]);

  return (
    <ProPageContainer surface="admin">
      <div className="device-console-page" data-device-view={active}>
        <PageHeader
          title={title}
          description={description}
          actions={
            onRefresh && (
              <>
                {active === 'computer' ? (
                  <Button type="primary" loading={loading} onClick={onRefresh}>
                    刷新复检
                  </Button>
                ) : (
                  <IconButton
                    label={active === 'starmap' ? '刷新智能体群' : '刷新'}
                    icon={<RefreshCw size={16} aria-hidden />}
                    loading={loading}
                    onClick={onRefresh}
                  />
                )}
                {active === 'devices' && showStarmap && (
                  <Button
                    className="device-console-starmap"
                    color="primary"
                    variant="filled"
                    onClick={() =>
                      navigate(rebaseAdminHref(tenantRoute(tid, 'starmap'), location.pathname))
                    }
                  >
                    织星
                  </Button>
                )}
              </>
            )
          }
          primaryAction={primaryAction}
        />
        <div ref={nav} className="device-console-tabs">
          <InlineTabs
            aria-label="设备与交互"
            activeKey={active}
            items={pages
              .filter((page) =>
                page.key === 'starmap'
                  ? showStarmap
                  : !('protected' in page) || canInspect || page.key === active
              )
              .map(({ key, label }) => ({ key, label }))}
            onChange={(key) => {
              const target = pages.find((page) => page.key === key);
              if (target)
                navigate(rebaseAdminHref(tenantRoute(tid, target.route), location.pathname), {
                  state: { focusDeviceTab: true }
                });
            }}
          />
        </div>
        {children}
      </div>
    </ProPageContainer>
  );
}
export default DeviceConsolePage;
