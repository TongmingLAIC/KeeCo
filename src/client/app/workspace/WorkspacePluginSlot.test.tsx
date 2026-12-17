import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { expect, it, vi } from 'vitest';
import { capabilityMarks } from '@keeco/shared/assets/logos/capabilities';
import type { useWorkspacePluginEntries } from '../plugins/useWorkspacePluginEntries';
import { WorkspacePluginSlot } from './WorkspacePluginSlot';

type Entry = ReturnType<typeof useWorkspacePluginEntries>[number];
const state = vi.hoisted(() => ({ entries: [] as Entry[] }));
vi.mock('../plugins/useWorkspacePluginEntries', () => ({
  useWorkspacePluginEntries: () => state.entries
}));

const boards: Entry = {
  key: 'whiteboards',
  label: '白板',
  href: '/whiteboards',
  icon: '/icons/whiteboards.svg'
};
const meetings: Entry = { key: 'meetings', label: '会议记录', href: '/files/meetings' };

function Location() {
  const location = useLocation();
  return <output aria-label="当前位置">{location.pathname + location.search}</output>;
}

function show(entries: Entry[], beforeNavigate?: () => boolean) {
  state.entries = entries;
  render(
    <MemoryRouter initialEntries={['/files?q=doc']}>
      <WorkspacePluginSlot beforeNavigate={beforeNavigate} />
      <Location />
    </MemoryRouter>
  );
}

it('converts an open menu to a direct link and hides it as the market removes entries', async () => {
  state.entries = [boards, meetings];
  const { rerender } = render(<WorkspacePluginSlot />, { wrapper: MemoryRouter });
  fireEvent.click(screen.getByRole('button', { name: '插件快捷入口' }));
  await screen.findByRole('menu', { name: '插件快捷入口' });
  state.entries = [meetings];
  rerender(<WorkspacePluginSlot />);
  expect(screen.queryByRole('menu')).toBeNull();
  expect(screen.getByRole('link', { name: meetings.label }).getAttribute('href')).toBe(
    meetings.href
  );
  state.entries = [];
  rerender(<WorkspacePluginSlot />);
  expect(screen.queryByRole('link')).toBeNull();
  expect(screen.queryByRole('button')).toBeNull();
});

it.each([boards, meetings])(
  'opens a single $label entry directly after the navigation guard',
  (entry) => {
    const guard = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
    show([entry], guard);
    const shortcut = screen.getByRole('link', { name: entry.label });
    expect(shortcut.getAttribute('href')).toBe(entry.href);
    const icon = shortcut.querySelector('img')!;
    expect(icon.getAttribute('src')).toBe(entry.icon ?? capabilityMarks.plugin);
    if (entry.icon) {
      fireEvent.error(icon);
      expect(shortcut.querySelector('img')?.getAttribute('src')).toBe(capabilityMarks.plugin);
    }
    fireEvent.click(shortcut);
    expect(screen.getByLabelText('当前位置').textContent).toBe('/files?q=doc');
    fireEvent.click(shortcut);
    expect(screen.getByLabelText('当前位置').textContent).toBe(entry.href);
  }
);

it('uses one keyboard-accessible menu with full labels and preserves the chosen destination', async () => {
  const guard = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
  const targetEntry = {
    key: 'design',
    label: '白板 · 产品与设计团队每周需求评审和用户调研',
    href: '/whiteboards?id=design'
  };
  show([boards, meetings, targetEntry], guard);
  const trigger = screen.getByRole('button', { name: '插件快捷入口' });
  fireEvent.keyDown(trigger, { key: 'ArrowDown' });
  const menu = await screen.findByRole('menu', { name: '插件快捷入口' });
  const items = within(menu).getAllByRole('menuitem');
  expect(items.map((item) => item.textContent)).toEqual([
    boards.label,
    meetings.label,
    targetEntry.label
  ]);
  await waitFor(() => expect(document.activeElement).toBe(items[0]));
  fireEvent.keyDown(items[0], { key: 'ArrowDown' });
  expect(document.activeElement).toBe(items[1]);
  fireEvent.keyDown(items[1], { key: 'Escape' });
  expect(document.activeElement).toBe(trigger);
  expect(trigger.getAttribute('aria-expanded')).toBe('false');
  fireEvent.click(trigger);
  const target = await screen.findByRole('menuitem', { name: targetEntry.label });
  fireEvent.click(target);
  expect(screen.getByLabelText('当前位置').textContent).toBe('/files?q=doc');
  expect(trigger.getAttribute('aria-expanded')).toBe('true');
  fireEvent.keyDown(target, { key: ' ' });
  expect(screen.getByLabelText('当前位置').textContent).toBe(targetEntry.href);
  expect(trigger.getAttribute('aria-expanded')).toBe('false');
});
