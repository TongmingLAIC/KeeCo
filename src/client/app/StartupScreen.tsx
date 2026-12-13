import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';

export function StartupScreen() {
  useInterfaceLanguage();
  return (
    <div className="keeco-startup" role="status" aria-label={interfaceCopy('加载中')}>
      <span className="keeco-startup-mark" aria-hidden="true" />
    </div>
  );
}
