import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { HomeRequestsMetric, HomeTrendPanel, homeUsageFigures } from './ConsoleHomeAnalysis';
import { getRecentDays } from './analysisTimeRange';

afterEach(cleanup);

it('keeps denied usage inside its own panels and offers a retry', () => {
  const retry = vi.fn();
  const figures = homeUsageFigures({
    range: getRecentDays(7),
    loading: false,
    denied: true,
    onRetry: retry
  });
  render(
    <MemoryRouter>
      <HomeRequestsMetric figures={figures} />
      <HomeTrendPanel figures={figures} link={() => undefined} emptyDescription="" />
    </MemoryRouter>
  );
  expect(screen.getByText('无权查看用量', { selector: '.keeco-metric-card *' })).toBeTruthy();
  expect(screen.getByRole('heading', { name: '无权查看用量' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  expect(retry).toHaveBeenCalledOnce();
});
