import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import '../../app/plugins/permissionSlots';
import { afterEach, expect, it, vi } from 'vitest';

import { AgentInputComposer as Composer, type AgentInputComposerProps } from './AgentInputComposer';
import { RecordingTestHost } from '../../../../packages/plugins/src/modules/speech/client/RecordingTestHost';
function AgentInputComposer(props: AgentInputComposerProps) {
  return (
    <RecordingTestHost>
      <Composer {...props} />
    </RecordingTestHost>
  );
}
import { Activity } from 'react';

afterEach(cleanup);

it('removes permission portals when the retained composer is hidden and returns with its draft', async () => {
  const content = (
    <AgentInputComposer
      value="保留草稿"
      onValueChange={() => undefined}
      onSubmit={() => undefined}
    />
  );
  const view = render(<Activity mode="visible">{content}</Activity>);
  fireEvent.click(screen.getByRole('button', { name: '选择执行权限' }));
  await screen.findByRole('menu', { name: '执行权限' });
  view.rerender(<Activity mode="hidden">{content}</Activity>);
  expect(screen.queryByRole('menu', { name: '执行权限' })).toBeNull();
  view.rerender(<Activity mode="visible">{content}</Activity>);
  expect(screen.queryByRole('menu', { name: '执行权限' })).toBeNull();
  expect((screen.getByRole('textbox', { name: '消息输入' }) as HTMLTextAreaElement).value).toBe(
    '保留草稿'
  );
  fireEvent.click(screen.getByRole('button', { name: '选择执行权限' }));
  expect(await screen.findByRole('menu', { name: '执行权限' })).toBeTruthy();
});

// UI callbacks only. No speech/model adapter is installed or replaced in this suite.
it('offers plugin actions from one microphone menu and preserves the unsent message', async () => {
  const first = vi.fn();
  const second = vi.fn();
  const change = vi.fn();
  render(
    <AgentInputComposer
      value="保留我的草稿"
      onValueChange={change}
      onSubmit={() => undefined}
      slotActions={[
        { id: 'notes', label: '录制笔记', onExecute: first },
        { id: 'translation', label: '实时翻译', onExecute: second }
      ]}
      slotActionsLabel="语音操作"
    />
  );
  fireEvent.click(await screen.findByRole('button', { name: '语音操作' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '实时翻译' }));
  expect(second).toHaveBeenCalledOnce();
  expect(first).not.toHaveBeenCalled();
  expect(change).not.toHaveBeenCalled();
  expect((screen.getByRole('textbox', { name: '消息输入' }) as HTMLTextAreaElement).value).toBe(
    '保留我的草稿'
  );
});

it('explains unavailable menu choices without adding a settings entry', async () => {
  const blocked = vi.fn();
  const settings = vi.fn();
  render(
    <AgentInputComposer
      value="草稿"
      onValueChange={() => undefined}
      onSubmit={() => undefined}
      slotActions={[
        { id: 'notes', label: '录制笔记', disabledReason: '尚未连接', onExecute: blocked }
      ]}
      slotDisabledReason="麦克风正在使用"
      slotActionsLabel="语音操作"
      onConfigureActions={settings}
    />
  );
  fireEvent.click(await screen.findByRole('button', { name: '语音操作' }));
  const action = await screen.findByRole('menuitem', { name: '录制笔记' });
  expect(action.getAttribute('aria-disabled')).toBe('true');
  fireEvent.click(action);
  expect(blocked).not.toHaveBeenCalled();
  expect(screen.getByRole('menuitem', { name: '语音输入' }).getAttribute('aria-disabled')).toBe(
    'true'
  );
  expect(screen.queryByText('语音与录制设置')).toBeNull();
  expect(settings).not.toHaveBeenCalled();
});
