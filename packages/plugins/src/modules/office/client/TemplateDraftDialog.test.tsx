import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { TemplateDraftDialog } from './TemplateDraftDialog';

const load = vi.hoisted(() => vi.fn());
const office = vi.hoisted(() => vi.fn());
vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ user: { id: 'owner', tenantId: 'tenant' } })
}));
vi.mock('@keeco/shared/api', () => ({ apiQuery: load }));
vi.mock('./api/office', () => ({ invokeOffice: office }));

const file = {
  kind: 'document' as const,
  id: 'notes',
  version: 3,
  name: '巡检记录',
  mediaType: 'text/markdown'
};
const template = {
  name: '周报',
  format: 'docx' as const,
  templateId: 'weekly',
  revisionId: 'rev-2'
};

function Handoff() {
  return <output aria-label="handoff">{JSON.stringify(useLocation().state)}</output>;
}

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

it.each([true, false])(
  'hands the pinned template and selected sources to the composer without creating a file (from files: %s)',
  async (fromFiles) => {
    load.mockImplementation(async (path: string) =>
      path === '/api/v1/files' ? { data: [file], hasMore: false } : file
    );
    office.mockResolvedValue({
      documentId: file.id,
      digest: 'a'.repeat(64),
      version: file.version,
      format: 'markdown',
      result: { inspect: { characterCount: 10 } }
    });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter initialEntries={['/files']}>
          <Routes>
            <Route
              path="/files"
              element={
                <TemplateDraftDialog
                  template={template}
                  initialFiles={fromFiles ? [file] : []}
                  initialOwner="owner"
                  onClose={() => {}}
                />
              }
            />
            <Route path="/session" element={<Handoff />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>
    );
    const choice = await screen.findByRole('checkbox', { name: file.name });
    expect((choice as HTMLInputElement).checked).toBe(fromFiles);
    if (!fromFiles) fireEvent.click(choice);
    fireEvent.change(screen.getByRole('textbox', { name: '文档名称' }), {
      target: { value: '设备周报' }
    });
    fireEvent.click(screen.getByRole('button', { name: '前往会话' }));
    const { pluginDraft, launchPrompt } = JSON.parse(
      (await screen.findByLabelText('handoff')).textContent!
    );
    expect(pluginDraft.pluginId).toBe('documents');
    expect(pluginDraft.value).toMatchObject({
      title: '设备周报',
      owner: 'owner',
      template,
      sources: [
        { id: file.id, reference: { intent: 'analyze', selection: { version: file.version } } }
      ]
    });
    expect(launchPrompt).toContain('设备周报');
    expect(office.mock.calls.map(([op]) => op)).toEqual(['inspect']);
  }
);
