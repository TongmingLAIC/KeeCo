import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { GuestAccessEmpty } from '@keeco/components/advanced/auth/GuestAccess';
import { AuthChallengeContext } from '@keeco/shared/auth/authChallengeContext';

const useAuth = vi.hoisted(() => vi.fn(() => ({ status: 'unauthenticated' })));
vi.mock('@keeco/shared/auth', () => ({ useAuth }));

it.each([
  ['page', '登录后查看项目', '登录 KeeCo'],
  ['rail', '登录后查看待办', '登录']
] as const)('opens sign-in in place from a guest %s on demand', (variant, description, label) => {
  const requestLogin = vi.fn();
  render(
    <AuthChallengeContext.Provider value={{ loginOpen: false, requestLogin, closeLogin: vi.fn() }}>
      <GuestAccessEmpty variant={variant} description={description} />
    </AuthChallengeContext.Provider>
  );

  expect(screen.getByText(description)).toBeTruthy();
  expect(requestLogin).not.toHaveBeenCalled();
  const action = screen.getByRole('button', { name: label });
  expect(action.getAttribute('aria-haspopup')).toBe('dialog');
  fireEvent.click(action);
  expect(requestLogin).toHaveBeenCalledExactlyOnceWith('manual');
});

it.each(['loading', 'authenticated'])('hides guest actions while %s', (status) => {
  useAuth.mockReturnValueOnce({ status });
  render(<GuestAccessEmpty description="登录后查看项目" />);
  expect(screen.queryByRole('button')).toBeNull();
});
