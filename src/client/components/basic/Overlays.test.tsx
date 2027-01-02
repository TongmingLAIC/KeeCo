import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { App, DialogSurface, Drawer, Modal } from './Overlays';
import { Button } from './Controls';
import { useNativeBackIntentController } from '../../shared/hooks/useNativeBackIntent';
import { MOBILE_FORM_QUERY } from '../../shared/hooks/useMobileForm';

describe('shared overlay behavior', () => {
  it('moves and restores focus for a modal preview but leaves an inline picker alone', () => {
    const preview = (modal?: boolean) => (
      <>
        <button>编辑文档</button>
        {modal !== undefined && (
          <DialogSurface aria-label="预览" aria-modal={modal}>
            <button disabled>上一页</button>
            <button>下一页</button>
            <button>退出</button>
          </DialogSurface>
        )}
      </>
    );
    const { rerender } = render(preview());
    const editor = screen.getByRole('button', { name: '编辑文档' });
    editor.focus();
    rerender(preview(false));
    expect(document.activeElement).toBe(editor);
    rerender(preview(true));
    const dialog = screen.getByRole('dialog', { name: '预览' });
    expect(document.activeElement).toBe(dialog);
    const exit = within(dialog).getByRole('button', { name: '退出' });
    fireEvent.keyDown(dialog, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(exit);
    fireEvent.keyDown(exit, { key: 'Tab' });
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: '下一页' }));
    rerender(preview());
    expect(document.activeElement).toBe(editor);
  });

  it('closes only the focused drawer and honors keyboard and content guards', async () => {
    const parent = vi.fn();
    const child = vi.fn();
    const renderDrawers = (keyboard = true, prevent = false) => (
      <Drawer open title="外层" onClose={parent}>
        <Drawer
          open
          title="内层"
          keyboard={keyboard}
          onClose={child}
          onKeyDown={(event) => {
            if (prevent) event.preventDefault();
          }}
        >
          <button>抽屉操作</button>
        </Drawer>
      </Drawer>
    );
    const { rerender } = render(renderDrawers());
    fireEvent.keyDown(await screen.findByRole('button', { name: '抽屉操作' }), { key: 'Escape' });
    expect(child).toHaveBeenCalledOnce();
    expect(parent).not.toHaveBeenCalled();
    rerender(renderDrawers(false));
    fireEvent.keyDown(screen.getByRole('button', { name: '抽屉操作' }), { key: 'Escape' });
    rerender(renderDrawers(true, true));
    fireEvent.keyDown(screen.getByRole('button', { name: '抽屉操作' }), { key: 'Escape' });
    expect(child).toHaveBeenCalledOnce();
    expect(parent).not.toHaveBeenCalled();
  });
  it('keeps the parent open when Escape starts on the nested drawer focus root', async () => {
    const parent = vi.fn();
    const child = vi.fn();
    const drawers = (open: boolean) => (
      <Drawer open title="详情" onClose={parent}>
        <Drawer open={open} placement="bottom" title="管理" onClose={child}>
          <button>编辑</button>
        </Drawer>
      </Drawer>
    );
    const { rerender } = render(drawers(false));
    await screen.findByText('详情');
    rerender(drawers(true));
    const root = (await screen.findByRole('button', { name: '编辑' })).closest('.ant-drawer');
    fireEvent.keyDown(root!, { key: 'Escape' });
    expect(parent).not.toHaveBeenCalled();
    expect(child).toHaveBeenCalledOnce();
  });

  it('closes on Escape from its content and preserves explicit busy and keyboard guards', async () => {
    const cancel = vi.fn();
    const content = <button>内容操作</button>;
    const { rerender } = render(
      <Modal open title="会话授权" onCancel={cancel}>
        {content}
      </Modal>
    );
    fireEvent.keyDown(await screen.findByRole('button', { name: '内容操作' }), { key: 'Escape' });
    expect(cancel).toHaveBeenCalledOnce();
    rerender(
      <Modal open title="会话授权" onCancel={cancel} keyboard={false}>
        {content}
      </Modal>
    );
    fireEvent.keyDown(screen.getByRole('button', { name: '内容操作' }), { key: 'Escape' });
    rerender(
      <Modal open title="会话授权" onCancel={cancel} confirmLoading>
        {content}
      </Modal>
    );
    fireEvent.keyDown(screen.getByRole('button', { name: '内容操作' }), { key: 'Escape' });
    expect(cancel).toHaveBeenCalledOnce();
  });
  it('honors an explicit main action without changing cancellation or default confirmation', async () => {
    const confirm = vi.fn();
    render(
      <Modal
        open
        title="继续认证"
        okText="重新登录"
        cancelText="稍后"
        okButtonProps={{ variant: 'solid' }}
        onOk={confirm}
      />
    );
    const action = await screen.findByRole('button', { name: '重新登录' });
    expect(action.classList.contains('ant-btn-variant-solid')).toBe(true);
    expect(
      screen.getByRole('button', { name: '稍后' }).classList.contains('ant-btn-variant-text')
    ).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
    fireEvent.click(action);
    expect(confirm).toHaveBeenCalledOnce();
  });
  it('puts neutral cancellation before the primary confirmation', async () => {
    render(<Modal open title="保存确认" okText="保存" cancelText="取消" />);
    const dialog = await screen.findByRole('dialog', { name: '保存确认' });
    const confirm = within(dialog).getByRole('button', { name: '保存' });
    expect(confirm.classList.contains('ant-btn-color-primary')).toBe(true);
    expect(confirm.classList.contains('ant-btn-variant-solid')).toBe(true);
    const cancel = within(dialog).getByRole('button', { name: '取消' });
    expect(cancel.classList.contains('keeco-decision-cancel')).toBe(true);
    expect(cancel.nextElementSibling).toBe(confirm);
  });
  it('fills a dangerous confirmation with the danger color', async () => {
    render(<Modal open title="注销确认" okType="danger" okText="确认注销" />);
    const dialog = await screen.findByRole('dialog', { name: '注销确认' });
    const confirm = within(dialog).getByRole('button', { name: '确认注销' });
    expect(confirm.classList.contains('ant-btn-color-dangerous')).toBe(true);
    expect(confirm.classList.contains('ant-btn-variant-solid')).toBe(true);
  });
  it('keeps content, cancellation and semantic sizing in the shared modal', async () => {
    const cancel = vi.fn();
    render(
      <Modal open title="预览" overlaySize="full" onCancel={cancel}>
        <p>预览内容</p>
      </Modal>
    );
    const dialog = await screen.findByRole('dialog', { name: '预览' });
    expect(dialog.style.width).toContain('80rem');
    expect(dialog.style.width).toContain('100%');
    expect(dialog.classList.contains('keeco-overlay-modal')).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(cancel).toHaveBeenCalledOnce();
  });
  it('uses shared sizing for drawers and keeps close handlers', async () => {
    const close = vi.fn();
    render(
      <Drawer open title="详情" overlaySize="wide" onClose={close}>
        详情内容
      </Drawer>
    );
    await screen.findByRole('dialog', { name: '详情' });
    const root = document.querySelector('.keeco-overlay-drawer');
    expect(root?.querySelector('.ant-drawer-content-wrapper')?.getAttribute('style')).toContain(
      '--keeco-drawer-width'
    );
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(close).toHaveBeenCalledOnce();
  });
  it('routes App confirmations through the same responsive shell and preserves async callbacks', async () => {
    const confirmed = vi.fn().mockResolvedValue(undefined);
    function Confirm() {
      const { modal } = App.useApp();
      return (
        <Button
          onClick={() =>
            modal.confirm({
              title: '退出确认',
              content: '保留个人数据',
              onOk: confirmed,
              okType: 'danger',
              okText: '确认退出'
            })
          }
        >
          退出
        </Button>
      );
    }
    render(
      <App>
        <Confirm />
      </App>
    );
    fireEvent.click(screen.getByRole('button', { name: '退出' }));
    const dialog = await screen.findByRole('dialog', { name: '退出确认' });
    expect(dialog.classList.contains('keeco-overlay-modal')).toBe(true);
    expect(confirmed).not.toHaveBeenCalled();
    expect(
      screen.getByRole('button', { name: '确认退出' }).classList.contains('ant-btn-color-dangerous')
    ).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '确认退出' }));
    await waitFor(() => expect(confirmed).toHaveBeenCalledOnce());
    // Finish the close (leave motion + afterClose) while the tree still
    // exists — an unfinished close would leak the imperative claim into the
    // next test (the release rides the wrapped afterClose).
    await awaitClosed('退出确认');
  });
});

