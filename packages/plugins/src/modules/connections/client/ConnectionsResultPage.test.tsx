import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import ConnectionsResultPage from './ConnectionsResultPage';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function renderAt(path: string) {
  const locationTracker = vi.fn();
  function LocationProbe() {
    locationTracker(useLocation().pathname);
    return null;
  }
  const view = render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/connections/result" element={<ConnectionsResultPage />} />
        <Route path="/settings/capabilities/plugins" element={<LocationProbe />} />
      </Routes>
    </MemoryRouter>
  );
  return { view, locationTracker };
}

it('shows the failure outcome with a way back to connection settings', () => {
  renderAt('/connections/result?error=access_denied');
  expect(screen.getByRole('heading', { name: '连接未完成' })).toBeTruthy();
  expect(screen.getByText('请返回发起授权的插件重试。')).toBeTruthy();
  fireEvent.click(screen.getByRole('link', { name: '打开插件管理' }));
  expect(screen.queryByRole('heading', { name: '连接未完成' })).toBeNull();
});

it('confirms a completed connection', () => {
  renderAt('/connections/result?state=connected');
  expect(screen.getByRole('heading', { name: '已连接' })).toBeTruthy();
  expect(screen.getByText('请返回插件查看已授权的账号。')).toBeTruthy();
});

it('does not navigate away before a result is confirmed', async () => {
  const { locationTracker } = renderAt('/connections/result');
  expect(screen.getByRole('heading', { name: '授权结果尚未确认' })).toBeTruthy();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(5000);
  });
  expect(locationTracker).not.toHaveBeenCalled();
  expect(screen.getByRole('heading', { name: '授权结果尚未确认' })).toBeTruthy();
});
