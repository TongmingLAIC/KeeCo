import { Button } from '@keeco/components/basic';
import { useAuth } from '@keeco/shared/auth';
import { useAuthChallenge } from '@keeco/shared/auth/authChallengeContext';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Search } from 'lucide-react';
import { useEffect, type ReactNode } from 'react';
import { WorkspaceSearch } from '../desktop/WorkspaceSearch';

export function AppSearch({
  open,
  onOpen,
  onClose
}: {
  open: boolean;
  onOpen: () => void;
  onClose: () => void;
}) {
  const { status } = useAuth();
  const { requestLogin } = useAuthChallenge();
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        (!open && event.target instanceof Element && event.target.closest('[role="dialog"]'))
      )
        return;
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        if (open) onClose();
        else onOpen();
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, onOpen, open]);

  return (
    <WorkspaceSearch
      open={open}
      signedIn={status === 'authenticated'}
      onClose={onClose}
      onLogin={() => {
        onClose();
        requestLogin('manual');
      }}
    />
  );
}

export function AppSearchButton({
  onClick,
  children
}: {
  onClick: () => void;
  children?: ReactNode;
}) {
  useInterfaceLanguage();
  return (
    <Button
      className="app-app-sidebar-search"
      type="text"
      aria-label={interfaceCopy('搜索')}
      icon={<Search size={16} aria-hidden />}
      onClick={onClick}
    >
      {children}
    </Button>
  );
}
