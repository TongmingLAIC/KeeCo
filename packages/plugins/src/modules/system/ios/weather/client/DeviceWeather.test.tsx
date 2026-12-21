import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { DeviceWeather } from './DeviceWeather';

afterEach(cleanup);
const data = {
  place: '新加坡',
  capturedAt: '2026-12-16T03:00:00.000Z',
  current: { condition: '阵雨', temperatureC: 29 },
  days: [{ date: '2026-12-16', condition: '阵雨', highC: 31, lowC: 26 }],
  attribution: { name: '天气服务', url: 'https://example.org/forecast' }
};

it('renders the weather provider with the validated forecast', async () => {
  render(<DeviceWeather result={{ value: { status: 'completed', data } }} />);
  fireEvent.click(screen.getByRole('button', { name: '天气详情' }));
  expect((await screen.findByRole('link', { name: '天气服务' })).getAttribute('href')).toBe(
    data.attribution.url
  );
  expect(screen.getByText(/新加坡 29°C/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '返回会话' }));
});
it('rejects untrusted attribution and incomplete reads', () => {
  const { rerender } = render(<DeviceWeather result={{ status: 'failed', data }} />);
  expect(screen.queryByRole('button')).toBeNull();
  rerender(
    <DeviceWeather
      result={{
        status: 'completed',
        data: { ...data, attribution: { name: '天气服务', url: 'javascript:void(0)' } }
      }}
    />
  );
  expect(screen.queryByRole('button')).toBeNull();
});
