import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { HomeNavigation } from '@keeco/shared/pluginUI/workspaceChrome';
import { MobileReturnHome } from './MobileReturnHome';

afterEach(cleanup);

it('respects the navigation guard and restores the selected home device', () => {
  function Location() {
    const { pathname, search } = useLocation();
    return <output>{pathname + search}</output>;
  }
  const beforeNavigate = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
  render(
    <MemoryRouter initialEntries={['/knowledge']}>
      <HomeNavigation.Provider value={{ href: '/?homeDevice=mac', beforeNavigate }}>
        <MobileReturnHome />
      </HomeNavigation.Provider>
      <Location />
    </MemoryRouter>
  );
  const button = screen.getByRole('button', { name: '返回首页' });
  fireEvent.click(button);
  expect(screen.getByText('/knowledge')).toBeTruthy();
  fireEvent.click(button);
  expect(screen.getByText('/?homeDevice=mac')).toBeTruthy();
});
