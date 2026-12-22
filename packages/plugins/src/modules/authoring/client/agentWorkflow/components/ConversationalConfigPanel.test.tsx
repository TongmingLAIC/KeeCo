import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { ComponentProps } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSpec } from '@keeco/plugins/agents/client/lifecycle';
import { createInitialAgentSpec } from '../model/agentDraftFactory';
import { ConversationalConfigPanel } from './ConversationalConfigPanel';

vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ user: { id: 'test-user', tenantId: 'tenant-1' } })
}));

beforeEach(() => {
  vi.stubGlobal(
    'matchMedia',
    vi.fn().mockImplementation((query: string) => ({
      matches: String(query).includes('min-width'),
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn()
    }))
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function appearanceSpec(): AgentSpec {
  const base = createInitialAgentSpec({
    key: 'research-assistant',
    name: '研发助手',
    goal: '协助研发任务',
    sandbox: false
  });
  return {
    ...base,
    conversation: {
      greeting: '今天需要一起处理哪个研发任务？',
      suggestedQuestions: ['整理最近一周的发布变更', '分析这个问题的排查路径'],
      i18n: {
        defaultLocale: 'zh-CN',
        translations: {
          en: {
            greeting: 'What should we work on today?',
            'suggestedQuestions.0': 'Summarize this week’s releases',
            'suggestedQuestions.1': 'Analyze the troubleshooting path'
          }
        }
      }
    }
  };
}

type PanelProps = Partial<ComponentProps<typeof ConversationalConfigPanel>>;

function renderPanel(props: PanelProps = {}) {
  const onChange = vi.fn();
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <MemoryRouter>
        <ConversationalConfigPanel
          spec={appearanceSpec()}
          agentName="研发助手"
          syncKey="test-draft"
          tenantId="tenant-1"
          models={[]}
          plugins={[]}
          skills={[]}
          avatarUrl=""
          workflowEditorHref={() => '#'}
          studioStorageKey="test"
          onPluginCatalogRequest={vi.fn()}
          onAvatarChange={vi.fn()}
          onChange={onChange}
          onModelChange={vi.fn()}
          onSave={vi.fn()}
          onPublish={vi.fn()}
          {...props}
        />
      </MemoryRouter>
    </QueryClientProvider>
  );
  return { onChange };
}

function renderConsolePanel(spec: AgentSpec = appearanceSpec()) {
  const view = renderPanel({ presentation: 'console', spec });
  fireEvent.click(screen.getByRole('button', { name: '对话外观' }));
  return view;
}

describe('ConversationalConfigPanel console appearance pane', () => {
  it('keeps the prompt and restores keyboard focus when returning from a configuration section', () => {
    renderPanel({ presentation: 'console' });
    const prompt = screen.getByRole('textbox', { name: '智能体指令' }) as HTMLTextAreaElement;
    fireEvent.change(prompt, { target: { value: '整理发布清单' } });
    fireEvent.click(screen.getByRole('button', { name: '展开智能体指令' }));
    fireEvent.click(screen.getByRole('button', { name: '收起智能体指令' }));
    fireEvent.click(screen.getByRole('button', { name: '对话外观' }));
    expect(document.activeElement).toBe(
      screen.getByRole('tab', { name: /对话外观/, selected: true })
    );
    fireEvent.click(screen.getByRole('tab', { name: '配置' }));
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '对话外观' }));
    expect(prompt.value).toBe('整理发布清单');
  });

  it('renders the edit column and the preview column from the spec', () => {
    renderConsolePanel();

    expect(screen.getByText('编辑语言')).toBeTruthy();
    expect(screen.getByRole('button', { name: '选择头像' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '上传图片' })).toBeTruthy();
    expect(screen.getByRole('textbox', { name: '欢迎语' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '添加推荐问题' })).toBeTruthy();
    expect(screen.getByText('最多 8 条 · 每条最多 200 字符')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: '移除' })).toHaveLength(2);

    const preview = screen.getByLabelText('对话外观预览');
    expect(within(preview).getByText('预览 · 简体中文')).toBeTruthy();
    expect(within(preview).getByText('研发助手')).toBeTruthy();
    expect(within(preview).getByText('今天需要一起处理哪个研发任务？')).toBeTruthy();
    expect(within(preview).getByText('整理最近一周的发布变更')).toBeTruthy();
    expect(within(preview).getByText('分析这个问题的排查路径')).toBeTruthy();
  });

  it('commits fallback greeting edits and mirrors them in the preview', () => {
    const { onChange } = renderConsolePanel();

    fireEvent.change(screen.getByRole('textbox', { name: '欢迎语' }), {
      target: { value: '早上好，今天从哪里开始？' }
    });

    expect(screen.getByText('早上好，今天从哪里开始？')).toBeTruthy();
    const next = onChange.mock.calls.at(-1)?.[0] as AgentSpec;
    expect(next.conversation?.greeting).toBe('早上好，今天从哪里开始？');
    expect(next.conversation?.i18n?.defaultLocale).toBe('zh-CN');
  });

  it('renumbers per-locale question translations when a question is removed', () => {
    const { onChange } = renderConsolePanel();

    fireEvent.click(screen.getAllByRole('button', { name: '移除' })[0]);

    const next = onChange.mock.calls.at(-1)?.[0] as AgentSpec;
    expect(next.conversation?.suggestedQuestions).toEqual(['分析这个问题的排查路径']);
    expect(next.conversation?.i18n?.translations.en?.['suggestedQuestions.0']).toBe(
      'Analyze the troubleshooting path'
    );
    expect(next.conversation?.i18n?.translations.en?.['suggestedQuestions.1']).toBeUndefined();
  });
});

