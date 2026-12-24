import { renderWithApplicationUI } from '../test/applicationUI';
const render = renderWithApplicationUI(['keeco.office']);
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ArtifactPane from './ArtifactPane';
import {
  describeSessionResource,
  downloadSessionResource,
  readSessionResourceBlob,
  readSessionResourceText,
  readSessionResourceSnapshot
} from './sessionApi';
import type { SessionItemView } from './types';

const officeWorkspace = vi.hoisted(() => ({ available: false, open: vi.fn() }));

vi.mock('./sessionApi', () => ({
  describeSessionResource: vi.fn(),
  downloadSessionResource: vi.fn(),
  readSessionResourceBlob: vi.fn(),
  readSessionResourceText: vi.fn(),
  readSessionResourceSnapshot: vi.fn()
}));
vi.mock('@keeco/shared/pluginUI/sessionDocuments', () => ({
  useSessionDocuments: () => officeWorkspace
}));
vi.mock('@keeco/plugins/documents/client/OfficePreview', () => ({
  useOfficePreview: () => ({
    officeWorkspaceAvailable: officeWorkspace.available,
    openOfficePreview: officeWorkspace.open
  }),
  OfficePreviewSurface: ({ documentId, onClose }: { documentId: string; onClose: () => void }) => (
    <section aria-label="文档编辑器">
      {documentId}
      <button onClick={onClose}>关闭文档</button>
    </section>
  )
}));
const createObjectURL = vi.fn();
const revokeObjectURL = vi.fn();
beforeEach(() => {
  createObjectURL.mockReturnValue('blob:preview');
  Object.assign(URL, { createObjectURL, revokeObjectURL });
  vi.mocked(readSessionResourceSnapshot).mockImplementation(
    async (sessionId, resourceId, versionRef) => {
      const description = await describeSessionResource(sessionId, resourceId, versionRef);
      return {
        documentId: description.documentId!,
        version: description.documentVersion!,
        digest: description.digest.replace(/^sha256:/, ''),
        format: 'docx',
        result: {
          inspect: {
            kind: 'docx',
            blocks: [{ blockId: 'p1', type: 'paragraph', text: `快照 ${versionRef} 内容` }]
          }
        }
      };
    }
  );
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  officeWorkspace.available = false;
});
const artifact = (version: string, resourceId = 'document:doc'): SessionItemView => ({
  itemId: `artifact:${resourceId}:${version}`,
  sessionId: 'session',
  kind: 'artifact_version',
  parentItemId: null,
  revision: 1,
  throughCursor: 'cursor',
  audience: 'members',
  payload: { resourceId, versionRef: version }
});

