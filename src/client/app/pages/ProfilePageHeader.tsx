import { PageHeader } from '@keeco/components/advanced/PageSkeletons';
import { useSettingsLayout } from '@keeco/components/advanced/SettingsLayout';
import { WindowToolbar } from '@keeco/components/advanced/WindowToolbar';
import type { ReactNode } from 'react';

export function ProfilePageHeader({
  title,
  action,
  primaryAction,
  description
}: {
  title: string;
  action?: ReactNode;
  primaryAction?: ReactNode;
  description?: string;
}) {
  const settings = useSettingsLayout();
  if (settings)
    return (
      <>
        {(action || primaryAction) && (
          <WindowToolbar className="keeco-page-actions">
            {action}
            {primaryAction}
          </WindowToolbar>
        )}
        {description && <p>{description}</p>}
      </>
    );
  return (
    <PageHeader title={title} actions={action} primaryAction={primaryAction}>
      {description && <p>{description}</p>}
    </PageHeader>
  );
}
