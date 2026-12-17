import { BrandLogoAvatar } from '@keeco/components/basic/BrandLogoAvatar';
import { resolveCommunicationLogo } from '@keeco/shared/brandLogos';
import { Mail } from 'lucide-react';
import { EnterpriseDetailBack, EnterpriseDetailHeader } from './EnterpriseDetailHeader';
import { PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { PageHeader } from '@keeco/components/advanced';
import { type ReactNode } from 'react';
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
  provider,
  meta,
  description,
  aside,
  back,
  actions,
  primaryAction,
  children
}: {
  title: string;
  provider?: string;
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
              icon={
                provider ? (
                  <BrandLogoAvatar logo={resolveCommunicationLogo(provider)} size={32} />
                ) : (
                  Mail
                )
              }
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
