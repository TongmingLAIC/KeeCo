import { ComposerCommandCatalog } from './ComposerCommandCatalog';
import { registerPermissionViews } from '@keeco/plugins/permission-control/client';
import { setPermissionSlotViews } from '@keeco/shared/pluginUI/permissionControlSlots';

setPermissionSlotViews(registerPermissionViews);
import { App } from '@keeco/components/basic';
import { useState } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { AgentInputComposer, type AgentInputComposerProps } from './AgentInputComposer';
import {
  MobileComposerDraftTarget,
  MobileHomeComposerContext
} from '../mobile/MobileHomeComposerContext';

vi.mock('../../shared/hooks/useMobileForm', () => ({ useMobileForm: () => true }));
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
const base: AgentInputComposerProps = { value: '', onValueChange: vi.fn(), onSubmit: vi.fn() };
const mobileSession = (props: Partial<AgentInputComposerProps>) => (
  <MobileHomeComposerContext value>
    {view({ actionLayout: 'single', ...props })}
  </MobileHomeComposerContext>
);
const view = (props: Partial<AgentInputComposerProps> = {}) => (
  <App>
    <ComposerCommandCatalog
      commands={[
        {
          id: 'plan',
          command: '/plan',
          name: '计划',
          description: '先制定方案',
          plugin: 'test-plan',
          version: '1',
          action: { type: 'task-mode', mode: 'plan' }
        },
        {
          id: 'permission',
          command: '/permission',
          name: '权限',
          description: '调整批准方式',
          plugin: 'test-permission',
          version: '1',
          action: { type: 'permission' }
        }
      ]}
    >
      <AgentInputComposer {...base} {...props} />
    </ComposerCommandCatalog>
  </App>
);

it('expands the single-line homepage input for editing and keeps options visible with a draft', () => {
  const home = (value: string) => (
    <MobileHomeComposerContext value="home">{view({ value })}</MobileHomeComposerContext>
  );
  const result = render(home(''));
  const field = screen.getByRole('textbox', { name: '消息输入' });
  const options = () => screen.queryByRole('button', { name: '配置模型与执行偏好' });
  expect(options()).toBeNull();
  act(() => field.focus());
  expect(options()).toBeTruthy();
  act(() => field.blur());
  expect(options()).toBeNull();
  result.rerender(home('回头再写'));
  expect(options()).toBeTruthy();
});

it('keeps the session toolbar available before editing and after focus leaves the draft', () => {
  const meter = <button>上下文统计</button>;
  const view = render(mobileSession({ usageMeter: meter, value: '保留草稿' }));
  const field = screen.getByRole('textbox', { name: '消息输入' });
  const trigger = screen.getByRole('button', { name: '上下文统计' });
  const model = screen.getByRole('button', { name: '配置模型与执行偏好' });
  expect(model.textContent).toBe('');
  expect(model.querySelector('.mobile-home-composer-model')).toBeTruthy();
  const permission = screen.getByRole('button', { name: '选择执行权限' });
  act(() => field.focus());
  act(() => field.blur());
  view.rerender(
    mobileSession({ usageMeter: meter, execution: { busy: true, stop: { onAction: vi.fn() } } })
  );
  expect(screen.getByRole('button', { name: '上下文统计' })).toBe(trigger);
  expect(screen.getByRole('button', { name: '配置模型与执行偏好' })).toBe(model);
  expect(screen.getByRole('button', { name: '选择执行权限' })).toBe(permission);
  expect(screen.getByRole('button', { name: '停止生成' })).toBeTruthy();
});

it('opens the native file selection from the shared menu without changing the draft', () => {
  const selectFiles = vi.fn();
  render(view({ value: '保留草稿', onFilesSelected: vi.fn(), onSelectFiles: selectFiles }));
  fireEvent.click(screen.getByRole('button', { name: '打开扩展菜单' }));
  fireEvent.click(screen.getByRole('option', { name: '文件' }));
  expect(selectFiles).toHaveBeenCalledOnce();
  expect((screen.getByRole('textbox', { name: '消息输入' }) as HTMLTextAreaElement).value).toBe(
    '保留草稿'
  );
  expect(screen.queryByRole('listbox', { name: '添加内容' })).toBeNull();
});

