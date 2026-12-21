import {
  type DeviceReceipts,
  type ReceiptRenderer,
  type ReceiptFact
} from '@keeco/shared/pluginUI/deviceReceipt';

const scale: ReceiptRenderer = ({ action, scope }) => {
  const facts: ReceiptFact[] = [];
  if (action === 'magnifier.set' && typeof scope.requestedScale === 'number')
    facts.push(['请求倍率', scope.requestedScale + '×']);
  if (typeof scope.actualScale === 'number') facts.push(['实际倍率', scope.actualScale + '×']);
  return { facts };
};

export default { 'magnifier.set': scale, 'magnifier.reset': scale } satisfies DeviceReceipts;
