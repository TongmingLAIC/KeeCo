import { mobileDeviceActions, mobileDeviceLabels } from '@keeco/contracts/mobile-device';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import type { Reviews } from '../../client/core';

export default {
  'clipboard.write': {
    describe(_tool, input) {
      const action = copy(mobileDeviceLabels['clipboard.write']);
      const request = mobileDeviceActions['clipboard.write'].safeParse(input);
      if (!request.success) return { action, unavailable: true };
      return {
        action,
        device: {
          icon: 'mobile',
          fields: [
            {
              label: copy('文字长度'),
              value: copy('{{count}} 个字符', { count: Array.from(request.data.text).length })
            }
          ],
          hint: copy('请在手机上核对文字。复制后将替换当前剪贴板内容。')
        }
      };
    },
    completed: '已复制到剪贴板'
  }
} satisfies Reviews;
