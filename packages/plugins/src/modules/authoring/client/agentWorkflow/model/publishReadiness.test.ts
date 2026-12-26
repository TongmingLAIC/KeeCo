import { describe, expect, it } from 'vitest';
import { createInitialAgentSpec, createRunnableAgentSpec } from './agentDraftFactory';
import { collectPublishBlockers } from './publishReadiness';
import { STUDIO_PENDING_MODEL_CATALOG_ID, STUDIO_PENDING_MODEL_ID } from './conversationalTemplate';

describe('collectPublishBlockers', () => {
  it('blocks a release with no employee-callable trigger', () => {
    const spec = createInitialAgentSpec({
      key: 'automation-only',
      name: '自动化智能体',
      goal: '仅有后台入口',
      sandbox: false
    });
    spec.triggerContract.triggers = [];

    const blockers = collectPublishBlockers({
      spec,
      models: []
    });

    expect(blockers).toContainEqual({
      code: 'employee_callable_trigger_required',
      message: '发布前请配置对话、手动或 HTTP 调用入口'
    });
  });

  it('blocks publish when model is still pending', () => {
    const spec = createRunnableAgentSpec({
      key: 'agent-draft',
      name: '流程测试',
      goal: '目标',
      sandbox: false,
      modelId: STUDIO_PENDING_MODEL_ID,
      modelCatalogId: STUDIO_PENDING_MODEL_CATALOG_ID,
      modelRevisionDigest: `sha256:${'a'.repeat(64)}`
    });
    const blockers = collectPublishBlockers({
      spec,
      models: []
    });
    expect(blockers.some((item) => item.code === 'model_required')).toBe(true);
  });

  it('allows publish when model and revision are ready', () => {
    const catalogId = 'catalog-glm';
    const digest = `sha256:${'b'.repeat(64)}`;
    const spec = createRunnableAgentSpec({
      key: 'agent-ready',
      name: '可发布',
      goal: '目标说明',
      sandbox: false,
      modelId: 'glm-5.2',
      modelCatalogId: catalogId,
      modelRevisionDigest: digest
    });
    const blockers = collectPublishBlockers({
      spec,
      models: [
        {
          modelCatalogId: catalogId,
          modelId: 'glm-5.2',
          displayName: 'GLM'
        } as never
      ]
    });
    expect(blockers).toEqual([]);
  });

  it('rejects a model without a matching captured publication digest', () => {
    const spec = createRunnableAgentSpec({
      key: 'agent-stale',
      name: '待更新',
      goal: '目标说明',
      sandbox: false,
      modelId: 'glm-5.2',
      modelCatalogId: 'catalog-glm',
      modelRevisionDigest: `sha256:${'b'.repeat(64)}`
    });
    spec.dependencyRequirements = [];
    expect(
      collectPublishBlockers({
        spec,
        models: [{ modelCatalogId: 'catalog-glm', modelId: 'glm-5.2' } as never]
      }).map(({ code }) => code)
    ).toContain('model_revision_missing');
  });

  it('does not require a model for a model-free workflow', () => {
    const spec = createInitialAgentSpec({
      key: 'workflow-ready',
      name: '数据整理流程',
      goal: '整理并返回输入数据',
      sandbox: false
    });
    const blockers = collectPublishBlockers({
      spec,
      models: []
    });

    expect(blockers).toEqual([]);
  });

  it('names declaration semantics the native runtime does not implement before publish', () => {
    const spec = createInitialAgentSpec({
      key: 'legacy-declaration',
      name: '旧声明',
      goal: '目标',
      sandbox: false
    });
    // A declaration-only draft (no versioned graph) takes the native
    // declaration path, whose conformance the runtime refuses.
    delete (spec.graph as { schemaVersion?: string }).schemaVersion;
    spec.executionRequirements.deploymentTarget = 'docker';
    const blockers = collectPublishBlockers({ spec, models: [] });
    const blocker = blockers.find(({ code }) => code === 'native_execution_unsupported');
    expect(blocker?.message).toContain('发布前');
    expect(blocker?.message).toContain('本机运行时不支持的语义');
    expect(blocker?.message).toContain('非平台部署目标或沙箱提供方');
    expect(blocker?.message).toContain('状态槽');
    expect(blocker?.message).toContain('体验面');
  });

  it.each([
    ['debug', '试运行前请选择模型'],
    ['version', '生成版本前请选择模型']
  ] as const)('uses action-specific guidance for %s readiness', (purpose, expectedMessage) => {
    const spec = createRunnableAgentSpec({
      key: `agent-${purpose}`,
      name: '流程测试',
      goal: '目标',
      sandbox: false,
      modelId: STUDIO_PENDING_MODEL_ID,
      modelCatalogId: STUDIO_PENDING_MODEL_CATALOG_ID,
      modelRevisionDigest: `sha256:${'c'.repeat(64)}`
    });

    const blockers = collectPublishBlockers({
      spec,
      models: [],
      purpose
    });

    expect(blockers.find(({ code }) => code === 'model_required')?.message).toBe(expectedMessage);
  });

  it('names an invalid agent spec in the UI language instead of echoing parser English', () => {
    const spec = createInitialAgentSpec({
      key: 'invalid-spec',
      name: '损坏声明',
      goal: '目标',
      sandbox: false
    });
    spec.instructions.system = '';
    const blockers = collectPublishBlockers({ spec, models: [] });
    const blocker = blockers.find(({ code }) => code === 'agent_spec_invalid');
    expect(blocker?.message).toContain('发布前配置未通过校验');
    expect(blocker?.message).not.toMatch(/Invalid specification|expected|non-empty/);
  });
});
