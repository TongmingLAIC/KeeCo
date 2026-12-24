import { mobileDeviceActions, mobileDeviceLabels } from '@keeco/contracts/mobile-device';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import type { Reviews } from '../../client/core';

export default {
  'browser.open': {
    describe(_tool, input) {
      const action = copy(mobileDeviceLabels['browser.open']);
      const request = mobileDeviceActions['browser.open'].safeParse(input);
      if (!request.success) return { action, unavailable: true };
      return {
        action,
        device: {
          icon: 'mobile',
          fields: [{ label: copy('网站'), value: new URL(request.data.url).origin }],
          hint: copy('请在手机上核对完整链接，确认后再打开。')
        }
      };
    },
    opened: '已交给系统打开网页'
  }
} satisfies Reviews;
