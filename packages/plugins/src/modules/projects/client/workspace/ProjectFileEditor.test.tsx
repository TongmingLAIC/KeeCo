import { App, ConfigProvider } from '@keeco/components/basic';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { ProjectFileEditor, ProjectFileReader } from './ProjectFileEditor';
import { readProjectFileContent } from './projectFileContent';
import { writeProjectFile, readProjectFileBlob } from '@keeco/plugins/projects/client/projectApi';
import { ApiError } from '@keeco/shared/api/errors';
const presentation = vi.hoisted(() => ({ readOnly: false }));
vi.mock('@keeco/shared/hooks/useFileReadOnlyPresentation', () => ({
  useFileReadOnlyPresentation: () => presentation.readOnly
}));
vi.mock('./projectFileContent', () => ({ readProjectFileContent: vi.fn() }));
vi.mock('@keeco/plugins/projects/client/projectApi', () => ({
  writeProjectFile: vi.fn(),
  readProjectFileBlob: vi.fn()
}));
vi.mock('@keeco/components/advanced/fileExplorer/FileContentDiff', () => ({
  default: ({ original, modified }: { original: string; modified: string }) => (
    <section aria-label="文件版本对照">
      <pre>{original}</pre>
      <pre>{modified}</pre>
    </section>
  )
}));
const officeMock = vi.hoisted(() => ({
  instance: null as {
    trigger: ReturnType<typeof vi.fn>;
    focus: ReturnType<typeof vi.fn>;
  } | null,
  setPresent: null as ((present: boolean) => void) | null
}));

