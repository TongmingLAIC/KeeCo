/**
 * 统一 Session — InteractionDock: approvals and questions above the composer.
 *
 * What is asserted: an approval card shows the mode that asked, the target
 * and the concrete changes, and hands its own request to the decision
 * handler exactly once while in flight; a failed decision stays on the card;
 * questions answer by option or free text; several pending items page left
 * and right in one panel; nothing pending renders nothing.
 */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '@keeco/shared/api/errors';
import InteractionDock from './InteractionDock';
import androidDownloads from '@keeco/plugins/system-android-downloads/icon.svg';
import androidPrint from '@keeco/plugins/system-android-print/icon.svg';
import iosPrint from '@keeco/plugins/system-ios-print/icon.svg';
import { deviceApproval } from '../../../../packages/plugins/src/modules/system-shared/client/deviceApproval';
import { SKIPPED_QUESTION_ANSWER } from './questionAnswer';
import type { ApprovalRequest } from './approvalPresentation';
import type { SessionItemView } from '../session/types';

const api = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@keeco/shared/api', async (original) => ({
  ...(await original<typeof import('@keeco/shared/api')>()),
  apiGet: api.get
}));
beforeEach(() => {
  sessionStorage.clear();
  api.get.mockReset().mockResolvedValue({ offer: null, offerDigest: null });
});
afterEach(() => {
  cleanup();
});

const request: ApprovalRequest = {
  itemId: 'call:edit',
  runId: 'run-1',
  callId: 'edit',
  requestDigest: 'a'.repeat(64),
  action: '编辑文档',
  target: '季度报告.docx',
  category: 'edit',
  mode: 'on_demand',
  reason: '将执行所列修改。',
  changes: ['替换文字：“旧标题” → “新标题”'],
  more: 2
};

const question = (payload: unknown): SessionItemView => ({
  itemId: 'q:1',
  sessionId: 's1',
  kind: 'question',
  parentItemId: null,
  revision: 1,
  throughCursor: 'cur-1',
  audience: 'members',
  payload
});