/**
 * Hardware BACK through the shared overlays (bridge v1.4), against the REAL
 * installed antd dismissal paths — the same ones the mask, close button and
 * keyboard affordances use. Every press is a DISTINCT host token with
 * `issuedAt`; the mounted controller answers through the real carrier.
 */

const backHarness = vi.hoisted(() => ({
  calls: [] as Array<{ operation: string; payload: Record<string, unknown> | null }>,
  listeners: [] as Array<(event: unknown) => void>
}));

function installBackCarrier(): void {
  const carrier = {
    request: (envelope: {
      key: string;
      operation: string;
      payload: Record<string, unknown> | null;
    }) => {
      backHarness.calls.push({ operation: envelope.operation, payload: envelope.payload });
      return Promise.resolve({
        kind: 'result',
        protocol: { major: 1, minor: 4 },
        key: envelope.key,
        result: { acknowledged: true }
      });
    },
    onEvent: (listener: (event: unknown) => void) => {
      backHarness.listeners.push(listener);
      return () => {
        const at = backHarness.listeners.indexOf(listener);
        if (at >= 0) backHarness.listeners.splice(at, 1);
      };
    }
  };
  vi.stubGlobal('__keecoNativeBridge', carrier);
}

/** One DISTINCT physical press = one FRESH host token (v1.4 issuedAt rides). */
function pushHardwareBack(requestId: string): void {
  for (const listener of [...backHarness.listeners]) {
    listener({ kind: 'navigation.back', requestId, issuedAt: Date.now() });
  }
}

