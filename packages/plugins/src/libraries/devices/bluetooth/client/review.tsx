import { mobileDeviceActions } from '@keeco/contracts/mobile-device';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { androidPresentation } from '@keeco/shared/host/mobilePresentation';
import { type Review, type Reviews } from '../../client/core';

const bluetooth: NonNullable<Review['describe']> = (_tool, input) => {
  const action = interfaceCopy('选择附近的蓝牙设备');
  if (!mobileDeviceActions['bluetooth.pick'].safeParse(input).success)
    return { action, unavailable: true };
  return {
    action,
    device: {
      icon: 'mobile',
      confirmLabel: interfaceCopy('开始搜索'),
      fields: [
        {
          label: interfaceCopy('范围'),
          value: interfaceCopy(
            androidPresentation()
              ? '搜索附近的低功耗蓝牙设备 12 秒'
              : '搜索附近的低功耗蓝牙设备 15 秒'
          )
        },
        { label: interfaceCopy('可见内容'), value: interfaceCopy('所选设备的名称和信号强度') }
      ],
      hint: interfaceCopy('只将你点选的设备信息提供给本次任务，不会连接或配对。')
    }
  };
};
export default {
  'bluetooth.pick': { describe: bluetooth, completed: '已选择蓝牙设备' }
} satisfies Reviews;
