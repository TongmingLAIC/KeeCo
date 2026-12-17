import { describe, expect, it } from 'vitest';
import { WORKFLOW_NATIVE_NODE_KINDS } from '@keeco/plugins/agents/client/lifecycle';
import {
  WORKFLOW_ADVANCED_AUTHORING_NODE_KINDS,
  WORKFLOW_AUTHORABLE_NODE_KINDS,
  WORKFLOW_AUTHORABLE_NODE_KIND_SET,
  WORKFLOW_RECOMMENDED_NODE_KIND_SET
} from '../model/workflowAuthoringRules';
import {
  advancedCanvasCatalogMaterials,
  canvasCatalogKinds,
  canvasCatalogMaterials,
  nativeNodeMaterials,
  nodeCatalogKinds,
  recommendedCanvasCatalogMaterials,
  selectCanvasCatalogMaterials
} from './NodeCatalog';
import { WORKFLOW_NODE_CATALOG_GROUP_ORDER } from '../model/workflowNodeCatalog';

describe('canvasCatalogMaterials', () => {
  it('uses a distinct semantic icon for every authorable node', () => {
    const icons = canvasCatalogMaterials.map(({ icon }) => icon);

    expect(new Set(icons).size).toBe(icons.length);
  });

  it('describes node outcomes without exposing internal lifecycle terminology', () => {
    const descriptions = canvasCatalogMaterials
      .map(({ title, description }) => `${title}：${description}`)
      .join('\n');

    expect(descriptions).not.toMatch(
      /Canonical|Candidate|Revision|AgentSpec|ArtifactExecution|准入|制品/
    );
  });

  it('does not promise physical concurrency for the current multi-branch runtime', () => {
    const branch = canvasCatalogMaterials.find(({ kind }) => kind === 'Parallel');

    expect(branch).toMatchObject({
      title: '多路分支',
      description: '从同一步启动多个独立路径'
    });
    expect(`${branch?.title} ${branch?.description}`).not.toMatch(/同时|并发|并行/);
  });

  it('keeps the product catalog complete while exposing only executable authoring materials', () => {
    expect(new Set(nodeCatalogKinds)).toEqual(new Set(WORKFLOW_NATIVE_NODE_KINDS));
    expect(nodeCatalogKinds).toHaveLength(WORKFLOW_NATIVE_NODE_KINDS.length);
    expect(new Set(canvasCatalogKinds)).toEqual(WORKFLOW_AUTHORABLE_NODE_KIND_SET);
    expect(canvasCatalogKinds).toHaveLength(WORKFLOW_AUTHORABLE_NODE_KINDS.length);
  });

  it('offers agent invocation without exposing AgentSpec-only or low-level control nodes', () => {
    expect(canvasCatalogKinds).toContain('AgentCall');
    expect(canvasCatalogKinds).not.toContain('AgentStep');
    expect(canvasCatalogKinds).not.toContain('ToolLoop');
    expect(nodeCatalogKinds).toContain('ToolLoop');
  });

  it('keeps the default rail agent-first while making precise primitives searchable', () => {
    expect(new Set(recommendedCanvasCatalogMaterials.map(({ kind }) => kind))).toEqual(
      WORKFLOW_RECOMMENDED_NODE_KIND_SET
    );
    expect(new Set(advancedCanvasCatalogMaterials.map(({ kind }) => kind))).toEqual(
      WORKFLOW_ADVANCED_AUTHORING_NODE_KINDS
    );
    expect(recommendedCanvasCatalogMaterials.map(({ kind }) => kind)).toContain('AgentCall');
    expect(recommendedCanvasCatalogMaterials.map(({ kind }) => kind)).toContain('ModelCall');
    expect(recommendedCanvasCatalogMaterials.map(({ kind }) => kind)).toContain('WebhookCall');
    expect(recommendedCanvasCatalogMaterials.map(({ kind }) => kind)).toContain('SendMessage');
    expect(recommendedCanvasCatalogMaterials.map(({ kind }) => kind)).toContain('Prompt');
    expect(recommendedCanvasCatalogMaterials.map(({ kind }) => kind)).toContain(
      'VariableAggregator'
    );
    expect(recommendedCanvasCatalogMaterials.map(({ kind }) => kind)).not.toContain('Transform');
    expect(selectCanvasCatalogMaterials('大模型调用').map(({ kind }) => kind)).toEqual([
      'ModelCall'
    ]);
    expect(selectCanvasCatalogMaterials('', true)).toEqual(canvasCatalogMaterials);
  });

  it('derives panel groups from a single ordered source so no group is silently dropped', () => {
    const groupSet = new Set(WORKFLOW_NODE_CATALOG_GROUP_ORDER);

    for (const { kind, group } of nativeNodeMaterials) {
      expect(groupSet.has(group), `${kind} declares unknown group ${group}`).toBe(true);
    }
    expect(WORKFLOW_NODE_CATALOG_GROUP_ORDER).toEqual([
      '基础',
      '智能',
      '流程',
      '人工协作',
      '数据',
      '安全',
      '插件',
      '状态'
    ]);
    expect(
      new Set(
        nativeNodeMaterials
          .filter(({ kind }) => kind === 'KnowledgeRetrieve')
          .map(({ group }) => group)
      )
    ).toEqual(new Set(['数据']));
    expect(
      new Set(
        nativeNodeMaterials.filter(({ kind }) => kind === 'Checkpoint').map(({ group }) => group)
      )
    ).toEqual(new Set(['状态']));
    expect(selectCanvasCatalogMaterials('人工协作').map(({ kind }) => kind)).toEqual([
      'HumanApproval',
      'Question',
      'MessageReply',
      'SendMessage',
      'SendEmail'
    ]);
    expect(
      new Set(
        nativeNodeMaterials
          .filter(({ kind }) => kind === 'AuthorizationProbe')
          .map(({ group }) => group)
      )
    ).toEqual(new Set(['安全']));
  });

  it('finds nodes through English wire names and common synonyms', () => {
    expect(selectCanvasCatalogMaterials('llm').map(({ kind }) => kind)).toEqual(['ModelCall']);
    expect(selectCanvasCatalogMaterials('rag').map(({ kind }) => kind)).toEqual([
      'KnowledgeRetrieve'
    ]);
    expect(selectCanvasCatalogMaterials('approval').map(({ kind }) => kind)).toEqual([
      'HumanApproval'
    ]);
    expect(selectCanvasCatalogMaterials('数据').map(({ kind }) => kind)).toContain('Transform');
    expect(selectCanvasCatalogMaterials('数据').map(({ kind }) => kind)).toContain(
      'DocumentOperation'
    );
    expect(selectCanvasCatalogMaterials('回复').map(({ kind }) => kind)).toContain('MessageReply');
    expect(selectCanvasCatalogMaterials('reply').map(({ kind }) => kind)).toEqual(['MessageReply']);
    expect(selectCanvasCatalogMaterials('授权探针').map(({ kind }) => kind)).toEqual([
      'AuthorizationProbe'
    ]);
    expect(selectCanvasCatalogMaterials('ucp').map(({ key }) => key)).toEqual([
      'ucp-dap-authorization'
    ]);
    expect(selectCanvasCatalogMaterials('隐私').map(({ key }) => key)).toEqual([
      'ucp-dap-authorization'
    ]);
  });

  it('keeps the security material visible but disabled with a backend reason', () => {
    const [material] = selectCanvasCatalogMaterials('ucp', false, {
      key: 'ucp-dap-authorization',
      pluginKey: 'ucp_dap_history',
      definitionRevisionDigest: `sha256:${'a'.repeat(64)}`,
      operations: ['history_prepare', 'history_execute', 'history_deny'],
      available: false,
      unavailableReason: 'SDK 未启用'
    });

    expect(material).toMatchObject({
      key: 'ucp-dap-authorization',
      disabledReason: 'SDK 未启用'
    });
  });

  it('declares the FlowGram form materials that each semantic form actually renders', () => {
    expect(canvasCatalogMaterials.find(({ kind }) => kind === 'Prompt')?.formMaterials).toEqual([
      'PromptEditor',
      'VariableSelector',
      'JsonCodeEditor'
    ]);
    expect(canvasCatalogMaterials.find(({ kind }) => kind === 'ModelCall')?.formMaterials).toEqual([
      'VariableSelector',
      'JsonCodeEditor'
    ]);
    expect(canvasCatalogMaterials.find(({ kind }) => kind === 'Input')?.formMaterials).toEqual([
      'VariableSelector',
      'JsonCodeEditor'
    ]);
    expect(canvasCatalogMaterials.find(({ kind }) => kind === 'Wait')?.formMaterials).toEqual([]);
  });
});