describe('ConversationalConfigPanel studio back row', () => {
  it('names where the back arrow leads, and goes there', () => {
    const onBack = vi.fn();
    renderPanel({ onBack, backLabel: '返回创作者中心' });
    const bar = document.querySelector<HTMLElement>('.agent-studio-config-bar');
    expect(bar).not.toBeNull();
    // The form stays below the row, as before.
    expect(bar!.compareDocumentPosition(screen.getByRole('textbox', { name: '名称' }))).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING
    );
    fireEvent.click(within(bar!).getByRole('button', { name: '返回创作者中心' }));
    expect(onBack).toHaveBeenCalledOnce();
  });

  it('has no back row when the surface offers no way back', () => {
    renderPanel();
    expect(document.querySelector('.agent-studio-config-bar')).toBeNull();
  });
});

describe('ConversationalConfigPanel AI provenance', () => {
  it('renders the AI badge next to AI-filled labels and the identity block', () => {
    renderPanel({
      aiFieldProvenance: { name: true, systemPrompt: true, greeting: true, model: true }
    });

    const badges = screen.getAllByLabelText('此字段由 AI 生成');
    // Identity block (name/description) + 系统提示词 + 欢迎语 + 默认模型.
    expect(badges.length).toBeGreaterThanOrEqual(4);
    expect(screen.getByText(/系统提示词/)).toBeTruthy();
    expect(screen.getByText(/默认模型/)).toBeTruthy();
  });

  it('renders no badge without provenance', () => {
    renderPanel();
    expect(screen.queryByLabelText('此字段由 AI 生成')).toBeNull();
  });

  it('removes the badge on a manual edit of the same field', () => {
    const onAiFieldEdit = vi.fn();
    renderPanel({ aiFieldProvenance: { systemPrompt: true }, onAiFieldEdit });

    fireEvent.change(screen.getByRole('textbox', { name: /系统提示词/ }), {
      target: { value: '手工写的系统提示词' }
    });
    expect(onAiFieldEdit).toHaveBeenCalledWith(['systemPrompt']);
  });

  it('maps conversation i18n edits to their provenance fields', () => {
    const onAiFieldEdit = vi.fn();
    renderPanel({
      aiFieldProvenance: { greeting: true, suggestedQuestions: true },
      onAiFieldEdit
    });

    fireEvent.change(screen.getAllByRole('textbox', { name: /欢迎语/ })[0]!, {
      target: { value: '手工欢迎语' }
    });
    expect(onAiFieldEdit).toHaveBeenCalledWith(['greeting']);
  });

  it('marks a model change as manual even when the previous pin came from AI', async () => {
    const onAiFieldEdit = vi.fn();
    const onModelChange = vi.fn().mockResolvedValue(undefined);
    const model: import('@keeco/shared/api').AuthorizedModelAuthoringView = {
      modelCatalogId: 'catalog-qwen',
      modelId: 'qwen-model',
      displayName: 'Qwen',
      providerId: 'p1',
      providerName: 'provider',
      modelTypes: [],
      modelFeatures: []
    };
    renderPanel({
      aiFieldProvenance: { model: true },
      onAiFieldEdit,
      onModelChange,
      models: [model]
    });

    const combo = document.querySelector<HTMLInputElement>('input[id$="__modelCatalogId"]');
    expect(combo).toBeTruthy();
    fireEvent.mouseDown(combo!);
    const option = await screen.findByText('Qwen');
    fireEvent.click(option);
    await waitFor(() => expect(onAiFieldEdit).toHaveBeenCalledWith(['model']));
  });
});
