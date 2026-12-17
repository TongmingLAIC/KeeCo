import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Modal } from '@keeco/components/basic/index';
import { resolveBrandingAsset, useBranding } from '@keeco/shared/branding';
import type { ResolvedThemeMode } from '@keeco/shared/theme';
import { LoginPage } from '@keeco/components/advanced/auth/LoginPage';
import { X } from 'lucide-react';

export function LoginDialog({
  appearance = 'dark',
  open,
  onClose
}: {
  appearance?: ResolvedThemeMode;
  open: boolean;
  onClose: () => void;
}) {
  useInterfaceLanguage();
  const { profile } = useBranding();
  return (
    <Modal
      open={open}
      title={
        <img
          className="tm-login-dialog-logo"
          src={resolveBrandingAsset(profile, appearance === 'light' ? 'logo' : 'logo_dark')}
          alt={`${interfaceCopy('登录')} ${profile.productName}`}
        />
      }
      closeIcon={<X size={20} strokeWidth={1.8} />}
      footer={null}
      centered
      mobileCentered
      overlaySize="compact"
      destroyOnHidden
      className="tm-login-dialog"
      rootClassName="tm-login-dialog"
      onCancel={onClose}
    >
      <LoginPage appearance={appearance} variant="dialog" />
    </Modal>
  );
}
