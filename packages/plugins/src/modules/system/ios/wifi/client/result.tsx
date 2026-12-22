import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';

export function joinResult(join: unknown) {
  if (join === 'verified') return copy('已核实连接到指定网络。');
  if (join === 'submitted') return copy('已提交临时加入请求，尚未核实是否连接到指定网络。');
  if (join === 'alreadyAssociated') return copy('系统报告此前已连接，尚未重新核实。');
}