it.each(['full', 'single'] as const)('expands %s controls only while editing', (actionLayout) => {
  const { container } = render(view({ actionLayout }));
  const input = screen.getByRole('textbox', { name: '消息输入' });
  const composer = container.querySelector('.agent-input-composer')!;
  expect(composer.hasAttribute('data-mobile-expanded')).toBe(false);
  expect(screen.queryByRole('button', { name: '配置模型与执行偏好' })).toBeNull();
  act(() => input.focus());
  expect(composer.hasAttribute('data-mobile-expanded')).toBe(true);
  const model = screen.getByRole('button', { name: '配置模型与执行偏好' });
  expect(model.textContent).toBe('');
  // Mouse focus must not dismiss the keyboard before the synthesized tap click.
  expect(fireEvent.mouseDown(model)).toBe(false);
  fireEvent.click(model);
  expect(screen.getByRole('menu', { name: '任务偏好' })).toBeTruthy();
  act(() => model.focus());
  expect(composer.hasAttribute('data-mobile-expanded')).toBe(true);
  fireEvent.keyDown(model, { key: 'Escape' });
  expect(document.activeElement).toBe(input);
  expect(composer.hasAttribute('data-mobile-expanded')).toBe(true);
  act(() => input.blur());
  expect(composer.hasAttribute('data-mobile-expanded')).toBe(false);
});

it('keeps a remote composer on one row when it has no editing options', () => {
  const { container } = render(
    view({
      actionLayout: 'single',
      submitLabel: '发送',
      value: '远程会话草稿',
      features: { permission: false, model: false, extensions: false, pluginActions: false }
    })
  );
  const input = screen.getByRole('textbox', { name: '消息输入' }) as HTMLTextAreaElement;
  act(() => input.focus());
  expect(container.querySelector('[data-mobile-expanded]')).toBeNull();
  expect(screen.getByRole('button', { name: '发送' })).toBeTruthy();
  act(() => input.blur());
  expect(input.value).toBe('远程会话草稿');
});

it.each(['full', 'single'] as const)(
  'keeps the %s draft and caret when returning to the compact row',
  (actionLayout) => {
    const { container } = render(view({ actionLayout, value: '保留这份草稿' }));
    const input = screen.getByRole('textbox', { name: '消息输入' }) as HTMLTextAreaElement;
    expect(container.querySelector('[data-mobile-expanded]')).toBeNull();
    act(() => input.focus());
    input.setSelectionRange(2, 4);
    const permission = screen.getByRole('button', { name: '选择执行权限' });
    fireEvent.mouseDown(permission);
    fireEvent.click(permission);
    fireEvent.keyDown(permission, { key: 'Escape' });
    expect(screen.getByRole('textbox', { name: '消息输入' })).toBe(input);
    expect([input.selectionStart, input.selectionEnd]).toEqual([2, 4]);
    act(() => input.blur());
    expect(container.querySelector('[data-mobile-expanded]')).toBeNull();
    expect(screen.queryByRole('button', { name: '选择执行权限' })).toBeNull();
    expect(input.value).toBe('保留这份草稿');
    act(() => input.focus());
    expect(screen.getByRole('button', { name: '选择执行权限' })).toBeTruthy();
    expect([input.selectionStart, input.selectionEnd]).toEqual([2, 4]);
  }
);

it('shows the active model capabilities in the expanded touch composer', () => {
  render(
    view({
      modelId: 'auto',
      defaultModelId: 'catalog',
      models: [
        {
          modelCatalogId: 'catalog',
          modelId: 'chat',
          upstreamModelId: 'glm-5.3-flash',
          catalogProviderId: 'glm-cn',
          modelTypes: ['text'],
          nativeProtocols: ['anthropic.messages']
        }
      ]
    })
  );
  act(() => screen.getByRole('textbox', { name: '消息输入' }).focus());
  fireEvent.click(screen.getByRole('button', { name: '配置模型与执行偏好' }));
  expect(screen.queryByLabelText('模型能力')).toBeNull();
});

