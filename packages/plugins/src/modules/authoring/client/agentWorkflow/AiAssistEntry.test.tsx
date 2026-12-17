import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { App as AntApp } from 'antd';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentAuthoringAssistResponse } from '@keeco/contracts';
import { agentLifecycleApi } from '@keeco/plugins/authoring/client/api/agentLifecycle';
import { ApiError } from '@keeco/shared/api/errors';
import AgentWorkflowAuthoring from './AgentWorkflowAuthoring';

// The create studio module statically imports the FlowGram canvas chain, whose
// CSS cannot load under node. The entry tests never touch the canvas; mock the
// canvas modules to keep this suite on the form/dialog behavior.
vi.mock('./canvas/WorkflowCanvas', () => ({ WorkflowCanvas: () => null }));
vi.mock('./canvas/WorkflowCanvasAdapter', () => ({
  WorkflowCanvasAdapter: class {},
  createDefaultEditorDocument: vi.fn(() => ({})),
  ensureEndNodesBindWorkflowOutput: (spec: unknown) => spec,
  resolveSubcanvasNodeIds: () => []
}));
vi.mock('./model/workflowDraft', () => ({
  requestWorkflowDraftProposal: vi.fn()
}));

vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ user: { id: 'test-user', tenantId: 'tenant-1' } })
}));

vi.mock('@keeco/shared/hooks', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@keeco/shared/hooks')>();
  return {
    ...actual,
    // The create studio reads the authorized model list on mount; keep it empty
    // so no model-related backfill needs a whitelist entry.
    useSelfModelsAuthoring: () => ({ data: [], isLoading: false, isError: false })
  };
});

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
  vi.restoreAllMocks();
});

function renderStudio() {
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <MemoryRouter initialEntries={['/agents/new']}>
        <AntApp>
          <AgentWorkflowAuthoring
            DebugConversation={() => null}
            tenantId="tenant-1"
            kind="studio"
            navigation={{
              agentLibraryHref: '/agents',
              agentBack: { href: '/agents', label: '返回' },
              agentEditorHref: () => '/agents/edit',
              workflowCreateHref: '/workflows/new',
              workflowEditorHref: () => '/workflows/edit',
              workflowLibraryHref: '/workflows',
              resourceLibraryHrefs: {
                models: '/resources/models',
                agents: '/resources/agents',
                workflows: '/resources/workflows',
                plugins: '/resources/plugins',
                skills: '/resources/skills'
              }
            }}
          />
        </AntApp>
      </MemoryRouter>
    </QueryClientProvider>
  );
}

function assistResponse(): AgentAuthoringAssistResponse {
  return {
    suggestions: {
      name: { zh: '报销助手', en: 'Expense helper' },
      description: { zh: '回答报销制度问题' },
      instruction: '你是报销助手。回答公司报销制度与流程问题。',
      greeting: { zh: '你好，需要报销帮助吗？' },
      suggestedQuestions: [{ zh: '差旅报销限额是多少？' }],
      toolSuggestions: [
        { kind: 'plugin', id: 'keeco-office', label: 'KeeCo-Office', sourceBadge: '内置' }
      ]
    },
    receipt: { modelCalls: 1, repairCount: 0, usage: { usageComplete: true } }
  };
}