describe('InteractionDock', () => {
  it('keeps a skipped draft local until the DSH batch is submitted and retries the complete batch', async () => {
    const onAnswer = vi
      .fn()
      .mockRejectedValueOnce(new Error('暂时无法提交'))
      .mockResolvedValue(undefined);
    const first = question({
      question: '方向？',
      options: ['架构', '产品'],
      askedByRun: 'r',
      sourceInputSeq: 1
    });
    const second = {
      ...question({ question: '听众？', askedByRun: 'r', sourceInputSeq: 1 }),
      itemId: 'q:2'
    };
    render(
      <InteractionDock
        questions={[first, second]}
        approvals={[]}
        onAnswer={onAnswer}
        onDecideApproval={vi.fn()}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: '跳过' }));
    expect(onAnswer).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '团队' } });
    fireEvent.click(screen.getByRole('button', { name: '回答' }));
    await screen.findByText('暂时无法提交');
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('团队');
    fireEvent.click(screen.getByRole('button', { name: '回答' }));
    await waitFor(() => expect(onAnswer).toHaveBeenCalledTimes(2));
    expect(onAnswer).toHaveBeenLastCalledWith([
      { item: first, answer: SKIPPED_QUESTION_ANSWER },
      { item: second, answer: '团队' }
    ]);
  });

  it('renders legacy question formatting without executable HTML or embedded media', () => {
    const { container } = render(
      <InteractionDock
        questions={[
          question({
            question:
              '**方向**\n\n1. 架构\n2. 产品\n\n<script>alert(1)</script>\n![图](https://example.com/a.png)'
          })
        ]}
        approvals={[]}
        onAnswer={vi.fn()}
        onDecideApproval={vi.fn()}
      />
    );
    expect(container.querySelector('h2')?.textContent).toContain('**方向**');
    expect(
      container.querySelector('.sess-question-text script, .sess-question-text img')
    ).toBeNull();
  });
  it('allows full native write content to be reviewed without treating it as markup', async () => {
    const content = '<script>unsafe()</script>\nsecond line\n'.repeat(100);
    const { container } = render(
      <InteractionDock
        questions={[]}
        approvals={[{ ...request, fileContent: content }]}
        onAnswer={vi.fn()}
        onDecideApproval={vi.fn()}
      />
    );
    expect(container.querySelector('details')).toBeNull();
    expect(container.querySelector('.keeco-review-text')?.textContent).toBe(content);
    expect(screen.getByRole('button', { name: '写入内容，查看全文' })).toBeTruthy();
    expect(container.querySelector('script')).toBeNull();
    expect(await screen.findByRole('button', { name: '仅本次允许' })).toBeTruthy();
  });
  it('renders multiline file previews as text and keeps the unified decision controls', async () => {
    const after = 'const html = "<script>unsafe()</script>";\nexport { html };\n';
    render(
      <InteractionDock
        questions={[]}
        approvals={[
          {
            ...request,
            action: 'ZCode · 创建文件',
            changes: [],
            more: 0,
            fileChange: { before: null, after }
          }
        ]}
        onAnswer={vi.fn()}
        onDecideApproval={vi.fn()}
      />
    );
    expect(
      screen.getByRole('button', { name: '修改后，查看全文' }).querySelector('.keeco-review-text')
        ?.textContent
    ).toBe(after);
    expect(screen.getByText('文件尚不存在')).toBeTruthy();
    expect(await screen.findByRole('button', { name: '仅本次允许' })).toBeTruthy();
    expect(
      screen.getByRole('button', { name: '修改后，查看全文' }).querySelector('script')
    ).toBeNull();
  });
  it.each(['respond', 'continue'])(
    'skips an optional %s question through the answer owner with a submission lock',
    async (responseMode) => {
      const onAnswer = vi.fn().mockResolvedValue(undefined);
      const item = question({
        question: '最近想推进什么？',
        options: ['项目', '学习'],
        responseMode
      });
      render(
        <InteractionDock
          questions={[item]}
          approvals={[]}
          onAnswer={onAnswer}
          onDecideApproval={vi.fn()}
        />
      );
      fireEvent.click(screen.getByRole('button', { name: '跳过' }));
      await waitFor(() => expect(onAnswer).toHaveBeenCalledTimes(1));
      expect(onAnswer).toHaveBeenCalledWith([{ item, answer: SKIPPED_QUESTION_ANSWER }]);
      await waitFor(() =>
        expect((screen.getByRole('button', { name: '跳过' }) as HTMLButtonElement).disabled).toBe(
          true
        )
      );
    }
  );
  it('explains stale approval decisions in the user language', async () => {
    render(
      <InteractionDock
        questions={[]}
        approvals={[request]}
        onAnswer={vi.fn()}
        onDecideApproval={async () => {
          throw new Error('stale');
        }}
      />
    );
    await waitFor(() => expect(screen.queryByText('正在读取授权选项…')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: '仅本次允许' }));
    expect((await screen.findByRole('alert')).textContent).toContain('这项确认已失效');
  });
  it('explains a refused approval in the user language instead of showing the refusal reason code', async () => {
    render(
      <InteractionDock
        questions={[]}
        approvals={[request]}
        onAnswer={vi.fn()}
        onDecideApproval={async () => {
          throw new ApiError(409, 'stale', {
            error: { code: 'APPROVAL_REFUSED', message: 'stale' }
          });
        }}
      />
    );
    await waitFor(() => expect(screen.queryByText('正在读取授权选项…')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: '仅本次允许' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('授权请求或策略已变化，请刷新后重试。');
    expect(alert.textContent).not.toContain('stale');
  });
  it('renders nothing when nothing waits on the user', () => {
    const { container } = render(
      <InteractionDock
        questions={[]}
        approvals={[]}
        onAnswer={vi.fn()}
        onDecideApproval={vi.fn()}
      />
    );
    expect(container.firstChild).toBeNull();
  });

  it('binds the query button to this device request without a task-wide permission', async () => {
    const onDecideApproval = vi.fn().mockResolvedValue(undefined);
    const approval = {
      ...request,
      category: 'device',
      ...deviceApproval('device.contacts.read', { name: '小林', limit: 1 })
    };
    render(
      <InteractionDock
        questions={[]}
        approvals={[approval]}
        onAnswer={vi.fn()}
        onDecideApproval={onDecideApproval}
      />
    );
    const confirm = await screen.findByRole('button', { name: '允许本次查询' });
    const cancel = screen.getByRole('button', { name: '取消' });
    expect(cancel.nextElementSibling).toBe(confirm);
    expect(cancel.classList.contains('keeco-decision-cancel')).toBe(true);
    expect(confirm.classList.contains('ant-btn-color-primary')).toBe(true);
    expect(screen.getByText('KeeCo 申请使用系统通讯录')).toBeTruthy();
    expect(screen.getByText('待授权')).toBeTruthy();
    expect(screen.getByText('姓名、单位、电话和邮箱').closest('div')?.className).toBe(
      'device-read-content'
    );
    expect(screen.getByText('每页最多')).toBeTruthy();
    expect(screen.getByText('1 条')).toBeTruthy();
    expect(screen.getByText('小林')).toBeTruthy();
    expect(screen.getByText(/仅限本次任务，可在以上范围内继续读取/)).toBeTruthy();
    fireEvent.click(confirm);
    await waitFor(() => expect(onDecideApproval).toHaveBeenCalledWith(approval, 'approved'));
    expect(api.get).not.toHaveBeenCalled();
  });

  it('shows the full destination name before phone review without exposing the URL path', async () => {
    const name = 'report-' + 'a'.repeat(169) + '.pdf';
    const url = 'https://example.org/secret-path/report.pdf';
    const approval = {
      ...request,
      category: 'device',
      ...deviceApproval('device.downloads.start', { name, url })
    };
    const onDecideApproval = vi.fn();
    render(
      <InteractionDock
        questions={[]}
        approvals={[approval]}
        onAnswer={vi.fn()}
        onDecideApproval={onDecideApproval}
      />
    );
    const card = await screen.findByRole('article', { name: '需要确认：从公开链接下载文件' });
    expect(within(card).getByText(name)).toBeTruthy();
    expect(within(card).getByText('https://example.org')).toBeTruthy();
    expect(card.textContent).not.toContain('secret-path');
    expect(card.querySelector('.sess-dock-icon img')?.getAttribute('src')).toBe(androidDownloads);
    expect(within(card).getByRole('button', { name: '在手机上核对' })).toBeTruthy();
    expect(onDecideApproval).not.toHaveBeenCalled();
  });

  it.each([
    ['Android', androidPrint],
    ['iPhone', iosPrint]
  ])(
    'uses the %s print icon and reveals only the attachment ID suffix',
    async (userAgent, icon) => {
      const attachmentId = '019f0000-0000-7000-8000-0000abcde012';
      vi.stubGlobal('navigator', { userAgent });
      try {
        const approval = {
          ...request,
          category: 'device',
          ...deviceApproval('device.print.pdf', { attachmentId })
        };
        render(
          <InteractionDock
            questions={[]}
            approvals={[approval]}
            onAnswer={vi.fn()}
            onDecideApproval={vi.fn()}
          />
        );
        const card = await screen.findByRole('article', { name: '需要确认：打印 PDF' });
        expect(card.querySelector('.sess-dock-icon img')?.getAttribute('src')).toBe(icon);
        fireEvent.click(within(card).getByText('查看技术详情'));
        expect(within(card).getByText('附件编号末尾')).toBeTruthy();
        expect(within(card).getByText(attachmentId.slice(-12))).toBeTruthy();
        expect(card.textContent).not.toContain(attachmentId);
      } finally {
        vi.unstubAllGlobals();
      }
    }
  );

  it('shows the complete album scope inline, with optional review context below it', async () => {
    const detail = deviceApproval('device.photos.read', { countOnly: true, includeAlbums: true })!;
    const reviewNote = '已按当前授权范围检查本次读取。';
    const approval = {
      ...request,
      ...detail,
      category: 'device',
      changes: [],
      reason: '',
      device: { ...detail.device!, reviewNote }
    };
    const decide = vi.fn();
    render(
      <InteractionDock
        questions={[]}
        approvals={[approval]}
        onAnswer={vi.fn()}
        onDecideApproval={decide}
      />
    );
    expect(await screen.findByText('名称和项目数量（最多 100 个相簿）')).toBeTruthy();
    const note = screen.getByText(reviewNote);
    expect(note.closest('details')?.open).toBe(false);
    fireEvent.click(screen.getByText('确认原因'));
    expect(note.closest('details')?.open).toBe(true);
    expect(decide).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '允许统计' }));
    await waitFor(() => expect(decide).toHaveBeenCalledWith(approval, 'approved'));
  });

  it('opens the Android clock with a single decision and no intermediate setup', async () => {
    vi.stubGlobal('__keecoNativeBridge', { request: vi.fn() });
    vi.stubGlobal('navigator', { userAgent: 'Android' });
    vi.stubGlobal('matchMedia', () => ({
      matches: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn()
    }));
    try {
      const decide = vi.fn();
      const approval = {
        ...request,
        category: 'device',
        changes: [],
        ...deviceApproval('device.clock.alarm', { hour: 9, minute: 25, label: '起床' })
      };
      render(
        <InteractionDock
          questions={[]}
          approvals={[approval]}
          onAnswer={vi.fn()}
          onDecideApproval={decide}
        />
      );
      const clock = approval.device!.clock!;
      expect(screen.getByText(clock.time)).toBeTruthy();
      expect(screen.getByText(clock.caption)).toBeTruthy();
      expect(screen.getByText('起床')).toBeTruthy();
      expect(screen.queryByText(/快捷指令/)).toBeNull();
      expect(screen.queryByText('本地时间')).toBeNull();
      expect(screen.queryByText('核对本次操作')).toBeNull();
      const confirm = screen.getByRole('button', { name: '打开系统时钟' });
      expect(screen.getByRole('button', { name: '取消' }).nextElementSibling).toBe(confirm);
      expect(decide).not.toHaveBeenCalled();
      fireEvent.click(confirm);
      await waitFor(() => expect(decide).toHaveBeenCalledWith(approval, 'approved'));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps fallback identifiers out of the visible decision until requested', async () => {
    const approval = {
      ...request,
      reviewIdentifiers: [{ label: '任务', value: 'task-reference-987' }]
    };
    render(
      <InteractionDock
        questions={[]}
        approvals={[approval]}
        onAnswer={vi.fn()}
        onDecideApproval={vi.fn()}
      />
    );
    const summary = await screen.findByText('查看技术详情');
    const details = summary.closest('details');
    expect(details?.open).toBe(false);
    fireEvent.click(summary);
    expect(details?.open).toBe(true);
    expect(details?.textContent).toContain('task-reference-987');
  });

  it('renders the complete source text and both languages before approving translation', async () => {
    const text = '正文'.repeat(1999) + '\n尾';
    const approval = {
      ...request,
      category: 'device',
      ...deviceApproval('device.text.translate', { text, source: 'zh-Hans', target: 'en' })
    };
    render(
      <InteractionDock
        questions={[]}
        approvals={[approval]}
        onAnswer={vi.fn()}
        onDecideApproval={vi.fn()}
      />
    );
    const card = await screen.findByRole('article', { name: '需要确认：翻译文字' });
    expect(
      within(card)
        .getAllByRole('definition')
        .map((field) => field.textContent)
    ).toEqual(['zh-Hans', 'en', text]);
    expect(within(card).getByRole('button', { name: '开始翻译' })).toBeTruthy();
  });

  it('shows a readable approval card and decides with the request itself', async () => {
    let finish!: () => void;
    const onDecideApproval = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
    render(
      <InteractionDock
        questions={[]}
        approvals={[request]}
        onAnswer={vi.fn()}
        onDecideApproval={onDecideApproval}
      />
    );
    const card = screen.getByRole('article', { name: '需要确认：编辑文档' });
    expect(within(card).getByText('季度报告.docx', { exact: false })).toBeTruthy();
    expect(within(card).getByText('替换文字：“旧标题” → “新标题”')).toBeTruthy();
    expect(within(card).getByText('另有 2 项')).toBeTruthy();
    expect(card.textContent).not.toMatch(/run-1|aaaa/);
    fireEvent.click(await within(card).findByRole('button', { name: '仅本次允许' }));
    fireEvent.click(within(card).getByRole('button', { name: '仅本次允许' }));
    expect(onDecideApproval).toHaveBeenCalledTimes(1);
    expect(onDecideApproval).toHaveBeenCalledWith(request, 'approved');
    expect((within(card).getByRole('button', { name: '拒绝' }) as HTMLButtonElement).disabled).toBe(
      true
    );
    finish();
    await waitFor(() =>
      expect(
        (within(card).getByRole('button', { name: '拒绝' }) as HTMLButtonElement).disabled
      ).toBe(true)
    );
    fireEvent.click(within(card).getByRole('button', { name: '拒绝' }));
    expect(onDecideApproval).toHaveBeenCalledTimes(1);
  });

  it('keeps provider facts, the original digest and decision together for plugin approval', async () => {
    const pluginRequest: ApprovalRequest = {
      ...request,
      action: '飞书 · 追加段落',
      provider: '飞书',
      executor: '发布助手',
      fields: [{ label: '内容', value: '修改：调整时间' }],
      changes: ['内容：修改：调整时间'],
      more: 0
    };
    const onDecideApproval = vi.fn().mockResolvedValue(undefined);
    render(
      <InteractionDock
        questions={[]}
        approvals={[pluginRequest]}
        onAnswer={vi.fn()}
        onDecideApproval={onDecideApproval}
      />
    );
    const card = within(screen.getByRole('article', { name: '需要确认：飞书 · 追加段落' }));
    expect(card.getByRole('heading', { name: '追加段落' })).toBeTruthy();
    for (const value of ['飞书', '发布助手', '修改：调整时间', pluginRequest.target!])
      expect(card.getByText(value)).toBeTruthy();
    fireEvent.click(await card.findByRole('button', { name: '仅本次允许' }));
    await waitFor(() => expect(onDecideApproval).toHaveBeenCalledWith(pluginRequest, 'approved'));
  });

  it('blocks approval while a plugin receipt is unavailable and still allows rejection', async () => {
    const missing = { ...request, provider: 'Gitee', unavailable: true };
    const onDecideApproval = vi.fn().mockResolvedValue(undefined);
    render(
      <InteractionDock
        questions={[]}
        approvals={[missing]}
        onAnswer={vi.fn()}
        onDecideApproval={onDecideApproval}
      />
    );
    expect(await screen.findByRole('button', { name: '仅本次允许' })).toHaveProperty(
      'disabled',
      true
    );
    expect(screen.getByRole('alert').textContent).toContain('调用内容暂时无法读取');
    fireEvent.click(screen.getByRole('button', { name: '拒绝' }));
    await waitFor(() => expect(onDecideApproval).toHaveBeenCalledWith(missing, 'rejected'));
  });

  it('keeps a failed decision on the card', async () => {
    render(
      <InteractionDock
        questions={[]}
        approvals={[request]}
        onAnswer={vi.fn()}
        onDecideApproval={vi.fn(() => Promise.reject(new Error('该请求已过期')))}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: '拒绝' }));
    expect((await screen.findByRole('alert')).textContent).toBe('该请求已过期');
  });

  it('answers a question by option or by free text', () => {
    const onAnswer = vi.fn();
    const { rerender } = render(
      <InteractionDock
        questions={[question({ question: '使用哪个数据源？', options: ['旧的', '新的'] })]}
        approvals={[]}
        onAnswer={onAnswer}
        onDecideApproval={vi.fn()}
      />
    );
    fireEvent.click(screen.getByRole('radio', { name: '新的' }));
    expect(onAnswer).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '回答' }));
    expect(onAnswer).toHaveBeenLastCalledWith([
      { item: expect.objectContaining({ itemId: 'q:1' }), answer: '新的' }
    ]);
    rerender(
      <InteractionDock
        questions={[
          { ...question({ question: '出发时间？', reason: '影响行程安排' }), itemId: 'q:2' }
        ]}
        approvals={[]}
        onAnswer={onAnswer}
        onDecideApproval={vi.fn()}
      />
    );
    expect(screen.getByText('影响行程安排')).toBeTruthy();
    fireEvent.change(screen.getByRole('textbox', { name: '输入你的答案' }), {
      target: { value: '上午九点' }
    });
    fireEvent.keyDown(screen.getByRole('textbox', { name: '输入你的答案' }), {
      key: 'Enter',
      ctrlKey: true
    });
    expect(onAnswer).toHaveBeenLastCalledWith([
      { item: expect.objectContaining({ itemId: 'q:2' }), answer: '上午九点' }
    ]);
  });

  it('accepts a free-text answer beside the offered options', () => {
    const onAnswer = vi.fn();
    render(
      <InteractionDock
        questions={[question({ question: '使用哪个数据源？', options: ['旧的', '新的'] })]}
        approvals={[]}
        onAnswer={onAnswer}
        onDecideApproval={vi.fn()}
      />
    );
    const other = screen.getByRole('textbox', { name: '输入你的答案' });
    expect(other.getAttribute('placeholder')).toBe('输入你的答案');
    fireEvent.change(other, { target: { value: '两个都用' } });
    fireEvent.click(screen.getByRole('button', { name: '回答' }));
    expect(onAnswer).toHaveBeenCalledWith([
      { item: expect.objectContaining({ itemId: 'q:1' }), answer: '两个都用' }
    ]);
  });

  it('keeps multi-question choices local across pages and submits the complete group once', async () => {
    let reject!: (error: Error) => void;
    const onAnswer = vi.fn(
      () =>
        new Promise<void>((_resolve, fail) => {
          reject = fail;
        })
    );
    const first = question({
      question: '听众？',
      options: ['团队', '客户'],
      askedByRun: 'r',
      sourceInputSeq: 1
    });
    const second = {
      ...question({
        question: '材料？',
        options: ['已有', '没有'],
        askedByRun: 'r',
        sourceInputSeq: 1
      }),
      itemId: 'q:2'
    };
    render(
      <InteractionDock
        questions={[first, second]}
        approvals={[]}
        onAnswer={onAnswer}
        onDecideApproval={vi.fn()}
      />
    );
    fireEvent.click(screen.getByRole('radio', { name: '团队' }));
    expect(onAnswer).not.toHaveBeenCalled();
    // DSH single-choice flow advances to the next question without submitting.
    fireEvent.click(screen.getByRole('radio', { name: '没有' }));
    fireEvent.click(screen.getByRole('button', { name: '上一题' }));
    expect(screen.getByRole('radio', { name: '团队' }).getAttribute('aria-checked')).toBe('true');
    fireEvent.click(screen.getAllByRole('button', { name: '下一题' })[0]!);
    fireEvent.click(screen.getByRole('button', { name: '回答' }));
    fireEvent.click(screen.getByRole('button', { name: '正在提交' }));
    expect(onAnswer).toHaveBeenCalledTimes(1);
    expect(onAnswer).toHaveBeenCalledWith([
      { item: first, answer: '团队' },
      { item: second, answer: '没有' }
    ]);
    reject(new Error('提交失败'));
    await screen.findByText('提交失败');
    expect(screen.getByRole('radio', { name: '没有' }).getAttribute('aria-checked')).toBe('true');
  });

  it('pages through everything that waits, one item at a time', () => {
    const second: ApprovalRequest = {
      ...request,
      itemId: 'call:run',
      callId: 'run',
      action: '运行命令'
    };
    const pending = question({ question: '使用哪个数据源？', options: ['旧的', '新的'] });
    const { rerender } = render(
      <InteractionDock
        questions={[pending]}
        approvals={[request, second]}
        onAnswer={vi.fn()}
        onDecideApproval={vi.fn()}
      />
    );
    expect(screen.getAllByRole('article')).toHaveLength(1);
    expect(screen.getByText('1 / 3')).toBeTruthy();
    expect((screen.getByRole('button', { name: '上一项' }) as HTMLButtonElement).disabled).toBe(
      true
    );
    fireEvent.click(screen.getByRole('button', { name: '下一项' }));
    expect(screen.getByRole('article', { name: '需要确认：运行命令' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '下一项' }));
    expect(screen.getByRole('region', { name: '使用哪个数据源？' })).toBeTruthy();
    expect((screen.getByRole('button', { name: '下一项' }) as HTMLButtonElement).disabled).toBe(
      true
    );
    fireEvent.click(screen.getByRole('button', { name: '上一项' }));
    // The shown approval resolves: the entry that took its place is shown.
    rerender(
      <InteractionDock
        questions={[pending]}
        approvals={[request]}
        onAnswer={vi.fn()}
        onDecideApproval={vi.fn()}
      />
    );
    expect(screen.getByRole('region', { name: '使用哪个数据源？' })).toBeTruthy();
    expect(screen.getByText('2 / 2')).toBeTruthy();
    rerender(
      <InteractionDock
        questions={[]}
        approvals={[request]}
        onAnswer={vi.fn()}
        onDecideApproval={vi.fn()}
      />
    );
    expect(screen.getByRole('article', { name: '需要确认：编辑文档' })).toBeTruthy();
    expect(screen.queryByRole('navigation', { name: '切换待处理事项' })).toBeNull();
  });
});

