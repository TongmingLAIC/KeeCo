import '../../app/plugins/permissionSlots';
import { App as AntdApp } from 'antd';
import { Plug } from 'lucide-react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { i18n } from '@keeco/shared/i18n';
import { Button } from '../basic/Controls';
import { AgentInputComposer, type AgentInputComposerProps } from './AgentInputComposer';
import { MOBILE_FORM_QUERY } from '@keeco/shared/hooks/useMobileForm';

afterEach(cleanup);

const base: AgentInputComposerProps = {
  actionLayout: 'single',
  value: '',
  onValueChange: vi.fn(),
  onSubmit: vi.fn(),
  permission: 'on_demand',
  onPermissionChange: vi.fn()
};

it.each<Partial<AgentInputComposerProps>>([
  { hasAdditionalContent: true },
  { pluginControl: { count: 1, onOpen: vi.fn(), selectionPrompt: '处理所选插件内容' } },
  {
    attachments: [
      {
        localId: 'file',
        name: '计划.pdf',
        mediaType: 'application/pdf',
        sizeBytes: 20,
        state: 'ready'
      }
    ]
  },
  { messageReferences: [{ id: 'quote', role: 'user', author: '周鹏', content: '补充背景' }] },
  {
    contentReferences: [
      {
        id: 'selection',
        title: '计划.pptx',
        location: '第 1 页',
        items: [{ id: 'note', text: '缩短标题' }]
      }
    ]
  }
])('sends a content-only draft during execution: %j', (content) => {
  const onSubmit = vi.fn();
  const stop = vi.fn();
  render(composer({ ...content, onSubmit, execution: { busy: true, stop: { onAction: stop } } }));
  const send = screen.getByRole('button', { name: '发送消息' });
  expect(send.hasAttribute('disabled')).toBe(false);
  fireEvent.click(send);
  fireEvent.keyDown(screen.getByRole('textbox', { name: '消息输入' }), { key: 'Enter' });
  expect(onSubmit).toHaveBeenCalledTimes(2);
  expect(stop).not.toHaveBeenCalled();
});

function composer(props: Partial<AgentInputComposerProps> = {}) {
  return (
    <AntdApp>
      <AgentInputComposer {...base} {...props} />
    </AntdApp>
  );
}

it('uses one control for empty, sendable, submitting, interruptible and stopping states', () => {
  const onSubmit = vi.fn();
  const stop = vi.fn();
  const append = { onSteer: vi.fn(), onQueue: vi.fn() };
  const { container, rerender } = render(composer({ onSubmit, submitDisabled: false }));
  const action = () => {
    const controls = container.querySelectorAll<HTMLButtonElement>('.agent-home-send');
    expect(controls).toHaveLength(1);
    return controls[0]!;
  };
  expect(action().disabled).toBe(true);
  expect(action().dataset.actionState).toBe('disabled');
  rerender(composer({ value: '继续完善文档', onSubmit }));
  expect(action().dataset.actionState).toBe('send');
  fireEvent.click(action());
  expect(onSubmit).toHaveBeenCalledTimes(1);
  rerender(composer({ value: '继续完善文档', onSubmit, submitPending: true }));
  expect(action().disabled).toBe(true);
  fireEvent.keyDown(screen.getByRole('textbox', { name: '消息输入' }), { key: 'Enter' });
  expect(onSubmit).toHaveBeenCalledTimes(1);

  for (const placeholder of ['正在执行…', '请在上方填写补充信息…', '请在上方确认本次操作…']) {
    rerender(
      composer({
        value: '下一轮草稿',
        onSubmit,
        placeholder,
        execution: {
          busy: true,
          append,
          pause: { visible: true, onAction: vi.fn() },
          continue: { visible: true, onAction: vi.fn() },
          stop: { onAction: stop }
        }
      })
    );
    expect(action().dataset.actionState).toBe('send');
    expect(action().getAttribute('aria-label')).toBe('发送消息');
    fireEvent.keyDown(screen.getByRole('textbox', { name: '消息输入' }), { key: 'Enter' });
    expect(screen.queryByRole('button', { name: '暂停执行' })).toBeNull();
    expect(screen.queryByRole('button', { name: /定位到对应消息/ })).toBeNull();
  }
  expect(onSubmit).toHaveBeenCalledTimes(4);
  fireEvent.click(action());
  expect(onSubmit).toHaveBeenCalledTimes(5);
  expect(stop).not.toHaveBeenCalled();
  rerender(composer({ execution: { busy: true, stop: { onAction: stop } } }));
  expect(action().dataset.actionState).toBe('interrupt');
  fireEvent.click(action());
  expect(stop).toHaveBeenCalledTimes(1);
  expect(append.onSteer).not.toHaveBeenCalled();
  expect(append.onQueue).not.toHaveBeenCalled();
  rerender(composer({ execution: { busy: true, stop: { onAction: stop, pending: true } } }));
  expect(action().disabled).toBe(true);
  expect(action().dataset.actionState).toBe('disabled');
  fireEvent.click(action());
  expect(stop).toHaveBeenCalledTimes(1);
});

