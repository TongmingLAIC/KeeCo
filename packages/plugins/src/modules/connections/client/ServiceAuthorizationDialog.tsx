import { Suspense, useState } from 'react';
import { ContentState } from '@keeco/components/basic/ContentState';
import type { ManagedConnection } from '@keeco/contracts';
import type { ServiceAuthorization } from '@keeco/shared/pluginUI/connections';
import type { reserveAuthorizationWindow } from '@keeco/shared/authorizationWindow';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { ConnectionReviewDialog } from './ConnectionReview';

export function ServiceAuthorizationDialog({
  service: { Authorization, providerId, title, icon },
  dialogTitle,
  connectionId,
  authorizationWindow,
  onClose,
  onConnected
}: {
  service: ServiceAuthorization;
  dialogTitle?: string;
  connectionId?: string | undefined;
  authorizationWindow?: ReturnType<typeof reserveAuthorizationWindow> | undefined;
  onClose(): void;
  onConnected(connection: ManagedConnection): unknown;
}) {
  const [busy, setBusy] = useState(false);
  return (
    <ConnectionReviewDialog
      title={
        dialogTitle ??
        interfaceCopy(connectionId ? '重新授权 {{v0}}' : '连接 {{v0}}', { v0: title })
      }
      busy={busy}
      onCancel={onClose}
    >
      <Suspense fallback={<ContentState busy title={interfaceCopy('正在读取授权状态…')} />}>
        <Authorization
          provider={providerId}
          connectionId={connectionId}
          review={{ logo: icon, authorizationWindow, onClose }}
          onBusyChange={setBusy}
          onConnected={onConnected}
        />
      </Suspense>
    </ConnectionReviewDialog>
  );
}