describe('AgentCreateStudio ✦ AI 自动创建 entry', () => {
  it('opens from the studio toolbar, backfills the form and marks AI provenance', async () => {
    const assist = vi
      .spyOn(agentLifecycleApi, 'authoringAssist')
      .mockResolvedValue(assistResponse());
    renderStudio();

    const button = await screen.findByRole('button', { name: /AI 自动创建/ });
    fireEvent.click(button);
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toBeTruthy();
    expect(screen.getByText('生成结果仅回填表单，保存与发布仍由你确认。')).toBeTruthy();

    fireEvent.change(screen.getByRole('textbox', { name: '用一段话描述你想创建的智能体' }), {
      target: { value: '创建一个报销助手，回答公司报销制度问题。' }
    });
    fireEvent.click(screen.getByRole('button', { name: '生成建议' }));

    // Suggestions only ever backfill the form; no persistence call happens.
    // Settled = the backfill landed and provenance badges render.
    await waitFor(() =>
      expect(screen.getAllByLabelText('此字段由 AI 生成').length).toBeGreaterThanOrEqual(1)
    );
    expect(assist).toHaveBeenCalledTimes(1);
    expect(assist.mock.calls[0]![0]).toEqual({
      description: '创建一个报销助手，回答公司报销制度问题。'
    });
    expect(screen.getAllByDisplayValue('报销助手').length).toBeGreaterThanOrEqual(1);
    const badges = screen.getAllByLabelText('此字段由 AI 生成');
    expect(badges.length).toBeGreaterThanOrEqual(1);
    // AI-suggested tool chips render dashed; without a catalog entry the join
    // action degrades to a disabled 未安装 (never auto-joins).
    expect(await screen.findByText('AI 建议')).toBeTruthy();
    // The chip's join action degrades to a disabled 未安装 when the suggested
    // id is not in the catalog (never auto-joins).
    const uninstalled = await waitFor(() => {
      const button = document.querySelector<HTMLButtonElement>(
        '.agent-ai-suggest-chip button[aria-label="未安装"]'
      );
      expect(button).toBeTruthy();
      return button!;
    });
    expect(uninstalled.hasAttribute('disabled')).toBe(true);
  });

  it('shows field-level errors with retry and keeps valid fields on retry', async () => {
    const assist = vi
      .spyOn(agentLifecycleApi, 'authoringAssist')
      .mockResolvedValueOnce({
        suggestions: {
          name: { zh: '首轮名称' },
          instruction: 'x'.repeat(30001)
        },
        receipt: { modelCalls: 1, repairCount: 0, usage: { usageComplete: true } }
      })
      .mockResolvedValueOnce({
        suggestions: {
          name: { zh: '重试名称' },
          instruction: '你是报销助手。'
        },
        receipt: { modelCalls: 2, repairCount: 1, usage: { usageComplete: true } }
      });
    renderStudio();

    fireEvent.click(await screen.findByRole('button', { name: /AI 自动创建/ }));
    fireEvent.change(await screen.findByRole('textbox', { name: '用一段话描述你想创建的智能体' }), {
      target: { value: '创建一个报销助手。' }
    });
    fireEvent.click(screen.getByRole('button', { name: '生成建议' }));

    expect(await screen.findByText(/系统提示词：/)).toBeTruthy();
    // The valid name already landed in the form.
    expect(screen.getAllByDisplayValue('首轮名称').length).toBeGreaterThanOrEqual(1);

    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '关闭' })).toBeTruthy());
    expect(assist).toHaveBeenCalledTimes(2);
    // The retried field takes the new value; the previously valid one stays.
    expect(screen.getAllByDisplayValue('首轮名称').length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByLabelText('此字段由 AI 生成').length).toBeGreaterThanOrEqual(1);
  });

  it('shows actionable failure copy with the server diagnostic summary', async () => {
    vi.spyOn(agentLifecycleApi, 'authoringAssist').mockRejectedValue(
      new ApiError(502, 'AI 生成结果未通过校验，请调整描述后重试或手工填写表单。', {
        error: {
          code: 'authoring_assist_output_invalid',
          message: 'AI 生成结果未通过校验，请调整描述后重试或手工填写表单。',
          requestId: 'req-1',
          detail: {
            stage: 'shape',
            fields: ['instruction'],
            issues: ['invalid_type'],
            modelCalls: 2,
            repairCount: 1
          }
        }
      })
    );
    renderStudio();

    fireEvent.click(await screen.findByRole('button', { name: /AI 自动创建/ }));
    fireEvent.change(await screen.findByRole('textbox', { name: '用一段话描述你想创建的智能体' }), {
      target: { value: '创建一个报销助手。' }
    });
    fireEvent.click(screen.getByRole('button', { name: '生成建议' }));

    expect(await screen.findByText(/未通过校验的字段：instruction/)).toBeTruthy();
    expect(screen.getByText(/校验类别：invalid_type/)).toBeTruthy();
    // The original actionable server copy stays in front of the diagnostic.
    expect(screen.getByText(/请调整描述后重试或手工填写表单/)).toBeTruthy();
  });
});
