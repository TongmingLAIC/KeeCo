import { describe, expect, it } from 'vitest';
import type { AgentAuthoringAssistSuggestion } from '@keeco/contracts';
import type { AgentSpec } from '@keeco/plugins/agents/client/lifecycle';
import type { AuthorizedModelAuthoringView } from '@keeco/shared/api';
import { createRunnableAgentSpec } from './agentDraftFactory';
import { findPrimaryAgentStep } from './conversationalTemplate';
import { applyAssistSuggestions } from './aiAssistFill';

function studioSpec(): AgentSpec {
  return createRunnableAgentSpec({
    key: 'ai-assist-agent',
    name: '未命名智能体',
    goal: '占位指令',
    sandbox: false,
    modelId: 'pending-model',
    modelCatalogId: 'pending-catalog',
    modelRevisionDigest: `sha256:${'a'.repeat(64)}`
  });
}

const models: AuthorizedModelAuthoringView[] = [
  {
    modelCatalogId: 'catalog-qwen',
    modelId: 'qwen-model',
    displayName: 'Qwen',
    providerId: 'p1',
    providerName: 'provider',
    modelTypes: [],
    modelFeatures: []
  },
  {
    modelCatalogId: 'catalog-deepseek',
    modelId: 'ds-model',
    displayName: 'DeepSeek',
    providerId: 'p1',
    providerName: 'provider',
    modelTypes: [],
    modelFeatures: []
  }
];

describe('applyAssistSuggestions', () => {
  it('maps bilingual name/description, instruction, greeting and questions', () => {
    const base = studioSpec();
    const suggestion: AgentAuthoringAssistSuggestion = {
      name: { zh: '报销助手', en: 'Expense helper' },
      description: { zh: '回答报销制度问题', en: 'Answers expense policy questions' },
      instruction: '你是报销助手。回答公司报销制度与流程问题。',
      greeting: { zh: '你好，需要报销帮助吗？', en: 'Hi, need expense help?' },
      suggestedQuestions: [
        { zh: '差旅报销限额是多少？', en: 'What is the travel expense cap?' },
        { zh: '发票怎么提交？' }
      ]
    };
    const result = applyAssistSuggestions(suggestion, { spec: base, models });

    expect(result.errors).toEqual({});
    expect(result.applied).toEqual([
      'name',
      'description',
      'systemPrompt',
      'greeting',
      'suggestedQuestions'
    ]);
    expect(result.spec.metadata.name).toEqual({ zh: '报销助手', en: 'Expense helper' });
    expect(result.spec.metadata.description).toEqual({
      zh: '回答报销制度问题',
      en: 'Answers expense policy questions'
    });
    // instruction lands through the conversational AgentStep chain.
    expect(findPrimaryAgentStep(result.spec)?.config.agentStep.instructions).toBe(
      '你是报销助手。回答公司报销制度与流程问题。'
    );
    expect(result.spec.conversation?.greeting).toBe('你好，需要报销帮助吗？');
    expect(result.spec.conversation?.i18n?.translations.en?.greeting).toBe(
      'Hi, need expense help?'
    );
    expect(result.spec.conversation?.suggestedQuestions).toEqual([
      '差旅报销限额是多少？',
      '发票怎么提交？'
    ]);
    expect(result.spec.conversation?.i18n?.translations.en?.['suggestedQuestions.0']).toBe(
      'What is the travel expense cap?'
    );
    expect(
      result.spec.conversation?.i18n?.translations.en?.['suggestedQuestions.1']
    ).toBeUndefined();
    expect(result.toolSuggestions).toEqual([]);
  });

  it('resolves modelHint only against the authorized whitelist', () => {
    const result = applyAssistSuggestions(
      { modelHint: { modelCatalogId: 'Catalog-Qwen' } },
      { spec: studioSpec(), models }
    );
    expect(result.errors).toEqual({});
    expect(result.modelCatalogId).toBe('catalog-qwen');
    expect(result.applied).toContain('model');
  });

  it('drops an unrecognized model id without backfilling (不识别不回填)', () => {
    const base = studioSpec();
    const result = applyAssistSuggestions(
      { modelHint: { modelCatalogId: 'fabricated-model-id' } },
      { spec: base, models }
    );
    expect(result.modelCatalogId).toBeUndefined();
    expect(result.applied).not.toContain('model');
    expect(result.spec).toBe(base);
  });

  it('passes toolSuggestions through as chips only and never writes the spec bindings', () => {
    const base = studioSpec();
    const suggestion: AgentAuthoringAssistSuggestion = {
      toolSuggestions: [
        { kind: 'plugin', id: 'keeco-office', label: 'Office', sourceBadge: '内置' },
        { kind: 'mcp', id: 'mcp-a', label: 'MCP A', sourceBadge: 'MCP', caution: true }
      ]
    };
    const result = applyAssistSuggestions(suggestion, { spec: base, models });
    expect(result.toolSuggestions).toEqual(suggestion.toolSuggestions);
    expect(result.spec.pluginBindings).toEqual(base.pluginBindings);
    expect(result.spec.dependencyRequirements).toEqual(base.dependencyRequirements);
  });

  it('reports a field-level validation failure and leaves that field untouched', () => {
    const base = studioSpec();
    const suggestion: AgentAuthoringAssistSuggestion = {
      name: { zh: '有效名称' },
      instruction: 'x'.repeat(30001)
    };
    const result = applyAssistSuggestions(suggestion, { spec: base, models });
    expect(result.errors.systemPrompt).toBeTruthy();
    expect(result.applied).toEqual(['name']);
    expect(findPrimaryAgentStep(result.spec)?.config.agentStep.instructions).toBe(
      findPrimaryAgentStep(base)!.config.agentStep.instructions
    );
    expect(result.spec.metadata.name).toEqual({ zh: '有效名称' });
  });

  it('keeps a failed field empty when the suggestion value is structurally invalid', () => {
    const base = studioSpec();
    const result = applyAssistSuggestions(
      { name: { zh: 42 as unknown as string } },
      { spec: base, models }
    );
    expect(result.errors.name).toBeTruthy();
    expect(result.applied).not.toContain('name');
  });

  it('restrictToFields (retry) only backfills the previously failed fields', () => {
    const base = studioSpec();
    const first = applyAssistSuggestions(
      { name: { zh: '首轮名称' }, greeting: { zh: '首轮欢迎语' } },
      { spec: base, models }
    );
    expect(first.applied).toEqual(['name', 'greeting']);

    // Retry round: the model re-answers everything, but only failed fields may land.
    const retry = applyAssistSuggestions(
      { name: { zh: '重试名称' }, greeting: { zh: '重试欢迎语' } },
      { spec: first.spec, models, restrictToFields: ['greeting'] }
    );
    expect(retry.applied).toEqual(['greeting']);
    expect(retry.spec.metadata.name).toEqual({ zh: '首轮名称' });
    expect(retry.spec.conversation?.greeting).toBe('重试欢迎语');
  });

  it('returns an unchanged spec when the suggestion is empty', () => {
    const base = studioSpec();
    const result = applyAssistSuggestions({}, { spec: base, models });
    expect(result.spec).toBe(base);
    expect(result.applied).toEqual([]);
    expect(result.errors).toEqual({});
  });
});