function ControllerProbe() {
  useNativeBackIntentController();
  return null;
}

/**
 * jsdom never finishes antd's CSS motion: the closing overlay keeps its
 * `ant-*-leave`/`ant-*-leave-active` classes forever, so the DOM unmount and
 * `afterClose` (the claim release) only happen once the leave transition
 * ENDS. Fire the real `transitionend` on every leaving element — the exact
 * event rc-motion listens for. No PRODUCT animation is disabled and no
 * behavior assertion is weakened; this only unblocks the same close path a
 * real browser runs. Called inside waitFor retries until the leave settles.
 */
function flushOverlayMotion(): void {
  const leaving = document.querySelectorAll<HTMLElement>(
    '.ant-zoom-leave, .ant-zoom-leave-active, .ant-fade-leave, .ant-fade-leave-active, ' +
      '.ant-slide-leave, .ant-slide-leave-active'
  );
  for (const element of Array.from(leaving)) {
    fireEvent.transitionEnd(element);
  }
}

/** Await an overlay's full close: leave motion flushed, dialog unmounted. */
async function awaitClosed(name: string): Promise<void> {
  await waitFor(() => {
    flushOverlayMotion();
    expect(screen.queryByRole('dialog', { name })).toBeNull();
  });
}

function NestedOverlays() {
  const [drawerOpen, setDrawerOpen] = useState(true);
  const [modalOpen, setModalOpen] = useState(true);
  return (
    <>
      <ControllerProbe />
      <Drawer open={drawerOpen} title="抽屉" onClose={() => setDrawerOpen(false)}>
        <p>抽屉内容</p>
      </Drawer>
      <Modal open={modalOpen} title="弹窗" onCancel={() => setModalOpen(false)}>
        <p>弹窗内容</p>
      </Modal>
    </>
  );
}

