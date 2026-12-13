import { InlineTabs } from '@keeco/components/basic';
import { PageHeader } from '@keeco/components/advanced';
import type { ReactNode } from 'react';
import { useSearchParams } from 'react-router-dom';
import './OrgAccessList.css';
import './EnterpriseIntegration.css';

export function useIntegrationNavigation() {
  const [params, setParams] = useSearchParams();
  function navigate(values: Record<string, string | null>, replace = false) {
    const next = new URLSearchParams(params);
    for (const [key, value] of Object.entries(values)) {
      if (value) next.set(key, value);
      else next.delete(key);
    }
    setParams(next, { replace });
  }
  return { params, navigate };
}

export function IntegrationView({
  title,
  meta,
  back,
  actions,
  primaryAction,
  tab,
  children
}: {
  title: string;
  meta?: ReactNode;
  back?: { onBack: () => void; label: string };
  actions?: ReactNode;
  primaryAction?: ReactNode;
  tab?: 'access' | 'identity';
  children: ReactNode;
}) {
  const { navigate } = useIntegrationNavigation();
  const content = <div className="enterprise-integration-stack">{children}</div>;
  return (
    <div className="org-page enterprise-integration-page">
      <PageHeader
        title={title}
        description={tab ? '管理企业模型授权、企业登录绑定与允许登录的邮箱域。' : undefined}
        meta={meta}
        back={back}
        actions={actions}
        primaryAction={primaryAction}
      />
      {tab ? (
        <InlineTabs
          activeKey={tab}
          onChange={(key) => navigate({ section: key === 'identity' ? key : null })}
          items={[
            { key: 'access', label: '成员与权限', children: tab === 'access' && content },
            { key: 'identity', label: '登录与企业绑定', children: tab === 'identity' && content }
          ]}
        />
      ) : (
        content
      )}
    </div>
  );
}
