import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { DesktopWindowProvider } from '@keeco/components/advanced/DesktopWindowContext';
import {
  FileEditingProvider,
  FileEditingTab,
  useDirtyFileTabs,
  useFileEditingState
} from './FileEditingState';
afterEach(cleanup);
function Editor({ dirty }: { dirty: boolean }) {
  useFileEditingState(dirty);
  return null;
}
it('protects the app window while any editor is dirty, and clears the warning after all saves', async () => {
  const setCloseWarning = vi.fn();
  const desktop = { embedded: true, setCloseWarning, preservesDestination: () => false };
  const view = (a: boolean, b: boolean) => (
    <DesktopWindowProvider value={desktop}>
      <FileEditingProvider>
        <Editor dirty={a} />
        <Editor dirty={b} />
      </FileEditingProvider>
    </DesktopWindowProvider>
  );
  const mounted = render(view(true, true));
  await waitFor(() =>
    expect(setCloseWarning).toHaveBeenLastCalledWith(expect.stringContaining('未保存'))
  );
  mounted.rerender(view(false, true));
  await waitFor(() =>
    expect(setCloseWarning).toHaveBeenLastCalledWith(expect.stringContaining('未保存'))
  );
  mounted.rerender(view(false, false));
  await waitFor(() => expect(setCloseWarning).toHaveBeenLastCalledWith(undefined));
});

it('aggregates multiple editor reporters per tab and preserves dirty background tabs', async () => {
  function ReadState() {
    return <output>{[...useDirtyFileTabs()].sort().join(',')}</output>;
  }
  const view = (a: boolean, b: boolean) => (
    <FileEditingProvider>
      <FileEditingTab tabKey="one">
        <Editor dirty={a} />
        <Editor dirty={b} />
      </FileEditingTab>
      <FileEditingTab tabKey="two">
        <Editor dirty />
      </FileEditingTab>
      <ReadState />
    </FileEditingProvider>
  );
  const mounted = render(view(true, true));
  await waitFor(() =>
    expect(mounted.container.querySelector('output')?.textContent).toBe('one,two')
  );
  mounted.rerender(view(false, true));
  await waitFor(() =>
    expect(mounted.container.querySelector('output')?.textContent).toBe('one,two')
  );
  mounted.rerender(view(false, false));
  await waitFor(() => expect(mounted.container.querySelector('output')?.textContent).toBe('two'));
});

it('blocks browser unload while a background editor reports dirty or saving, then releases after save', async () => {
  const view = (dirty: boolean) => (
    <FileEditingProvider>
      <FileEditingTab tabKey="background">
        <Editor dirty={dirty} />
      </FileEditingTab>
    </FileEditingProvider>
  );
  const mounted = render(view(true));
  const attempt = () => {
    const event = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  };
  await waitFor(() => expect(attempt()).toBe(true));
  mounted.rerender(view(false));
  await waitFor(() => expect(attempt()).toBe(false));
});
