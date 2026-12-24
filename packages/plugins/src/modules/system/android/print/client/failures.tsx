import type { DeviceFailures } from '@keeco/shared/pluginUI/deviceFailures';
import common from '../../../../../libraries/devices/print/client/failures';

export default {
  ...common,
  actions: {
    'print.jobs': {
      print_unavailable: '打印任务不可用，请在系统打印服务中核对。',
      print_failed: '未能确认打印任务状态，请重新查看打印任务。'
    },
    'print.cancel': {
      print_unavailable: '打印任务不可用，请在系统打印服务中核对。',
      print_failed: '未能确认打印任务状态，请重新查看打印任务。'
    }
  }
} satisfies DeviceFailures;