it('keeps multiline Enter as a newline and locks a successful answer until projection arrives', async () => {
  const onAnswer = vi.fn().mockResolvedValue(undefined);
  render(
    <InteractionDock
      questions={[question({ question: '补充需求？' })]}
      approvals={[]}
      onAnswer={onAnswer}
      onDecideApproval={vi.fn()}
    />
  );
  expect(screen.queryByRole('button', { name: '详细回答' })).toBeNull();
  const input = screen.getByRole('textbox', { name: '输入你的答案' });
  expect(input.tagName).toBe('TEXTAREA');
  fireEvent.change(input, { target: { value: '第一行\n第二行' } });
  fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
  expect(onAnswer).not.toHaveBeenCalled();
  fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true });
  await waitFor(() =>
    expect((screen.getByRole('button', { name: '回答' }) as HTMLButtonElement).disabled).toBe(true)
  );
  fireEvent.click(screen.getByRole('button', { name: '回答' }));
  expect(onAnswer).toHaveBeenCalledTimes(1);
  expect(onAnswer.mock.calls[0][0][0].answer).toBe('第一行\n第二行');
});

it('keeps single-call decisions available while task options load and after a read failure', async () => {
  let fail!: (error: Error) => void;
  api.get.mockImplementationOnce(
    () =>
      new Promise((_, reject) => {
        fail = reject;
      })
  );
  const decide = vi.fn();
  render(
    <InteractionDock
      questions={[]}
      approvals={[request]}
      onAnswer={vi.fn()}
      onDecideApproval={decide}
    />
  );
  expect(screen.getByRole('status').textContent).toBe('正在读取授权选项…');
  expect((screen.getByRole('button', { name: '仅本次允许' }) as HTMLButtonElement).disabled).toBe(
    false
  );
  expect((screen.getByRole('button', { name: '拒绝' }) as HTMLButtonElement).disabled).toBe(false);
  await act(async () => fail(new Error('read failed')));
  expect(screen.getByRole('alert').textContent).toContain('授权选项暂时无法读取');
  expect(screen.queryByRole('button', { name: '允许本任务' })).toBeNull();
  expect(decide).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '仅本次允许' }));
  expect(decide).toHaveBeenCalledWith(request, 'approved');
});

