import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { jobStatus } from './deviceJobs';
import type { ReceiptFact, ReceiptRenderer } from '@keeco/shared/pluginUI/deviceReceipt';

export function attachmentCount(total: unknown, label: string): ReceiptFact[] {
  return typeof total === 'number' && Number.isInteger(total) && total > 1 && total <= 8
    ? [['附件数量', copy(label, { count: total })]]
    : [];
}
export const mail: ReceiptRenderer = ({ scope }) => ({
  facts: attachmentCount(scope.total, '{{count}} 个文件')
});

export const job: ReceiptRenderer = ({ action, scope, status, jobState }) => {
  const summary =
    status === 'completed'
      ? jobStatus(action, jobState)
      : status === 'cancelled' && action.endsWith('.cancel')
        ? copy('未提交取消请求')
        : undefined;
  return {
    status: summary || undefined,
    count: action.endsWith('.list') || action.endsWith('.jobs') ? 'records' : undefined,
    facts:
      action === 'print.pdf' ? attachmentCount(scope.total, '{{count}} 个 PDF 文件') : undefined
  };
};
