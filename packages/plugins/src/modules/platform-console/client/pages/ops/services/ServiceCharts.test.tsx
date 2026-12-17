import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { MetricCardGroup } from './ServiceCharts';

it('keeps service icons and chart actions tied to the metric when the order changes', () => {
  const onSelect = vi.fn();
  const metrics = [
    { key: 'disk', title: '磁盘使用率', group: 'main', unit: '%' },
    { key: 'cpu', title: 'CPU 使用率', group: 'main', unit: '%' },
    { key: 'mem', title: '内存使用率', group: 'main', unit: '%' }
  ] as const;
  render(<MetricCardGroup metrics={[...metrics]} loading={false} onSelect={onSelect} />);
  const card = (title: string) => screen.getByRole('button', { name: '放大查看 ' + title });
  expect(card('磁盘使用率').querySelector('.lucide-hard-drive')).toBeTruthy();
  expect(card('CPU 使用率').querySelector('.lucide-cpu')).toBeTruthy();
  expect(card('内存使用率').querySelector('.lucide-memory-stick')).toBeTruthy();
  fireEvent.click(card('CPU 使用率'));
  expect(onSelect).toHaveBeenCalledWith(metrics[1]);
});