it('drops old task choices immediately when the request changes and ignores late offer responses', async () => {
  const offer = {
    title: '读取文件',
    scopeLabel: '当前项目',
    taskScope: { expiresAt: '2099-01-01T12:00:00.000Z' },
    capability: 'read',
    executorKey: 'native'
  };
  api.get.mockResolvedValueOnce({ offer, offerDigest: 'offer-one' });
  const decide = vi.fn();
  const view = (r: ApprovalRequest) => (
    <InteractionDock questions={[]} approvals={[r]} onAnswer={vi.fn()} onDecideApproval={decide} />
  );
  const { rerender } = render(view(request));
  await screen.findByRole('button', { name: '允许本任务' });
  expect((screen.getByRole('button', { name: '仅本次允许' }) as HTMLButtonElement).disabled).toBe(
    false
  );
  let resolveOld!: (value: unknown) => void;
  api.get.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveOld = resolve;
      })
  );
  rerender(view({ ...request, requestDigest: 'digest-two' }));
  expect(screen.queryByRole('button', { name: '允许本任务' })).toBeNull();
  expect(screen.queryByRole('button', { name: '允许并记住此能力' })).toBeNull();
  const secondSignal = api.get.mock.lastCall![1].signal as AbortSignal;
  rerender(view({ ...request, requestDigest: 'digest-three' }));
  await screen.findByRole('button', { name: '仅本次允许' });
  expect(secondSignal.aborted).toBe(true);
  await act(async () => resolveOld({ offer, offerDigest: 'old-offer' }));
  expect(screen.queryByRole('button', { name: '允许本任务' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '仅本次允许' }));
  expect(decide).toHaveBeenCalledWith(
    expect.objectContaining({ requestDigest: 'digest-three' }),
    'approved'
  );
});

