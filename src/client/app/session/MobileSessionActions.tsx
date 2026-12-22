import { IconButton, ListItemButton } from '@keeco/components/basic';
import { BottomSheet } from '@keeco/components/mobile/BottomSheet';
import { SpectrumIcon, type SpectrumIconName } from '@keeco/shared/icons/SpectrumIcon';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { formatDateTime } from '@keeco/shared/dateTime';
import next from '@keeco/shared/assets/mobile/chevronRight.svg';
import more from '@keeco/shared/assets/mobile/session/more.svg';
import type { OpenMobileSessionActions } from './SessionConversationPane';
import './MobileSessionDetail.css';

export function MobileTurnHeading({
  profile,
  timestamp,
  onOpen
}: {
  profile: { name: string; avatarUrl?: string };
  timestamp: number | undefined;
  onOpen: OpenMobileSessionActions;
}) {
  const date = timestamp !== undefined ? new Date(timestamp).toISOString() : undefined;
  return (
    <header className="sess-mobile-turn-heading">
      {profile.avatarUrl ? <img src={profile.avatarUrl} width={36} height={36} alt="" /> : null}
      <strong>{profile.name}</strong>
      {date && <time dateTime={date}>{formatDateTime(date).slice(11, 16)}</time>}
      <IconButton
        htmlType="button"
        label={interfaceCopy('更多操作')}
        shape="circle"
        icon={<img src={more} alt="" />}
        aria-haspopup="dialog"
        onClick={(event) => onOpen(event.currentTarget)}
      />
    </header>
  );
}

type Action = {
  label: string;
  description?: string | undefined;
  icon: SpectrumIconName;
  disabled?: boolean;
  onClick: () => void;
};

export function MobileSessionActions({
  open,
  onClose,
  actions
}: {
  open: boolean;
  onClose: () => void;
  actions: (Action | false | undefined | null)[];
}) {
  useInterfaceLanguage();
  return (
    <BottomSheet
      className="sess-mobile-action-sheet keeco-sheet-actions"
      open={open}
      onClose={onClose}
      title={interfaceCopy('会话操作')}
    >
      {actions.map(
        (action) =>
          action && (
            <ListItemButton
              key={action.label}
              className="sess-mobile-action-row"
              variant="cell"
              aria-label={action.label}
              disabled={action.disabled}
              onClick={() => {
                onClose();
                action.onClick();
              }}
            >
              <span className="sess-mobile-action-icon">
                <SpectrumIcon name={action.icon} fitArtwork size={30.462} />
              </span>
              <span className="sess-mobile-action-label">
                {action.label}
                {action.description && <small>{action.description}</small>}
              </span>
              <img src={next} width={16} height={16} alt="" />
            </ListItemButton>
          )
      )}
    </BottomSheet>
  );
}
