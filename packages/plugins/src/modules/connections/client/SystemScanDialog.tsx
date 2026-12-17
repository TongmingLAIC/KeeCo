import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ScanLine } from 'lucide-react';
import type { PeerConnectionsStatus } from '@keeco/contracts';
import { Button, ContentState, Modal } from '@keeco/components/basic';
import { apiRequest } from '@keeco/shared/api/client';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { nativeCodeScanner } from '@keeco/shared/scan/codeScanner';
import { ConnectionScanDialog, type ScanDialogProps } from './ConnectionScanDialog';
import { PeerConnectDialog } from './PeerConnectDialog';

export { AccountConnectionDialog } from './ConnectionScanDialog';

function RemoteDeviceScan({ code, onClose }: { code: string; onClose(): void }) {
  const client = useQueryClient();
  const host = useQuery({
    queryKey: ['local-peer-connections'],
    networkMode: 'always',
    retry: false,
    queryFn: () =>
      apiRequest<PeerConnectionsStatus>('/api/v1/connectors/devices/lan/status', {
        method: 'POST',
        body: {}
      })
  });
  if (!host.data || host.isError)
    return (
      <Modal open title={interfaceCopy('不同网络连接')} footer={null} onCancel={onClose}>
        {host.isError ? (
          <ContentState
            title={interfaceCopy('连接状态读取失败')}
            actions={<Button onClick={() => void host.refetch()}>{interfaceCopy('重试')}</Button>}
          />
        ) : (
          <ContentState busy title={interfaceCopy('正在读取连接状态…')} />
        )}
      </Modal>
    );
  return (
    <PeerConnectDialog
      initialCode={code}
      clientOnly={host.data.clientOnly}
      remoteAvailable={Boolean(host.data.available && host.data.remoteAvailable)}
      name={host.data.device?.label ?? host.data.defaultDeviceLabel ?? interfaceCopy('本机设备')}
      onClose={onClose}
      onChanged={() => {
        void client.invalidateQueries({ queryKey: ['local-peer-connections'] });
      }}
    />
  );
}

export function SystemScanDialog(props: ScanDialogProps) {
  return (
    <ConnectionScanDialog
      {...props}
      renderRemoteDevice={(code) => <RemoteDeviceScan code={code} onClose={props.onClose} />}
    />
  );
}

export function SystemScanButton({ camera = true }: { camera?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant="outlined" icon={<ScanLine size={20} />} onClick={() => setOpen(true)}>
        {interfaceCopy(camera && nativeCodeScanner() ? '扫一扫' : '使用连接码')}
      </Button>
      {open && <SystemScanDialog open onClose={() => setOpen(false)} startCamera={camera} />}
    </>
  );
}
