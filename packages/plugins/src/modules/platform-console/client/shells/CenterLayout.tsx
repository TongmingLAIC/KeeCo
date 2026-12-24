import { Outlet, useLocation } from 'react-router-dom';
import { hasPermission, useAuth } from '@keeco/shared/auth';
import { buildCenterNavigation } from '../navigation';
import { resolveAdminActiveKey } from '@keeco/shared/menu/consoleNavigation';
import { AdminConsoleLayout } from '@keeco/plugins/libraries/console/client/shells/AdminConsoleLayout';
import './PlatformConsole.css';

export default function CenterLayout() {
  const location = useLocation();
  const { logout, user } = useAuth();

  const roles = user?.roles ?? [];
  const navItems = buildCenterNavigation().filter(
    (item) =>
      !item.requiredAnyPermissions ||
      item.requiredAnyPermissions.some((permission) => hasPermission(roles, permission))
  );
  const activeKey = resolveAdminActiveKey(location.pathname, navItems, navItems[0]?.key ?? '');
  const query = new URLSearchParams(location.search);
  const detailTitle = platformDetail(activeKey, query);
  query.delete('view');
  if (activeKey === 'usage') query.delete('metric');
  if (activeKey === 'instances') query.delete('service');
  if (activeKey === 'sandboxes') query.delete('sandbox');
  if (activeKey === 'audit' && query.has('auditOrigin')) {
    const origin = new URLSearchParams(query.get('auditOrigin') ?? '');
    for (const key of [...query.keys()]) if (key.startsWith('audit')) query.delete(key);
    for (const [key, value] of origin) if (key.startsWith('audit')) query.set(key, value);
  }

  return (
    <AdminConsoleLayout
      surface="platform"
      activeKey={activeKey}
      detailTitle={detailTitle}
      localView={
        detailTitle
          ? {
              label: detailTitle,
              parentHref: location.pathname + (query.size ? '?' + query.toString() : '')
            }
          : undefined
      }
      items={navItems}
      rootLabel="平台管理"
      ariaLabel="平台管理导航"
      pageLabel="平台管理"
      account={{
        user,
        onLogout: logout
      }}
    >
      <Outlet />
    </AdminConsoleLayout>
  );
}

function platformDetail(key: string, query: URLSearchParams) {
  const view = query.get('view');
  if (key === 'tenants' && view === 'analysis') return '企业用量分析';
  if (key === 'tenants' && view === 'renamed') return '企业名称已更新';
  if (key === 'tenants' && view === 'quota-saved') return '配额已更新';
  if (key === 'sandboxes' && view === 'diagnosis-error' && query.has('sandbox'))
    return '诊断暂时不可用';
  if (key === 'instances' && query.has('service')) {
    if (view === 'database') return '数据库运行详情';
    if (view === 'process') return '进程运行详情';
    return '服务运行详情';
  }
  if (key === 'branding') {
    if (view === 'basic') return '编辑网站外观';
    if (view === 'copy') return '页面文案与链接';
    if (view === 'assets') return '管理品牌图片';
    if (view === 'saved') return '网站外观已更新';
  }
  if (key === 'usage') {
    if (view === 'download') return '文件已开始下载';
    const metric = query.get('metric');
    const group = query.get('group');
    const dimension =
      group === 'byTenant'
        ? '企业'
        : group === 'byProvider'
          ? '供应商'
          : group === 'byApiKey'
            ? 'API Key'
            : undefined;
    if (metric === 'cost') return '按' + (dimension ?? '供应商') + '查看费用';
    if (metric === 'requests') return '按' + (dimension ?? 'API Key') + '查看请求';
  }
  if (key === 'audit' && query.has('auditOrigin')) {
    if (query.has('auditResourceId')) return '关联对象审计';
    if (query.has('auditTenantId')) return '企业审计记录';
    return '按动作筛选审计';
  }
}
