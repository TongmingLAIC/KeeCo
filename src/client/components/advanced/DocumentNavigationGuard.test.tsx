import { Activity, useState } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { createMemoryRouter, Link, Navigate, RouterProvider } from 'react-router-dom';
import { DocumentNavigationGuard } from './DocumentNavigationGuard';
import { App } from '@keeco/components/basic';

afterEach(cleanup);

function setup(canLeave: () => boolean | Promise<boolean>, flush: () => Promise<void>) {
  const router = createMemoryRouter(
    [
      {
        path: '/document',
        element: (
          <>
            <DocumentNavigationGuard active canLeave={canLeave} flush={flush} />
            <Link to="/next">离开</Link>
          </>
        )
      },
      { path: '/next', element: <p>目标页面</p> }
    ],
    { initialEntries: ['/document'] }
  );
  render(
    <App>
      <RouterProvider router={router} />
    </App>
  );
  return router;
}

it('keeps the editor open when the human cancels the unsaved-change prompt', async () => {
  const flush = vi.fn(async () => {});
  const canLeave = vi.fn(() => false);
  const router = setup(canLeave, flush);
  fireEvent.click(screen.getByText('离开'));
  await waitFor(() => expect(canLeave).toHaveBeenCalled());
  expect(router.state.location.pathname).toBe('/document');
  expect(flush).not.toHaveBeenCalled();
});

it('waits for review notes to save before leaving the document', async () => {
  let resolve!: () => void;
  const flush = vi.fn(
    () =>
      new Promise<void>((done) => {
        resolve = done;
      })
  );
  const router = setup(() => true, flush);
  fireEvent.click(screen.getByText('离开'));
  await waitFor(() => expect(flush).toHaveBeenCalled());
  await screen.findByText('正在保存，完成后将切换页面…');
  expect(router.state.location.pathname).toBe('/document');
  resolve();
  await screen.findByText('目标页面');
});

it('keeps the document open if saving review notes fails', async () => {
  const router = setup(
    () => true,
    async () => {
      throw new Error('offline');
    }
  );
  fireEvent.click(screen.getByText('离开'));
  await screen.findByText('未能完成页面切换，当前内容已保留，请重试。');
  await waitFor(() =>
    expect(
      [...router.state.blockers.values()].every((blocker) => blocker.state === 'unblocked')
    ).toBe(true)
  );
  expect(router.state.location.pathname).toBe('/document');
});

it('waits for asynchronous confirmation before allowing navigation', async () => {
  let resolve!: (value: boolean) => void;
  const flush = vi.fn(async () => {});
  const router = setup(
    () =>
      new Promise<boolean>((done) => {
        resolve = done;
      }),
    flush
  );
  fireEvent.click(screen.getByText('离开'));
  await waitFor(() => expect(resolve).toBeTypeOf('function'));
  expect(router.state.location.pathname).toBe('/document');
  expect(flush).not.toHaveBeenCalled();
  resolve(false);
  await waitFor(() =>
    expect([...router.state.blockers.values()].every((b) => b.state === 'unblocked')).toBe(true)
  );
  expect(router.state.location.pathname).toBe('/document');
});

it('does not retain an orphan blocker after a kept page hides, resumes, and redirects', async () => {
  function KeptPage() {
    const [visible, setVisible] = useState(true);
    return (
      <>
        <button onClick={() => setVisible((value) => !value)}>切换前后台</button>
        <Activity mode={visible ? 'visible' : 'hidden'}>
          <DocumentNavigationGuard active canLeave={() => true} />
          <Link to="/redirect">打开考拉</Link>
        </Activity>
      </>
    );
  }
  const router = createMemoryRouter(
    [
      { path: '/kept', element: <KeptPage /> },
      { path: '/redirect', element: <Navigate to="/final" replace /> },
      { path: '/final', element: <p>原会议</p> }
    ],
    { initialEntries: ['/kept'] }
  );
  render(
    <App>
      <RouterProvider router={router} />
    </App>
  );
  fireEvent.click(screen.getByText('切换前后台'));
  fireEvent.click(screen.getByText('切换前后台'));
  fireEvent.click(screen.getByText('打开考拉'));
  await screen.findByText('原会议');
  expect(router.state.location.pathname).toBe('/final');
  expect(router.state.blockers.size).toBe(0);
});
