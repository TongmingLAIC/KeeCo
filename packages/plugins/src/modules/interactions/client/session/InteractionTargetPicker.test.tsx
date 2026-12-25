import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { InteractionTargetPicker } from './InteractionTargetPicker';

afterEach(cleanup);

const dom = {
  observationId: 'obs-1',
  revision: 7,
  nodes: [
    { ref: 'n-input', role: 'textbox', name: '搜索' },
    { ref: 'n-btn', role: 'button', name: '提交' }
  ]
};

it('无观察数据时空态并禁用执行', () => {
  render(<InteractionTargetPicker dom={null} controllerToken="tok" onSubmit={() => {}} />);
  expect(screen.getByText('暂无可选目标——等待下一次观察。')).toBeTruthy();
  expect(screen.getByRole('button', { name: '执行动作' })).toHaveProperty('disabled', true);
});

it('选中目标且留空文本时提交 activate', () => {
  const onSubmit = vi.fn();
  render(<InteractionTargetPicker dom={dom} controllerToken="tok" onSubmit={onSubmit} />);
  fireEvent.click(screen.getByLabelText(/提交/));
  fireEvent.click(screen.getByRole('button', { name: '执行动作' }));
  expect(onSubmit).toHaveBeenCalledWith({
    kind: 'activate',
    target: { observationId: 'obs-1', targetRef: 'n-btn', revision: 7 }
  });
});

it('填写文本时提交 set_text 并携带同一目标', () => {
  const onSubmit = vi.fn();
  render(<InteractionTargetPicker dom={dom} controllerToken="tok" onSubmit={onSubmit} />);
  fireEvent.click(screen.getByLabelText(/搜索/));
  fireEvent.change(screen.getByLabelText('输入文本'), { target: { value: 'KeeCo' } });
  fireEvent.click(screen.getByRole('button', { name: '执行动作' }));
  expect(onSubmit).toHaveBeenCalledWith({
    kind: 'set_text',
    target: { observationId: 'obs-1', targetRef: 'n-input', revision: 7 },
    text: 'KeeCo'
  });
});

it('无 controllerToken 时不可执行；域答案回显', () => {
  render(
    <InteractionTargetPicker
      dom={dom}
      controllerToken=""
      onSubmit={() => {}}
      lastOutcome="执行结果：已完成"
    />
  );
  expect(screen.getByRole('button', { name: '执行动作' })).toHaveProperty('disabled', true);
  expect(screen.getByText('执行结果：已完成')).toBeTruthy();
});

it('标注手势：选中目标并填写说明后上抛；无需 controllerToken', () => {
  const onAnnotate = vi.fn();
  render(
    <InteractionTargetPicker
      dom={dom}
      controllerToken=""
      onSubmit={() => {}}
      onAnnotate={onAnnotate}
    />
  );
  fireEvent.click(screen.getByLabelText(/提交/));
  fireEvent.change(screen.getByLabelText('标注说明'), { target: { value: ' 这是搜索框 ' } });
  fireEvent.click(screen.getByRole('button', { name: '标记给智能体' }));
  expect(onAnnotate).toHaveBeenCalledWith({
    targetRef: 'n-btn',
    targetName: '提交',
    note: '这是搜索框'
  });
});

it('标注说明可留空；未选中目标时标注按钮禁用', () => {
  const onAnnotate = vi.fn();
  render(
    <InteractionTargetPicker
      dom={dom}
      controllerToken="tok"
      onSubmit={() => {}}
      onAnnotate={onAnnotate}
    />
  );
  expect(screen.getByRole('button', { name: '标记给智能体' })).toHaveProperty('disabled', true);
  fireEvent.click(screen.getByLabelText(/搜索/));
  fireEvent.click(screen.getByRole('button', { name: '标记给智能体' }));
  expect(onAnnotate).toHaveBeenCalledWith({
    targetRef: 'n-input',
    targetName: '搜索',
    note: ''
  });
});

it('names observed target roles instead of leaking ARIA or AX codes', () => {
  render(
    <InteractionTargetPicker
      dom={{
        observationId: 'obs-ax',
        revision: 3,
        nodes: [
          { ref: 'n-btn', role: 'AXButton', name: '' },
          { ref: 'n-text', role: 'textbox', name: '搜索' }
        ]
      }}
      controllerToken="tok"
      onSubmit={() => {}}
    />
  );
  expect(screen.getAllByText('按钮').length).toBeGreaterThan(0);
  expect(screen.getByText('文本框')).toBeTruthy();
  expect(screen.queryByText(/AXButton|textbox/)).toBeNull();
});

it('未提供 onAnnotate 时不渲染标注入口（旧宿主行为不变）', () => {
  render(<InteractionTargetPicker dom={dom} controllerToken="tok" onSubmit={() => {}} />);
  expect(screen.queryByLabelText('标注说明')).toBeNull();
  expect(screen.queryByRole('button', { name: '标记给智能体' })).toBeNull();
  expect(screen.queryByRole('button', { name: '标注画面位置' })).toBeNull();
});

it('④-4 位置标注：无帧时入口禁用；有帧时开启并等待点选', () => {
  const onImageModeChange = vi.fn();
  const { rerender } = render(
    <InteractionTargetPicker
      dom={dom}
      controllerToken="tok"
      onSubmit={() => {}}
      onAnnotate={async () => true}
      onImageModeChange={onImageModeChange}
      frameAvailable={false}
    />
  );
  expect(screen.getByRole('button', { name: '标注画面位置' })).toHaveProperty('disabled', true);

  rerender(
    <InteractionTargetPicker
      dom={dom}
      controllerToken="tok"
      onSubmit={() => {}}
      onAnnotate={async () => true}
      onImageModeChange={onImageModeChange}
      frameAvailable
      imageMode
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '退出位置标注' }));
  expect(onImageModeChange).toHaveBeenCalledWith(false);
  // 模式开启但未点选：提示可见，标注按钮禁用（诚实等待画面点击）。
  expect(screen.getByText('点击画面选择位置（只标注，不执行动作，无需接管）。')).toBeTruthy();
  expect(screen.getByRole('button', { name: '标记给智能体' })).toHaveProperty('disabled', true);
});

it('④-4 位置标注：点选后二拍确认上抛像素位置与说明', () => {
  const onAnnotateImage = vi.fn();
  const onAnnotate = vi.fn();
  render(
    <InteractionTargetPicker
      dom={dom}
      controllerToken=""
      onSubmit={() => {}}
      onAnnotate={onAnnotate}
      onImageModeChange={() => {}}
      frameAvailable
      imageMode
      pendingImagePoint={{ x: 203.6, y: 149.2, transformRevision: 6 }}
      onAnnotateImage={onAnnotateImage}
    />
  );
  expect(screen.getByText(/已选画面位置 \(204, 149\)——填写说明后标记给智能体。/)).toBeTruthy();
  fireEvent.change(screen.getByLabelText('标注说明'), { target: { value: ' 这里的图片 ' } });
  fireEvent.click(screen.getByRole('button', { name: '标记给智能体' }));
  expect(onAnnotateImage).toHaveBeenCalledWith(
    { x: 203.6, y: 149.2, transformRevision: 6 },
    '这里的图片'
  );
  expect(onAnnotate).not.toHaveBeenCalled();
  // 位置标注不需要接管令牌，也不依赖 dom 选中。
  expect(screen.getByRole('button', { name: '执行动作' })).toHaveProperty('disabled', true);
});
