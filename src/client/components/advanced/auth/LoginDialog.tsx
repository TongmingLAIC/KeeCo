import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Modal } from '@keeco/components/basic/index';
import type { ResolvedThemeMode } from '@keeco/shared/theme';
import { LoginPage } from '@keeco/components/advanced/auth/LoginPage';

export function LoginDialog({
  appearance = 'dark',
  open,
  onClose
}: {
  appearance?: ResolvedThemeMode;
  open: boolean;
  onClose: () => void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return (
    <Modal
      open={open}
      title={interfaceCopy('登录')}
      headerHidden
      footer={null}
      centered
      overlaySize="compact"
      destroyOnHidden
      className="tm-login-dialog"
      rootClassName="tm-login-dialog"
      onCancel={onClose}
    >
      <LoginPage appearance={appearance} variant="dialog" onCancel={onClose} />
    </Modal>
  );
}
