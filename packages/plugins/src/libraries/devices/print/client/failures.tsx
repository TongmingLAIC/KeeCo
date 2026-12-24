import type { DeviceFailures } from '@keeco/shared/pluginUI/deviceFailures';

export default {
  messages: {
    print_unavailable: '当前无法打开系统打印面板',
    print_failed: '打印任务提交失败，请检查打印机',
    invalid_pdf: '请选择可打印的 PDF 文件'
  }
} satisfies DeviceFailures;