vi.mock('@keeco/plugins/documents/client/OfficeCodeEditor', async () => {
  const { useEffect, useState } = await import('react');
  return {
    OfficeCodeEditor: ({
      value,
      onChange,
      readOnly,
      onMount,
      onDispose
    }: {
      value: string;
      onChange: (value: string) => void;
      readOnly: boolean;
      onMount?: (instance: {
        trigger: ReturnType<typeof vi.fn>;
        focus: ReturnType<typeof vi.fn>;
      }) => void;
      onDispose?: () => void;
    }) => {
      const [present, setPresent] = useState(true);
      useEffect(() => {
        officeMock.setPresent = setPresent;
        return () => {
          officeMock.setPresent = null;
        };
      }, []);
      useEffect(() => {
        if (!present) return;
        const instance = { trigger: vi.fn(), focus: vi.fn() };
        officeMock.instance = instance;
        onMount?.(instance);
        return () => {
          officeMock.instance = null;
          onDispose?.();
        };
      }, [present]);
      if (!present) return null;
      return (
        <textarea
          aria-label="项目原文"
          value={value}
          readOnly={readOnly}
          onChange={(event) => onChange(event.target.value)}
        />
      );
    }
  };
});
const file = {
  path: 'a.ts',
  version: 4,
  digest: 'd',
  sizeBytes: 3,
  updatedAt: '',
  lifecycle: 'alive' as const
};
beforeEach(() => {
  presentation.readOnly = false;
  vi.resetAllMocks();
  vi.mocked(readProjectFileContent).mockResolvedValue({
    file,
    formatClass: 'text',
    text: 'old',
    offset: 0,
    totalCharacters: 3,
    nextOffset: null
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('shows when the read-only file was last updated', async () => {
  const updatedAt = '2026-12-03T09:30:00Z';
  vi.mocked(readProjectFileContent).mockResolvedValue({
    file: { ...file, updatedAt },
    formatClass: 'text',
    text: 'old',
    offset: 0,
    totalCharacters: 3,
    nextOffset: null
  });
  const { container } = render(<ProjectFileReader projectId="p" path="a.ts" />);
  await screen.findByText('old');
  // The read-only preview otherwise drops the file's modified time; the reader
  // must surface it the way the file list does.
  expect(container.querySelector(`time[datetime="${updatedAt}"]`)).not.toBeNull();
});

it('requests the saved revision again when the read-only preview is retried', async () => {
  const revision = { version: file.version, digest: 'a'.repeat(64) };
  vi.mocked(readProjectFileContent).mockRejectedValueOnce(new Error('文件已变化，请重新读取。'));
  render(<ProjectFileReader projectId="p" path="a.ts" revision={revision} />);
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(screen.queryByText('old')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  expect(await screen.findByText('old')).toBeTruthy();
  expect(vi.mocked(readProjectFileContent).mock.calls).toEqual([
    ['p', 'a.ts', undefined, { revision, signal: expect.any(AbortSignal) }],
    ['p', 'a.ts', undefined, { revision, signal: expect.any(AbortSignal) }]
  ]);
});

it('formats a project JSON preview when the stored text has a UTF-8 BOM', async () => {
  const text = '\uFEFF{"id":9223372036854775807}';
  vi.mocked(readProjectFileContent).mockResolvedValue({
    file: { ...file, path: 'ids.json', sizeBytes: new TextEncoder().encode(text).length },
    formatClass: 'text',
    text,
    offset: 0,
    totalCharacters: text.length,
    nextOffset: null
  });
  render(<ProjectFileReader projectId="p" path="ids.json" />);
  const preview = await screen.findByRole('region', { name: 'ids.json 源码' });
  expect(preview.querySelector('code')?.textContent).toBe('{\n  "id": 9223372036854775807\n}');
});

it.each([true, false])(
  'cancels a file read when the user switches to another file (readOnly=%s)',
  async (readOnly) => {
    presentation.readOnly = readOnly;
    vi.mocked(readProjectFileContent).mockImplementationOnce(() => new Promise(() => {}));
    const registerGuard = vi.fn();
    const contents = (path: string) => (
      <App>
        <ProjectFileEditor
          projectId="p"
          path={path}
          tabKey={path}
          actionsContainer={null}
          registerGuard={registerGuard}
        />
      </App>
    );
    const view = render(contents('large.ts'));
    await screen.findByText('正在读取文件…');
    const signal = vi.mocked(readProjectFileContent).mock.calls[0]?.[3]?.signal;

    view.rerender(contents('a.ts'));

    if (readOnly) await screen.findByText('old');
    else await screen.findByLabelText('项目原文');
    expect(signal?.aborted).toBe(true);
  }
);

it.each([true, false])(
  'uses the file content area for first-read feedback (readOnly=%s)',
  async (readOnly) => {
    presentation.readOnly = readOnly;
    vi.mocked(readProjectFileContent).mockRejectedValueOnce(new Error('示例读取失败'));
    render(
      <App>
        <ProjectFileEditor
          projectId="p"
          path="a.ts"
          tabKey="file"
          actionsContainer={null}
          registerGuard={vi.fn()}
        />
      </App>
    );
    expect(screen.getByText('正在读取文件…').closest('.content-state--fill')).toBeTruthy();
    expect((await screen.findByRole('alert')).classList.contains('content-state--fill')).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    if (readOnly) await screen.findByText('old');
    else expect((await screen.findByLabelText<HTMLTextAreaElement>('项目原文')).value).toBe('old');
    expect(screen.queryByRole('alert')).toBeNull();
  }
);

it.each([true, false])(
  'previews binary files through the pinned owner read (readOnly=%s)',
  async (readOnly) => {
    presentation.readOnly = readOnly;
    vi.stubGlobal('URL', {
      createObjectURL: vi.fn(() => 'blob:project'),
      revokeObjectURL: vi.fn()
    });
    vi.mocked(readProjectFileContent).mockResolvedValue({
      file: { ...file, path: 'image.png' },
      formatClass: 'binary',
      contentLength: 5,
      note: 'binary'
    });
    vi.mocked(readProjectFileBlob).mockResolvedValue(new Blob(['image']));
    render(
      <ProjectFileEditor
        projectId="p"
        path="image.png"
        tabKey="p:image.png"
        actionsContainer={null}
        registerGuard={vi.fn()}
      />
    );
    expect((await screen.findByRole('img', { name: 'image.png' })).getAttribute('src')).toBe(
      'blob:project'
    );
    expect(readProjectFileBlob).toHaveBeenCalledWith('p', 'image.png', 4, expect.any(AbortSignal));
    expect(screen.queryByRole('button', { name: '保存' })).toBeNull();
    expect(writeProjectFile).not.toHaveBeenCalled();
  }
);

it('reloads an open binary preview at the new project file revision', async () => {
  vi.stubGlobal('URL', {
    createObjectURL: vi.fn().mockReturnValueOnce('blob:old').mockReturnValueOnce('blob:new'),
    revokeObjectURL: vi.fn()
  });
  const binary = {
    file: { ...file, path: 'image.png' },
    formatClass: 'binary' as const,
    contentLength: 5,
    note: 'binary'
  };
  vi.mocked(readProjectFileContent)
    .mockResolvedValueOnce(binary)
    .mockResolvedValueOnce({ ...binary, file: { ...binary.file, version: 5, digest: 'new' } });
  vi.mocked(readProjectFileBlob).mockResolvedValue(new Blob(['image']));
  const { container: actionsContainer } = render(<div />);
  render(
    <ProjectFileEditor
      projectId="p"
      path="image.png"
      tabKey="p:image.png"
      actionsContainer={actionsContainer}
      registerGuard={vi.fn()}
    />
  );
  expect((await screen.findByRole('img', { name: 'image.png' })).getAttribute('src')).toBe(
    'blob:old'
  );
  fireEvent.click(screen.getByRole('button', { name: '重新读取文件' }));
  await waitFor(() =>
    expect(screen.getByRole('img', { name: 'image.png' }).getAttribute('src')).toBe('blob:new')
  );
  expect(readProjectFileBlob).toHaveBeenLastCalledWith(
    'p',
    'image.png',
    5,
    expect.any(AbortSignal)
  );
  expect(writeProjectFile).not.toHaveBeenCalled();
});

it('rereads the original binary after a workspace change and on manual refresh', async () => {
  const actions = document.createElement('div');
  document.body.append(actions);
  try {
    vi.stubGlobal('URL', {
      createObjectURL: vi.fn(() => 'blob:project'),
      revokeObjectURL: vi.fn()
    });
    const image = (version: number) => ({
      file: { ...file, path: 'image.png', version, digest: String(version) },
      formatClass: 'binary' as const,
      contentLength: 5,
      note: 'binary'
    });
    vi.mocked(readProjectFileContent).mockResolvedValue(image(4));
    vi.mocked(readProjectFileBlob).mockResolvedValue(new Blob(['image']));
    render(
      <App>
        <ProjectFileEditor
          projectId="p"
          path="image.png"
          tabKey="p:image.png"
          actionsContainer={actions}
          registerGuard={vi.fn()}
        />
      </App>
    );
    await screen.findByRole('img');
    vi.mocked(readProjectFileContent).mockResolvedValue(image(5));
    fireEvent(window, new CustomEvent('keeco-project-files-changed', { detail: 'p' }));
    await waitFor(() =>
      expect(readProjectFileBlob).toHaveBeenLastCalledWith(
        'p',
        'image.png',
        5,
        expect.any(AbortSignal)
      )
    );
    vi.mocked(readProjectFileContent).mockResolvedValue(image(6));
    fireEvent.click(screen.getByRole('button', { name: '重新读取文件' }));
    await waitFor(() =>
      expect(readProjectFileBlob).toHaveBeenLastCalledWith(
        'p',
        'image.png',
        6,
        expect.any(AbortSignal)
      )
    );
    expect(writeProjectFile).not.toHaveBeenCalled();
  } finally {
    actions.remove();
  }
});

it('reads on a phone without mounting an editor, restoring drafts or saving via keyboard', async () => {
  presentation.readOnly = true;
  const guard = vi.fn();
  const { container } = render(
    <ProjectFileEditor
      projectId="p"
      path="a.ts"
      tabKey="p:a.ts"
      actionsContainer={null}
      registerGuard={guard}
    />
  );
  await screen.findByText('old');
  fireEvent.keyDown(container.firstElementChild!, { key: 's', metaKey: true });
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(screen.queryByRole('button', { name: '保存' })).toBeNull();
  expect(writeProjectFile).not.toHaveBeenCalled();
  expect(guard).not.toHaveBeenCalled();
});

it('requires reviewing a newly changed version before confirming a draft, then saves against that exact baseline', async () => {
  const actions = document.createElement('div');
  document.body.append(actions);
  try {
    render(
      <ConfigProvider theme={{ token: { motion: false } }}>
        <App>
          <ProjectFileEditor
            projectId="p"
            path="a.ts"
            tabKey="p:a.ts"
            actionsContainer={actions}
            registerGuard={() => {}}
          />
        </App>
      </ConfigProvider>
    );
    const input = await screen.findByLabelText<HTMLTextAreaElement>('项目原文');
    fireEvent.change(input, { target: { value: 'my draft' } });
    const remote = (version: number, text: string) => ({
      file: { ...file, version, digest: `digest-${version}` },
      formatClass: 'text' as const,
      text,
      offset: 0,
      totalCharacters: text.length,
      nextOffset: null
    });
    vi.mocked(readProjectFileContent).mockResolvedValue(remote(5, 'first remote'));
    fireEvent(window, new CustomEvent('keeco-project-files-changed', { detail: 'p' }));
    await screen.findByText('first remote');
    vi.mocked(readProjectFileContent).mockResolvedValue(remote(6, 'second remote'));
    fireEvent.click(screen.getByRole('button', { name: '保留草稿并继续编辑' }));
    await screen.findByText('second remote');
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: '以当前草稿继续编辑？' })).toBeNull()
    );
    expect(input.value).toBe('my draft');
    expect((screen.getByRole('button', { name: '保存' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '保留草稿并继续编辑' }));
    fireEvent.click(await screen.findByRole('button', { name: '保留草稿继续' }));
    await waitFor(() =>
      expect((screen.getByRole('button', { name: '保存' }) as HTMLButtonElement).disabled).toBe(
        false
      )
    );
    vi.mocked(writeProjectFile).mockRejectedValue(new ApiError(409, '文件再次变化'));
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(writeProjectFile).toHaveBeenCalledWith('p', 'a.ts', 'my draft', 6));
    await screen.findByText(/文件再次变化/);
    expect(input.value).toBe('my draft');
    vi.mocked(readProjectFileContent).mockResolvedValue(remote(7, 'third remote'));
    fireEvent.click(screen.getByRole('button', { name: '读取最新版本进行核对' }));
    await screen.findByText('third remote');
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: '以当前草稿继续编辑？' })).toBeNull()
    );
    fireEvent.click(screen.getByRole('button', { name: '保留草稿并继续编辑' }));
    fireEvent.click(await screen.findByRole('button', { name: '保留草稿继续' }));
    await waitFor(() =>
      expect((screen.getByRole('button', { name: '保存' }) as HTMLButtonElement).disabled).toBe(
        false
      )
    );
    vi.mocked(writeProjectFile).mockResolvedValue({ file: { ...file, version: 8 } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() =>
      expect(writeProjectFile).toHaveBeenLastCalledWith('p', 'a.ts', 'my draft', 7)
    );
  } finally {
    actions.remove();
  }
});