it('keeps task selection in the extension menu and preserves the mobile draft', () => {
  const changeMode = vi.fn();
  function Harness() {
    const [value, setValue] = useState('保留这份草稿');
    return view({
      value,
      onValueChange: setValue,
      taskMode: { value: 'execute', onChange: changeMode }
    });
  }
  render(<Harness />);
  expect(screen.queryByRole('group', { name: '会话上下文' })).toBeNull();
  expect(screen.queryByRole('button', { name: '任务方式：执行' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '打开扩展菜单' }));
  fireEvent.click(screen.getByRole('option', { name: '方案模式' }));
  expect(changeMode).toHaveBeenCalledWith('plan');
  expect((screen.getByRole('textbox', { name: '消息输入' }) as HTMLTextAreaElement).value).toBe(
    '保留这份草稿'
  );
  expect(screen.queryByRole('listbox', { name: '添加内容' })).toBeNull();
});

it('retains the input focus and caret when opening the touch menu, with keyboard entry and dismissal', () => {
  render(view({ value: '保留草稿', onFilesSelected: vi.fn() }));
  const input = screen.getByRole('textbox', { name: '消息输入' }) as HTMLTextAreaElement;
  act(() => input.focus());
  input.setSelectionRange(1, 3);
  fireEvent.click(screen.getByRole('button', { name: '打开扩展菜单' }));
  expect(document.activeElement).toBe(input);
  expect(fireEvent.mouseDown(screen.getByRole('option', { name: '照片' }))).toBe(false);
  expect([input.selectionStart, input.selectionEnd]).toEqual([1, 3]);
  fireEvent.keyDown(input, { key: 'ArrowDown' });
  expect(document.activeElement).toBe(screen.getByRole('option', { name: '相机' }));
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  expect(screen.queryByRole('listbox', { name: '添加内容' })).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole('button', { name: '打开扩展菜单' }));
  expect(input.value).toBe('保留草稿');
});

it('uses distinct camera, native photos and file actions and respects picker busy state', () => {
  const upload = vi.fn();
  const photos = vi.fn();
  const files = vi.fn();
  const { container, rerender } = render(
    view({ onFilesSelected: upload, onSelectPhotos: photos, onSelectFiles: files })
  );
  const open = () => fireEvent.click(screen.getByRole('button', { name: '打开扩展菜单' }));
  const camera = container.querySelector<HTMLInputElement>('input[capture="environment"]')!;
  const clickCamera = vi.spyOn(camera, 'click');
  open();
  fireEvent.click(screen.getByRole('option', { name: '相机' }));
  expect(clickCamera).toHaveBeenCalledOnce();
  const picture = new File(['image'], 'camera.jpg', { type: 'image/jpeg' });
  fireEvent.change(camera, { target: { files: [picture] } });
  expect(upload).toHaveBeenCalledWith([picture]);
  open();
  fireEvent.click(screen.getByRole('option', { name: '照片' }));
  expect(photos).toHaveBeenCalledOnce();
  expect(files).not.toHaveBeenCalled();
  rerender(view({ onFilesSelected: upload, attachmentPickerBusy: true }));
  open();
  for (const name of ['相机', '照片', '文件'])
    expect((screen.getByRole('option', { name }) as HTMLButtonElement).disabled).toBe(true);
});

it('uses task controls without a command catalog and exposes unavailable capabilities honestly', () => {
  const mode = vi.fn(),
    goal = vi.fn(),
    plugins = vi.fn();
  const props = {
    ...base,
    value: '原草稿',
    taskMode: { value: 'plan' as const, onChange: mode, goal: { active: false, onSelect: goal } }
  };
  const { rerender } = render(
    <App>
      <AgentInputComposer {...props} />
    </App>
  );
  const open = () => fireEvent.click(screen.getByRole('button', { name: '打开扩展菜单' }));
  open();
  expect(screen.queryByRole('option', { name: /插件/ })).toBeNull();
  fireEvent.click(screen.getByRole('option', { name: '方案模式' }));
  expect(mode).toHaveBeenCalledWith('execute');
  open();
  fireEvent.click(screen.getByRole('option', { name: '问答模式' }));
  expect(mode).toHaveBeenLastCalledWith('ask');
  open();
  fireEvent.click(screen.getByRole('option', { name: '设定目标' }));
  expect(goal).toHaveBeenCalledOnce();
  rerender(
    <App>
      <AgentInputComposer {...props} pluginControl={{ count: 0, onOpen: plugins }} />
    </App>
  );
  fireEvent.click(screen.getByRole('button', { name: '插件，当前 0 项' }));
  expect(plugins).toHaveBeenCalledOnce();
  expect((screen.getByRole('textbox', { name: '消息输入' }) as HTMLTextAreaElement).value).toBe(
    '原草稿'
  );
});

