import { handoffOutcome } from '../../client/deviceHandoff';
import {
  fileCount,
  type DeviceReceipts,
  type ReceiptRenderer
} from '@keeco/shared/pluginUI/deviceReceipt';

const share: ReceiptRenderer = ({ action, scope, status }) => ({
  status: handoffOutcome(action, status, scope.feedback),
  count: action === 'file.share' && status === 'opened' ? 'files' : undefined
});

export default {
  'file.share': share,
  'share.text': share,
  'share.receive': fileCount
} satisfies DeviceReceipts;
