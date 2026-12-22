import { mobileDeviceActions } from '@keeco/contracts/mobile-device';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { type Review, type Reviews, plain } from '../../../../system-shared/client/reviews/core';

const home: NonNullable<Review['describe']> = (_tool, input) => {
  const action = interfaceCopy('操作家庭设备');
  const result = mobileDeviceActions['home.set'].safeParse(input);
  if (!result.success) return { action, unavailable: true };
  const { on, brightness } = result.data;
  return {
    action,
    device: {
      icon: 'mobile',
      fields: [
        { label: interfaceCopy('对象'), value: interfaceCopy('你在手机上确认的那一个设备') },
        ...(on === undefined
          ? []
          : [{ label: interfaceCopy('开关'), value: interfaceCopy(on ? '开' : '关') }]),
        ...(brightness === undefined
          ? []
          : [{ label: interfaceCopy('亮度'), value: `${brightness}%` }])
      ],
      hint: interfaceCopy('允许后，手机上会显示具体是哪一项，由你确认。')
    }
  };
};
export default {
  'home.set': {
    permission: { title: '家庭设备', confirm: '确认调节' },
    describe: home,
    completed: '家庭设备已操作'
  },
  'home.read': {
    describe: plain(
      'home.read',
      '读取家庭设备',
      'mobile',
      '家庭名称、房间、设备名称、类型、在线状态、开关和亮度'
    ),
    completed: '已读取家庭设备'
  }
} satisfies Reviews;