it.each(['full', 'single'] as const)(
  'keeps %s mobile drafts at one row without losing content',
  (actionLayout) => {
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(400);
    const computedStyle = window.getComputedStyle;
    vi.spyOn(window, 'getComputedStyle').mockImplementation((element) => {
      if (element.tagName !== 'TEXTAREA') return computedStyle(element);
      const result = document.createElement('div').style;
      result.cssText = 'display:block; line-height:24px; padding:6px 2px; border-width:0px;';
      return result;
    });
    const value = '第一行\n第二行\n第三行';
    render(view({ value, actionLayout }));
    const input = screen.getByRole('textbox', { name: '消息输入' }) as HTMLTextAreaElement;
    expect(input.value).toBe(value);
    // One 24px row plus 12px padding; the complete draft remains scrollable.
    expect(parseFloat(input.style.height)).toBe(36);
    expect(input.style.overflowY).toBe('auto');
    expect(screen.queryByRole('button', { name: '输入选项' })).toBeNull();
    act(() => input.focus());
    expect(screen.getByRole('button', { name: '选择执行权限' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '配置模型与执行偏好' })).toBeTruthy();
    fireEvent.keyDown(screen.getByRole('group', { name: '输入选项' }), { key: 'Escape' });
    expect(screen.getByRole('group', { name: '输入选项' })).toBeTruthy();
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe(value);
  }
);

it('keeps stop on the input row and pause/resume in expanded options during a full execution', () => {
  const pause = vi.fn(),
    resume = vi.fn(),
    stop = vi.fn();
  render(
    view({
      execution: {
        busy: true,
        pause: { visible: true, onAction: pause },
        continue: { visible: true, onAction: resume },
        stop: { onAction: stop }
      }
    })
  );
  expect(screen.queryByRole('button', { name: '暂停执行' })).toBeNull();
  act(() => screen.getByRole('textbox', { name: '消息输入' }).focus());
  fireEvent.click(screen.getByRole('button', { name: '暂停执行' }));
  fireEvent.click(screen.getByRole('button', { name: '继续执行' }));
  expect(pause).toHaveBeenCalledOnce();
  expect(resume).toHaveBeenCalledOnce();
  fireEvent.keyDown(screen.getByRole('group', { name: '输入选项' }), { key: 'Escape' });
  fireEvent.click(screen.getByRole('button', { name: '停止当前执行' }));
  expect(stop).toHaveBeenCalledOnce();
});

it('preserves single-action send/interrupt and composition guards on mobile', () => {
  const send = vi.fn(),
    stop = vi.fn();
  const { rerender } = render(
    view({
      actionLayout: 'single',
      value: '草稿',
      onSubmit: send,
      execution: { busy: true, stop: { onAction: stop } }
    })
  );
  const input = screen.getByRole('textbox', { name: '消息输入' });
  fireEvent.compositionStart(input);
  fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
  expect(send).not.toHaveBeenCalled();
  fireEvent.compositionEnd(input);
  fireEvent.click(screen.getByRole('button', { name: '发送消息' }));
  expect(send).toHaveBeenCalledOnce();
  rerender(view({ actionLayout: 'single', execution: { busy: true, stop: { onAction: stop } } }));
  fireEvent.click(screen.getByRole('button', { name: '中断执行' }));
  expect(stop).toHaveBeenCalledOnce();
});

it('has no empty options trigger when all optional features are disabled', () => {
  render(
    view({ features: { extensions: false, permission: false, model: false, pluginActions: false } })
  );
  expect(screen.queryByRole('button', { name: '输入选项' })).toBeNull();
  expect(screen.getByRole('button', { name: '发送消息' })).toBeTruthy();
});

it('does not add empty options for stop-only workflow debugging', () => {
  render(
    view({
      features: { extensions: false, permission: false, model: false, pluginActions: false },
      execution: { busy: true, stop: { onAction: vi.fn() } }
    })
  );
  expect(screen.queryByRole('button', { name: '输入选项' })).toBeNull();
  expect(screen.getByRole('button', { name: '停止当前执行' })).toBeTruthy();
});

