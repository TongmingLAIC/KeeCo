import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { ConfigProvider, Modal } from '@keeco/components/basic';
import { defaultProjectAppearance, type ProjectAppearance } from '@keeco/contracts';
import { ProjectAppearancePicker, ProjectMark } from './ProjectAppearance';

afterEach(cleanup);

it('renders a custom project mark in either disclosure state', () => {
  const appearance = { kind: 'icon', value: 'globe', color: 'red' } as const;
  const { container, rerender } = render(<ProjectMark appearance={appearance} state="expanded" />);
  const globe = '[data-project-color="red"] svg.lucide-globe';
  expect(container.querySelector(globe)).toBeTruthy();
  rerender(<ProjectMark appearance={appearance} state="collapsed" />);
  expect(container.querySelector(globe)).toBeTruthy();
});

function Harness({ onCancel = () => {} }: { onCancel?: () => void }) {
  const [appearance, setAppearance] = useState<ProjectAppearance>(defaultProjectAppearance);
  return (
    <ConfigProvider theme={{ token: { motion: false } }}>
      <Modal open title="创建项目" onCancel={onCancel}>
        <ProjectAppearancePicker value={appearance} onChange={setAppearance} />
        <output data-testid="appearance">{JSON.stringify(appearance)}</output>
      </Modal>
    </ConfigProvider>
  );
}

it('searches icons, keeps color selections and restores focus after choosing', async () => {
  render(<Harness />);
  fireEvent.click(screen.getByRole('button', { name: '选择项目图标和颜色' }));
  fireEvent.click(await screen.findByRole('button', { name: '紫色' }));
  fireEvent.change(screen.getByRole('textbox', { name: '搜索图标或表情' }), {
    target: { value: 'rocket' }
  });
  fireEvent.click(screen.getByRole('button', { name: '火箭' }));
  await waitFor(() => expect(screen.queryByRole('textbox', { name: '搜索图标或表情' })).toBeNull());
  expect(JSON.parse(screen.getByTestId('appearance').textContent!)).toEqual({
    kind: 'icon',
    value: 'rocket',
    color: 'purple'
  });
  expect(document.activeElement).toBe(screen.getByRole('button', { name: '选择项目图标和颜色' }));
  fireEvent.click(screen.getByRole('button', { name: '选择项目图标和颜色' }));
  expect((await screen.findByRole('button', { name: '紫色' })).getAttribute('aria-pressed')).toBe(
    'true'
  );
  expect(screen.getByRole('button', { name: '火箭' }).getAttribute('aria-pressed')).toBe('true');
});

it('keeps a filled icon with later color and symbol choices', async () => {
  render(<Harness />);
  fireEvent.click(screen.getByRole('button', { name: '选择项目图标和颜色' }));
  fireEvent.click(await screen.findByRole('checkbox', { name: '填充' }));
  expect((screen.getByRole('checkbox', { name: '填充' }) as HTMLInputElement).checked).toBe(true);
  expect(JSON.parse(screen.getByTestId('appearance').textContent!)).toEqual({
    kind: 'icon',
    value: 'folder',
    color: 'default',
    filled: true
  });
  fireEvent.click(screen.getByRole('button', { name: '蓝色' }));
  fireEvent.click(screen.getByRole('button', { name: '代码' }));
  await waitFor(() => expect(screen.queryByRole('checkbox', { name: '填充' })).toBeNull());
  expect(JSON.parse(screen.getByTestId('appearance').textContent!)).toEqual({
    kind: 'icon',
    value: 'code',
    color: 'blue',
    filled: true
  });
  expect(
    screen
      .getByRole('button', { name: '选择项目图标和颜色' })
      .querySelector('[data-project-fill="filled"][data-project-symbol="code"]')
  ).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '选择项目图标和颜色' }));
  fireEvent.click(await screen.findByRole('checkbox', { name: '填充' }));
  expect(JSON.parse(screen.getByTestId('appearance').textContent!)).toEqual({
    kind: 'icon',
    value: 'code',
    color: 'blue'
  });
});

it('supports emoji and reset, and consumes Escape without dismissing the project', async () => {
  const onCancel = vi.fn();
  render(<Harness onCancel={onCancel} />);
  fireEvent.click(screen.getByRole('button', { name: '选择项目图标和颜色' }));
  fireEvent.click(await screen.findByRole('tab', { name: '表情符号' }));
  fireEvent.change(screen.getByRole('textbox', { name: '搜索图标或表情' }), {
    target: { value: '不存在的表情' }
  });
  expect(screen.getByText('没有匹配的图标或表情').closest('[role]')?.getAttribute('role')).toBe(
    'status'
  );
  fireEvent.change(screen.getByRole('textbox', { name: '搜索图标或表情' }), {
    target: { value: '火箭' }
  });
  fireEvent.click(
    within(screen.getByRole('group', { name: '表情符号' })).getByRole('button', { name: '火箭' })
  );
  expect(JSON.parse(screen.getByTestId('appearance').textContent!)).toEqual({
    kind: 'emoji',
    value: '🚀',
    color: 'default'
  });
  fireEvent.click(screen.getByRole('button', { name: '选择项目图标和颜色' }));
  fireEvent.keyDown(await screen.findByRole('textbox', { name: '搜索图标或表情' }), {
    key: 'Escape'
  });
  expect(onCancel).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '选择项目图标和颜色' }));
  fireEvent.click(await screen.findByRole('button', { name: '恢复默认图标' }));
  expect(JSON.parse(screen.getByTestId('appearance').textContent!)).toEqual(
    defaultProjectAppearance
  );
});