afterEach(async () => {
  // Close any imperative modal a test left open, and FINISH the leave motion
  // while the React trees still exist: the wrapped afterClose — the claim
  // release — only runs when the motion ends, so flushing here keeps one
  // test's modal from leaking its claim into the next test's press.
  Modal.destroyAll();
  await waitFor(
    () => {
      flushOverlayMotion();
      expect(document.querySelector('.ant-modal-root')).toBeNull();
    },
    { timeout: 1_000 }
  ).catch(() => undefined);
  cleanup();
  vi.unstubAllGlobals();
  backHarness.calls = [];
  backHarness.listeners = [];
});

describe('shared overlay hardware back', () => {
  it('presses the topmost overlay only: a Modal over a Drawer closes just the Modal', async () => {
    installBackCarrier();
    render(<NestedOverlays />);
    await screen.findByRole('dialog', { name: '弹窗' });
    await screen.findByRole('dialog', { name: '抽屉' });
    await act(async () => {
      pushHardwareBack('nbk-0123456789abcdef');
    });
    await awaitClosed('弹窗');
    expect(await screen.findByRole('dialog', { name: '抽屉' })).toBeTruthy();
    await vi.waitFor(() => expect(backHarness.calls[0]?.payload?.consumed).toBe(true));
    // A DISTINCT second press now reaches the Drawer beneath (its claim is
    // the topmost one left) and closes it through its own onClose.
    await act(async () => {
      pushHardwareBack('nbk-fedcba9876543210');
    });
    await awaitClosed('抽屉');
    await vi.waitFor(() => expect(backHarness.calls[1]?.payload?.consumed).toBe(true));
  });

  it('a keyboard:false Drawer consumes the press WITHOUT closing (nondismissible)', async () => {
    installBackCarrier();
    const close = vi.fn();
    render(
      <>
        <ControllerProbe />
        <Drawer open keyboard={false} title="锁定抽屉" onClose={close}>
          <p>锁定内容</p>
        </Drawer>
      </>
    );
    await screen.findByRole('dialog', { name: '锁定抽屉' });
    await act(async () => {
      pushHardwareBack('nbk-0123456789abcdef');
    });
    expect(close).not.toHaveBeenCalled();
    expect(await screen.findByRole('dialog', { name: '锁定抽屉' })).toBeTruthy();
    await vi.waitFor(() => expect(backHarness.calls[0]?.payload?.consumed).toBe(true));
  });

  it('a confirmLoading Modal consumes the press WITHOUT invoking onCancel', async () => {
    installBackCarrier();
    const cancel = vi.fn();
    render(
      <>
        <ControllerProbe />
        <Modal open confirmLoading title="处理中" onCancel={cancel}>
          <p>提交中</p>
        </Modal>
      </>
    );
    await screen.findByRole('dialog', { name: '处理中' });
    await act(async () => {
      pushHardwareBack('nbk-0123456789abcdef');
    });
    expect(cancel).not.toHaveBeenCalled();
    expect(await screen.findByRole('dialog', { name: '处理中' })).toBeTruthy();
    await vi.waitFor(() => expect(backHarness.calls[0]?.payload?.consumed).toBe(true));
  });

  it('a declarative onCancel refusal keeps the Modal open; the event is a real Escape', async () => {
    installBackCarrier();
    let received: unknown;
    let refusals = 0;
    render(
      <>
        <ControllerProbe />
        <Modal
          open
          title="脏文档"
          onCancel={(event) => {
            refusals += 1;
            received = event;
            // The document guard refuses: open never flips.
          }}
        >
          <p>未保存更改</p>
        </Modal>
      </>
    );
    await screen.findByRole('dialog', { name: '脏文档' });
    await act(async () => {
      pushHardwareBack('nbk-0123456789abcdef');
    });
    expect(refusals).toBe(1);
    // The handler saw the SAME event shape the keyboard affordance produces
    // (never a bare undefined): a keydown with key Escape.
    expect(received).toBeInstanceOf(KeyboardEvent);
    expect((received as KeyboardEvent).key).toBe('Escape');
    expect((received as KeyboardEvent).type).toBe('keydown');
    expect(await screen.findByRole('dialog', { name: '脏文档' })).toBeTruthy();
    await vi.waitFor(() => expect(backHarness.calls[0]?.payload?.consumed).toBe(true));
  });

  it('an imperative confirm whose onCancel promise stays PENDING keeps it open, press consumed', async () => {
    installBackCarrier();
    render(<ControllerProbe />);
    // A never-settling cancel promise: the in-flight async cancel keeps the
    // dialog open (ActionButton waits for the promise). The REJECTION variant
    // of this semantic is covered through the awaited useModal instance in
    // the promise-authority describe below (a static-confirm rejection is
    // rethrown by antd as an unhandled rejection — its own documented
    // behavior — which would only add noise here).
    const handle = Modal.confirm({
      title: '异步退出',
      content: '稍候',
      onCancel: () => new Promise<void>(() => undefined)
    });
    await screen.findByRole('dialog', { name: '异步退出' });
    await act(async () => {
      pushHardwareBack('nbk-0123456789abcdef');
    });
    // The in-flight async cancel keeps the modal open (ActionButton
    // semantics) and the press is still consumed.
    await vi.waitFor(() => expect(backHarness.calls[0]?.payload?.consumed).toBe(true));
    expect(await screen.findByRole('dialog', { name: '异步退出' })).toBeTruthy();
    handle.destroy();
    await awaitClosed('异步退出');
  });

  it('an imperative confirm whose onCancel promise RESOLVES closes, then the claim is released', async () => {
    installBackCarrier();
    render(<ControllerProbe />);
    let resolveIt: (() => void) | undefined;
    const handle = Modal.confirm({
      title: '异步确认',
      content: '稍候',
      onCancel: () =>
        new Promise<void>((resolve) => {
          resolveIt = resolve;
        })
    });
    await screen.findByRole('dialog', { name: '异步确认' });
    await act(async () => {
      pushHardwareBack('nbk-0123456789abcdef');
    });
    await act(async () => {
      resolveIt?.();
      await Promise.resolve();
    });
    // Resolution closed the modal through antd's own close; the claim was
    // released with it, so the next DISTINCT press falls through unclaimed.
    await awaitClosed('异步确认');
    await act(async () => {
      pushHardwareBack('nbk-fedcba9876543210');
    });
    await vi.waitFor(() => expect(backHarness.calls[1]?.payload?.consumed).toBe(false));
    handle.destroy();
  });

  it('an imperative confirm WITHOUT onCancel closes directly on the press', async () => {
    installBackCarrier();
    render(<ControllerProbe />);
    Modal.confirm({ title: '直接关闭', content: '无取消回调' });
    await screen.findByRole('dialog', { name: '直接关闭' });
    await act(async () => {
      pushHardwareBack('nbk-0123456789abcdef');
    });
    await awaitClosed('直接关闭');
    await vi.waitFor(() => expect(backHarness.calls[0]?.payload?.consumed).toBe(true));
  });

  it('handle.update({ onCancel }) re-targets the back path to the LIVE callback', async () => {
    installBackCarrier();
    render(<ControllerProbe />);
    const first = vi.fn();
    const second = vi.fn();
    const handle = Modal.confirm({ title: '更新回调', content: '稍候', onCancel: first });
    await screen.findByRole('dialog', { name: '更新回调' });
    handle.update({ title: '更新回调', onCancel: second });
    // antd applies a static update on a deferred (setTimeout) render: let the
    // LIVE config actually reach the rendered buttons before the press — a
    // real back press always arrives after render, never between.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await act(async () => {
      pushHardwareBack('nbk-0123456789abcdef');
    });
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledOnce();
    // second is a zero-argument callback returning nothing: it closes.
    await awaitClosed('更新回调');
    await vi.waitFor(() => expect(backHarness.calls[0]?.payload?.consumed).toBe(true));
  });

  it('a keyboard:false imperative confirm consumes the press WITHOUT canceling', async () => {
    installBackCarrier();
    render(<ControllerProbe />);
    const onCancel = vi.fn();
    Modal.confirm({
      title: '锁定确认',
      content: '不可键盘关闭',
      keyboard: false,
      onCancel
    });
    await screen.findByRole('dialog', { name: '锁定确认' });
    await act(async () => {
      pushHardwareBack('nbk-0123456789abcdef');
    });
    expect(onCancel).not.toHaveBeenCalled();
    expect(await screen.findByRole('dialog', { name: '锁定确认' })).toBeTruthy();
    await vi.waitFor(() => expect(backHarness.calls[0]?.payload?.consumed).toBe(true));
    Modal.destroyAll();
  });

  it('a declarative keyboard:false Modal consumes the press WITHOUT invoking onCancel', async () => {
    installBackCarrier();
    const cancel = vi.fn();
    render(
      <>
        <ControllerProbe />
        <Modal open keyboard={false} title="锁定弹窗" onCancel={cancel}>
          <p>不可键盘关闭</p>
        </Modal>
      </>
    );
    await screen.findByRole('dialog', { name: '锁定弹窗' });
    await act(async () => {
      pushHardwareBack('nbk-0123456789abcdef');
    });
    expect(cancel).not.toHaveBeenCalled();
    expect(await screen.findByRole('dialog', { name: '锁定弹窗' })).toBeTruthy();
    await vi.waitFor(() => expect(backHarness.calls[0]?.payload?.consumed).toBe(true));
  });

  it('a DISABLED cancel affordance consumes the press WITHOUT closing or calling onCancel', async () => {
    installBackCarrier();
    render(<ControllerProbe />);
    const onCancel = vi.fn();
    Modal.confirm({
      title: '禁用取消',
      content: '取消按钮不可用',
      onCancel,
      cancelButtonProps: { disabled: true }
    });
    await screen.findByRole('dialog', { name: '禁用取消' });
    await act(async () => {
      pushHardwareBack('nbk-0123456789abcdef');
    });
    expect(onCancel).not.toHaveBeenCalled();
    expect(await screen.findByRole('dialog', { name: '禁用取消' })).toBeTruthy();
    await vi.waitFor(() => expect(backHarness.calls[0]?.payload?.consumed).toBe(true));
    Modal.destroyAll();
  });

  it('a NONCANCELABLE topmost info never cancels the confirmation beneath it', async () => {
    installBackCarrier();
    render(<ControllerProbe />);
    const underlyingCancel = vi.fn();
    Modal.confirm({
      title: '底层确认',
      content: '等待决定',
      cancelText: '取消',
      onCancel: underlyingCancel
    });
    await screen.findByRole('dialog', { name: '底层确认' });
    const infoHandle = Modal.info({ title: '顶层通知', content: '无取消按钮' });
    await screen.findByRole('dialog', { name: '顶层通知' });
    // BACK on the noncancelable topmost info: consumed WITHOUT closing — and
    // with per-dialog markers it can NEVER reach through to the underlying
    // confirmation's Cancel button.
    await act(async () => {
      pushHardwareBack('nbk-0123456789abcdef');
    });
    expect(underlyingCancel).not.toHaveBeenCalled();
    expect(await screen.findByRole('dialog', { name: '底层确认' })).toBeTruthy();
    expect(await screen.findByRole('dialog', { name: '顶层通知' })).toBeTruthy();
    await vi.waitFor(() => expect(backHarness.calls[0]?.payload?.consumed).toBe(true));
    // Explicitly close the top overlay; the next DISTINCT press cancels ONLY
    // the underlying confirmation through its REAL Cancel affordance.
    infoHandle.destroy();
    await awaitClosed('顶层通知');
    await act(async () => {
      pushHardwareBack('nbk-fedcba9876543210');
    });
    expect(underlyingCancel).toHaveBeenCalledOnce();
    await awaitClosed('底层确认');
    await vi.waitFor(() => expect(backHarness.calls[1]?.payload?.consumed).toBe(true));
  });

  it('a CUSTOM-FOOTER topmost confirm without a Cancel button consumes only', async () => {
    installBackCarrier();
    render(<ControllerProbe />);
    const underlyingCancel = vi.fn();
    Modal.confirm({
      title: '被覆盖确认',
      content: '等待决定',
      cancelText: '取消',
      onCancel: underlyingCancel
    });
    await screen.findByRole('dialog', { name: '被覆盖确认' });
    const topHandle = Modal.confirm({
      title: '自定义页脚',
      content: '页脚无取消按钮',
      footer: () => (
        <button type="button" onClick={() => topHandle.destroy()}>
          知道了
        </button>
      )
    });
    await screen.findByRole('dialog', { name: '自定义页脚' });
    await act(async () => {
      pushHardwareBack('nbk-0123456789abcdef');
    });
    expect(underlyingCancel).not.toHaveBeenCalled();
    expect(await screen.findByRole('dialog', { name: '被覆盖确认' })).toBeTruthy();
    expect(await screen.findByRole('dialog', { name: '自定义页脚' })).toBeTruthy();
    await vi.waitFor(() => expect(backHarness.calls[0]?.payload?.consumed).toBe(true));
    topHandle.destroy();
    await awaitClosed('自定义页脚');
    await act(async () => {
      pushHardwareBack('nbk-fedcba9876543210');
    });
    expect(underlyingCancel).toHaveBeenCalledOnce();
    await awaitClosed('被覆盖确认');
    await vi.waitFor(() => expect(backHarness.calls[1]?.payload?.consumed).toBe(true));
  });

  it('a FUNCTIONAL update re-targets the back path through the LIVE merged config', async () => {
    installBackCarrier();
    render(<ControllerProbe />);
    const stale = vi.fn();
    const live = vi.fn();
    const handle = Modal.confirm({ title: '函数更新', content: '稍候', onCancel: stale });
    await screen.findByRole('dialog', { name: '函数更新' });
    handle.update((prev) => ({ ...prev, onCancel: live }));
    // The deferred static-update render (see the object-update test above).
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await act(async () => {
      pushHardwareBack('nbk-0123456789abcdef');
    });
    expect(stale).not.toHaveBeenCalled();
    expect(live).toHaveBeenCalledOnce();
    await awaitClosed('函数更新');
    await vi.waitFor(() => expect(backHarness.calls[0]?.payload?.consumed).toBe(true));
  });
});