it('keeps the stopping control disabled when content is typed during cancellation', () => {
  const submit = vi.fn();
  render(
    composer({
      value: '停止后处理这条',
      onSubmit: submit,
      execution: { busy: true, stop: { onAction: vi.fn(), pending: true } }
    })
  );
  expect(screen.getByRole('button', { name: '正在停止' }).hasAttribute('disabled')).toBe(true);
  expect(screen.queryByRole('button', { name: '发送消息' })).toBeNull();
  fireEvent.keyDown(screen.getByRole('textbox', { name: '消息输入' }), { key: 'Enter' });
  expect(submit).not.toHaveBeenCalled();
});

it('does not submit an empty, blocked, or uploading draft through Enter', () => {
  const onSubmit = vi.fn();
  const { rerender } = render(composer({ onSubmit, submitDisabled: false }));
  for (const props of [
    { value: '', submitDisabled: false },
    { value: 'blocked', submitDisabled: true },
    { value: 'disabled', inputDisabled: true },
    {
      value: 'uploading',
      attachments: [
        {
          localId: 'upload',
          name: '文档.pdf',
          mediaType: 'application/pdf',
          sizeBytes: 10,
          state: 'uploading' as const
        }
      ]
    }
  ]) {
    rerender(composer({ ...props, onSubmit }));
    fireEvent.keyDown(screen.getByRole('textbox', { name: '消息输入' }), { key: 'Enter' });
    expect((screen.getByRole('button', { name: '发送消息' }) as HTMLButtonElement).disabled).toBe(
      true
    );
  }
  expect(onSubmit).not.toHaveBeenCalled();
});

it('can interrupt pending admission while retaining the submitted draft', () => {
  const onSubmit = vi.fn();
  const stop = vi.fn();
  render(
    composer({
      value: '尚未获准的消息',
      onSubmit,
      submitPending: true,
      execution: { busy: true, stop: { onAction: stop } }
    })
  );
  const input = screen.getByRole('textbox', { name: '消息输入' });
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(onSubmit).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '中断执行' }));
  expect(stop).toHaveBeenCalledTimes(1);
  expect((input as HTMLTextAreaElement).value).toBe('尚未获准的消息');
});

it('shows selected plugin operations as one removable chip while retaining the operation picker', () => {
  const onToggle = vi.fn();
  const items = ['读取文档', '编辑文档'].map((name, index) => ({
    id: `office-${index}`,
    name,
    group: 'Office',
    selectionGroup: { id: 'office', name: 'Office' },
    selected: true
  }));
  const { container } = render(
    composer({
      capabilities: [
        { id: 'tool', label: '工具', description: '工具', icon: Plug, items, onToggle }
      ]
    })
  );
  expect(container.querySelectorAll('.agent-home-composer-capability')).toHaveLength(1);
  expect(screen.getByText('Office')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '移除工具 Office' }));
  expect(onToggle).toHaveBeenCalledWith(items[0], false);
  expect(onToggle).toHaveBeenCalledWith(items[1], false);
});

it('places the error notice in the project toolbar row and keeps the draft after dismiss or retry', () => {
  const onAction = vi.fn();
  const onDismiss = vi.fn();
  const onSubmit = vi.fn();
  const { container } = render(
    composer({
      value: '未发出的草稿',
      onSubmit,
      contextControls: <button type="button">选择项目</button>,
      alert: {
        message: '发送失败，草稿已保留',
        actionLabel: '重试',
        onAction,
        onDismiss
      }
    })
  );
  const bar = screen.getByRole('alert');
  const toolbar = screen.getByRole('group', { name: '会话上下文' });
  const panel = container.querySelector('.agent-home-composer');
  expect(panel).toBeTruthy();
  expect(panel!.contains(bar)).toBe(false);
  expect(toolbar.compareDocumentPosition(bar) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(toolbar.compareDocumentPosition(panel!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(bar.textContent).toContain('发送失败，草稿已保留');
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  expect(onAction).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: '关闭错误提示' }));
  expect(onDismiss).toHaveBeenCalledTimes(1);
  expect((screen.getByRole('textbox', { name: '消息输入' }) as HTMLTextAreaElement).value).toBe(
    '未发出的草稿'
  );
  fireEvent.keyDown(screen.getByRole('textbox', { name: '消息输入' }), { key: 'Enter' });
  expect(onSubmit).toHaveBeenCalledTimes(1);
});

