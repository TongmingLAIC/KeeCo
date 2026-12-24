import { mobileDeviceActions, mobileDeviceLabels } from '@keeco/contracts/mobile-device';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { maskNumber, type Reviews } from '../../client/core';

export default {
  'phone.dial': {
    describe(_tool, input) {
      const action = copy(mobileDeviceLabels['phone.dial']);
      const request = mobileDeviceActions['phone.dial'].safeParse(input);
      if (!request.success) return { action, unavailable: true };
      const number = request.data.number;
      return {
        action,
        device: {
          icon: 'mobile',
          fields: [{ label: copy('电话号码'), value: number, masked: maskNumber(number) }],
          hint: copy('请在手机上核对号码，并决定是否拨打。')
        }
      };
    },
    opened: '已打开拨号界面'
  }
} satisfies Reviews;
