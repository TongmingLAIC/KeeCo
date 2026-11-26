import { PageHeader } from '@keeco/components/advanced/PageSkeletons';
import { useSettingsLayout } from '@keeco/components/advanced/SettingsLayout';
import { WindowToolbar } from '@keeco/components/advanced/WindowToolbar';
import type { ReactNode } from 'react';

export function ProfilePageHeader({
  title,
  action,
  description
}: {
  title: string;
  action?: ReactNode;
  description?: string;
}) {
  const settings = useSettingsLayout();
  if (settings)
    return (
      <>
        {action && <WindowToolbar className="keeco-page-actions">{action}</WindowToolbar>}
        {description && <p>{description}</p>}
      </>
    );
  return (
    <PageHeader title={title} actions={action}>
      {description && <p>{description}</p>}
    </PageHeader>
  );
}
