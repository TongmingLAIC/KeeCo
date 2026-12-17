import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AgentComposer,
  AgentComposerAction,
  AgentComposerControl,
  AgentComposerInput,
  AgentComposerStatus,
  AgentComposerToolbar
} from './AgentComposer';

describe('AgentComposer', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('exposes a controlled input and submits with Enter', () => {
    const onSubmit = vi.fn();
    const onValueChange = vi.fn();

    render(
      <AgentComposer ariaLabel="能力输入">
        <AgentComposerInput
          inputAriaLabel="能力描述"
          value="整理合同"
          onSubmit={onSubmit}
          onValueChange={onValueChange}
        />
        <AgentComposerToolbar
          start={
            <>
              <span>附件</span>
              <AgentComposerControl aria-label="选择模型" label="qwen" meta="标准" />
            </>
          }
          end={<AgentComposerAction aria-label="提交">↑</AgentComposerAction>}
        />
        <AgentComposerStatus label="已连接" />
      </AgentComposer>
    );

    const input = screen.getByRole('textbox', { name: '能力描述' });
    expect(input.closest('[data-agent-composer]')).toBeTruthy();
    fireEvent.change(input, { target: { value: '整理两份合同' } });
    expect(onValueChange).toHaveBeenCalledWith('整理两份合同');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(screen.getByText('附件')).toBeTruthy();
    expect(screen.getByRole('button', { name: '选择模型' })).toBeTruthy();
    expect(screen.getByRole('status', { name: '已连接' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '提交' })).toBeTruthy();
  });

  it('keeps Shift+Enter for line breaks and respects host keyboard handling', () => {
    const onSubmit = vi.fn();
    const onKeyDown = vi.fn((event: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if (event.key === 'Enter' && !event.shiftKey) event.preventDefault();
    });

    render(
      <AgentComposer>
        <AgentComposerInput
          value="继续"
          onSubmit={onSubmit}
          onValueChange={() => undefined}
          onKeyDown={onKeyDown}
        />
      </AgentComposer>
    );

    const input = screen.getByRole('textbox', { name: '消息输入' });
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(onKeyDown).toHaveBeenCalledTimes(2);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('re-measures the row height and re-anchors stale scroll when the shared appearance typography changes', () => {
    render(
      <AgentComposerInput
        inputAriaLabel="消息"
        value="保留的草稿"
        onValueChange={() => undefined}
        minRows={1}
        maxRows={3}
      />
    );
    const textarea = screen.getByRole('textbox', { name: '消息' }) as HTMLTextAreaElement;
    // jsdom resolves border widths to the keyword 'medium' (unparseable); pin
    // them to 0px so the sizer's arithmetic matches a real browser's numbers.
    textarea.style.borderWidth = '0px';
    let recorded = '';
    Object.defineProperty(textarea.style, 'height', {
      configurable: true,
      get: () => recorded,
      set: (next: string) => {
        recorded = next;
      }
    });
    // A scrollTop left over from the previous (smaller) font metrics would
    // show half lines after the reflow.
    textarea.scrollTop = 17;
    act(() => {
      window.dispatchEvent(new Event('keeco:themechange'));
    });
    // The appearance change re-ran the sizer without touching the draft, and
    // snapped the stale scroll to the nearest whole row of the new metrics.
    expect(recorded).toBe('24px');
    expect(textarea.scrollTop).toBe(24);
    expect((screen.getByRole('textbox', { name: '消息' }) as HTMLTextAreaElement).value).toBe(
      '保留的草稿'
    );
  });

  it.each([
    { native: false, maxRows: 3, reads: 1 },
    { native: false, maxRows: 1, reads: 0 },
    { native: true, maxRows: 3, reads: 0 }
  ])(
    'preserves the caret with $reads layout reads per edit ($native, $maxRows rows)',
    ({ native, maxRows, reads }) => {
      vi.stubGlobal('CSS', { ...globalThis.CSS, supports: () => native });
      const submit = vi.fn();
      function Draft() {
        const [value, setValue] = useState('');
        return (
          <AgentComposerInput
            inputAriaLabel="消息"
            value={value}
            onValueChange={setValue}
            onSubmit={() => submit(value)}
            minRows={1}
            maxRows={maxRows}
            style={{ borderWidth: 0, padding: 0, lineHeight: '24px' }}
          />
        );
      }
      render(<Draft />);
      const textarea = screen.getByRole('textbox', { name: '消息' }) as HTMLTextAreaElement;
      const measure = vi.fn(() => 200);
      Object.defineProperty(textarea, 'scrollHeight', { get: measure });
      textarea.scrollTop = 17;
      fireEvent.change(textarea, {
        target: { value: '继续写', selectionStart: 1, selectionEnd: 2 }
      });
      expect(measure).toHaveBeenCalledTimes(reads);
      expect(native ? textarea.style.maxHeight : textarea.style.height).toBe(`${maxRows * 24}px`);
      expect(textarea.scrollTop).toBe(17);
      expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([1, 2]);
      fireEvent.keyDown(textarea, { key: 'Enter', isComposing: true });
      expect(submit).not.toHaveBeenCalled();
      fireEvent.keyDown(textarea, { key: 'Enter' });
      expect(submit).toHaveBeenCalledWith('继续写');
    }
  );

  it('re-anchors scroll only for width-driven observer callbacks, not its own height changes', async () => {
    const fire: Array<() => void> = [];
    class TriggerableObserver {
      constructor(private readonly callback: () => void) {
        fire.push(() => this.callback());
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    const originalObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = TriggerableObserver as unknown as typeof ResizeObserver;
    try {
      render(
        <AgentComposerInput
          inputAriaLabel="消息"
          value="多行草稿"
          onValueChange={() => undefined}
          minRows={1}
          maxRows={3}
        />
      );
      const textarea = screen.getByRole('textbox', { name: '消息' }) as HTMLTextAreaElement;
      textarea.style.borderWidth = '0px';
      // The observer effect captured jsdom's real clientWidth (0) at mount;
      // the fake starts from that same baseline so the first callback reads
      // as "width unchanged".
      let fakeWidth = 0;
      Object.defineProperty(textarea, 'clientWidth', {
        configurable: true,
        get: () => fakeWidth
      });
      textarea.scrollTop = 17;
      // Height-only callback: the box grew while typing, the width is the same.
      act(() => {
        fire.forEach((trigger) => trigger());
      });
      await act(async () => {
        await new Promise((resolve) => requestAnimationFrame(resolve));
      });
      expect(textarea.scrollTop).toBe(17);
      // Rotation narrowed the box: a width-driven rewrap re-anchors the
      // stale scroll to the nearest whole row of the current metrics.
      fakeWidth = 220;
      act(() => {
        fire.forEach((trigger) => trigger());
      });
      await act(async () => {
        await new Promise((resolve) => requestAnimationFrame(resolve));
      });
      expect(textarea.scrollTop).toBe(24);
    } finally {
      globalThis.ResizeObserver = originalObserver;
    }
  });
});
