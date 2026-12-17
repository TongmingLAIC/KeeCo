import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { App } from 'antd';
import { afterEach, expect, it, vi } from 'vitest';
import type { TenantSkillView } from '@keeco/shared/api';
import SkillRevisionEditorModal from '@keeco/plugins/skills/client/SkillRevisionEditorModal';

const mocks = vi.hoisted(() => ({
  read: vi.fn(),
  revision: vi.fn(),
  upload: vi.fn(),
  save: vi.fn()
}));

vi.mock('@keeco/plugins/skills/client/api/endpoints', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@keeco/plugins/skills/client/api/endpoints')>();
  return {
    ...actual,
    tenantSkillsApi: { getSkillRevision: mocks.revision, readSkillAsset: mocks.read }
  };
});

vi.mock('@keeco/shared/hooks', () => ({
  useCreateTenantSkillRevision: () => ({ mutateAsync: mocks.save }),
  useUploadTenantSkillAsset: () => ({ mutateAsync: mocks.upload })
}));
vi.mock('@keeco/plugins/skills/client/hooks/skills', () => ({
  useCreateTenantSkillRevision: () => ({ mutateAsync: mocks.save }),
  useUploadTenantSkillAsset: () => ({ mutateAsync: mocks.upload })
}));
vi.mock('@keeco/components/basic', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@keeco/components/basic')>()),
  useResponsiveModalWidth: () => 700
}));
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

it.each([false, true])(
  'keeps the draft, base revision and existing assets on refresh (inline=%s)',
  async (inline) => {
    const content = new Map([
      ['body', '已有技能正文'],
      ['schema', '{"type":"object"}'],
      ['reference', '已有参考资料']
    ]);
    mocks.read.mockImplementation(async (digest: string) => content.get(digest));
    mocks.revision.mockResolvedValue({
      manifest: {
        entry: 'SKILL.md',
        inputSchemaDigest: 'schema',
        outputSchemaDigest: 'schema',
        operations: ['invoke'],
        pluginKeys: [],
        assets: [
          {
            path: 'SKILL.md',
            kind: 'instruction',
            contentDigest: 'body',
            mediaType: 'text/markdown'
          },
          {
            path: 'schemas/input.json',
            kind: 'reference',
            contentDigest: 'schema',
            mediaType: 'application/json'
          },
          {
            path: 'schemas/output.json',
            kind: 'reference',
            contentDigest: 'schema',
            mediaType: 'application/json'
          },
          {
            path: 'references/context.md',
            kind: 'reference',
            contentDigest: 'reference',
            mediaType: 'text/markdown'
          }
        ]
      }
    });
    mocks.upload.mockResolvedValue({ contentDigest: `sha256:${'a'.repeat(64)}`, sizeBytes: 20 });
    mocks.save.mockResolvedValue({});
    const skill = {
      id: 'skill-1',
      name: '工作说明',
      latestRevisionId: 'revision-1',
      latestRevisionNumber: 1
    } as TenantSkillView;
    const editor = (current: TenantSkillView) => (
      <App>
        <SkillRevisionEditorModal open inline={inline} skill={current} onClose={vi.fn()} />
      </App>
    );
    const page = render(editor(skill));
    const input = await screen.findByDisplayValue('已有技能正文');
    fireEvent.change(input, { target: { value: '这次编辑的正文' } });
    page.rerender(editor({ ...skill, latestRevisionId: 'revision-2', latestRevisionNumber: 2 }));
    expect(screen.getByText(inline ? /第 1 版/ : /基于内容版本 1/)).toBeTruthy();
    expect((screen.getByDisplayValue('这次编辑的正文') as HTMLTextAreaElement).value).toBe(
      '这次编辑的正文'
    );
    fireEvent.click(screen.getByRole('button', { name: /保存新版本$/ }));
    await waitFor(() => expect(mocks.save).toHaveBeenCalledOnce());
    expect(mocks.upload.mock.calls.map(([asset]) => asset.content)).toEqual([
      '这次编辑的正文',
      '{"type":"object"}',
      '已有参考资料'
    ]);
    expect(mocks.read).toHaveBeenCalledTimes(3);
    expect(mocks.save.mock.calls[0][0].expectedLatestRevisionId).toBe('revision-1');
    expect(
      mocks.save.mock.calls[0][0].manifest.assets.map((asset: { path: string }) => asset.path)
    ).toContain('references/context.md');
  }
);