it('keeps a submitting draft and shows one pending send control', () => {
  const onSubmit = vi.fn();
  const { container } = render(composer({ value: '正在提交', onSubmit, submitPending: true }));
  const send = screen.getByRole('button', { name: '发送消息' });
  expect(send.hasAttribute('disabled')).toBe(true);
  expect(container.querySelector('.agent-home-spin')).toBeTruthy();
  expect(container.querySelector('[data-submitting]')).toBeTruthy();
  fireEvent.keyDown(screen.getByRole('textbox', { name: '消息输入' }), { key: 'Enter' });
  expect(onSubmit).not.toHaveBeenCalled();
  expect((screen.getByRole('textbox', { name: '消息输入' }) as HTMLTextAreaElement).value).toBe(
    '正在提交'
  );
});

it('waits on the interrupt receipt with a disabled spinner and the draft intact', () => {
  const stop = vi.fn();
  const { container } = render(
    composer({
      value: '尚未获准的消息',
      submitPending: true,
      execution: { busy: true, stop: { onAction: stop, pending: true } }
    })
  );
  const stopping = screen.getByRole('button', { name: '正在停止' });
  expect(stopping.hasAttribute('disabled')).toBe(true);
  expect(container.querySelector('.agent-home-send .agent-home-spin')).toBeTruthy();
  expect(container.querySelector('[data-stopping]')).toBeTruthy();
  fireEvent.click(stopping);
  expect(stop).not.toHaveBeenCalled();
  expect((screen.getByRole('textbox', { name: '消息输入' }) as HTMLTextAreaElement).value).toBe(
    '尚未获准的消息'
  );
});

it('shows the original access error and blocks send until an unavailable attachment is removed', () => {
  const onSubmit = vi.fn();
  render(
    composer({
      value: '带失败附件',
      onSubmit,
      attachments: [
        {
          localId: 'broken',
          name: '说明.pdf',
          mediaType: 'application/pdf',
          sizeBytes: 12,
          state: 'error',
          error: '无法读取原文件，请检查文件位置和访问权限。'
        }
      ]
    })
  );
  expect(screen.getByLabelText('未能添加 说明.pdf').textContent).toBe('未能添加 说明.pdf');
  const alert = screen.getByRole('alert');
  expect(alert.textContent).toContain('无法读取原文件，请检查文件位置和访问权限。');
  expect(alert.closest('[data-agent-composer]')).toBeNull();
  const send = screen.getByRole('button', { name: '发送消息' });
  expect(send.hasAttribute('disabled')).toBe(true);
  fireEvent.keyDown(screen.getByRole('textbox', { name: '消息输入' }), { key: 'Enter' });
  expect(onSubmit).not.toHaveBeenCalled();
});

it('truncates a long attachment name while keeping the full name accessible', () => {
  const name = 'Comprehensive_PPT_Element_Test.pptx';
  render(
    composer({
      attachments: [
        {
          localId: 'long-file',
          name,
          mediaType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
          sizeBytes: 1024,
          state: 'ready',
          attachment: {
            id: 'attachment-1',
            name,
            mediaType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
            sizeBytes: 1024,
            contentDigest: `sha256:${'a'.repeat(64)}`,
            extractedCharacters: 12,
            truncated: false,
            status: 'ready',
            createdAt: '2026-08-26T12:00:00Z'
          }
        }
      ]
    })
  );

  const nameButton = screen.getByRole('button', { name });
  expect(nameButton.textContent).toBe('Comprehensive_P…');
  expect(nameButton.getAttribute('title')).toBe(name);
  expect(nameButton.closest('.agent-home-attachment')?.getAttribute('title')).toBeNull();
});

it('retries a model read from the bar without opening settings', () => {
  const onModelsReload = vi.fn();
  const onModelsConfigure = vi.fn();
  render(
    composer({
      value: '查询专注状态',
      modelsError: '默认模型读取失败，请重试。',
      onModelsReload,
      onModelsConfigure
    })
  );
  fireEvent.click(within(screen.getByRole('alert')).getByRole('button', { name: '重试' }));
  expect(onModelsReload).toHaveBeenCalledOnce();
  expect(onModelsConfigure).not.toHaveBeenCalled();
});

