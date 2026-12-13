import { useState, type MouseEvent, type RefObject } from 'react';
import { useNavigate } from 'react-router-dom';
import type { AuthUser } from '@keeco/shared/auth/AuthContext';
import { useManagementScopes } from '@keeco/shared/auth/useManagementScopes';
import { ManagementScopePrompt } from '../../components/advanced/auth/ManagementScopePrompt';

export function useWorkspaceManagementEntry(
  user: AuthUser | null,
  trigger?: RefObject<HTMLButtonElement | null>
) {
  const grants = useManagementScopes(user);
  const navigate = useNavigate();
  const [choosing, setChoosing] = useState(false);
  const enterprises = grants.scopes.filter((scope) => scope.tenantId);
  const needsChoice =
    enterprises.length > 1 &&
    !enterprises.some(
      (scope) => scope.tenantId === grants.active?.tenantId && scope.userId === grants.active.userId
    );
  function open(event: MouseEvent<HTMLAnchorElement>) {
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    )
      return;
    event.preventDefault();
    trigger?.current?.focus();
    setChoosing(true);
  }
  const prompt = choosing && (
    <ManagementScopePrompt
      scopeName="企业管理"
      scopes={grants.loading ? undefined : enterprises}
      error={grants.error ? '暂时无法读取管理授权，请重试。' : undefined}
      busy={false}
      onCancel={() => setChoosing(false)}
      onRetry={grants.reload}
      onChoose={(scope) => {
        setChoosing(false);
        void navigate({
          pathname: '/console',
          search: new URLSearchParams({ tid: scope.tenantId }).toString()
        });
      }}
    />
  );
  return { ...grants, open: needsChoice ? open : undefined, prompt };
}
