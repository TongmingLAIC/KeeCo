import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { App } from 'antd';
import { afterEach, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import type { SkillImportPreviewView } from '@keeco/shared/api';
import { OpenSkillImportDrawer } from './OpenSkillImportDrawer';

const mocks = vi.hoisted(() => ({
  preview: vi.fn(),
  importSkill: vi.fn(),
  search: vi.fn()
}));

vi.mock('@keeco/plugins/skills/client/hooks/skills', () => ({
  useOpenSkillMarkets: () => ({ data: [] }),
  useSearchSkillImports: () => ({ mutateAsync: mocks.search, isPending: false }),
  usePreviewSkillImport: () => ({ mutateAsync: mocks.preview, isPending: false }),
  useImportOpenSkill: () => ({ mutateAsync: mocks.importSkill, isPending: false })
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const preview: SkillImportPreviewView = {
  draft: {
    key: 'github.example.imported.abc',
    name: 'imported',
    market: 'github',
    owner: 'example',
    slug: 'imported',
    operations: ['execute'],
    instruction: '# Skill',
    sourceDigest: 'sha256:abc',
    review: {
      allowed: true,
      findings: [
        {
          code: 'instruction_only',
          severity: 'info',
          message:
            'Only SKILL.md is imported; scripts and other repository files are not executed or imported.'
        }
      ]
    }
  },
  projectAction: 'create',
  revisionAction: 'create'
};

it('names import review severities and fixed findings in the UI language', async () => {
  mocks.preview.mockResolvedValue(preview);
  render(
    <MemoryRouter initialEntries={['/?tid=tenant-a']}>
      <App>
        <OpenSkillImportDrawer open onClose={() => {}} />
      </App>
    </MemoryRouter>
  );
  fireEvent.change(screen.getByLabelText('技能来源链接或标识'), {
    target: { value: 'https://raw.githubusercontent.com/example/imported/main/SKILL.md' }
  });
  fireEvent.click(screen.getByRole('button', { name: '预览' }));
  expect(await screen.findByText(/\[提示\] 仅导入 SKILL\.md/)).toBeTruthy();
  expect(screen.queryByText(/\[info\]/)).toBeNull();
  expect(screen.queryByText(/Only SKILL\.md/)).toBeNull();
});
