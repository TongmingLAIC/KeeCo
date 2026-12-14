/**
 * 统一 Session — SurfaceRenderer whitelist discipline (US10; contract §12.4)
 * plus G5 draft persistence.
 *
 * WRITTEN, NOT RUN — executed in the unified verification phase.
 * What is asserted: only whitelisted components render; `unknown` degrades
 * to a readable key/value table (never blank, never raw HTML); actions carry
 * the SERVER-admitted token and the viewed dataRevision; a 409 conflict
 * keeps the user's draft and surfaces the fresh revision; form drafts
 * persist per (tenant, user, surface) in session storage, clear only on a
 * definitive accepted outcome, and are never re-submitted without a click.
 */

import {
  act as reactAct,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor
} from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import SurfaceRenderer, { reconcileSurface } from './SurfaceRenderer';
import type { SessionSurfaceView } from '../session/types';

const act = vi.hoisted(() => vi.fn());
const get = vi.hoisted(() => vi.fn());
const auth = vi.hoisted(() => ({ user: { id: 'u1', tenantId: 't1' } }));
vi.mock('./api', () => ({
  actOnSurface: act,
  getSurface: get
}));
vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ user: auth.user, status: 'authenticated' })
}));
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  window.sessionStorage.clear();
  auth.user = { id: 'u1', tenantId: 't1' };
});

const surface = (overrides: Partial<SessionSurfaceView> = {}): SessionSurfaceView => ({
  surfaceId: 'sf_1',
  sessionId: 's1',
  schemaVersion: 1,
  rendererKey: 'report.v1',
  dataRevision: 4,
  components: [],
  actions: [],
  ...overrides
});

