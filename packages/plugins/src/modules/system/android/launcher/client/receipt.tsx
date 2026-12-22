import { type DeviceReceipts, type ReceiptRenderer } from '@keeco/shared/pluginUI/deviceReceipt';
import { launcherLabel } from '../../../../system-shared/client/launcher';
import { handoffOutcome } from '../../../../system-shared/client/deviceHandoff';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';

const pin: ReceiptRenderer = ({ action, status, scope }) => {
  const destination = action !== 'widget.pin' && launcherLabel(scope.destination);
  return {
    status:
      handoffOutcome(action, status, scope.feedback) ??
      (status === 'completed' && action === 'tile.add'
        ? copy('已确认添加')
        : status === 'completed' || status === 'opened'
          ? copy('已交给系统处理')
          : undefined),
    facts: destination ? [['点击后', copy(destination)]] : []
  };
};

export default { 'shortcut.pin': pin, 'widget.pin': pin, 'tile.add': pin } satisfies DeviceReceipts;
