import { useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { Button } from '@keeco/components/basic';
import { useDefaultEnterprise } from '@keeco/shared/hooks/useAccountConnection';
import { AccountConnectionDialog } from '@keeco/shared/pluginUI/workspaceConnections';
import { catalogAccountConnectionHref } from '../plugins/catalog/managementContributions';

export function EnterpriseConnectionAction({
  children,
  className,
  onFinish
}: {
  children: ReactNode;
  className: string;
  onFinish?(): void;
}) {
  const preset = useDefaultEnterprise();
  const [open, setOpen] = useState(false);
  if (!preset)
    return (
      <Link
        className={className}
        to={catalogAccountConnectionHref('enterprise')}
        onClick={onFinish}
      >
        {children}
      </Link>
    );
  return (
    <>
      <Button className={className} type="link" inline onClick={() => setOpen(true)}>
        {children}
      </Button>
      {open && (
        <AccountConnectionDialog
          open
          enterprise
          onClose={() => setOpen(false)}
          onAccountConnected={() => {
            setOpen(false);
            onFinish?.();
          }}
        />
      )}
    </>
  );
}
