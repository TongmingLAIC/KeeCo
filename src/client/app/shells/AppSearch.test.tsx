import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { AppSearch } from './AppSearch';
const mocks = vi.hoisted(() => ({ login: vi.fn(), status: 'authenticated' }));
vi.mock('@keeco/shared/auth', () => ({ useAuth: () => ({ status: mocks.status }) }));
vi.mock('@keeco/shared/auth/authChallengeContext', () => ({
  useAuthChallenge: () => ({ requestLogin: mocks.login })
}));
vi.mock('../desktop/WorkspaceSearch', () => ({
  WorkspaceSearch: ({
    open,
    onClose,
    onLogin
  }: {
    open: boolean;
    onClose: () => void;
    onLogin: () => void;
  }) =>
    open ? (
      <div role="dialog" aria-label="统一搜索">
        <button onClick={onClose}>关闭</button>
        <button onClick={onLogin}>登录</button>
      </div>
    ) : null
}));
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});
it('delegates the legacy shell to the global search and retains its shortcut', () => {
  const onOpen = vi.fn(),
    onClose = vi.fn();
  const view = render(<AppSearch open={false} onOpen={onOpen} onClose={onClose} />);
  fireEvent.keyDown(window, { key: 'k', metaKey: true });
  expect(onOpen).toHaveBeenCalledOnce();
  view.rerender(<AppSearch open onOpen={onOpen} onClose={onClose} />);
  expect(screen.getAllByRole('dialog')).toHaveLength(1);
  fireEvent.click(screen.getByText('登录'));
  expect(mocks.login).toHaveBeenCalledWith('manual');
  expect(onClose).toHaveBeenCalledOnce();
});
