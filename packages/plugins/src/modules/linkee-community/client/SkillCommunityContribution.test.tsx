import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { skillInventory } from '@keeco/shared/pluginUI/skillInventory';
const { useSelfSkills } = skillInventory!;
import { apiCommand } from '@keeco/shared/api/client';
import { SkillCommunityContribution } from './SkillCommunityContribution';

vi.mock('@keeco/shared/pluginUI/skillInventory', () => ({
  skillInventory: { useSelfSkills: vi.fn() }
}));
vi.mock('@keeco/shared/api/client', () => ({ apiCommand: vi.fn() }));

const skills = [
  { id: 'skill-one', status: 'active', latestRevisionId: 'revision-one', name: '周报写作' },
  { id: 'skill-two', status: 'active', latestRevisionId: 'revision-two', name: '代码检查' }
];
function mount(props: Partial<Parameters<typeof SkillCommunityContribution>[0]>) {
  const onClose = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <SkillCommunityContribution attribution="周鹏" onClose={onClose} {...props} />
    </QueryClientProvider>
  );
  return onClose;
}
/** What the form's skill field shows. */
const chosen = () =>
  (document.querySelector('.ant-select-content')?.getAttribute('title') ?? '').trim();

beforeEach(() => {
  vi.mocked(useSelfSkills).mockReturnValue({ data: skills, isLoading: false } as never);
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

it('opened by a page for one skill, starts on that skill and brings no button of its own', () => {
  const onClose = mount({ skillId: 'skill-two', open: true });
  expect(screen.queryByRole('button', { name: '发布到社区' })).toBeNull();
  expect(screen.getByRole('dialog').textContent).toContain('发布到社区');
  expect(chosen()).toBe('代码检查');
  expect(screen.getByRole('combobox', { name: '技能' }).hasAttribute('disabled')).toBe(true);
  fireEvent.click(document.querySelector('.ant-drawer-close') as HTMLElement);
  expect(onClose).toHaveBeenCalledOnce();
});

it('on its own, opens from its button and leaves the skill to be chosen', () => {
  mount({});
  fireEvent.click(screen.getByRole('button', { name: '发布到社区' }));
  expect(screen.getByRole('dialog')).toBeTruthy();
  expect(chosen()).toBe('');
  expect(screen.getByRole('combobox', { name: '技能' }).hasAttribute('disabled')).toBe(false);
});

it('shows the submitted update as pending even when the community already lists the work', async () => {
  vi.mocked(apiCommand)
    .mockResolvedValueOnce({
      data: { mode: 'update', publisherId: 'author-one', version: '1.0.0', slug: 'code-review' }
    })
    .mockResolvedValueOnce({
      data: {
        mode: 'update',
        version: '1.0.0',
        slug: 'code-review',
        reviewStatus: 'pending',
        isListed: true,
        remoteAssetId: 'receipt-one'
      }
    });
  mount({
    skillId: 'skill-two',
    open: true,
    submissionsUrl: 'https://ops.example.test/admin/publish/mine?face=personal'
  });
  fireEvent.change(screen.getByRole('textbox', { name: '技能标识' }), {
    target: { value: 'code-review' }
  });
  const tags = screen.getByRole('combobox', { name: '社区标签' });
  fireEvent.change(tags, { target: { value: '代码检查' } });
  fireEvent.keyDown(tags, { key: 'Enter', code: 'Enter', keyCode: 13 });
  fireEvent.mouseDown(screen.getByRole('combobox', { name: '支持平台' }));
  fireEvent.click(await screen.findByText('macOS'));
  fireEvent.mouseDown(screen.getByRole('combobox', { name: '客户端' }));
  fireEvent.click(await screen.findByText('桌面端'));
  fireEvent.click(screen.getByRole('button', { name: '预览' }));
  fireEvent.click(await screen.findByRole('checkbox', { name: '我已阅读并同意内容授权声明' }));
  fireEvent.click(await screen.findByRole('button', { name: '公开提交' }));

  expect((await screen.findByRole('status')).textContent).toContain('提交成功，等待社区审核');
  expect(vi.mocked(apiCommand).mock.calls[1]?.[1]).toMatchObject({
    skillId: 'skill-two',
    revisionId: 'revision-two',
    expectedPublisherId: 'author-one',
    tags: ['代码检查'],
    confirm: true,
    authorization: { agreed: true, statementVersion: 'v1' }
  });
  const link = screen.getByRole('link', { name: '查看社区投稿' }) as HTMLAnchorElement;
  expect(new URL(link.href).searchParams.get('id')).toBe('receipt-one');
});