it('retains explicit one-time decisions for hosts without task permission support', () => {
  const decide = vi.fn();
  render(
    <InteractionDock
      allowTaskPermission={false}
      questions={[]}
      approvals={[request]}
      onAnswer={vi.fn()}
      onDecideApproval={decide}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '仅本次允许' }));
  expect(api.get).not.toHaveBeenCalled();
  expect(decide).toHaveBeenCalledWith(request, 'approved');
});

it('keeps the currently reviewed approval when a new request appears before it', () => {
  const decide = vi.fn();
  const view = (approvals: ApprovalRequest[]) => (
    <InteractionDock
      allowTaskPermission={false}
      approvals={approvals}
      questions={[]}
      onAnswer={vi.fn()}
      onDecideApproval={decide}
    />
  );
  const { rerender } = render(view([request]));
  rerender(view([{ ...request, itemId: 'other', callId: 'other', target: 'other.docx' }, request]));
  fireEvent.click(screen.getByRole('button', { name: '仅本次允许' }));
  expect(decide).toHaveBeenCalledWith(request, 'approved');
});

it('uses single-call approval on the native mobile host even for a local session', () => {
  vi.stubGlobal('__keecoNativeBridge', { request: vi.fn() });
  try {
    const decide = vi.fn();
    render(
      <InteractionDock
        allowTaskPermission
        questions={[]}
        approvals={[request]}
        onAnswer={vi.fn()}
        onDecideApproval={decide}
      />
    );
    expect(api.get).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '仅本次允许' }));
    expect(decide).toHaveBeenCalledWith(request, 'approved');
  } finally {
    vi.unstubAllGlobals();
  }
});

