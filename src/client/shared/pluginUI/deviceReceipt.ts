import type { MobileDeviceAction, MobileOperationReceipt } from '@keeco/contracts/mobile-device';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';

export type ReceiptFact = [label: string, value: string];
export type ReceiptView = {
  status?: string;
  facts?: ReceiptFact[];
  count?: 'files' | 'records';
};
export type ReceiptRenderer = (args: {
  action: string;
  status: MobileOperationReceipt['status'];
  platform: MobileOperationReceipt['platform'];
  failureCode?: string;
  jobState?: MobileOperationReceipt['jobState'];
  scope: Record<string, unknown>;
  count: number;
}) => ReceiptView | undefined;
export type DeviceReceipts = Partial<Record<MobileDeviceAction, ReceiptRenderer>>;

export const recordCount: ReceiptRenderer = () => ({ count: 'records' });
export const fileCount: ReceiptRenderer = ({ status }) =>
  status === 'completed' ? { count: 'files' } : undefined;
export const opened =
  (label: string): ReceiptRenderer =>
  ({ status }) =>
    status === 'opened' ? { status: copy(label) } : undefined;
