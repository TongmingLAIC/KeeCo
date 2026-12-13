import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ApiError } from './errors';
import { apiQuery } from './client';
import { isServiceUnavailable, onServiceRecovered } from './serviceAvailability';
import { LoadFailure, LoadFailureScope } from '../../components/basic/LoadFailure';
import { QueryState } from '../../components/basic/QueryState';
import { StatusNotice } from '../../components/basic/StatusNotice';
import { ServiceStatusNotice } from '../../components/basic/ServiceStatusNotice';
import { PageErrorBoundary } from '../../components/basic/PageErrorBoundary';

function MissingModule(): never {
  throw new Error('Failed to fetch dynamically imported module: /assets/page.js');
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('states one outage once, keeps the interrupted surfaces quiet and reads again on recovery', async () => {
  let up = false;
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      if (!up) throw new TypeError('Failed to fetch');
      return new Response('{}', { headers: { 'content-type': 'application/json' } });
    })
  );
  const read = apiQuery('/api/v1/things').catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(31000);
  const error = (await read) as ApiError;
  expect(error.status).toBe(0);
  expect(isServiceUnavailable()).toBe(true);

  const retry = vi.fn();
  const recovered = vi.fn();
  const release = onServiceRecovered(recovered);
  render(
    <LoadFailureScope>
      <ServiceStatusNotice />
      <LoadFailure title="目录读取失败" onRetry={retry} />
      <StatusNotice tone="error">{error.message}</StatusNotice>
      <StatusNotice tone="error">名称已被使用</StatusNotice>
      <PageErrorBoundary>
        <MissingModule />
      </PageErrorBoundary>
      <QueryState isLoading={false} error={error} data={undefined} isEmpty={() => true}>
        {() => null}
      </QueryState>
    </LoadFailureScope>
  );
  expect(screen.getByText('无法连接服务，正在重新连接。')).toBeTruthy();
  expect(screen.getAllByRole('alert').map((item) => item.textContent)).toEqual(['名称已被使用']);
  expect(screen.getByText('等待服务恢复')).toBeTruthy();

  up = true;
  await act(() => vi.advanceTimersByTimeAsync(16000));
  expect(isServiceUnavailable()).toBe(false);
  expect(recovered).toHaveBeenCalledOnce();
  expect(retry).toHaveBeenCalled();
  expect(screen.queryByText(/无法连接服务，/)).toBeNull();
  expect(screen.getByRole('button', { name: /重新加载页面/ })).toBeTruthy();
  expect(screen.queryByText('页面加载出错')).toBeNull();
  release();
});

it('does not treat an application answer as an outage', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response('{"error":{"code":"plugin_unavailable","message":"x"}}', {
          status: 409,
          headers: { 'content-type': 'application/json' }
        })
    )
  );
  await apiQuery('/api/v1/things').catch(() => {});
  await vi.advanceTimersByTimeAsync(5000);
  expect(isServiceUnavailable()).toBe(false);
});
