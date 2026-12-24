import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { UISurfaceProvider } from '@keeco/shared/pluginUI';
import { registerFilePanel } from '@keeco/shared/test/filePanel';
import { NewDocumentButton } from './NewDocumentButton';

const api = vi.hoisted(() => ({ capabilities: vi.fn(), invoke: vi.fn(), mobile: false }));
vi.mock('@keeco/plugins/documents/client/api/office', () => ({
  fetchOfficeCapabilities: api.capabilities,
  invokeOffice: api.invoke
}));
vi.mock('@keeco/shared/hooks/useFileReadOnlyPresentation', () => ({
  useFileReadOnlyPresentation: () => api.mobile
}));
beforeEach(() => {
  api.mobile = false;
  api.capabilities.mockResolvedValue({
    formatCapabilities: [
      {
        format: 'docx',
        creatable: true,
        mediaType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
      }
    ]
  });
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});
const saved = { documentId: 'original-server-id', name: '原稿.docx', format: 'docx', version: 1 };

async function clickRetry(name: RegExp) {
  const button = await waitFor(() => {
    const retry = screen.getByRole<HTMLButtonElement>('button', { name });
    expect(retry.disabled).toBe(false);
    expect(retry.classList.contains('ant-btn-loading')).toBe(false);
    return retry;
  });
  fireEvent.click(button);
}

it('keeps an uncertain submitted request immutable and retries its original key and arguments', async () => {
  api.invoke.mockRejectedValueOnce(new Error('响应丢失')).mockResolvedValueOnce(saved);
  const onOpen = vi.fn().mockResolvedValue(true);
  render(
    <MemoryRouter>
      <NewDocumentButton onOpen={onOpen} />
    </MemoryRouter>
  );
  fireEvent.click(screen.getByRole('button', { name: '新建' }));
  fireEvent.change(await screen.findByRole('textbox', { name: '名称' }), {
    target: { value: '原稿' }
  });
  await waitFor(() =>
    expect(screen.getByRole('button', { name: /创.*建/ }).hasAttribute('disabled')).toBe(false)
  );
  fireEvent.click(screen.getByRole('button', { name: /创.*建/ }));
  await screen.findByRole('alert');
  expect(screen.getByRole('textbox', { name: '名称' }).hasAttribute('disabled')).toBe(true);
  expect(api.invoke).toHaveBeenCalledWith(
    'create',
    { title: '原稿', format: 'docx' },
    expect.stringMatching(/\S/)
  );
  await clickRetry(/重试创建/);
  await waitFor(() =>
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ id: saved.documentId }))
  );
  expect(api.invoke).toHaveBeenCalledTimes(2);
  expect(api.invoke.mock.calls[1]).toEqual(api.invoke.mock.calls[0]);
});
it('reopens the saved result without issuing another create after opening fails', async () => {
  api.invoke.mockResolvedValue(saved);
  const onOpen = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  render(
    <MemoryRouter>
      <NewDocumentButton onOpen={onOpen} />
    </MemoryRouter>
  );
  fireEvent.click(screen.getByRole('button', { name: '新建' }));
  fireEvent.change(await screen.findByRole('textbox', { name: '名称' }), {
    target: { value: '原稿' }
  });
  await waitFor(() =>
    expect(screen.getByRole('button', { name: /创.*建/ }).hasAttribute('disabled')).toBe(false)
  );
  fireEvent.click(screen.getByRole('button', { name: /创.*建/ }));
  await screen.findByRole('alert');
  await clickRetry(/打开文档/);
  await waitFor(() => expect(onOpen).toHaveBeenCalledTimes(2));
  expect(api.invoke).toHaveBeenCalledTimes(1);
  expect(onOpen.mock.calls[1]).toEqual(onOpen.mock.calls[0]);
});
it('does not offer content creation on the mobile presentation', () => {
  api.mobile = true;
  render(
    <MemoryRouter>
      <NewDocumentButton onOpen={() => true} />
    </MemoryRouter>
  );
  expect(screen.queryByRole('button')).toBeNull();
  expect(api.capabilities).not.toHaveBeenCalled();
});

it('places the saved document in the originally chosen folder on retry', async () => {
  api.invoke.mockResolvedValue(saved);
  const onOpen = vi.fn().mockResolvedValue(true);
  const place = vi
    .fn()
    .mockRejectedValueOnce(new Error('offline'))
    .mockImplementationOnce(async (entry) => ({ ...entry, parentId: 'drafts' }));
  render(
    <MemoryRouter>
      <NewDocumentButton placeInFolder={place} folderLabel="资料 / Drafts" onOpen={onOpen} />
    </MemoryRouter>
  );
  fireEvent.click(screen.getByRole('button', { name: '新建' }));
  fireEvent.change(await screen.findByRole('textbox', { name: '名称' }), {
    target: { value: '原稿' }
  });
  const create = screen.getByRole('button', { name: /创.*建/ });
  await waitFor(() => expect(create.hasAttribute('disabled')).toBe(false));
  fireEvent.click(create);
  await screen.findByRole('alert');
  expect(onOpen).not.toHaveBeenCalled();
  await clickRetry(/重试移动/);
  await waitFor(() =>
    expect(onOpen).toHaveBeenCalledWith(
      expect.objectContaining({ id: saved.documentId, parentId: 'drafts' })
    )
  );
  expect(api.invoke).toHaveBeenCalledTimes(1);
  expect(place).toHaveBeenCalledTimes(2);
});

it('removes the template link from an open new-document dialog when the panel retires', async () => {
  const panel = registerFilePanel('templates');
  const view = render(
    <MemoryRouter>
      <UISurfaceProvider value={panel.registry}>
        <NewDocumentButton onOpen={() => true} />
      </UISurfaceProvider>
    </MemoryRouter>
  );
  try {
    fireEvent.click(screen.getByRole('button', { name: '新建' }));
    const link = await screen.findByRole('link', { name: '从模板新建' });
    expect(link.getAttribute('href')).toBe('/files?section=templates');
    act(() => {
      panel.dispose();
    });
    expect(screen.queryByRole('link', { name: '从模板新建' })).toBeNull();
    expect(screen.getByRole('textbox', { name: '名称' })).toBeTruthy();
  } finally {
    view.unmount();
    await panel.root.fiber.dispose();
  }
});
