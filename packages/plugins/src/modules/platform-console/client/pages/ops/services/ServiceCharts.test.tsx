import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { ChartCanvas } from '@keeco/components/advanced/ChartCanvas';
import collectionIcon from './collection.svg';
import { MetricCardGroup, ServiceTrend } from './ServiceCharts';

vi.mock('@keeco/components/advanced/ChartCanvas', () => ({ ChartCanvas: vi.fn(() => null) }));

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

it('uses the host metric illustrations and switches the enlarged trend', () => {
  const onSelect = vi.fn();
  const metrics = [
    { key: 'mem', title: '内存使用率', group: 'main', unit: '%' },
    { key: 'cpu', title: 'CPU 使用率', group: 'main', unit: '%' }
  ] as const;
  render(
    <MetricCardGroup metrics={[...metrics]} active="cpu" loading={false} onSelect={onSelect} />
  );
  const card = screen.getByRole('button', { name: '切换至 内存使用率' });
  expect(card.querySelector('img')?.getAttribute('src')).toBe(collectionIcon);
  fireEvent.click(card);
  expect(onSelect).toHaveBeenCalledWith(metrics[0]);
});

it('keeps the requested time window when the host has only one sample', () => {
  const to = 1_800_000_000;
  render(
    <ServiceTrend
      metric={{ key: 'mem', title: '内存使用率', group: 'main', unit: '%' }}
      points={[{ t: to - 10, v: 52 }]}
      from={to - 3600}
      to={to}
      relative
      loading={false}
    />
  );
  const option = vi.mocked(ChartCanvas).mock.calls.at(-1)?.[0].option;
  expect(option?.xAxis).toMatchObject({ min: (to - 3600) * 1000, max: to * 1000 });
});