it('offers model replacement from the bar when the selected model is unavailable', () => {
  const onModelsConfigure = vi.fn();
  const { container } = render(
    composer({
      value: '换模型再发',
      modelUnavailableReason: '当前模型不可用',
      onModelsConfigure
    })
  );
  const bar = screen.getByRole('alert');
  expect(container.querySelector('.agent-home-composer')!.contains(bar)).toBe(false);
  expect(bar.textContent).toContain('当前模型不可用');
  fireEvent.click(screen.getByRole('button', { name: '更换模型' }));
  expect(onModelsConfigure).toHaveBeenCalledTimes(1);
});

it('keeps selectors on the shared toolbar and omits the plugin control', () => {
  const { container } = render(composer({ pluginControl: { count: 2, onOpen: vi.fn() } }));
  const model = screen.getByRole('button', { name: '配置模型与执行偏好' });
  expect(model.querySelector('.agent-home-model-config-name')?.textContent).toBe('模型');
  expect(model.querySelector('.model-origin-mark')).toBeNull();
  expect(screen.getByRole('button', { name: '选择执行权限' }).textContent).toContain('变更前确认');
  expect(container.querySelector('[data-layout="single"]')).toBeTruthy();
  expect(screen.queryByRole('button', { name: /应用/ })).toBeNull();
});

it('shows the narrow session controls while editing and restores the compact row on blur', () => {
  const listeners: Array<() => void> = [];
  const matchMedia = vi.spyOn(window, 'matchMedia').mockImplementation((query: string) => {
    const matches = query === MOBILE_FORM_QUERY;
    return {
      matches,
      media: query,
      onchange: null,
      addEventListener: (_type: string, listener: () => void) => {
        listeners.push(listener);
      },
      removeEventListener: () => undefined,
      dispatchEvent: () => false,
      addListener: () => undefined,
      removeListener: () => undefined
    } as unknown as MediaQueryList;
  });
  try {
    const { container } = render(composer({ pluginControl: { count: 2, onOpen: vi.fn() } }));
    expect(container.querySelector('[data-mobile][data-layout="single"]')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '配置模型与执行偏好' })).toBeNull();
    expect(container.querySelector('.agent-home-mobile-options')).toBeNull();
    const input = screen.getByRole('textbox', { name: '消息输入' });
    act(() => input.focus());
    expect(screen.getByRole('button', { name: '配置模型与执行偏好' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '选择执行权限' })).toBeTruthy();
    expect(container.querySelector('.agent-home-mobile-options')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /应用/ })).toBeNull();
    act(() => input.blur());
    expect(container.querySelector('.agent-home-mobile-options')).toBeNull();
  } finally {
    matchMedia.mockRestore();
  }
});

it('updates model recovery actions when the language changes without losing a draft', async () => {
  const configure = vi.fn();
  try {
    render(
      composer({
        value: '保留这个草稿',
        modelUnavailableReason: 'No default model set',
        onModelsConfigure: configure
      })
    );
    await act(() => i18n.changeLanguage('en-US'));
    fireEvent.click(screen.getByRole('button', { name: 'Change model' }));
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss error' }));
    expect(configure).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(
      (screen.getByRole('textbox', { name: 'Message input' }) as HTMLTextAreaElement).value
    ).toBe('保留这个草稿');
  } finally {
    await act(() => i18n.changeLanguage('zh-CN'));
  }
});

it('uses text buttons in the context row, toolbar and permission popover', () => {
  render(composer({ contextControls: <Button>选择项目</Button>, onOpenPermissionDocs: vi.fn() }));
  fireEvent.click(screen.getByRole('button', { name: '选择执行权限' }));
  for (const name of ['选择项目', '选择执行权限', '了解更多']) {
    const button = screen.getByRole('button', { name });
    expect(button.classList.contains('ant-btn-variant-text')).toBe(true);
  }
});

it('shows four levels, marks the default, and supports keyboard navigation', () => {
  const onPermissionChange = vi.fn();
  render(composer({ permission: 'on_risk', onPermissionChange }));
  fireEvent.click(screen.getByRole('button', { name: '选择执行权限' }));
  const choices = screen.getAllByRole('menuitemradio');
  expect(choices).toHaveLength(4);
  expect(choices[2]?.getAttribute('aria-checked')).toBe('true');
  expect(choices[2]?.textContent).toContain('默认');
  choices[0]!.focus();
  fireEvent.keyDown(choices[0]!, { key: 'ArrowDown' });
  expect(document.activeElement).toBe(choices[1]);
  fireEvent.click(choices[2]!);
  expect(onPermissionChange).toHaveBeenCalledWith('on_risk');
});