describe('ArtifactPane', () => {
  it('previews a single HTML file directly in an isolated frame', async () => {
    vi.mocked(describeSessionResource).mockResolvedValue({
      name: 'canvas.html',
      contentLength: 42,
      digest: 'digest'
    });
    vi.mocked(readSessionResourceText).mockResolvedValue(
      '<h1>Saved source</h1><script>window.test=1</script>'
    );
    render(<ArtifactPane artifacts={[artifact('v1')]} />);
    const frame = await screen.findByTitle('网页预览：canvas.html');
    expect(screen.getByRole('heading', { name: 'canvas.html' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'canvas.html' }).title).toBe(
      'canvas.html · 网页 · 42 B'
    );
    expect(screen.queryByRole('region', { name: '文件列表' })).toBeNull();
    expect(readSessionResourceText).toHaveBeenCalledWith(
      'session',
      'document:doc',
      'v1',
      expect.any(AbortSignal)
    );
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
    const post = vi.spyOn((frame as HTMLIFrameElement).contentWindow!, 'postMessage');
    fireEvent(
      window,
      new MessageEvent('message', {
        source: (frame as HTMLIFrameElement).contentWindow,
        data: { type: 'keeco-html-ready' }
      })
    );
    expect(post).toHaveBeenCalledWith(
      { type: 'keeco-html-source', html: expect.stringContaining('<h1>Saved source</h1>') },
      '*'
    );
  });
  it('switches between rendered view and source without reading again', async () => {
    vi.mocked(describeSessionResource).mockResolvedValue({
      name: 'canvas.html',
      contentLength: 42,
      digest: 'digest'
    });
    vi.mocked(readSessionResourceText).mockResolvedValue('<h1>Saved source</h1>');
    const onClose = vi.fn();
    render(<ArtifactPane artifacts={[artifact('v1')]} onClose={onClose} />);
    await screen.findByTitle('网页预览：canvas.html');
    const modes = screen.getByRole('group', { name: '文件工具栏' });
    expect(
      modes.closest('header')?.contains(screen.getByRole('heading', { name: 'canvas.html' }))
    ).toBe(true);
    fireEvent.click(within(modes).getByRole('button', { name: '代码' }));
    expect(within(modes).getByRole('button', { name: '代码' }).getAttribute('aria-pressed')).toBe(
      'true'
    );
    expect(screen.getByLabelText('canvas.html 源码').textContent).toBe('<h1>Saved source</h1>');
    expect(screen.queryByTitle('网页预览：canvas.html')).toBeNull();
    fireEvent.click(within(modes).getByRole('button', { name: '预览' }));
    expect(await screen.findByTitle('网页预览：canvas.html')).toBeTruthy();
    expect(readSessionResourceText).toHaveBeenCalledTimes(1);
    fireEvent.click(within(modes).getByRole('button', { name: '关闭面板' }));
    expect(onClose).toHaveBeenCalledOnce();
  });
  it('shows only the latest result of a file and follows a newer one', async () => {
    vi.mocked(describeSessionResource).mockResolvedValue({
      name: 'canvas.html',
      contentLength: 42,
      digest: 'digest'
    });
    vi.mocked(readSessionResourceText).mockResolvedValue('<h1>v</h1>');
    const { rerender } = render(<ArtifactPane artifacts={[artifact('v1')]} />);
    await screen.findByTitle('网页预览：canvas.html');
    rerender(<ArtifactPane artifacts={[artifact('v1'), artifact('v2')]} />);
    await waitFor(() =>
      expect(readSessionResourceText).toHaveBeenLastCalledWith(
        'session',
        'document:doc',
        'v2',
        expect.any(AbortSignal)
      )
    );
    expect(await screen.findByTitle('网页预览：canvas.html')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'canvas.html' })).toBeTruthy();
    expect(screen.queryByRole('region', { name: '文件列表' })).toBeNull();
    expect(screen.queryByRole('group', { name: '版本' })).toBeNull();
    expect(screen.queryByText(/版本/)).toBeNull();
  });
  it('does not execute content when the pinned resource cannot be read', async () => {
    vi.mocked(describeSessionResource).mockResolvedValue({
      name: 'denied.html',
      contentLength: 42,
      digest: 'digest'
    });
    vi.mocked(readSessionResourceText).mockRejectedValue(new Error('读取被拒绝'));
    render(<ArtifactPane artifacts={[artifact('v1')]} />);
    expect(await screen.findByText('读取被拒绝')).toBeTruthy();
    expect(screen.queryByTitle('网页预览：denied.html')).toBeNull();
  });
  it('shows SVG as an image, never as live markup', async () => {
    vi.mocked(describeSessionResource).mockResolvedValue({
      name: 'chart.svg',
      contentLength: 300,
      digest: 'digest'
    });
    vi.mocked(readSessionResourceBlob).mockResolvedValue(new Blob(['<svg/>']));
    render(<ArtifactPane artifacts={[artifact('v1')]} />);
    const image = await screen.findByRole('img', { name: 'chart.svg' });
    expect(image.getAttribute('src')).toBe('blob:preview');
    expect(readSessionResourceBlob).toHaveBeenCalledWith(
      'session',
      'document:doc',
      'v1',
      'image/svg+xml',
      expect.any(AbortSignal)
    );
    expect(readSessionResourceText).not.toHaveBeenCalled();
  });
  it('renders Markdown in the page without raw HTML', async () => {
    vi.mocked(describeSessionResource).mockResolvedValue({
      name: 'notes.md',
      contentLength: 64,
      digest: 'digest'
    });
    vi.mocked(readSessionResourceText).mockResolvedValue(
      '# 标题\n\n正文 **重点**\n\n<img src=x onerror="window.bad=1">'
    );
    render(<ArtifactPane artifacts={[artifact('v1')]} />);
    expect(await screen.findByRole('heading', { name: '标题' })).toBeTruthy();
    expect(screen.getByText('重点').tagName).toBe('STRONG');
    expect(document.querySelector('img[onerror]')).toBeNull();
  });
  it('lists several files first and opens one, with a way back', async () => {
    vi.mocked(describeSessionResource).mockImplementation(async (_session, resourceId) => ({
      name: resourceId === 'document:doc' ? '数据.xlsx' : '演示.pptx',
      contentLength: 10,
      digest: resourceId,
      documentId: resourceId.slice('document:'.length)
    }));
    vi.mocked(downloadSessionResource).mockResolvedValue();
    render(
      <ArtifactPane
        artifacts={[artifact('v1'), artifact('v2'), artifact('v1', 'document:slides')]}
      />
    );
    const list = screen.getByRole('region', { name: '文件列表' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(2);
    const workbook = await within(list).findByRole('button', { name: /数据\.xlsx/ });
    expect(workbook.textContent).toContain('表格');
    expect(workbook.textContent).toContain('10 B');
    expect(workbook.textContent).not.toContain('版本');
    expect(await within(list).findByRole('button', { name: /演示\.pptx/ })).toBeTruthy();
    fireEvent.click(workbook);
    const detail = await screen.findByRole('region', { name: '数据.xlsx' });
    expect(within(detail).queryByRole('group', { name: '版本' })).toBeNull();
    fireEvent.click(within(detail).getByRole('button', { name: '下载' }));
    await waitFor(() =>
      expect(downloadSessionResource).toHaveBeenCalledWith('session', 'document:doc', 'v2')
    );
    fireEvent.click(within(detail).getByRole('button', { name: '返回文件列表' }));
    expect(screen.getByRole('region', { name: '文件列表' })).toBeTruthy();
  });
  it('opens an unversioned file request at its latest result', async () => {
    vi.mocked(describeSessionResource).mockImplementation(async (_session, resourceId) => ({
      name: resourceId === 'document:doc' ? '数据.xlsx' : '演示.pptx',
      contentLength: 10,
      digest: resourceId
    }));
    const artifacts = [artifact('v1'), artifact('v2'), artifact('v1', 'document:slides')];
    const { rerender } = render(<ArtifactPane artifacts={artifacts} />);
    rerender(<ArtifactPane artifacts={artifacts} focus={{ resourceId: 'document:doc', key: 1 }} />);
    expect(await screen.findByRole('region', { name: '数据.xlsx' })).toBeTruthy();
    expect(describeSessionResource).toHaveBeenCalledWith('session', 'document:doc', 'v2');
    expect(describeSessionResource).not.toHaveBeenCalledWith('session', 'document:doc', 'v1');
  });
  it('pins historical Office downloads and references without presenting the current editor as that revision', async () => {
    vi.mocked(describeSessionResource).mockImplementation(
      async (_sessionId, _resourceId, versionRef) => ({
        name: '报告.docx',
        documentId: 'doc',
        documentVersion: Number(versionRef.slice(1)),
        contentLength: 100,
        digest: `sha256:${'a'.repeat(64)}`
      })
    );
    vi.mocked(downloadSessionResource).mockResolvedValue();
    const onReference = vi.fn();
    const { rerender } = render(
      <ArtifactPane
        artifacts={[artifact('v1'), artifact('v6')]}
        focus={{ resourceId: 'document:doc', versionRef: 'v1', key: 1 }}
        onReference={onReference}
      />
    );
    expect(screen.queryByText(/版本 1/)).toBeNull();
    await screen.findByText('快照 v1 内容');
    expect(screen.queryByRole('region', { name: '文档编辑器' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '下载' }));
    await waitFor(() =>
      expect(downloadSessionResource).toHaveBeenCalledWith('session', 'document:doc', 'v1')
    );
    fireEvent.click(screen.getByRole('button', { name: '引用此版本' }));
    expect(onReference).toHaveBeenCalledWith({ resourceId: 'document:doc', versionRef: 'v1' });
    rerender(
      <ArtifactPane
        artifacts={[artifact('v6'), artifact('v1')]}
        focus={{ resourceId: 'document:doc', versionRef: 'v6', key: 2 }}
      />
    );
    expect(await screen.findByText('快照 v6 内容')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '下载' }));
    await waitFor(() =>
      expect(downloadSessionResource).toHaveBeenLastCalledWith('session', 'document:doc', 'v6')
    );
  });
  it('does not silently substitute the current file for an unavailable pinned revision', async () => {
    render(
      <ArtifactPane
        artifacts={[artifact('v6')]}
        focus={{ resourceId: 'document:doc', versionRef: 'v1', key: 1 }}
      />
    );
    expect((await screen.findByRole('alert')).textContent).toContain('所选文件当前不可读取');
    expect(screen.queryByRole('button', { name: '下载' })).toBeNull();
  });
  it('restores a pinned tab without loading the old timeline page and rechecks its access', async () => {
    vi.mocked(describeSessionResource).mockResolvedValue({
      name: '报告.docx',
      documentId: 'doc',
      documentVersion: 1,
      contentLength: 100,
      digest: `sha256:${'a'.repeat(64)}`
    });
    const { unmount } = render(
      <ArtifactPane
        sessionId="session"
        artifacts={[]}
        focus={{ resourceId: 'document:doc', versionRef: 'v1', key: 1 }}
      />
    );
    await screen.findByText('快照 v1 内容');
    expect(describeSessionResource).toHaveBeenCalledWith('session', 'document:doc', 'v1');
    unmount();
    vi.clearAllMocks();
    vi.mocked(describeSessionResource).mockRejectedValue(new Error('permission_revoked'));
    render(
      <ArtifactPane
        sessionId="session"
        artifacts={[]}
        focus={{ resourceId: 'document:doc', versionRef: 'v1', key: 1 }}
      />
    );
    expect((await screen.findByRole('alert')).textContent).toContain('无法读取这份文件');
    expect(readSessionResourceSnapshot).not.toHaveBeenCalled();
    expect(officeWorkspace.open).not.toHaveBeenCalled();
  });
  it('previews an Office file inline when the document workspace is not open', async () => {
    vi.mocked(describeSessionResource).mockResolvedValue({
      name: '真实文档.docx',
      documentId: 'doc',
      documentVersion: 1,
      contentLength: 1234,
      digest: `sha256:${'a'.repeat(64)}`
    });
    vi.mocked(downloadSessionResource).mockResolvedValue();
    const onReference = vi.fn();
    render(<ArtifactPane artifacts={[artifact('v1')]} onReference={onReference} />);
    expect(await screen.findByText('快照 v1 内容')).toBeTruthy();
    expect(screen.queryByText(/sha256:|document:doc/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '下载' }));
    await waitFor(() =>
      expect(downloadSessionResource).toHaveBeenCalledWith('session', 'document:doc', 'v1')
    );
    fireEvent.click(screen.getByRole('button', { name: '引用此版本' }));
    expect(onReference).toHaveBeenCalledWith({ resourceId: 'document:doc', versionRef: 'v1' });
  });
  it('hands an Office file to the open document workspace without a second editor', async () => {
    officeWorkspace.available = true;
    vi.mocked(describeSessionResource).mockResolvedValue({
      name: '真实文档.docx',
      documentId: 'saved-doc',
      documentVersion: 1,
      contentLength: 1234,
      digest: `sha256:${'a'.repeat(64)}`
    });
    const onClose = vi.fn();
    render(<ArtifactPane artifacts={[artifact('v1')]} onClose={onClose} />);
    fireEvent.click(await screen.findByRole('button', { name: '打开当前文档' }));
    await waitFor(() =>
      expect(officeWorkspace.open).toHaveBeenCalledExactlyOnceWith({
        documentId: 'saved-doc',
        name: '真实文档.docx'
      })
    );
    expect(screen.queryByRole('button', { name: '在文档区打开' })).toBeNull();
    expect(screen.queryByRole('region', { name: '文档编辑器' })).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });
  it('never invents a filename or document opening target when metadata is unavailable', async () => {
    vi.mocked(describeSessionResource).mockRejectedValue(new Error('not found'));
    render(<ArtifactPane artifacts={[artifact('v1')]} />);
    const alert = within(await screen.findByRole('alert'));
    expect(alert.getByText('无法读取这份文件，请检查资源权限后重试。')).toBeTruthy();
    expect(alert.getByRole('button', { name: '重试' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: '文件' })).toBeTruthy();
    expect(screen.queryByText(/document:doc|artifact:/)).toBeNull();
    expect(screen.queryByRole('button', { name: '在文档区打开' })).toBeNull();
  });
});

it('uses the content action host without a duplicate file heading and downloads the pinned version', async () => {
  vi.mocked(describeSessionResource).mockResolvedValue({
    name: 'canvas.html',
    contentLength: 20,
    digest: 'digest'
  });
  vi.mocked(readSessionResourceText).mockResolvedValue('<h1>Canvas</h1>');
  vi.mocked(downloadSessionResource).mockResolvedValue(undefined);
  const host = render(<div data-testid="artifact-actions" />);
  render(
    <ArtifactPane
      artifacts={[artifact('v1')]}
      actionsContainer={host.getByTestId('artifact-actions')}
    />
  );
  await screen.findByTitle('网页预览：canvas.html');
  expect(screen.queryByRole('heading', { name: 'canvas.html' })).toBeNull();
  expect(screen.queryByRole('navigation', { name: '文件夹路径' })).toBeNull();
  expect(screen.queryByRole('button', { name: '更多文件操作' })).toBeNull();
  fireEvent.click(await screen.findByRole('button', { name: '下载' }));
  await waitFor(() =>
    expect(downloadSessionResource).toHaveBeenCalledWith('session', 'document:doc', 'v1')
  );
});
