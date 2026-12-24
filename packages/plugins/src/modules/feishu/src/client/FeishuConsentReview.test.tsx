import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import * as clipboard from '@keeco/components/basic/copyText';
import * as mobileForm from '@keeco/shared/hooks/useMobileForm';
import { FeishuProgressReview, WorkScopeHelp } from './FeishuConsentReview';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it.each([false, true])(
  'keeps the selected work permissions through verification and retry (mobile=%s)',
  (mobile) => {
    vi.spyOn(mobileForm, 'useMobileForm').mockReturnValue(mobile);
    const props = {
      purpose: { kind: 'work', sources: ['mail', 'approval'] } as const,
      account: '项目账号',
      onCancel: vi.fn()
    };
    const url = 'https://accounts.feishu.cn/oauth/v1/device/verify?user_code=ABC';
    const { rerender } = render(<FeishuProgressReview {...props} url={url} userCode="ABC" />);
    function checkWorkScope() {
      const dialog = screen.getByRole('dialog');
      expect(dialog.textContent).toContain('项目账号');
      expect(dialog.textContent).toContain('只读');
      expect(dialog.textContent).toContain('邮件列表、主题、正文和地址');
      expect(dialog.textContent).toContain('我的审批任务和实例详情');
      expect(dialog.textContent).not.toMatch(/群消息|文档|日历/);
    }
    checkWorkScope();
    expect(screen.getByRole('status').textContent).toContain('ABC');
    expect(screen.getByText(mobile ? '打开飞书 App' : '用手机飞书扫码')).toBeTruthy();
    const retry = vi.fn();
    rerender(<FeishuProgressReview {...props} message="授权已过期" onRetry={retry} />);
    checkWorkScope();
    expect(screen.getByRole('alert').textContent).toContain('授权已过期');
    expect(screen.getByText(/联系管理员检查应用权限/)).toBeTruthy();
    expect(screen.queryByRole('link')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '重新授权' }));
    expect(retry).toHaveBeenCalledOnce();
  }
);

it('copies only missing read grants for the failing app without the account or approval details', async () => {
  const copy = vi.spyOn(clipboard, 'copyTextToClipboard').mockResolvedValue(true);
  const missing = ['mail:user_mailbox.message.body:read', 'approval:task:read'];
  const props = {
    purpose: {
      kind: 'work',
      sources: ['chat', 'mail', 'approval'],
      missing,
      app: 'cli_example'
    } as const,
    account: '个人账号',
    onCancel: vi.fn()
  };
  const { rerender } = render(<FeishuProgressReview {...props} />);
  const button = { name: '复制给管理员的权限说明' };
  expect(screen.queryByRole('button', button)).toBeNull();
  const dialog = screen.getByRole('dialog');
  expect(dialog.textContent).toContain('读取邮件正文');
  expect(dialog.textContent).toContain('查看我的审批任务');
  expect(dialog.textContent).not.toMatch(/群消息|邮件列表|主题|地址|审批实例/);
  rerender(<FeishuProgressReview {...props} message="无法授予" onRetry={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', button));
  await screen.findByRole('button', { name: '已复制' });
  const [note, ...scopes] = copy.mock.calls[0]![0].split('\n');
  expect(note).toContain('cli_example');
  expect(note).not.toContain('个人账号');
  expect(scopes).toEqual(missing);
  fireEvent.click(screen.getByText('待补充 2 项读取权限'));
  for (const scope of missing) expect(screen.getByText(scope)).toBeTruthy();
});

it('reveals the checklist for manual copying without exposing an invalid app identifier', async () => {
  vi.spyOn(clipboard, 'copyTextToClipboard').mockResolvedValue(false);
  const { rerender } = render(
    <WorkScopeHelp app="账号或内部标识" missing={['approval:task:read']} />
  );
  expect(screen.getByText(/请为飞书应用 KeeCo 开通/)).toBeTruthy();
  expect(screen.queryByText(/账号或内部标识/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '复制给管理员的权限说明' }));
  await screen.findByText('复制失败，请手动复制');
  expect(screen.getByText('approval:task:read').closest('details')?.open).toBe(true);
  rerender(<WorkScopeHelp missing={[]} />);
  expect(screen.queryByRole('button')).toBeNull();
});

it.each([
  ['reconnect', '重新连接账号', /文档|日历/],
  ['calendar', '修改和删除日程', /文档/],
  ['document-writing', '读取和修改文档', /仅申请读取文档/],
  ['documents', '本次仅申请读取文档', /修改文档/],
  [{ kind: 'permission', title: '读取日历列表' }, '读取日历列表', /修改|删除|文档/]
] as const)(
  'shows the requested operation for %o while waiting and after failure',
  (purpose, label, unrelated) => {
    const props = { purpose, account: '原账号', onCancel: vi.fn() };
    const { rerender } = render(<FeishuProgressReview {...props} />);
    expect(screen.getByRole('dialog').textContent).toContain(label);
    expect(screen.getByRole('dialog').textContent).not.toMatch(unrelated);
    rerender(<FeishuProgressReview {...props} message="授权已过期" onRetry={vi.fn()} />);
    expect(screen.getByRole('dialog').textContent).toContain(label);
    expect(screen.getByRole('dialog').textContent).not.toMatch(unrelated);
  }
);
