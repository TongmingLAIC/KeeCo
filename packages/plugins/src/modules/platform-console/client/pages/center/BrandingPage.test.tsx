import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { App, ComponentsProvider } from '@keeco/components/basic';
import { ApiError, type LoginHost } from '@keeco/shared/api';
import type { BrandingProfile } from '@keeco/shared/branding';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import BrandingPage from './BrandingPage';

const harness = vi.hoisted(() => ({
  profile: null as BrandingProfile | null,
  saveError: null as Error | null,
  reload: vi.fn(async () => harness.profile)
}));

const host = {
  id: 'host-1',
  hostname: 'app.example.org',
  displayName: '主站',
  isDefault: true,
  passwordEnabled: true,
  emailOtpEnabled: false,
  feishuEnabled: false,
  dingtalkEnabled: false,
  wecomEnabled: false,
  smtpHost: '',
  smtpPort: 587,
  smtpUsername: '',
  smtpFromAddress: '',
  smtpFromName: '',
  smtpUseTls: true,
  hasSmtpPassword: false,
  feishuOAuthReady: false,
  dingtalkOAuthReady: false,
  wecomOAuthReady: false
} satisfies LoginHost;

vi.mock('@keeco/shared/hooks', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@keeco/shared/hooks')>();
  return {
    ...actual,
    useLoginHosts: () => ({
      data: { items: [host] },
      isLoading: false,
      error: null,
      refetch: vi.fn()
    })
  };
});

vi.mock('@keeco/shared/branding', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@keeco/shared/branding')>();
  harness.profile = { ...actual.defaultBrandingProfile, assets: {} };
  return {
    ...actual,
    brandingApi: {
      ...actual.brandingApi,
      manageProfile: async () => structuredClone(harness.profile),
      updateProfile: async (body: Partial<BrandingProfile>) => {
        if (harness.saveError) throw harness.saveError;
        harness.profile = {
          ...(harness.profile as BrandingProfile),
          ...body,
          revision: (harness.profile?.revision ?? 1) + 1
        };
        return structuredClone(harness.profile);
      }
    },
    useBranding: () => ({
      profile: harness.profile,
      loading: false,
      error: null,
      reload: harness.reload
    })
  };
});

afterEach(() => {
  cleanup();
  harness.saveError = null;
  vi.clearAllMocks();
});

function show() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const router = createMemoryRouter([{ path: '/center/branding', element: <BrandingPage /> }], {
    initialEntries: ['/center/branding']
  });
  render(
    <QueryClientProvider client={client}>
      <ComponentsProvider theme={{ token: { motion: false } }}>
        <App>
          <RouterProvider router={router} />
        </App>
      </ComponentsProvider>
    </QueryClientProvider>
  );
}

async function field(name: string) {
  return (await screen.findByRole('textbox', { name })) as HTMLInputElement;
}

it('keeps every basic field and the save actions available in the narrow layout', () => {
  const css = readFileSync(join(import.meta.dirname, 'BrandingPage.css'), 'utf8');
  expect(css).toContain('@container branding-page (max-width: 720px)');
  expect(css).toContain('grid-template-columns: minmax(0, 1fr)');
  expect(css).not.toContain('display: none');
});

it('restores a draft, saves it, and shows the saved value after reopening', async () => {
  show();
  fireEvent.click(await screen.findByText('公司名称'));
  const company = await field('公司名称');
  const product = await field('产品简称');
  expect(company.value).toBe('KeeCo');
  expect(screen.getByRole('combobox', { name: '默认语言' })).toBeTruthy();
  expect(await field('主题色')).toBeTruthy();
  expect(screen.getByRole('button', { name: '保存并应用' })).toBeTruthy();
  expect(screen.getByRole('button', { name: '恢复已保存内容' })).toBeTruthy();

  fireEvent.change(company, { target: { value: '星澜科技' } });
  expect((await screen.findByRole('status')).textContent).toContain('有未保存修改');
  expect(screen.getByText('预览包含未保存修改')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '恢复已保存内容' }));
  await waitFor(() => expect(company.value).toBe('KeeCo'));
  expect(screen.getByRole('status').textContent).toContain('文字和主题设置没有未保存修改');

  fireEvent.change(product, { target: { value: '星澜' } });
  fireEvent.click(screen.getByRole('button', { name: '保存并应用' }));
  await screen.findByText('网站外观已应用');
  expect(harness.profile?.productShortName).toBe('星澜');
  expect(harness.reload).toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '返回网站外观' }));
  expect(screen.getByText('星澜')).toBeTruthy();

  cleanup();
  show();
  fireEvent.click(await screen.findByText('产品简称'));
  expect((await field('产品简称')).value).toBe('星澜');
});

it('keeps the draft when saving fails', async () => {
  harness.saveError = new ApiError(503, '品牌服务暂不可用');
  show();
  fireEvent.click(await screen.findByText('公司名称'));
  const company = await field('公司名称');
  fireEvent.change(company, { target: { value: '未保存公司' } });
  fireEvent.click(screen.getByRole('button', { name: '保存并应用' }));
  await screen.findByText('品牌服务暂不可用');
  expect(company.value).toBe('未保存公司');
  harness.saveError = null;
});

it('stages help links with the page draft and retains saved login copy', async () => {
  const stories = harness.profile?.loginStoryLines;
  show();
  fireEvent.click(await screen.findByText('页面文案与链接'));
  fireEvent.click(await screen.findByText('编辑链接'));
  const support = await field('支持网站');
  fireEvent.change(support, { target: { value: 'invalid' } });
  fireEvent.click(screen.getByRole('button', { name: '完成' }));
  await screen.findByText('请输入以 http:// 或 https:// 开头的完整地址');
  fireEvent.change(support, { target: { value: 'https://example.org/help' } });
  fireEvent.click(screen.getByRole('button', { name: '完成' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(harness.profile?.supportUrl).not.toBe('https://example.org/help');
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  fireEvent.click(await screen.findByText('继续编辑'));
  fireEvent.click(screen.getByRole('button', { name: '保存并应用' }));
  await screen.findByText('网站外观已应用');
  expect(harness.profile?.supportUrl).toBe('https://example.org/help');
  expect(harness.profile?.loginStoryLines).toEqual(stories);
});

it('keeps keyboard focus across tabs and discards the full draft when leaving', async () => {
  show();
  const basic = await screen.findByRole('tab', { name: '基本信息' });
  basic.focus();
  fireEvent.keyDown(basic, { key: 'ArrowRight' });
  await waitFor(() =>
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: '页面文案与链接' }))
  );
  const title = await field('应用浏览器标题');
  const savedTitle = title.value;
  fireEvent.change(title, { target: { value: '未保存标题' } });
  fireEvent.click(screen.getByRole('tab', { name: '品牌图片' }));
  fireEvent.click(await screen.findByRole('button', { name: '返回' }));
  fireEvent.click(await screen.findByRole('button', { name: '放弃修改并离开' }));
  await screen.findByText('公司名称');
  fireEvent.click(screen.getByRole('tab', { name: '页面文案与链接' }));
  expect((await field('应用浏览器标题')).value).toBe(savedTitle);
  expect(harness.reload).not.toHaveBeenCalled();
});

it('names an unknown default locale in Chinese instead of leaking its raw code', async () => {
  harness.profile = { ...(harness.profile as BrandingProfile), defaultLocale: 'future-XX' };
  show();
  expect(await screen.findByText('其他语言')).toBeTruthy();
  expect(screen.queryByText('future-XX')).toBeNull();
});
