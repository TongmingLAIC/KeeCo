import { localizedAssetField } from '@keeco/contracts';

import type { AgentSpec } from '@keeco/contracts/graph-definition';
import { parseAgentSpec } from '@keeco/contracts/graph-definition-parser';
import type { AuthorizedModelAuthoringView } from '@keeco/shared/api';
import { hasEmployeeCallableTrigger } from './agentDraftFactory';
import { isUnresolvedStudioModelDependency, readModelDependencyId } from './conversationalTemplate';
import { workflowFailureText } from './workflowParseFailure';

export interface PublishBlocker {
  code: string;
  message: string;
}

export type ReadinessPurpose = 'publish' | 'debug' | 'version';

/**
 * Strong gates for publish / build / debug snapshot — not applied to draft save.
 */
export function collectPublishBlockers(input: {
  spec: AgentSpec;
  models: AuthorizedModelAuthoringView[];
  purpose?: ReadinessPurpose;
}): PublishBlocker[] {
  const blockers: PublishBlocker[] = [];
  const purpose = input.purpose ?? 'publish';
  const beforeAction = {
    publish: '发布前',
    debug: '试运行前',
    version: '生成版本前'
  }[purpose];
  const name = localizedAssetField(input.spec.metadata, 'name').trim();
  if (!name) {
    blockers.push({ code: 'name_required', message: `${beforeAction}请填写名称` });
  }
  const prompt = input.spec.instructions.system.trim();
  const goal = localizedAssetField(input.spec.metadata, 'description').trim();
  if (!prompt && !goal) {
    blockers.push({
      code: 'prompt_required',
      message: `${beforeAction}请填写简介或系统提示词`
    });
  }

  if (!hasEmployeeCallableTrigger(input.spec)) {
    blockers.push({
      code: 'employee_callable_trigger_required',
      message: `${beforeAction}请配置对话、手动或 HTTP 调用入口`
    });
  }

  // Declaration-only specs (no versioned graph) would fail the native build
  // with native_execution_unsupported; name the offending semantics here so
  // the user fixes the declaration before publishing instead of at publish.
  const graph = input.spec.graph as { schemaVersion?: unknown };
  if (graph.schemaVersion === undefined) {
    const unsupported: string[] = [];
    if (input.spec.graph.nodes.length > 0) unsupported.push('图节点');
    if (
      input.spec.executionRequirements.deploymentTarget ||
      input.spec.executionRequirements.sandboxProvider
    )
      unsupported.push('非平台部署目标或沙箱提供方');
    if (input.spec.stateContract.slots.length > 0) unsupported.push('状态槽');
    if (input.spec.experience.surfaces.length > 0) unsupported.push('体验面');
    if (unsupported.length)
      blockers.push({
        code: 'native_execution_unsupported',
        message: `${beforeAction}当前声明包含本机运行时不支持的语义（${unsupported.join('、')}），请移除这些能力或改用支持的等价配置`
      });
  }

  const requiresModel = input.spec.graph.nodes.some(({ kind }) => kind === 'AgentStep');
  if (requiresModel) {
    const dependencyId = readModelDependencyId(input.spec);
    if (isUnresolvedStudioModelDependency(dependencyId)) {
      blockers.push({ code: 'model_required', message: `${beforeAction}请选择模型` });
    } else {
      const model = input.models.find(({ modelCatalogId }) => modelCatalogId === dependencyId);
      if (!model?.modelCatalogId || !model.modelId) {
        blockers.push({ code: 'model_required', message: `${beforeAction}请选择模型` });
      } else if (
        !input.spec.dependencyRequirements.some(
          (requirement) =>
            requirement.kind === 'model' &&
            requirement.id === model.modelCatalogId.trim() &&
            /^sha256:[0-9a-f]{64}$/.test(requirement.revisionDigest)
        )
      ) {
        blockers.push({
          code: 'model_revision_missing',
          message: '所选模型缺少可用的发布快照，请重新选择模型'
        });
      }
    }
  }

  try {
    parseAgentSpec(input.spec);
  } catch (error) {
    const detail = workflowFailureText(error, '');
    blockers.push({
      code: 'agent_spec_invalid',
      message: detail ? `${beforeAction}配置未通过校验：${detail}` : `${beforeAction}配置未通过校验`
    });
  }

  return blockers;
}
