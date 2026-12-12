import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { expect, it, vi } from 'vitest';
import ExchangeRatesPage from './ExchangeRatesPage';
import { displayRate } from './exchangeRateRecords';
import type { ExchangeRateRecord } from './exchangeRateRecords';

const state = vi.hoisted(() => ({
  data: undefined as
    | undefined
    | {
        data: ExchangeRateRecord[];
        pagination: { current: number; pageSize: number; total: number };
      },
  error: null as Error | null,
  isFetching: false,
  refetch: vi.fn()
}));
vi.mock('./exchangeRateRecords', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./exchangeRateRecords')>()),
  useExchangeRateRecords: () => state
}));
const open = () =>
  render(
    <MemoryRouter initialEntries={['/console/exchange-rates?tid=enterprise']}>
      <ExchangeRatesPage />
    </MemoryRouter>
  );

it('retains the last page on refresh failure, including exact small rates and the real total', () => {
  state.data = {
    data: [
      {
        baseCurrency: 'EUR',
        quoteCurrency: 'USD',
        rateDate: '2026-11-01',
        rate: 0.000000002,
        rateDecimal: '0.000000002000',
        source: 'ledger'
      }
    ],
    pagination: { current: 51, pageSize: 20, total: 1001 }
  };
  state.error = new Error('连接中断');
  open();
  expect(screen.getByRole('alert').textContent).toContain('上次读取');
  expect(screen.getByText('0.000000002')).toBeTruthy();
  expect(screen.getByText('共 1001 条')).toBeTruthy();
  expect(screen.queryByRole('button', { name: /同步/ })).toBeNull();
  expect(screen.getByRole('button', { name: '下一页' }).hasAttribute('disabled')).toBe(true);
  expect(screen.getByRole('button', { name: '上一页' }).hasAttribute('disabled')).toBe(false);
  expect(displayRate('7.020000000000')).toBe('7.020000');
});

it('keeps initial failure distinct from no records and allows retry', () => {
  state.data = undefined;
  state.error = new Error('读取失败');
  open();
  expect(screen.getByRole('alert').textContent).toContain('读取失败');
  expect(screen.queryByText('尚无汇率')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  expect(state.refetch).toHaveBeenCalledTimes(1);
});

it('offers a way back when the requested page no longer has records', () => {
  state.data = { data: [], pagination: { current: 4, pageSize: 20, total: 23 } };
  state.error = null;
  render(
    <MemoryRouter initialEntries={['/console/exchange-rates?tid=enterprise&page=4']}>
      <ExchangeRatesPage />
    </MemoryRouter>
  );
  expect(screen.getByText('这一页没有汇率记录')).toBeTruthy();
  expect(screen.getByRole('button', { name: '回到第一页' })).toBeTruthy();
});
