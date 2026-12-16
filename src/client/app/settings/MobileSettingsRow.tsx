import { type ReactElement } from 'react';
import { SpectrumIcon, type SpectrumIconName } from '@keeco/shared/icons/SpectrumIcon';
import next from '@keeco/shared/assets/mobile/chevronRight.svg';
import './MobileSettingsRow.css';

export function MobileSettingsRow({
  icon,
  title,
  detail,
  action,
  large
}: {
  icon: SpectrumIconName | ReactElement;
  title: string;
  detail: string;
  action?: string;
  large?: boolean;
}) {
  return (
    <span className="mobile-setting-row">
      <span className="mobile-setting-artwork">
        {typeof icon === 'string' ? (
          <SpectrumIcon name={icon} fitArtwork size={large ? 37.231 : 22.846} />
        ) : (
          icon
        )}
      </span>
      <span className="mobile-setting-label">
        <strong>{title}</strong>
        <small>{detail}</small>
      </span>
      {action && <span className="mobile-setting-action">{action}</span>}
      <img src={next} alt="" />
    </span>
  );
}
