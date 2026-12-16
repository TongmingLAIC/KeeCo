import { useContext, type ReactNode } from 'react';
import { Drawer } from '@keeco/components/basic';
import { DetailSummary } from '@keeco/components/advanced/DetailLayout';
import { ManagementToolbarContext } from '@keeco/shared/auth/ManagementScopeContext';
import './EnterpriseAnalysisDrawer.css';

export function EnterpriseAnalysisDrawer({
  title,
  icon,
  date,
  extra,
  children,
  footer,
  onClose
}: {
  title: string;
  icon: ReactNode;
  date?: string;
  extra?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  onClose: () => void;
}) {
  const tenant = useContext(ManagementToolbarContext)?.name;
  return (
    <Drawer
      open
      rootClassName="enterprise-analysis-drawer"
      overlaySize="standard"
      closable={{ placement: 'end' }}
      title={
        <DetailSummary
          title={title}
          icon={icon}
          subtitle={[tenant, date].filter(Boolean).join(' · ')}
        />
      }
      extra={extra}
      onClose={onClose}
      footer={footer}
    >
      {children}
    </Drawer>
  );
}
