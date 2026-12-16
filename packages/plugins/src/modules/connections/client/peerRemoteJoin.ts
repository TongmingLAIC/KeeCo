import type { PeerConnectionsStatus } from '@keeco/contracts';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { pairingComplete, peerCommand } from './peerConnectionFlow';
import { peerNetworkDurationInput, type PeerNetworkDuration } from './PeerNetworkDuration';

type DeviceIdentity = { deviceId?: string; fingerprint?: string };

export function remoteRepairId(status: PeerConnectionsStatus, preview: DeviceIdentity) {
  if (!preview.deviceId || !preview.fingerprint) throw new Error(interfaceCopy('连接状态读取失败'));
  const pair = status.pairs.find(
    (entry) =>
      entry.peerDeviceId === preview.deviceId && pairingComplete(entry) && !entry.revocationPending
  );
  if (pair && pair.fingerprint !== preview.fingerprint)
    throw new Error(interfaceCopy('设备证书已更改，请检查原配对记录。'));
  return pair?.id;
}

export async function joinRemotePeer({
  code,
  connectionId,
  duration,
  preview,
  repairId,
  status
}: {
  code: string;
  connectionId: string;
  duration: PeerNetworkDuration;
  preview: DeviceIdentity;
  repairId: string | undefined;
  status: PeerConnectionsStatus;
}) {
  if (!status.available || !status.remoteAvailable)
    throw new Error(interfaceCopy('此设备暂不支持跨网络连接'));
  if (remoteRepairId(status, preview) !== repairId)
    throw new Error(interfaceCopy('连接状态读取失败'));
  const result = await peerCommand<{ pairingId: string }>('remote-join', {
    code,
    connectionId,
    ...peerNetworkDurationInput(duration)
  });
  if (!result.pairingId || (repairId && repairId !== result.pairingId))
    throw new Error(interfaceCopy('连接状态读取失败'));
  return result;
}