it('permits preview replacement only after loading and while clean', async () => {
  let canReplace: (() => boolean) | undefined;
  render(
    <App>
      <ProjectFileEditor
        projectId="p"
        path="a.ts"
        tabKey="p:a.ts"
        actionsContainer={null}
        registerGuard={(_key, _guard, previewGuard) => {
          canReplace = previewGuard;
        }}
      />
    </App>
  );
  expect(canReplace?.()).toBe(false);
  const input = await screen.findByLabelText<HTMLTextAreaElement>('项目原文');
  expect(canReplace?.()).toBe(true);
  fireEvent.change(input, { target: { value: 'unsaved edits' } });
  expect(canReplace?.()).toBe(false);
});

it('refreshes an agent-written file, but keeps concurrent typing and its baseline for review', async () => {
  render(
    <App>
      <ProjectFileEditor
        projectId="p"
        path="a.ts"
        tabKey="p:a.ts"
        actionsContainer={null}
        registerGuard={() => {}}
      />
    </App>
  );
  const input = await screen.findByLabelText<HTMLTextAreaElement>('项目原文');
  const newer = {
    file: { ...file, version: 5, digest: 'e' },
    formatClass: 'text' as const,
    text: 'agent update',
    offset: 0,
    totalCharacters: 12,
    nextOffset: null
  };
  vi.mocked(readProjectFileContent).mockResolvedValue(newer);
  fireEvent(window, new CustomEvent('keeco-project-files-changed', { detail: 'other' }));
  expect(readProjectFileContent).toHaveBeenCalledTimes(1);
  fireEvent(window, new CustomEvent('keeco-project-files-changed', { detail: 'p' }));
  await waitFor(() => expect(input.value).toBe('agent update'));

  let finish!: (value: typeof newer) => void;
  vi.mocked(readProjectFileContent).mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      })
  );
  fireEvent.focus(window);
  fireEvent.change(input, { target: { value: 'my changes' } });
  await act(async () => {
    finish({ ...newer, file: { ...file, version: 6, digest: 'f' }, text: 'remote revision' });
  });
  await screen.findByRole('region', { name: '对照最新文件内容' });
  expect(input.value).toBe('my changes');
  fireEvent.keyDown(input, { key: 's', ctrlKey: true });
  expect(writeProjectFile).not.toHaveBeenCalled();
  expect(screen.getByText('remote revision')).toBeTruthy();
});

