import type { WebNativeContribution } from '../../../composition/slots/web.native.js';
import { browserNativeToolSpecs } from '../capabilities/browser.native.js';

export default {
  order: 80,
  value: {
    packageKey: '@keeco/plugins/browser',
    unavailable: {
      specs: browserNativeToolSpecs,
      reason: '浏览器宿主尚未启用，或缺少附件与身份服务。'
    }
  } satisfies WebNativeContribution
};
