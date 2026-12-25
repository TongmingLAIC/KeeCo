import type { WebNativeContribution } from '../../../composition/slots/web.native.js';
import { computerNativeToolSpecs } from '../capabilities/computer.native.js';

export default {
  order: 90,
  value: {
    packageKey: '@keeco/plugins/computer-use',
    unavailable: { specs: computerNativeToolSpecs, reason: '计算机驱动尚未配置或未通过宿主校验。' }
  } satisfies WebNativeContribution
};
