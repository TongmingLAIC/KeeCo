import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { type Reviews, plain } from '../../../../../libraries/devices/client/core';
import common from '../../../../../libraries/devices/bluetooth/client/review';
export default {
  ...common,
  'bluetooth.read': {
    permission: { title: '蓝牙设备' },
    describe: plain('bluetooth.read', '读取已配对的蓝牙设备', 'mobile', '已配对设备的名称和类型'),
    adjust: (device) => {
      device.fields = [
        { label: interfaceCopy('读取范围'), value: interfaceCopy('已配对的设备') },
        { label: interfaceCopy('包含信息'), value: interfaceCopy('设备名称和类型') }
      ];
      device.hint = interfaceCopy('本次读取配对列表，不会连接设备或更改配对关系。');
    },
    completed: '已读取蓝牙设备'
  }
} satisfies Reviews;