it('retains the permission chooser in the mobile input toolbar', async () => {
  const onPermissionChange = vi.fn();
  render(view({ onPermissionChange, value: '保留草稿' }));
  act(() => screen.getByRole('textbox', { name: '消息输入' }).focus());
  fireEvent.click(screen.getByRole('button', { name: '选择执行权限' }));
  expect(await screen.findByRole('menu', { name: '执行权限' })).toBeTruthy();
  expect(onPermissionChange).not.toHaveBeenCalled();
  expect(screen.queryByRole('menu', { name: '添加内容' })).toBeNull();
  expect((screen.getByRole('textbox', { name: '消息输入' }) as HTMLTextAreaElement).value).toBe(
    '保留草稿'
  );
});

it('uses Return for a mobile line break and requires send or a hardware modifier to submit', () => {
  const send = vi.fn();
  render(view({ value: '第一行', onSubmit: send }));
  const input = screen.getByRole('textbox', { name: '消息输入' });
  expect(fireEvent.keyDown(input, { key: 'Enter' })).toBe(true);
  expect(send).not.toHaveBeenCalled();
  fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true });
  expect(send).toHaveBeenCalledOnce();
});

it('moves from the keyboard to mobile content sources and back without losing the selection', () => {
  const onChange = vi.fn();
  render(
    mobileSession({
      value: '保留草稿',
      onFilesSelected: vi.fn(),
      taskMode: { value: 'execute', onChange }
    })
  );
  const input = screen.getByRole('textbox') as HTMLTextAreaElement;
  act(() => input.focus());
  input.setSelectionRange(1, 3);
  fireEvent.click(screen.getByRole('button', { name: '打开扩展菜单' }));
  expect(document.activeElement).toBe(screen.getByRole('option', { name: '相机' }));
  fireEvent.keyDown(document.activeElement!, { key: 'ArrowRight' });
  expect(document.activeElement).toBe(screen.getByRole('option', { name: '照片' }));
  fireEvent.click(screen.getByRole('option', { name: '方案模式' }));
  expect(onChange).toHaveBeenCalledWith('plan');
  expect(document.activeElement).toBe(input);
  expect(input.value).toBe('保留草稿');
  expect([input.selectionStart, input.selectionEnd]).toEqual([1, 3]);
  expect(screen.queryByRole('listbox')).toBeNull();
});

it('keeps the failed item and draft until a native replacement is imported', () => {
  const remove = vi.fn();
  const pick = vi.fn();
  const target = document.createElement('div');
  document.body.append(target);
  try {
    render(
      <MobileComposerDraftTarget value={target}>
        {mobileSession({
          value: '我的草稿',
          attachments: [
            {
              localId: 'video',
              name: '视频.mp4',
              mediaType: 'video/mp4',
              sizeBytes: 24 * 1024 * 1024,
              state: 'error',
              error: '请选择不超过 16 MB 的文件。'
            }
          ],
          onSelectFiles: pick,
          onAttachmentRemove: remove,
          onFilesSelected: vi.fn()
        })}
      </MobileComposerDraftTarget>
    );
    expect(target.textContent).toContain('视频.mp4');
    expect(target.textContent).toContain('16 MB');
    expect((screen.getByRole('button', { name: '发送消息' }) as HTMLButtonElement).disabled).toBe(
      true
    );
    fireEvent.click(screen.getByRole('button', { name: '重新选择文件' }));
    expect(pick).toHaveBeenCalledOnce();
    expect(remove).not.toHaveBeenCalled();
    pick.mock.calls[0][0]();
    expect(remove).toHaveBeenCalledWith('video');
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('我的草稿');
  } finally {
    target.remove();
  }
});

