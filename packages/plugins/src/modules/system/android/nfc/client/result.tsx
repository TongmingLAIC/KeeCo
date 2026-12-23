import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import type { Value } from '../../../../../libraries/devices/client/DeviceControls';

export function tagResult(data: Value<'nfcTag.write'>) {
  const written = copy(data.kind === 'url' ? '已写入链接并回读核实。' : '已写入文字并回读核实。');
  return data.replaced ? written + ' ' + copy('原有内容已替换。') : written;
}
