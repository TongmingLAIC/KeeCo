import { type DeviceReceipts } from '@keeco/shared/pluginUI/deviceReceipt';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';

export default {
  'signals.read': ({ scope }) => {
    if (!Array.isArray(scope.sources)) return;
    const labels = scope.sources
      .map((name: unknown) =>
        name === 'sms'
          ? copy('短信')
          : name === 'calls'
            ? copy('未接来电')
            : name === 'notifications'
              ? copy('通知')
              : undefined
      )
      .filter(Boolean);
    const sources = [...new Set(labels)].join('、');
    if (sources) return { facts: [['数据来源', sources]] };
  }
} satisfies DeviceReceipts;