it('preserves a durable draft when a confirmed reload fails', async () => {
  const { EditorDraftScope, editorDraftKey } =
    await import('@keeco/shared/pluginUI/editorDraftStorage');
  localStorage.clear();
  const actions = document.createElement('div');
  document.body.append(actions);
  try {
    render(
      <App>
        <EditorDraftScope.Provider value="reload-test">
          <ProjectFileEditor
            projectId="p"
            path="a.ts"
            tabKey="p:a.ts"
            actionsContainer={actions}
            registerGuard={() => {}}
          />
        </EditorDraftScope.Provider>
      </App>
    );
    const input = await screen.findByLabelText<HTMLTextAreaElement>('项目原文');
    fireEvent.change(input, { target: { value: 'important draft' } });
    vi.mocked(readProjectFileContent).mockRejectedValue(new Error('offline'));
    fireEvent.click(screen.getByRole('button', { name: '重新读取文件' }));
    fireEvent.click(await screen.findByRole('button', { name: '放弃修改' }));
    await screen.findByText('offline');
    expect(input.value).toBe('important draft');
    expect(
      JSON.parse(localStorage.getItem(editorDraftKey('reload-test', 'project-file:p:a.ts'))!).data
        .text
    ).toBe('important draft');
  } finally {
    actions.remove();
  }
});