it('keeps the mobile field mounted while the inline action switches between interrupt and send', () => {
  const onAction = vi.fn();
  const onSubmit = vi.fn();
  const running = { busy: true, stop: { onAction } };
  const { rerender } = render(mobileSession({}));
  const field = screen.getByRole('textbox');
  rerender(mobileSession({ execution: running }));
  expect(screen.getByRole('textbox')).toBe(field);
  expect(screen.queryByRole('button', { name: '追加' })).toBeNull();
  const interrupt = () => screen.getByRole('button', { name: '停止生成' });
  expect(interrupt().closest('.agent-home-composer-host')?.contains(field)).toBe(true);
  act(() => field.focus());
  expect(interrupt()).toBeTruthy();
  rerender(mobileSession({ execution: running, value: '再补充一点', onSubmit }));
  expect(document.activeElement).toBe(field);
  fireEvent.click(screen.getByRole('button', { name: '发送消息' }));
  expect(onSubmit).toHaveBeenCalledOnce();
  expect(onAction).not.toHaveBeenCalled();
  rerender(mobileSession({ execution: running }));
  act(() => field.blur());
  fireEvent.click(interrupt());
  expect(onAction).toHaveBeenCalledOnce();
  rerender(
    mobileSession({
      value: '保留草稿',
      execution: { busy: true, stop: { onAction, pending: true } }
    })
  );
  expect(screen.getByRole('button', { name: '正在停止' }).hasAttribute('disabled')).toBe(true);
  expect(screen.getByRole('textbox')).toBe(field);
  expect((field as HTMLTextAreaElement).value).toBe('保留草稿');
  rerender(mobileSession({ execution: { busy: true, stop: { onAction, visible: false } } }));
  expect(screen.queryByRole('button', { name: '停止生成' })).toBeNull();
  expect(screen.getByRole('textbox')).toBe(field);
});

it('routes captures through the current device plugins and never falls back to browser camera on revocation', () => {
  const photo = vi.fn(),
    video = vi.fn(),
    audio = vi.fn(),
    screenCapture = vi.fn(),
    scan = vi.fn();
  const props = {
    onFilesSelected: vi.fn(),
    nativeCapture: { photo, video, audio, screen: screenCapture, scan }
  };
  const { container, rerender } = render(view(props));
  const open = () => fireEvent.click(screen.getByRole('button', { name: '打开扩展菜单' }));
  expect(container.querySelector('input[capture]')).toBeNull();
  for (const [name, handler] of [
    ['相机', photo],
    ['录像', video],
    ['录音', audio],
    ['录屏', screenCapture],
    ['扫描为 PDF', scan]
  ] as const) {
    open();
    fireEvent.click(screen.getByRole('option', { name }));
    expect(handler).toHaveBeenCalledOnce();
  }
  rerender(view({ ...props, nativeCapture: {}, onSelectPhotos: vi.fn() }));
  open();
  expect(screen.queryByRole('option', { name: '相机' })).toBeNull();
  expect(screen.queryByRole('option', { name: '录像' })).toBeNull();
  expect(container.querySelector('input[capture]')).toBeNull();
  expect(props.onFilesSelected).not.toHaveBeenCalled();
});

it('offers batch export and sharing independently without sending the draft', () => {
  const share = vi.fn();
  const save = vi.fn();
  const submit = vi.fn();
  const props = {
    onSubmit: submit,
    onFilesSelected: vi.fn(),
    attachments: [1, 2].map((n) => ({
      localId: String(n),
      name: n + '.txt',
      sizeBytes: 23,
      state: 'ready' as const,
      mediaType: 'text/plain'
    }))
  };
  const { rerender } = render(mobileSession({ ...props, onExportAttachments: save }));
  const open = () => fireEvent.click(screen.getByRole('button', { name: '打开扩展菜单' }));
  open();
  expect(screen.queryByRole('option', { name: /分享本轮附件/ })).toBeNull();
  const exportAction = screen.getByRole('option', { name: '导出本轮附件（2）' });
  expect(exportAction.closest('.keeco-composer-add-modes')).toBeTruthy();
  fireEvent.click(exportAction);
  expect(save).toHaveBeenCalledOnce();
  rerender(mobileSession({ ...props, onShareAttachments: share }));
  open();
  expect(screen.queryByRole('option', { name: /导出本轮附件/ })).toBeNull();
  fireEvent.click(screen.getByRole('option', { name: '分享本轮附件（2）' }));
  expect(share).toHaveBeenCalledOnce();
  expect(submit).not.toHaveBeenCalled();
  rerender(mobileSession(props));
  open();
  expect(screen.queryByRole('option', { name: /分享本轮附件/ })).toBeNull();
});
