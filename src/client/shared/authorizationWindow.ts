import { readHostBridge } from './host/hostBridge';

export { reserveAuthorizationWindow } from '@keeco/client-ui';

export function returnToDesktopAfterAuthorization() {
  void readHostBridge()
    ?.focusWindow?.()
    .catch(() => undefined);
}
