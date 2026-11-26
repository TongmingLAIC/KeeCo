import { SessionPptToolbarScope } from './officeViewState';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useOfficePptToolbarPreference } from './officePptToolbarPreference';

function Toolbar() {
  const { toolbarHidden, toolbarMode, setToolbarHidden, setToolbarMode } =
    useOfficePptToolbarPreference();
  return (
    <>
      <output>{`${toolbarHidden ? 'hidden' : 'visible'}:${toolbarMode}`}</output>
      <button onClick={() => setToolbarHidden(!toolbarHidden)}>toggle</button>
      <button onClick={() => setToolbarMode('compact')}>compact</button>
    </>
  );
}
function open(scope?: string) {
  return render(
    <SessionPptToolbarScope.Provider value={scope}>
      <Toolbar />
    </SessionPptToolbarScope.Provider>
  );
}
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});

it('starts session presentations hidden and restores explicit visibility and mode across opens', () => {
  const first = open('account-a');
  expect(screen.getByText('hidden:professional')).toBeTruthy();
  fireEvent.click(screen.getByText('toggle'));
  fireEvent.click(screen.getByText('compact'));
  first.unmount();
  const second = open('account-a');
  expect(screen.getByText('visible:compact')).toBeTruthy();
  fireEvent.click(screen.getByText('toggle'));
  second.unmount();
  open('account-a');
  expect(screen.getByText('hidden:compact')).toBeTruthy();
});
it('isolates accounts and leaves non-session editors expanded', () => {
  const first = open('account-a');
  fireEvent.click(screen.getByText('toggle'));
  first.unmount();
  const second = open('account-b');
  expect(screen.getByText('hidden:professional')).toBeTruthy();
  second.unmount();
  open();
  expect(screen.getByText('visible:professional')).toBeTruthy();
});
it('recovers from invalid storage and permits local changes when persistence fails', () => {
  localStorage.setItem('keeco.session-ppt-toolbar.v1:account-a', '{invalid');
  open('account-a');
  expect(screen.getByText('hidden:professional')).toBeTruthy();
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new Error('unavailable');
  });
  fireEvent.click(screen.getByText('toggle'));
  expect(screen.getByText('visible:professional')).toBeTruthy();
});
