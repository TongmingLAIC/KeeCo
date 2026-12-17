import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { App as AntApp } from 'antd';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ApiError } from '@keeco/shared/api/errors';
import { PublishAgentModal } from './PublishAgentModal';

beforeAll(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal(
    'ResizeObserver',
    class ResizeObserverMock {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: true,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn()
    }))
  });
});

afterEach(cleanup);

// WRITTEN, NOT RUN (未运行) — executed in the unified K07/F08 verification.
// T7 update: 用于会话 now activates the caller's OWN private use
// configuration (audience 'personal' release + installation pin) instead of
// installing the just-published store release.
function renderModal(
  onPublish = vi.fn().mockResolvedValue(undefined),
  onUsePersonal?: () => Promise<void>,
  enterprise = false
) {
  render(
    <AntApp>
      <PublishAgentModal
        open
        enterprise={enterprise}
        agentName="KeeCo 办公助手"
        memoryEnabled
        sandboxEnabled
        onClose={vi.fn()}
        onPublish={onPublish}
        onUsePersonal={onUsePersonal}
      />
    </AntApp>
  );
  return onPublish;
}

describe('PublishAgentModal', () => {
  it('runs the personal-use activation independently of the store publish and allows retry without republishing', async () => {
    const use = vi
      .fn()
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockResolvedValue(undefined);
    const publish = renderModal(vi.fn().mockResolvedValue({ id: 'published-release' }), use);
    expect(screen.queryByRole('button', { name: '用于会话' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '确认发布' }));
    fireEvent.click(await screen.findByRole('button', { name: '用于会话' }));
    expect(await screen.findByText('请稍后重试；当前已发布版本不会受到影响。')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '用于会话' }));
    await waitFor(() => expect(use).toHaveBeenCalledTimes(2));
    // The activation receives NO release id — it mints its own private
    // release server-side; it never installs the store release above.
    expect(use).toHaveBeenNthCalledWith(1);
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it('keeps the workbench publish action focused on the current agent', async () => {
    const onPublish = renderModal();

    expect(screen.getByRole('dialog', { name: '发布智能体' })).toBeTruthy();
    expect(screen.getByText('KeeCo 办公助手')).toBeTruthy();
    expect(screen.getByText('记忆已配置')).toBeTruthy();
    expect(screen.getByText('沙箱已开启')).toBeTruthy();
    expect(screen.getByText(/成员可见范围保持原设置/)).toBeTruthy();
    expect(screen.queryByText('代码仓库')).toBeNull();
    expect(screen.queryByText('容器镜像')).toBeNull();
    expect(screen.queryByText('灰度发布')).toBeNull();
    expect(screen.queryByText('发布历史')).toBeNull();
    expect(screen.queryByRole('combobox', { name: '发布版本' })).toBeNull();

    fireEvent.change(screen.getByLabelText('版本说明 · 标准字段'), {
      target: { value: '优化办公问答体验' }
    });
    fireEvent.click(screen.getByRole('button', { name: '确认发布' }));

    await waitFor(() => expect(onPublish).toHaveBeenCalledTimes(1));
    expect(onPublish.mock.calls[0][0]).toMatchObject({ releaseNotes: '优化办公问答体验' });
    expect(await screen.findByText('发布完成')).toBeTruthy();
  });

  it('keeps standard and translated release notes when the enterprise disclosure is closed', async () => {
    const publish = renderModal(undefined, undefined, true);
    fireEvent.change(screen.getByLabelText('版本说明 · 标准字段'), {
      target: { value: '整理待办' }
    });
    const languages = screen.getByText('多语言设置');
    fireEvent.click(languages);
    fireEvent.change(screen.getByLabelText('版本说明 · English'), {
      target: { value: 'Prepare tasks' }
    });
    fireEvent.click(languages);
    fireEvent.click(screen.getByRole('button', { name: '确认发布' }));
    await screen.findByText('发布完成');
    expect(publish.mock.calls[0][0]).toMatchObject({
      releaseNotes: '整理待办',
      i18n: { defaultLocale: 'zh-CN', translations: { en: { releaseNotes: 'Prepare tasks' } } }
    });
    expect(screen.getByText('可在「版本与发布」中调整成员使用范围。')).toBeTruthy();
  });

  it('shows one business-level progress state while the platform prepares the release', async () => {
    let finish: (() => void) | undefined;
    const onPublish = vi.fn(
      ({ onProgress }: { onProgress: (progress: { stage: string; title: string }) => void }) =>
        new Promise<void>((resolve) => {
          finish = resolve;
          onProgress({ stage: 'validating', title: '正在检查发布条件' });
        })
    );
    renderModal(onPublish);

    fireEvent.click(screen.getByRole('button', { name: '确认发布' }));

    expect(await screen.findByText('正在检查发布条件')).toBeTruthy();
    expect(screen.getByRole('button', { name: /确认发布/ }).hasAttribute('disabled')).toBe(true);

    finish?.();
    expect(await screen.findByText('发布完成')).toBeTruthy();
  });

  it('maps publish failures to readable causes instead of a generic retry hint', async () => {
    const apiError = (status: number, message: string, code?: string) =>
      new ApiError(status, message, code ? { error: { code, message } } : undefined);

    // 404: the host never mounted the publish step — capability boundary.
    const notFound = vi.fn().mockRejectedValue(apiError(404, 'Route not found', 'NOT_FOUND'));
    renderModal(notFound);
    fireEvent.click(screen.getByRole('button', { name: '确认发布' }));
    expect(
      await screen.findByText(
        '当前宿主没有提供此发布步骤所需的服务能力，无法在这里完成发布；已发布版本不受影响。'
      )
    ).toBeTruthy();
    cleanup();

    // 5xx / network: retry semantics preserved.
    const unavailable = vi.fn().mockRejectedValue(apiError(503, 'admission unavailable'));
    renderModal(unavailable);
    fireEvent.click(screen.getByRole('button', { name: '确认发布' }));
    expect(await screen.findByText('请稍后重试；当前已发布版本不会受到影响。')).toBeTruthy();
    cleanup();

    // Other 4xx: the server-readable reason is shown verbatim, not swallowed.
    const forbidden = vi
      .fn()
      .mockRejectedValue(
        apiError(403, '当前身份没有此智能体的企业发布权限。', 'agent_admission_forbidden')
      );
    renderModal(forbidden);
    fireEvent.click(screen.getByRole('button', { name: '确认发布' }));
    expect(await screen.findByText('当前身份没有此智能体的企业发布权限。')).toBeTruthy();
    cleanup();

    // Native declaration semantics the runtime does not implement: the named
    // conformance failures are kept, plus the fix suggestion.
    const unsupported = vi
      .fn()
      .mockRejectedValue(
        apiError(
          422,
          'native declaration requests runtime semantics that are not implemented: ' +
            'native_execution_target_unsupported (spec requests a non-platform deployment target or sandbox provider); ' +
            'native_state_contract_unsupported (spec declares state contract slots)',
          'native_execution_unsupported'
        )
      );
    renderModal(unsupported);
    fireEvent.click(screen.getByRole('button', { name: '确认发布' }));
    const readable = await screen.findByText(/本机运行时尚不支持当前声明中的这些能力/);
    expect(readable.textContent).toContain('native_execution_target_unsupported');
    expect(readable.textContent).toContain('native_state_contract_unsupported');
    expect(readable.textContent).toContain('请移除这些能力或改用支持的等价配置后重试');
  });
});