it('preserves a conflicting draft and guards closing until the user decides to discard', async () => {
  const register = vi.fn();
  const actions = document.createElement('div');
  document.body.append(actions);

  try {
    render(
      <App>
        <ProjectFileEditor
          projectId="p"
          path="a.ts"
          tabKey="p:a.ts"
          actionsContainer={actions}
          registerGuard={register}
        />
      </App>
    );
    const input = await screen.findByLabelText('项目原文');
    fireEvent.change(input, { target: { value: 'draft' } });
    vi.mocked(writeProjectFile).mockRejectedValue(new Error('版本冲突'));
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await screen.findByRole('alert');
    expect(writeProjectFile).toHaveBeenCalledWith('p', 'a.ts', 'draft', 4);
    expect((input as HTMLTextAreaElement).value).toBe('draft');
    const guard = register.mock.calls.find((call) => typeof call[1] === 'function')![1];
    let decision!: Promise<boolean>;
    await act(async () => {
      decision = guard();
    });
    fireEvent.click(await screen.findByRole('button', { name: '继续编辑' }));
    expect(await decision).toBe(false);
    vi.mocked(writeProjectFile).mockResolvedValue({ file: { ...file, version: 5 } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() =>
      expect((screen.getByRole('button', { name: '保存' }) as HTMLButtonElement).disabled).toBe(
        true
      )
    );
    expect(await guard()).toBe(true);
  } finally {
    actions.remove();
  }
});

it('recovers failed-save content after remount, keeps the old baseline and blocks conflicting overwrite', async () => {
  const { EditorDraftScope, editorDraftKey } =
    await import('@keeco/shared/pluginUI/editorDraftStorage');
  localStorage.clear();
  const view = () => (
    <App>
      <EditorDraftScope.Provider value="user:session">
        <ProjectFileEditor
          projectId="p"
          path="a.ts"
          tabKey="p:a.ts"
          actionsContainer={null}
          registerGuard={() => {}}
        />
      </EditorDraftScope.Provider>
    </App>
  );
  const first = render(view());
  fireEvent.change(await screen.findByLabelText('项目原文'), {
    target: { value: 'recover project' }
  });
  vi.mocked(writeProjectFile).mockRejectedValue(new Error('server unavailable'));
  fireEvent.keyDown(screen.getByLabelText('项目原文'), { key: 's', ctrlKey: true });
  await screen.findByText(/本地草稿已保留/);
  first.unmount();
  vi.mocked(readProjectFileContent).mockResolvedValue({
    file: { ...file, version: 5 },
    formatClass: 'text',
    text: 'remote',
    offset: 0,
    totalCharacters: 6,
    nextOffset: null
  });
  const second = render(view());
  expect(((await screen.findByLabelText('项目原文')) as HTMLTextAreaElement).value).toBe(
    'recover project'
  );
  await screen.findByText(/服务器内容已有更新/);
  fireEvent.keyDown(screen.getByLabelText('项目原文'), { key: 's', ctrlKey: true });
  expect(writeProjectFile).toHaveBeenCalledTimes(1);
  const record = JSON.parse(
    localStorage.getItem(editorDraftKey('user:session', 'project-file:p:a.ts'))!
  );
  expect(record.data.file.version).toBe(4);
  expect(record.data.text).toBe('recover project');
  second.unmount();
  // A separate account/session must never restore this draft.
  render(
    <App>
      <EditorDraftScope.Provider value="another:session">
        <ProjectFileEditor
          projectId="p"
          path="a.ts"
          tabKey="p:a.ts"
          actionsContainer={null}
          registerGuard={() => {}}
        />
      </EditorDraftScope.Provider>
    </App>
  );
  expect(((await screen.findByLabelText('项目原文')) as HTMLTextAreaElement).value).toBe('remote');
});

it('drops the editor reference when the editor is destroyed inside a live tab, so undo and redo never reach a disposed instance', async () => {
  const Harness = () => {
    const [container, setContainer] = useState<HTMLDivElement | null>(null);
    return (
      <App>
        <div ref={setContainer} data-testid="file-actions" />
        <ProjectFileEditor
          projectId="p"
          path="a.ts"
          tabKey="p:a.ts"
          actionsContainer={container}
          registerGuard={() => {}}
        />
      </App>
    );
  };
  render(<Harness />);
  await screen.findByLabelText('项目原文');
  await waitFor(() => expect(officeMock.instance).toBeTruthy());
  fireEvent.click(screen.getByRole('button', { name: '撤销' }));
  expect(officeMock.instance!.trigger).toHaveBeenCalledWith('workbench', 'undo', null);
  // The editor dies (preview switch, binary change, tab teardown) while the page lives on.
  await act(async () => {
    officeMock.setPresent?.(false);
  });
  expect(officeMock.instance).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '撤销' }));
  fireEvent.click(screen.getByRole('button', { name: '重做' }));
  expect(officeMock.instance).toBeNull();
});
