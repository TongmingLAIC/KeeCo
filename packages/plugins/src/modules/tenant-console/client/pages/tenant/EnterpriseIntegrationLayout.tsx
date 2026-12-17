import { Plug } from 'lucide-react';
import { EnterpriseDetailBack, EnterpriseDetailHeader } from './EnterpriseDetailHeader';
import { ViewTabs } from '@keeco/components/basic/ViewTabs';
import { PageActionsSlot, PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { PageHeader } from '@keeco/components/advanced';
import { useId, type ReactNode } from 'react';
import { useSearchParams } from 'react-router-dom';
import './OrgAccessList.css';
import './EnterpriseIntegration.css';

export const integrationConfirmation = {
  centered: true,
  confirmationTone: 'danger',
  className: 'integration-confirm',
  classNames: {
    title: 'integration-confirm-title',
    body: 'integration-confirm-body',
    footer: 'integration-confirm-footer'
  }
} as const;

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
  description,
  aside,
  back,
  actions,
  primaryAction,
  children
}: {
  title: string;
  meta?: ReactNode;
  aside?: ReactNode;
  description?: ReactNode;
  back?: { onBack: () => void; label: string };
  actions?: ReactNode;
  primaryAction?: ReactNode;
  children: ReactNode;
}) {
  if (back)
    return (
      <div className="org-page enterprise-integration-page">
        <div
          className={
            aside ? 'enterprise-detail-grid enterprise-grant-layout' : 'enterprise-grant-layout'
          }
        >
          <PagePanel>
            <EnterpriseDetailHeader
              icon={Plug}
              title={title}
              meta={meta}
              description={description}
            />
            {children}
            <footer className="enterprise-detail-actions">
              {!primaryAction && <EnterpriseDetailBack label={back.label} onBack={back.onBack} />}
              {actions}
              {primaryAction}
            </footer>
          </PagePanel>
          {aside}
        </div>
      </div>
    );
  return (
    <div className="org-page enterprise-integration-page">
      <PageHeader title={title} meta={meta} actions={actions} primaryAction={primaryAction} />
      <div className="enterprise-integration-stack">{children}</div>
    </div>
  );
}

export function IntegrationPanel({
  tab,
  filters,
  children
}: {
  tab: 'access' | 'identity';
  filters?: ReactNode;
  children: ReactNode;
}) {
  const { navigate } = useIntegrationNavigation();
  const id = useId();
  return (
    <PagePanel flush aria-label={tab === 'access' ? '模型授权' : '企业登录'}>
      <div className="org-list-filters enterprise-integration-toolbar keeco-toolbar-options">
        <ViewTabs
          id={id}
          panelId={id + '-panel'}
          label="企业集成"
          appearance="pills"
          value={tab}
          onChange={(key) => {
            if (tab !== key) navigate({ section: key === 'identity' ? key : null });
          }}
          items={[
            { key: 'access', label: '成员与权限' },
            { key: 'identity', label: '登录与企业绑定' }
          ]}
        />
        {filters}
        <PageActionsSlot />
      </div>
      <div role="tabpanel" id={id + '-panel'} aria-labelledby={id + '-' + tab + '-tab'}>
        {children}
      </div>
    </PagePanel>
  );
}
