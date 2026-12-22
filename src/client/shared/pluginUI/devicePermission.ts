import type { mobilePermissionState } from '@keeco/contracts/mobile-device';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';

const states = {
  granted: '已允许',
  limited: '部分允许',
  denied: '未允许',
  'not-determined': '尚未询问',
  unavailable: '此设备不支持'
} as const;
const accessLevels = {
  add: '仅可添加，无法读取',
  read: '仅可读取',
  write: '仅可写入',
  approximate: '仅可使用大致位置',
  images: '仅可读取图片',
  videos: '仅可读取视频'
} as const;

export function permissionStatus({
  state,
  limitedTo
}: ReturnType<typeof mobilePermissionState.parse>) {
  return copy(limitedTo ? accessLevels[limitedTo] : states[state]);
}