describe('SurfaceRenderer', () => {
  it('keeps old prompts readable without reviving their separate answer form', () => {
    const current = surface({
      rendererKey: 'genui:user.prompt@1.0.0',
      components: [
        {
          component: 'a2ui',
          jsonl: JSON.stringify({
            updateComponents: {
              components: [{ id: 'question', component: 'Text', text: '想先推进什么？' }]
            }
          })
        }
      ],
      actions: [
        {
          actionKey: 'session.input',
          actionToken: 'old-token',
          label: '回应',
          expiresAt: new Date(Date.now() + 60000).toISOString()
        }
      ]
    });
    get.mockResolvedValue({ surface: current });
    render(<SurfaceRenderer surface={current} />);
    expect(screen.getByText('想先推进什么？')).toBeTruthy();
    expect(screen.getByText('这次提问已结束，可以在输入框继续聊。')).toBeTruthy();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
    expect(act).not.toHaveBeenCalled();
  });
  it.each(['accepted', 'pending'] as const)(
    'checks an expired A2UI action with %s evidence without submitting it again',
    async (state) => {
      const current = surface({
        components: [
          {
            component: 'a2ui',
            jsonl: [
              {
                version: 'v0.9',
                createSurface: {
                  surfaceId: 'form',
                  catalogId: 'https://a2ui.org/specification/v0_9/catalogs/basic/catalog.json'
                }
              },
              {
                version: 'v0.9',
                updateComponents: {
                  surfaceId: 'form',
                  components: [
                    {
                      id: 'root',
                      component: 'Button',
                      child: 'caption',
                      action: { event: { name: 'session.input', context: { text: '确切内容' } } }
                    },
                    { id: 'caption', component: 'Text', text: '发送内容' }
                  ]
                }
              }
            ]
              .map((message) => JSON.stringify(message))
              .join('\n')
          }
        ],
        actions: [
          {
            actionKey: 'session.input',
            label: '发送内容',
            actionToken: 'sa_existing_action',
            expiresAt: '2000-01-01T00:00:00Z',
            state
          }
        ]
      });
      get.mockResolvedValue({ surface: current });
      const { container } = render(<SurfaceRenderer surface={current} />);
      function buttonIn(root: ParentNode): Element | undefined {
        for (const element of root.querySelectorAll('*')) {
          if (element.tagName === 'BUTTON') return element;
          if (element.shadowRoot) {
            const found = buttonIn(element.shadowRoot);
            if (found) return found;
          }
        }
        return undefined;
      }
      await waitFor(() => expect(buttonIn(container)).toBeTruthy());
      fireEvent.click(buttonIn(container)!);
      expect(
        await screen.findByText(
          state === 'accepted'
            ? '这项操作已提交，无需重复提交。'
            : '正在核对这项操作的处理结果，请稍候。'
        )
      ).toBeTruthy();
      expect(act).not.toHaveBeenCalled();
    }
  );
  it('renders whitelisted components and degrades unknown ones to a readable table', () => {
    render(
      <SurfaceRenderer
        surface={surface({
          components: [
            { component: 'text', text: '周报摘要' },
            { component: 'metric', label: '覆盖率', value: 0.92, unit: 'ratio' },
            {
              component: 'table',
              columns: ['项目', '状态'],
              rows: [['导出', '完成']]
            },
            { component: 'unknown', raw: { futureKind: 'heatmap', cells: 12 } }
          ]
        })}
      />
    );
    expect(screen.getByText('周报摘要')).toBeTruthy();
    // The metric renders the label inside <strong>, so the sentence is split
    // across nodes — match on the paragraph's full text content instead.
    expect(
      screen.getByText((_, element) => element?.textContent === '覆盖率：0.92 ratio')
    ).toBeTruthy();
    expect(screen.getByRole('table', { name: '未识别组件的降级展示' })).toBeTruthy();
    expect(screen.getByText('futureKind')).toBeTruthy();
    expect(screen.getByText('heatmap')).toBeTruthy();
  });

  it('acts with the server-admitted token and the viewed revision; conflicts keep the draft', async () => {
    // The refetched surface must still carry the form and the admitted
    // action — otherwise the conflict leg below has no button to press.
    const liveSurface = (dataRevision: number): SessionSurfaceView =>
      surface({
        dataRevision,
        components: [
          {
            component: 'form',
            fields: [{ key: 'title', label: '标题', input: 'text' }]
          }
        ],
        actions: [
          {
            actionKey: 'publish',
            label: '发布',
            actionToken: 'sa_serveradmittedtoken01',
            expiresAt: '2999-01-01T00:00:00Z'
          }
        ]
      });
    act.mockResolvedValueOnce({ outcome: 'conflict', dataRevision: 5 });
    get
      .mockResolvedValueOnce({ surface: liveSurface(4) })
      .mockResolvedValue({ surface: liveSurface(5) });
    render(<SurfaceRenderer surface={liveSurface(4)} />);
    fireEvent.change(screen.getByLabelText('标题'), { target: { value: '九月周报' } });
    fireEvent.click(screen.getByRole('button', { name: '发布' }));
    await waitFor(() =>
      expect(act).toHaveBeenCalledWith('sf_1', {
        actionToken: 'sa_serveradmittedtoken01',
        actionKey: 'publish',
        baseDataRevision: 4,
        params: { title: '九月周报' }
      })
    );
    await waitFor(() => expect(get).toHaveBeenCalledWith('sf_1'));
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    expect((screen.getByLabelText('标题') as HTMLInputElement).value).toBe('九月周报');

    // The explicit retry uses the current revision, with the retained draft.
    act.mockResolvedValueOnce({ outcome: 'accepted' });
    const completed = liveSurface(6);
    completed.actions[0]!.state = 'accepted';
    get.mockResolvedValue({ surface: completed });
    fireEvent.click(screen.getByRole('button', { name: '发布' }));
    await waitFor(() =>
      expect(
        (screen.getByRole('button', { name: '发布 · 已受理' }) as HTMLButtonElement).disabled
      ).toBe(true)
    );
    expect((screen.getByLabelText('标题') as HTMLInputElement).value).toBe('九月周报');
  });

  it('checks a pending operation after reload without submitting an expired token', async () => {
    const pending = surface({
      actions: [
        {
          actionKey: 'go',
          label: '执行',
          state: 'pending',
          actionToken: 'sa_serveradmittedpending',
          expiresAt: '2000-01-01T00:00:00Z'
        }
      ]
    });
    get.mockResolvedValue({ surface: pending });
    render(<SurfaceRenderer surface={pending} />);
    fireEvent.click(screen.getByRole('button', { name: '核对操作结果' }));
    await waitFor(() => expect(get).toHaveBeenCalledWith('sf_1'));
    expect(act).not.toHaveBeenCalled();
  });

  it('disables actions whose server admission expired', () => {
    render(
      <SurfaceRenderer
        surface={surface({
          actions: [
            {
              actionKey: 'go',
              label: '执行',
              actionToken: 'sa_serveradmittedtoken02',
              expiresAt: '2000-01-01T00:00:00Z'
            }
          ]
        })}
      />
    );
    expect((screen.getByRole('button', { name: '执行' }) as HTMLButtonElement).disabled).toBe(true);
  });
});

