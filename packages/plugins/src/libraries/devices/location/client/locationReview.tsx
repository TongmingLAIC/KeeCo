import { mobileDeviceActions } from '@keeco/contracts/mobile-device';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { type Review } from '../../client/core';

export const locationReview: NonNullable<Review['describe']> = (tool, input) => {
  const weather = tool === 'device.weather.read';
  const action = interfaceCopy(weather ? '查看本地天气' : '获取当前位置');
  const result = mobileDeviceActions[weather ? 'weather.read' : 'location.read'].safeParse(input);
  if (!result.success) return { action, unavailable: true };
  const days = ('days' in result.data && result.data.days) || 3;
  return {
    action,
    device: {
      icon: 'mobile',
      confirmLabel: interfaceCopy('允许一次'),
      fields: [
        { label: interfaceCopy('定位范围'), value: interfaceCopy('手机当前位置') },
        {
          label: interfaceCopy('可见内容'),
          value: weather
            ? interfaceCopy('当地天气及 {{days}} 天预报', { days })
            : interfaceCopy('经纬度、定位精度、地名和时间')
        },
        ...(!weather ? [{ label: interfaceCopy('接收方'), value: interfaceCopy('当前任务') }] : [])
      ],
      hint: interfaceCopy(
        weather ? '仅定位一次，用于查询当地天气。' : '仅定位一次，定位精度由手机设置决定。'
      )
    }
  };
};
