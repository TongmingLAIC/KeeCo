import type { ReactNode } from 'react';
import { ArrowLeft, ChevronLeft } from 'lucide-react';
import { androidPresentation } from '@keeco/shared/host/mobilePresentation';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { IconButton } from '../basic/Controls';
import { NavigationMenuIcon } from '../basic/NavigationMenuIcon';
import './MobileTopBar.css';

export type MobileBack = { onBack: () => void; label?: string | undefined };
export type MobileNavigationControl = {
  open: boolean;
  onToggle: () => void;
  /** Id of the navigation panel the button controls. */
  controls?: string | undefined;
};

export type MobileTopBarProps = {
  title: ReactNode;
  back?: MobileBack | undefined;
  navigation?: MobileNavigationControl | undefined;
  actions?: ReactNode;
  className?: string | undefined;
};

export function MobileTopBar({ title, back, navigation, actions, className }: MobileTopBarProps) {
  useInterfaceLanguage();
  const BackIcon = androidPresentation() ? ArrowLeft : ChevronLeft;
  return (
    <header className={['keeco-mobile-top-bar', className].filter(Boolean).join(' ')}>
      {(back || navigation) && (
        <div className="keeco-mobile-top-bar-leading">
          {back && (
            <IconButton
              htmlType="button"
              label={back.label ?? interfaceCopy('返回')}
              icon={<BackIcon size={23} strokeWidth={1.8} aria-hidden />}
              onClick={back.onBack}
            />
          )}
          {navigation && (
            <IconButton
              htmlType="button"
              className="mobile-navigation-trigger"
              label={interfaceCopy('展开导航')}
              icon={<NavigationMenuIcon />}
              aria-expanded={navigation.open}
              aria-controls={navigation.controls}
              onClick={navigation.onToggle}
            />
          )}
        </div>
      )}
      <h1 className="keeco-mobile-top-bar-title">{title}</h1>
      <div className="keeco-mobile-top-bar-actions">{actions}</div>
    </header>
  );
}