const storageKeyOf = (surfaceId: string): string => `keeco.session.surface.t1:u1:${surfaceId}`;

const formSurface = (overrides: Partial<SessionSurfaceView> = {}): SessionSurfaceView =>
  surface({
    components: [{ component: 'form', fields: [{ key: 'title', label: '标题', input: 'text' }] }],
    actions: [
      {
        actionKey: 'publish',
        label: '发布',
        actionToken: 'sa_serveradmittedtoken03',
        expiresAt: '2999-01-01T00:00:00Z'
      }
    ],
    ...overrides
  });

describe('SurfaceRenderer draft persistence (G5)', () => {
  it('ignores late action completion after switching to another surface', async () => {
    let finish!: (result: { outcome: 'accepted' }) => void;
    act.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    );
    get.mockImplementation((id: string) =>
      Promise.resolve({ surface: formSurface({ surfaceId: id }) })
    );
    const onApplied = vi.fn();
    const { rerender } = render(<SurfaceRenderer surface={formSurface()} onApplied={onApplied} />);
    fireEvent.change(screen.getByLabelText('标题'), { target: { value: '第一张草稿' } });
    fireEvent.click(screen.getByRole('button', { name: '发布' }));
    rerender(
      <SurfaceRenderer surface={formSurface({ surfaceId: 'sf_2' })} onApplied={onApplied} />
    );
    fireEvent.change(screen.getByLabelText('标题'), { target: { value: '新的草稿' } });
    await reactAct(async () => {
      finish({ outcome: 'accepted' });
    });
    expect((screen.getByLabelText('标题') as HTMLInputElement).value).toBe('新的草稿');
    expect((screen.getByRole('button', { name: '发布' }) as HTMLButtonElement).disabled).toBe(
      false
    );
    expect(onApplied).not.toHaveBeenCalled();
    expect(JSON.parse(window.sessionStorage.getItem(storageKeyOf('sf_2'))!)).toEqual({
      title: '新的草稿'
    });
  });
  it('isolates drafts when the mounted renderer changes surface or viewer', async () => {
    get.mockImplementation((id: string) =>
      Promise.resolve({ surface: formSurface({ surfaceId: id }) })
    );
    const { rerender } = render(<SurfaceRenderer surface={formSurface()} />);
    fireEvent.change(screen.getByLabelText('标题'), { target: { value: '第一张草稿' } });
    window.sessionStorage.setItem(storageKeyOf('sf_2'), JSON.stringify({ title: '第二张草稿' }));
    rerender(<SurfaceRenderer surface={formSurface({ surfaceId: 'sf_2' })} />);
    await waitFor(() =>
      expect((screen.getByLabelText('标题') as HTMLInputElement).value).toBe('第二张草稿')
    );
    expect(JSON.parse(window.sessionStorage.getItem(storageKeyOf('sf_1'))!)).toEqual({
      title: '第一张草稿'
    });
    auth.user = { id: 'u2', tenantId: 't1' };
    rerender(<SurfaceRenderer surface={formSurface({ surfaceId: 'sf_2' })} />);
    await waitFor(() => expect((screen.getByLabelText('标题') as HTMLInputElement).value).toBe(''));
    expect(JSON.parse(window.sessionStorage.getItem(storageKeyOf('sf_2'))!)).toEqual({
      title: '第二张草稿'
    });
    expect(act).not.toHaveBeenCalled();
  });

  it('does not revive an accepted action when a stale read or prop arrives', async () => {
    const current = formSurface();
    get.mockResolvedValue({ surface: current });
    act.mockResolvedValue({ outcome: 'accepted' });
    const { rerender } = render(<SurfaceRenderer surface={current} />);
    fireEvent.click(screen.getByRole('button', { name: '发布' }));
    await waitFor(() => expect(act).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(
        (screen.getByRole('button', { name: '发布 · 已受理' }) as HTMLButtonElement).disabled
      ).toBe(true)
    );
    rerender(<SurfaceRenderer surface={{ ...current }} />);
    expect(
      (screen.getByRole('button', { name: '发布 · 已受理' }) as HTMLButtonElement).disabled
    ).toBe(true);
  });

  it('submits visible initial values along with edited values', async () => {
    const current = formSurface({
      components: [
        {
          component: 'form',
          fields: [
            { key: 'title', label: '标题', input: 'text', initialValue: '原始标题' },
            { key: 'count', label: '数量', input: 'number', initialValue: 0 }
          ]
        }
      ]
    });
    get.mockResolvedValue({ surface: current });
    act.mockResolvedValue({ outcome: 'accepted' });
    render(<SurfaceRenderer surface={current} />);
    fireEvent.change(screen.getByLabelText('标题'), { target: { value: '修改标题' } });
    fireEvent.click(screen.getByRole('button', { name: '发布' }));
    await waitFor(() =>
      expect(act).toHaveBeenCalledWith(
        'sf_1',
        expect.objectContaining({ params: { title: '修改标题', count: 0 } })
      )
    );
  });
  it('restores a stored draft per (tenant, user, surface) without ever re-submitting it', async () => {
    const key = storageKeyOf('sf_1');
    window.sessionStorage.setItem(key, JSON.stringify({ title: '九月周报' }));
    get.mockResolvedValue({ surface: formSurface() });
    render(<SurfaceRenderer surface={formSurface()} />);
    // The value re-appears in the field; nothing fires at the server.
    await waitFor(() =>
      expect((screen.getByLabelText('标题') as HTMLInputElement).value).toBe('九月周报')
    );
    expect(act).not.toHaveBeenCalled();
    // Restoring is display-only AND the stored copy survives the mount —
    // the write-through re-persists it rather than consuming it.
    expect(JSON.parse(window.sessionStorage.getItem(key) ?? '{}')).toEqual({
      title: '九月周报'
    });
  });

  it('never hydrates from or clobbers another surface draft', async () => {
    const otherKey = storageKeyOf('sf_9');
    window.sessionStorage.setItem(otherKey, JSON.stringify({ title: '别的界面' }));
    get.mockResolvedValue({ surface: formSurface() });
    render(<SurfaceRenderer surface={formSurface()} />);
    await waitFor(() => expect((screen.getByLabelText('标题') as HTMLInputElement).value).toBe(''));
    expect(JSON.parse(window.sessionStorage.getItem(otherKey) ?? '{}')).toEqual({
      title: '别的界面'
    });
  });

  it('writes every keystroke through to the stored copy', async () => {
    const key = storageKeyOf('sf_1');
    get.mockResolvedValue({ surface: formSurface() });
    render(<SurfaceRenderer surface={formSurface()} />);
    fireEvent.change(screen.getByLabelText('标题'), { target: { value: '十月计划' } });
    await waitFor(() =>
      expect(JSON.parse(window.sessionStorage.getItem(key) ?? '{}')).toEqual({
        title: '十月计划'
      })
    );
  });

  it('clears the stored draft only on a definitive accepted outcome', async () => {
    const key = storageKeyOf('sf_1');
    act.mockResolvedValueOnce({ outcome: 'accepted' });
    get.mockResolvedValue({ surface: formSurface() });
    render(<SurfaceRenderer surface={formSurface()} />);
    fireEvent.change(screen.getByLabelText('标题'), { target: { value: '九月周报' } });
    fireEvent.click(screen.getByRole('button', { name: '发布' }));
    await waitFor(() => expect(window.sessionStorage.getItem(key)).toBeNull());
  });

  it('keeps the stored draft on an unconfirmed failure and on a revision conflict', async () => {
    const key = storageKeyOf('sf_1');
    const fresh = formSurface({ dataRevision: 6 });
    get.mockResolvedValue({ surface: fresh });
    render(<SurfaceRenderer surface={formSurface()} />);
    fireEvent.change(screen.getByLabelText('标题'), { target: { value: '九月周报' } });

    // Network failure: the outcome is unconfirmed, so the draft stays.
    act.mockRejectedValueOnce(new Error('offline'));
    fireEvent.click(screen.getByRole('button', { name: '发布' }));
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    expect(JSON.parse(window.sessionStorage.getItem(key) ?? '{}')).toEqual({
      title: '九月周报'
    });

    // 409-style conflict: same rule — the retry keeps what was typed.
    act.mockResolvedValueOnce({ outcome: 'conflict', dataRevision: 7 });
    fireEvent.click(screen.getByRole('button', { name: '发布' }));
    await waitFor(() =>
      expect(
        screen.getByText('界面数据已更新，请基于最新版本重试；你填写的内容已保留。')
      ).toBeTruthy()
    );
    expect(JSON.parse(window.sessionStorage.getItem(key) ?? '{}')).toEqual({
      title: '九月周报'
    });
  });
});

