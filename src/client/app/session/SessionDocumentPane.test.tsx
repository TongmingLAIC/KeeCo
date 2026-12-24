import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { createMemoryRouter, Link, RouterProvider } from 'react-router-dom';
import { App } from '@keeco/components/basic';
import { SessionDocumentPane } from './SessionDocumentPane';

const state = vi.hoisted(() => ({
  office: {} as { officeDocumentId?: string; officeFile?: { documentId: string } },
  saveNow: vi.fn(async () => {})
}));
vi.mock('@keeco/plugins/documents/client/OfficePreview', () => ({
  useOfficePreview: () => state.office,
  OfficePreviewDock: () => null
}));
vi.mock('./DocumentCollaborationSync', () => ({
  useDocumentCollaborationSync: () => ({ ready: true, saveNow: state.saveNow })
}));
afterEach(() => {
  cleanup();
  state.office = {};
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});
function open() {
  const canLeaveWorkspace = vi.fn(async () => true);
  const router = createMemoryRouter(
    [
      {
        path: '/session',
        element: (
          <>
            <SessionDocumentPane editable canLeaveWorkspace={canLeaveWorkspace} />
            <Link to="/market">返回商店</Link>
          </>
        )
      },
      { path: '/market', element: <p>商店详情</p> }
    ],
    { initialEntries: ['/session'] }
  );
  render(
    <App>
      <RouterProvider router={router} />
    </App>
  );
  return { router, canLeaveWorkspace };
}
it('leaves a project with no office document without starting a document save', async () => {
  const { canLeaveWorkspace } = open();
  fireEvent.click(screen.getByText('返回商店'));
  await screen.findByText('商店详情');
  expect(canLeaveWorkspace).toHaveBeenCalledOnce();
  expect(state.saveNow).not.toHaveBeenCalled();
  expect(screen.queryByText('正在保存，完成后将切换页面…')).toBeNull();
});
it('leaves a read-only phone preview without saving but still checks other workspace tabs', async () => {
  vi.stubGlobal('__keecoNativeBridge', { request: vi.fn() });
  state.office = { officeFile: { documentId: 'preview' } };
  const { canLeaveWorkspace } = open();
  fireEvent.click(screen.getByText('返回商店'));
  await screen.findByText('商店详情');
  expect(canLeaveWorkspace).toHaveBeenCalledOnce();
  expect(state.saveNow).not.toHaveBeenCalled();
});
it.each(['officeDocumentId', 'officeFile'] as const)(
  'still flushes the actual %s before leaving',
  async (source) => {
    state.office =
      source === 'officeDocumentId'
        ? { officeDocumentId: 'original-document' }
        : { officeFile: { documentId: 'original-document' } };
    let finish!: () => void;
    state.saveNow.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        })
    );
    const { router } = open();
    fireEvent.click(screen.getByText('返回商店'));
    await waitFor(() => expect(state.saveNow).toHaveBeenCalledOnce());
    expect(router.state.location.pathname).toBe('/session');
    finish();
    await screen.findByText('商店详情');
  }
);
