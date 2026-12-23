import type { DeviceFailures } from '@keeco/shared/pluginUI/deviceFailures';

export default {
  actions: {
    'contact.delete': { write_unverified: '无法核实联系人是否已删除，请先在通讯录中查看。' },
    'contact.create': { write_unverified: '无法核实联系人是否已保存，请先在通讯录中查看。' },
    'contact.update': { write_unverified: '无法核实联系人是否已保存，请先在通讯录中查看。' },
    'contact.pick': { handler_unavailable: '没有可用的号码选择器，请检查通讯录应用。' }
  }
} satisfies DeviceFailures;