it('validates required fields, keeps multiline drafts and submits a deliberate selection', async () => {
  get.mockRejectedValue(new Error('offline'));
  act.mockResolvedValue({ outcome: 'accepted' });
  render(
    <SurfaceRenderer
      surface={surface({
        components: [
          {
            component: 'form',
            fields: [
              {
                key: 'details',
                label: '具体要求',
                input: 'textarea',
                required: true,
                help: '可分行填写'
              },
              {
                key: 'audience',
                label: '面向人群',
                input: 'select',
                options: [
                  {
                    value: 'self',
                    label: '自己',
                    i18n: {
                      defaultLocale: 'zh-CN',
                      translations: { 'zh-CN': { label: '自己' }, en: { label: 'Myself' } }
                    }
                  },
                  {
                    value: 'team',
                    label: '团队',
                    i18n: {
                      defaultLocale: 'zh-CN',
                      translations: { 'zh-CN': { label: '团队' }, en: { label: 'Team' } }
                    }
                  }
                ],
                required: true,
                i18n: {
                  defaultLocale: 'zh-CN',
                  translations: { 'zh-CN': { label: '面向人群' }, en: { label: 'Audience' } }
                }
              }
            ]
          }
        ],
        actions: [
          {
            actionKey: 'session.input',
            label: '提交表单',
            actionToken: 'form-token',
            expiresAt: '2099-01-01T00:00:00Z'
          }
        ]
      })}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: '提交表单' }));
  expect(act).not.toHaveBeenCalled();
  expect(screen.getByText('请填写具体要求')).toBeTruthy();
  expect(screen.getByText('请填写面向人群')).toBeTruthy();
  const input = screen.getByRole('textbox', { name: '具体要求' });
  fireEvent.change(input, { target: { value: '预算\n时间' } });
  fireEvent.mouseDown(screen.getByRole('combobox', { name: '面向人群' }));
  fireEvent.click(
    (await screen.findAllByText('自己')).find((element) =>
      element.classList.contains('ant-select-item-option-content')
    )!
  );
  fireEvent.click(screen.getByRole('button', { name: '提交表单' }));
  await waitFor(() =>
    expect(act).toHaveBeenCalledWith(
      'sf_1',
      expect.objectContaining({ params: { details: '预算\n时间', audience: 'self' } })
    )
  );
  expect((input as HTMLTextAreaElement).disabled).toBe(true);
});

