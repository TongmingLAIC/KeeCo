import type { PeerSessionDirectoryGroup } from '@keeco/contracts';

/** Shared labels describe connection and content access as separate facts. */
export function peerDeviceStatus(group: PeerSessionDirectoryGroup) {
  if (group.state === 'checking') return '正在检查';
  if (group.state === 'blocked') return '需检查权限';
  if (group.state !== 'available') return '暂时无法连接';
  return '可连接';
}

export function peerSessionStatus(group: PeerSessionDirectoryGroup) {
  if (group.state === 'checking') return '正在读取会话…';
  if (group.state === 'blocked') return '此设备的访问权限已变更';
  if (group.state !== 'available') return '暂时无法连接此设备';
  if (group.sessionsState === 'partial') return '部分会话暂未读取';
  if (group.sessionsState === 'unavailable') return '设备已连接，会话读取失败';
  if (group.sessions.length) return undefined;
  if (group.sessionsState === 'empty') return '没有可访问的会话';
  return '此设备尚未向本机共享会话';
}

export function peerSessionReadOnly(actions: string[]) {
  return !actions.includes('input.submit');
}
