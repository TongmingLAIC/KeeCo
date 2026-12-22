import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';

export function saveResult(outcome: unknown, target: unknown) {
  if (outcome !== 'saved' && outcome !== 'exists') return;
  const saved = copy(outcome === 'saved' ? '系统已保存网络。' : '系统中已有该网络。');
  const checked = copy(
    target === 'matched'
      ? '已核实连接到指定网络。'
      : target === 'different'
        ? '当前连接的是其他网络。'
        : '未核实是否连接到指定网络。'
  );
  return saved + ' ' + checked;
}