it('preserves surface identity on unchanged polls, backs off idle pending reads, and stops on 404', async () => {
  vi.useFakeTimers();
  try {
    const pendingSurface = surface({
      actions: [
        {
          actionKey: 'approve',
          label: '批准',
          actionToken: 'tok_1',
          expiresAt: '2999-01-01T00:00:00Z',
          state: 'pending'
        }
      ]
    });
    const clone = surface({
      actions: [
        {
          actionKey: 'approve',
          label: '批准',
          actionToken: 'tok_1',
          expiresAt: '2999-01-01T00:00:00Z',
          state: 'pending'
        }
      ]
    });
    expect(reconcileSurface(pendingSurface, clone)).toBe(pendingSurface);

    get.mockResolvedValue({ surface: clone });
    render(<SurfaceRenderer surface={pendingSurface} />);
    await reactAct(async () => {});
    expect(get).toHaveBeenCalledTimes(1);

    // First pending poll at 3s (idle #1 -> next delay 3s), second at +3s (idle #2 -> next delay 6s).
    await reactAct(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(get).toHaveBeenCalledTimes(2);
    await reactAct(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(get).toHaveBeenCalledTimes(3);
    await reactAct(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(get).toHaveBeenCalledTimes(3);

    // Permanent 404 stops polling altogether while preserving the last admitted view.
    get.mockRejectedValue(Object.assign(new Error('Not Found'), { status: 404 }));
    await reactAct(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(get).toHaveBeenCalledTimes(4);
    await reactAct(async () => {
      await vi.advanceTimersByTimeAsync(60000);
    });
    expect(get).toHaveBeenCalledTimes(4);
  } finally {
    vi.useRealTimers();
  }
});
