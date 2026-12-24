import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { keeBotLogoUrl } from '@keeco/shared/assets/logos';
import { pendingCount, type Count } from './workspace';
import { useKeeBinding, useKeeWaiting } from './KeePanel';
import './KeePage.css';

/**
 * The compact main-conversation quick jump into the KeeBot main tab's 总览:
 * one chip, icon plus a pending-decision count badge, hidden while signed out.
 */
export function KeeChip({ onOpen }: { onOpen: () => void }) {
  useInterfaceLanguage();
  const { user, status } = useAuth();
  const scope = [user?.tenantId, authSubjectId(user)];
  const bindingKey = ['kee', ...scope];
  const authenticated = status === 'authenticated';
  const binding = useKeeBinding(scope, bindingKey, authenticated);
  const id = authenticated && !binding.isError ? binding.data?.installationId : undefined;
  const waiting = useKeeWaiting(scope, id);
  if (!authenticated) return null;
  const waitingPages = waiting.isError ? undefined : waiting.data?.pages;
  const sessions =
    waitingPages &&
    Array.from(
      new Map(
        waitingPages.flatMap((page) =>
          page.sessions.map((row) => [row.detail.session.id, row] as const)
        )
      ).values()
    );
  const pending: Count = {
    value: sessions?.reduce((total, row) => total + pendingCount(row), 0),
    failed: waiting.isError
  };
  return (
    <div className="kee-chip-row">
      <button type="button" className="kee-chip" onClick={onOpen}>
        <img src={keeBotLogoUrl} alt="" aria-hidden />
        <span>{copy('Kee 总览')}</span>
        {!!pending.value && !pending.failed && (
          <span className="kee-chip-count" aria-label={copy('{{count}} 项待处理', { count: pending.value })}>
            {pending.value > 99 ? '99+' : pending.value}
          </span>
        )}
      </button>
    </div>
  );
}