/**
 * The imperative handle's PROMISE authority (real App.useApp useModal): the
 * await must stay PENDING until the person actually decides — onConfirm is
 * the ONLY settlement authority. This is the permanent regression for the
 * approval bypass (a wrapped handle that truthy-settled before any decision,
 * on web just as on mobile).
 */
function AwaitingConfirm(props: { onCancel?: () => unknown }) {
  const { modal } = App.useApp();
  const [decision, setDecision] = useState('idle');
  return (
    <>
      <ControllerProbe />
      <button
        onClick={() => {
          setDecision('pending');
          const handle = modal.confirm({
            title: '共享确认',
            content: '等待决定',
            okText: '确认',
            cancelText: '取消',
            onCancel: props.onCancel
          });
          void Promise.resolve(handle).then((value) =>
            setDecision(value ? 'confirmed' : 'cancelled')
          );
        }}
      >
        打开确认
      </button>
      <output aria-label="decision">{decision}</output>
    </>
  );
}

describe('shared imperative confirmation promise authority', () => {
  it('stays PENDING until the person decides; the real Cancel settles false', async () => {
    installBackCarrier();
    render(
      <App>
        <AwaitingConfirm />
      </App>
    );
    fireEvent.click(screen.getByRole('button', { name: '打开确认' }));
    await screen.findByRole('dialog', { name: '共享确认' });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    // The supervisor's proof: before any decision the await is still pending.
    expect(screen.getByLabelText('decision').textContent).toBe('pending');
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByLabelText('decision').textContent).toBe('cancelled');
    await awaitClosed('共享确认');
  });

  it('the real OK settles true', async () => {
    installBackCarrier();
    render(
      <App>
        <AwaitingConfirm />
      </App>
    );
    fireEvent.click(screen.getByRole('button', { name: '打开确认' }));
    await screen.findByRole('dialog', { name: '共享确认' });
    fireEvent.click(screen.getByRole('button', { name: '确认' }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByLabelText('decision').textContent).toBe('confirmed');
    await awaitClosed('共享确认');
  });

  it('a hardware BACK press drives the REAL Cancel affordance and settles false', async () => {
    installBackCarrier();
    render(
      <App>
        <AwaitingConfirm />
      </App>
    );
    fireEvent.click(screen.getByRole('button', { name: '打开确认' }));
    await screen.findByRole('dialog', { name: '共享确认' });
    await act(async () => {
      pushHardwareBack('nbk-0123456789abcdef');
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByLabelText('decision').textContent).toBe('cancelled');
    await awaitClosed('共享确认');
    await vi.waitFor(() => expect(backHarness.calls[0]?.payload?.consumed).toBe(true));
  });

  it('an ASYNC cancellation keeps the dialog open AND the await pending; resolution settles once', async () => {
    installBackCarrier();
    let settle: (() => void) | undefined;
    render(
      <App>
        <AwaitingConfirm
          onCancel={() =>
            new Promise<void>((resolve) => {
              settle = resolve;
            })
          }
        />
      </App>
    );
    fireEvent.click(screen.getByRole('button', { name: '打开确认' }));
    await screen.findByRole('dialog', { name: '共享确认' });
    await act(async () => {
      pushHardwareBack('nbk-0123456789abcdef');
    });
    // ActionButton semantics: the returned promise WAITS — no settlement, no
    // close, the press is consumed.
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByLabelText('decision').textContent).toBe('pending');
    expect(await screen.findByRole('dialog', { name: '共享确认' })).toBeTruthy();
    await vi.waitFor(() => expect(backHarness.calls[0]?.payload?.consumed).toBe(true));
    await act(async () => {
      settle?.();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByLabelText('decision').textContent).toBe('cancelled');
    await awaitClosed('共享确认');
  });

  it('an ASYNC cancellation REJECTION keeps the dialog open AND the await pending', async () => {
    installBackCarrier();
    let rejectIt: ((reason?: unknown) => void) | undefined;
    render(
      <App>
        <AwaitingConfirm
          onCancel={() =>
            new Promise<void>((_resolve, reject) => {
              rejectIt = reject;
            })
          }
        />
      </App>
    );
    fireEvent.click(screen.getByRole('button', { name: '打开确认' }));
    await screen.findByRole('dialog', { name: '共享确认' });
    await act(async () => {
      pushHardwareBack('nbk-0123456789abcdef');
    });
    await act(async () => {
      rejectIt?.(new Error('refused'));
      await Promise.resolve();
      await Promise.resolve();
    });
    // ActionButton semantics: a rejected cancel promise is an async refusal —
    // the dialog STAYS OPEN and the hook promise stays UNSETTLED (neither
    // confirmed nor cancelled).
    expect(screen.getByLabelText('decision').textContent).toBe('pending');
    expect(await screen.findByRole('dialog', { name: '共享确认' })).toBeTruthy();
    // The person then decides OK: the REAL settlement authority fires once.
    fireEvent.click(screen.getByRole('button', { name: '确认' }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByLabelText('decision').textContent).toBe('confirmed');
    await awaitClosed('共享确认');
  });
  it('is a bottom sheet below the mobile breakpoint and a full page for a long form', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === MOBILE_FORM_QUERY,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn()
    }));
    const fields = (count: number) =>
      Array.from({ length: count }, (_, index) => <div className="ant-form-item" key={index} />);
    const { rerender } = render(
      <Modal open title="重命名" onCancel={vi.fn()}>
        {fields(2)}
      </Modal>
    );
    const dialog = await screen.findByRole('dialog', { name: '重命名' });
    expect(dialog.classList.contains('keeco-overlay-sheet')).toBe(true);
    rerender(
      <Modal open title="重命名" onCancel={vi.fn()}>
        {fields(7)}
      </Modal>
    );
    await waitFor(() => expect(dialog.classList.contains('keeco-overlay-form')).toBe(true));
    expect(dialog.classList.contains('keeco-overlay-sheet')).toBe(false);
    render(
      <Modal open title="备注" onCancel={vi.fn()}>
        <textarea />
      </Modal>
    );
    const multiline = await screen.findByRole('dialog', { name: '备注' });
    await waitFor(() => expect(multiline.classList.contains('keeco-overlay-form')).toBe(true));
    vi.unstubAllGlobals();
  });
});
