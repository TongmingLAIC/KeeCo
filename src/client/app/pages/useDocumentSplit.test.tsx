import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { documentSplitSize, useDocumentSplit } from './useDocumentSplit';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('prioritizes the document with a bounded chat width and keeps both sides usable when resized', () => {
  expect(documentSplitSize(1668).width).toBe(1268);
  expect(documentSplitSize(1280).width).toBe(960);
  expect(documentSplitSize(960).width).toBe(640);
  expect(documentSplitSize(1668, 0.5).width).toBe(834);
  expect(documentSplitSize(1668, 0).width).toBe(360);
  expect(documentSplitSize(1668, 1).width).toBe(1348);
  expect(documentSplitSize(1024, 0.5).width).toBe(512);
  expect(documentSplitSize(700, 0.5)).toMatchObject({ stacked: true, width: 700 });
});

it('resizes only the outer split, gives narrow documents a full row and preserves the conversation on close', () => {
  let workspaceWidth = 1668;
  let measure = () => {};
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
    () => ({ width: workspaceWidth }) as DOMRect
  );
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: () => void) {
        measure = callback;
      }
      observe() {}
      disconnect() {}
    }
  );
  function Workspace({ open }: { open: boolean }) {
    const split = useDocumentSplit(open);
    return (
      <section ref={split.ref} style={split.style} data-testid="workspace" data-layout={split.mode}>
        <div>
          <input aria-label="draft" defaultValue="未发送的草稿" />
          <button onClick={() => split.resize?.onResize(1000)}>resize</button>
          <button onClick={split.resize?.onReset}>reset</button>
        </div>
        {open && <aside>文档</aside>}
      </section>
    );
  }
  const view = render(<Workspace open />);
  const root = screen.getByTestId('workspace');
  expect(root.style.getPropertyValue('--agent-home-doc-track')).toBe('1268px');
  expect(root.style.gridTemplateColumns).toBe('var(--agent-home-doc-track, 75%) minmax(0, 1fr)');
  fireEvent.click(screen.getByText('resize'));
  expect(root.style.getPropertyValue('--agent-home-doc-track')).toBe('1000px');
  expect((screen.getByRole('textbox', { name: 'draft' }) as HTMLInputElement).value).toBe(
    '未发送的草稿'
  );
  act(() => {
    workspaceWidth = 700;
    measure();
  });
  expect(root.getAttribute('data-layout')).toBe('stacked');
  expect(root.style.gridTemplateColumns).toBe('minmax(0, 1fr)');
  expect(root.style.gridTemplateRows).toBe('minmax(0, 1.2fr) minmax(0, 1fr)');
  expect(screen.getByRole('textbox', { name: 'draft' })).toBeTruthy();
  view.rerender(<Workspace open={false} />);
  expect(root.style.gridTemplateColumns).toBe('');
  expect((screen.getByRole('textbox', { name: 'draft' }) as HTMLInputElement).value).toBe(
    '未发送的草稿'
  );
  workspaceWidth = 1668;
  view.rerender(<Workspace open />);
  expect(root.style.getPropertyValue('--agent-home-doc-track')).toBe('1268px');
});

it('uses a 4:6 conversation/file split with a left resize handle and resets to that proportion', () => {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
    width: 1200
  } as DOMRect);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    }
  );
  function Workspace() {
    const split = useDocumentSplit(true, 'right');
    return (
      <section ref={split.ref} style={split.style} data-testid="right-workspace">
        <button onClick={() => split.resize?.onResize(850)}>resize</button>
        <button onClick={split.resize?.onReset}>reset</button>
        <span>{split.resize?.edge}</span>
      </section>
    );
  }
  render(<Workspace />);
  const root = screen.getByTestId('right-workspace');
  expect(root.style.gridTemplateColumns).toBe('minmax(0, 1fr) var(--agent-home-doc-track, 45%)');
  expect(root.style.getPropertyValue('--agent-home-doc-track')).toBe('540px');
  expect(screen.getByText('left')).toBeTruthy();
  fireEvent.click(screen.getByText('resize'));
  expect(root.style.getPropertyValue('--agent-home-doc-track')).toBe('850px');
  fireEvent.click(screen.getByText('reset'));
  expect(root.style.getPropertyValue('--agent-home-doc-track')).toBe('540px');
});

it('observes the replacement workspace when document resolution remounts the collaboration scope', () => {
  let width = 1200;
  const observe = vi.fn();
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
    () => ({ width }) as DOMRect
  );
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe = observe;
      disconnect() {}
    }
  );
  function Workspace({ scope }: { scope: string }) {
    const split = useDocumentSplit(true, 'right');
    return (
      <section
        key={scope}
        ref={split.ref}
        style={split.style}
        data-testid="scope-workspace"
        data-layout={split.mode}
      />
    );
  }
  const view = render(<Workspace scope="attachment" />);
  expect(
    screen.getByTestId('scope-workspace').style.getPropertyValue('--agent-home-doc-track')
  ).toBe('540px');
  width = 700;
  view.rerender(<Workspace scope="resolved-document" />);
  expect(screen.getByTestId('scope-workspace').getAttribute('data-layout')).toBe('stacked');
  expect(observe).toHaveBeenLastCalledWith(screen.getByTestId('scope-workspace'));
});

it('uses the session ratio after scope changes and clamps it without overwriting the preference', () => {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
    width: 1200
  } as DOMRect);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    }
  );
  const onRatioChange = vi.fn();
  function Workspace({ ratio }: { ratio: number }) {
    const split = useDocumentSplit(true, 'right', true, { ratio, onRatioChange });
    return (
      <section ref={split.ref} style={split.style} data-testid="persist-split">
        <button onClick={split.resize?.onReset}>reset</button>
      </section>
    );
  }
  const view = render(<Workspace ratio={0.4} />);
  expect(screen.getByTestId('persist-split').style.getPropertyValue('--agent-home-doc-track')).toBe(
    '480px'
  );
  view.rerender(<Workspace ratio={0.8} />);
  expect(screen.getByTestId('persist-split').style.getPropertyValue('--agent-home-doc-track')).toBe(
    '880px'
  );
  expect(onRatioChange).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('reset'));
  expect(onRatioChange).toHaveBeenCalledWith(undefined);
});
