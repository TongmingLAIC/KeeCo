import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { lazy, StrictMode, useState } from 'react';
import { createPortal } from 'react-dom';
import { afterEach, describe, expect, it } from 'vitest';
import { Spin } from 'antd';
import { ContentLoadingBoundary, ContentLoadingIsolation } from './ContentLoadingBoundary';
import { StatusNotice } from './StatusNotice';
import { Skeleton } from './Skeleton';
import { ContentState } from './ContentState';
import { ComponentsProvider } from './ComponentsProvider';
import { PageErrorBoundary } from './PageErrorBoundary';
import { QueryState } from './QueryState';

afterEach(cleanup);

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('one content loading lifecycle', () => {
  it('keeps the same indicator through module, data, nested editor and initialization phases', async () => {
    const module = deferred<{ default: typeof Page }>();
    const editor = deferred<{ default: typeof Editor }>();
    const LazyPage = lazy(() => module.promise);
    const LazyEditor = lazy(() => editor.promise);
    let updatePage!: (ready: boolean) => void;
    let updateEditor!: (ready: boolean) => void;
    function Editor() {
      const [ready, setReady] = useState(false);
      updateEditor = setReady;
      return ready ? (
        <input aria-label="文档" defaultValue="草稿" />
      ) : (
        <ContentState busy title="初始化" />
      );
    }
    function Page() {
      const [ready, setReady] = useState(false);
      updatePage = setReady;
      return ready ? (
        <ContentLoadingBoundary>
          <LazyEditor />
        </ContentLoadingBoundary>
      ) : (
        <ContentState busy title="读取文件" />
      );
    }
    render(
      <StrictMode>
        <PageErrorBoundary>
          <LazyPage />
        </PageErrorBoundary>
      </StrictMode>
    );
    const indicator = screen.getByRole('status', { name: '加载中' });
    const oneIndicator = () => {
      expect(screen.getAllByRole('status')).toEqual([indicator]);
      expect(screen.getByRole('status', { name: '加载中' })).toBe(indicator);
    };
    await act(async () => {
      module.resolve({ default: Page });
      await module.promise;
    });
    oneIndicator();
    await act(async () => updatePage(true));
    oneIndicator();
    await act(async () => {
      editor.resolve({ default: Editor });
      await editor.promise;
    });
    oneIndicator();
    await act(async () => updateEditor(true));
    expect(screen.queryByRole('status')).toBeNull();
    expect((screen.getByRole('textbox', { name: '文档' }) as HTMLInputElement).value).toBe('草稿');
  });

  it('reveals read failures and keeps drafts mounted during background refreshes', async () => {
    const view = render(
      <PageErrorBoundary>
        <ContentState busy title="读取" />
      </PageErrorBoundary>
    );
    expect(screen.getByRole('status', { name: '加载中' })).toBeTruthy();
    view.rerender(
      <PageErrorBoundary>
        <ContentState tone="error" title="读取失败" />
      </PageErrorBoundary>
    );
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('读取失败'));
    expect(screen.queryByRole('status')).toBeNull();
    const query = (refreshing: boolean) => (
      <PageErrorBoundary>
        <QueryState
          isLoading={refreshing}
          error={null}
          data={['item']}
          isEmpty={(data) => !data.length}
        >
          {() => <input aria-label="草稿" defaultValue="" />}
        </QueryState>
      </PageErrorBoundary>
    );
    view.rerender(query(false));
    const draft = screen.getByRole('textbox') as HTMLInputElement;
    fireEvent.change(draft, { target: { value: '保留修改' } });
    view.rerender(query(true));
    expect(screen.getByRole('textbox')).toBe(draft);
    expect(draft.value).toBe('保留修改');
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('starts a new navigation cycle without remounting the page draft', async () => {
    const page = (key: string, pending: boolean) => (
      <PageErrorBoundary resetKey={key}>
        <input aria-label="草稿" defaultValue="" />
        {pending && <ContentState busy title="切换目录" />}
      </PageErrorBoundary>
    );
    const view = render(page('a', false));
    await act(async () => {});
    const draft = screen.getByRole('textbox') as HTMLInputElement;
    fireEvent.change(draft, { target: { value: '保留修改' } });
    view.rerender(page('b', true));
    expect(screen.getByRole('status', { name: '加载中' })).toBeTruthy();
    expect(screen.queryByRole('textbox')).toBeNull();
    view.rerender(page('b', false));
    await waitFor(() => expect(screen.getByRole('textbox')).toBe(draft));
    expect(draft.value).toBe('保留修改');
  });

  it('keeps interactive shells usable and isolates portalled dialogs', async () => {
    render(
      <ContentLoadingBoundary mode="module">
        <input aria-label="首页输入" />
        <ContentState busy title="读取常用插件" />
        {createPortal(
          <ContentLoadingIsolation>
            <ContentLoadingBoundary>
              <ContentState busy title="读取对话框" />
            </ContentLoadingBoundary>
          </ContentLoadingIsolation>,
          document.body
        )}
      </ContentLoadingBoundary>
    );
    await act(async () => {});
    expect(screen.getByRole('textbox', { name: '首页输入' })).toBeTruthy();
    expect(screen.getByText('读取常用插件')).toBeTruthy();
    expect(screen.getAllByRole('status')).toHaveLength(2);
    expect(screen.getAllByRole('status', { name: '加载中' })).toHaveLength(1);
  });

  it('joins library spinners and releases the region when they stop', async () => {
    const page = (pending: boolean) => (
      <ComponentsProvider>
        <ContentLoadingBoundary>
          <Spin spinning={pending}>
            <input aria-label="结果" />
          </Spin>
        </ContentLoadingBoundary>
      </ComponentsProvider>
    );
    const view = render(page(true));
    expect(screen.getAllByRole('status')).toHaveLength(1);
    expect(screen.queryByRole('textbox')).toBeNull();
    view.rerender(page(false));
    await waitFor(() => expect(screen.getByRole('textbox')).toBeTruthy());
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('shares one status across independent reads without blocking the ready page', () => {
    const page = (pending: number) => (
      <StrictMode>
        <ContentLoadingBoundary mode="module">
          <input aria-label="搜索" />
          {pending >= 3 && <ContentState busy title="读取目录" />}
          {pending >= 2 && <Skeleton />}
          {pending >= 1 && (
            <StatusNotice role="status" tone="loading">
              读取详情
            </StatusNotice>
          )}
        </ContentLoadingBoundary>
      </StrictMode>
    );
    const { container, rerender } = render(page(3));
    const field = screen.getByRole('textbox');
    field.focus();
    for (const pending of [3, 2, 1, 0]) {
      rerender(page(pending));
      expect(container.querySelectorAll('.loading-logo')).toHaveLength(pending ? 1 : 0);
      expect(screen.queryAllByRole('status')).toHaveLength(pending ? 1 : 0);
      expect(document.activeElement).toBe(field);
    }
  });

  it('reveals a lazy interactive shell while its optional data is still loading', async () => {
    function Shell() {
      return (
        <>
          <input aria-label="首页输入" />
          <ContentState busy title="读取常用插件" />
        </>
      );
    }
    const module = deferred<{ default: typeof Shell }>();
    const LazyShell = lazy(() => module.promise);
    render(
      <ContentLoadingBoundary mode="module">
        <LazyShell />
      </ContentLoadingBoundary>
    );
    expect(screen.getByRole('status', { name: '加载中' })).toBeTruthy();
    await act(async () => {
      module.resolve({ default: Shell });
      await module.promise;
    });
    expect(screen.getByRole('textbox', { name: '首页输入' })).toBeTruthy();
    expect(screen.queryByRole('status', { name: '加载中' })).toBeNull();
    expect(screen.getAllByRole('status')).toHaveLength(1);
  });
});