it('keeps connection choices while paging and submits the original child request only once', async () => {
  const { createApplicationUI } = await import('../plugins/runtime');
  const { UISurfaceProvider } = await import('@keeco/shared/pluginUI');
  const runtime = createApplicationUI({
    bindings: [
      { pluginKey: 'keeco.connections', version: '0.1.0', active: true, generation: 'isolated' }
    ]
  });
  await runtime.ready;
  let finish!: () => void;
  const answer = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      })
  );
  const connection: import('@keeco/contracts').ConnectionInteractionView = {
    id: 'connection-request',
    runId: 'child',
    callId: 'tool:issue',
    requestDigest: 'sha256:' + 'b'.repeat(64),
    revision: 1,
    status: 'pending',
    selection: null,
    ready: false,
    expiresAt: '2030-01-01T00:00:00Z',
    requirement: {
      providerId: 'github',
      providerTitle: 'GitHub',
      connectorId: 'github',
      operationId: 'issue',
      operationTitle: '创建议题',
      operationVersion: '1.0.0',
      requestedScopes: ['repo'],
      reason: 'choose',
      candidates: [
        { kind: 'local', connectionId: 'chosen', label: '个人连接' },
        { kind: 'local', connectionId: 'unused', label: '其他连接' }
      ]
    }
  };
  try {
    render(
      <UISurfaceProvider value={runtime.registry}>
        <InteractionDock
          questions={[]}
          approvals={[request]}
          connections={[connection]}
          onAnswer={vi.fn()}
          onDecideApproval={vi.fn()}
          onDecideConnection={answer}
        />
      </UISurfaceProvider>
    );
    fireEvent.click(screen.getByRole('button', { name: '下一项' }));
    fireEvent.click(await screen.findByRole('radio', { name: '个人连接' }));
    fireEvent.click(screen.getByRole('button', { name: '上一项' }));
    fireEvent.click(screen.getByRole('button', { name: '下一项' }));
    expect(
      ((await screen.findByRole('radio', { name: '个人连接' })) as HTMLInputElement).checked
    ).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '使用此连接' }));
    fireEvent.click(screen.getByRole('button', { name: '使用此连接' }));
    expect(answer).toHaveBeenCalledTimes(1);
    expect(answer).toHaveBeenCalledWith(connection, {
      kind: 'selected',
      selection: { kind: 'local', connectionId: 'chosen' }
    });
    await act(async () => {
      finish();
    });
    await act(async () => {
      await runtime.reconcile({ bindings: [] });
    });
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.getByRole('status').textContent).toContain('插件已停用或暂不可用');
  } finally {
    await runtime.dispose();
  }
});
