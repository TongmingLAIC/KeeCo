import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ResourceDocument } from './ResourceDocument';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
describe('resource document', () => {
  it('omits only the leading title already present in the detail header', () => {
    const { rerender } = render(
      <ResourceDocument documentTitle="技能" markdown={'# 技能\n\n介绍\n\n## 使用方式'} />
    );
    expect(screen.queryByRole('heading', { name: '技能' })).toBeNull();
    expect(screen.getByRole('heading', { name: '使用方式' })).toBeTruthy();
    rerender(<ResourceDocument documentTitle="技能" markdown={'# 独立章节\n\n正文'} />);
    expect(screen.getByRole('heading', { name: '独立章节' })).toBeTruthy();
  });
  it('renders untrusted Markdown as data without enabling HTML, MDX or arbitrary relative requests', () => {
    const { container } = render(
      <ResourceDocument
        markdown={
          '# 说明\n\n<script>alert(1)</script>\n\n[危险](javascript:alert(1))\n\n[本地](../../config/local.yaml)\n\n![附件](file:///private/file)\n\n{globalThis.bad = true}\n\n[来源](https://example.com)'
        }
      />
    );
    expect(container.querySelector('script, iframe')).toBeNull();
    expect(container.querySelector('img')).toBeNull();
    expect(screen.queryByRole('link', { name: '危险' })).toBeNull();
    expect(screen.queryByRole('link', { name: '本地' })).toBeNull();
    expect(screen.getByText('{globalThis.bad = true}')).toBeTruthy();
    expect(screen.getByRole('link', { name: '来源' }).getAttribute('rel')).toBe(
      'noopener noreferrer'
    );
  });
  it('keeps duplicate headings and multiple instances distinct, and navigates within the owning document', () => {
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    const markdown = '# 概述\n\n## 使用方法\n\n## 使用方法\n\n[跳到第二项](#使用方法-1)';
    const { container, rerender } = render(
      <>
        <ResourceDocument markdown={markdown} />
        <ResourceDocument markdown={markdown} />
      </>
    );
    const headings = Array.from(container.querySelectorAll('h1,h2'));
    expect(screen.queryByText('本页内容')).toBeNull();
    expect(new Set(headings.map((heading) => heading.id)).size).toBe(6);
    fireEvent.click(screen.getAllByRole('link', { name: '跳到第二项' })[1]!);
    expect(scroll).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(headings[5]);
    rerender(<ResourceDocument markdown={'# 更新后的文档'} />);
    expect(screen.queryByText('本页内容')).toBeNull();
  });
  it('copies the displayed code and handles clipboard failure without losing the content', async () => {
    const copy = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: copy }
    });
    const { rerender } = render(<ResourceDocument markdown={'```json\n{"enabled":true}\n```'} />);
    fireEvent.click(screen.getByRole('button', { name: '复制代码' }));
    await screen.findByRole('button', { name: '代码已复制' });
    expect(copy).toHaveBeenCalledWith('{"enabled":true}');
    copy.mockRejectedValueOnce(new Error('blocked'));
    rerender(<ResourceDocument markdown={'```text\n新的内容\n```'} />);
    fireEvent.click(screen.getByRole('button', { name: '复制代码' }));
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('复制失败'));
    expect(screen.getByText('新的内容')).toBeTruthy();
  });
  it('provides matching desktop and mobile chapter links, including appended content', () => {
    Element.prototype.scrollIntoView = vi.fn();
    const { container } = render(
      <ResourceDocument markdown={'## 起步\n\n### 配置'}>
        <h2>使用方式</h2>
        <h2>示例</h2>
      </ResourceDocument>
    );
    const desktop = container.querySelector('.resource-document-toc-desktop')!;
    const mobile = container.querySelector('.resource-document-toc-mobile')!;
    const links = Array.from(desktop.querySelectorAll('a'));
    expect(links.map((link) => link.textContent)).toEqual(['起步', '配置', '使用方式', '示例']);
    expect(Array.from(mobile.querySelectorAll('a')).map((link) => link.hash)).toEqual(
      links.map((link) => link.hash)
    );
    expect(desktop.querySelector('.resource-document-toc-nested')?.textContent).toBe('配置');
    fireEvent.click(links[2]!);
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: '使用方式' }));
  });
});
