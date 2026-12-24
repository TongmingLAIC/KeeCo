import { mobileDeviceActions } from '@keeco/contracts/mobile-device';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { androidPresentation } from '@keeco/shared/host/mobilePresentation';
import { type Review, type Reviews } from '../../client/core';
import { locationReview } from './locationReview';

const mapDirections: NonNullable<Review['describe']> = (tool, input) => {
  const opens = tool === 'device.maps.open';
  const destinationOnly = opens && androidPresentation();
  const action = interfaceCopy(
    destinationOnly ? '在地图中查看目的地' : opens ? '在地图中查看路线' : '估算路线与时间'
  );
  const result = mobileDeviceActions[opens ? 'maps.open' : 'maps.route'].safeParse(input);
  if (!result.success) return { action, unavailable: true };
  return {
    action,
    device: {
      icon: 'mobile',
      confirmLabel: interfaceCopy(opens ? '打开地图' : '查询路线'),
      fields: [
        ...(destinationOnly
          ? []
          : [{ label: interfaceCopy('起点'), value: interfaceCopy('当前位置') }]),
        { label: interfaceCopy('目的地纬度'), value: String(result.data.latitude) },
        { label: interfaceCopy('目的地经度'), value: String(result.data.longitude) },
        ...(destinationOnly
          ? []
          : [
              {
                label: interfaceCopy('出行方式'),
                value: interfaceCopy(result.data.mode === 'drive' ? '驾车' : '步行')
              }
            ])
      ],
      hint: interfaceCopy(
        destinationOnly
          ? '只标记目的地，请在地图中选择路线。'
          : opens
            ? '将目的地和出行方式交给“地图”，由你决定是否开始导航。'
            : '使用当前位置查询路线，仅将预计距离和用时提供给本次任务。'
      )
    }
  };
};
export default {
  'location.read': {
    permission: { title: '位置' },
    describe: locationReview,
    completed: '已读取位置'
  },
  'maps.open': { describe: mapDirections, opened: '已打开地图，请在地图中核对路线' }
} satisfies Reviews;
