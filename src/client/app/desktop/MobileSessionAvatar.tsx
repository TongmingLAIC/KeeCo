import { SpectrumIcon } from '@keeco/shared/icons/SpectrumIcon';
import type { SessionSummary } from '../session/types';
import './MobileSessionAvatar.css';

export function MobileSessionAvatar({
  session,
  size = 50
}: {
  session: Pick<SessionSummary, 'id' | 'scheduledTask' | 'externalAgent'>;
  size?: number;
}) {
  const icon = session.scheduledTask ? 'calendar' : session.externalAgent ? 'acp' : undefined;
  const hash = Array.from(session.id).reduce(
    (value, ch) => (value * 31 + ch.charCodeAt(0)) >>> 0,
    0
  );
  const avatar = String((hash % 24) + 1).padStart(2, '0');
  return (
    <span className="mobile-session-avatar" style={{ width: size, height: size }} aria-hidden>
      {icon ? (
        <SpectrumIcon name={icon} fitArtwork size={size * 0.64} />
      ) : (
        <img src={`/agent-avatars/office-avatar-${avatar}.png`} alt="" />
      )}
    </span>
  );
}
