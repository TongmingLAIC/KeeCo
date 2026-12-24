import {
  buildWorkflowKey,
  validAuthoringKey
} from '@keeco/plugins/authoring/client/agentWorkflow/authoringIdentity';
import { createInitialWorkflowSpec } from '@keeco/plugins/authoring/client/agentWorkflow/model/agentDraftFactory';
import {
  buildExternalWorkflowImportSource,
  WorkflowImportDiagnostics
} from '@keeco/plugins/authoring/client/workflowImport';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import {
  agentLibraryPath,
  agentStudioPath,
  workflowCreatePath,
  workflowEditorPath,
  workflowListPath,
  withWorkflowListContext
} from './agentRoutes';

describe('workflow import helpers', () => {
  it('derives a schema-valid workflow identifier from any display name', () => {
    expect(validAuthoringKey(buildWorkflowKey('报销制度问答流程'))).toBe(true);
    expect(validAuthoringKey(buildWorkflowKey('  '))).toBe(true);
    expect(buildWorkflowKey('Customer Support!')).toMatch(/^customer-support-[a-z0-9]+$/);
    expect(buildWorkflowKey('报销流程')).not.toEqual(buildWorkflowKey('报销流程'));
  });

  it('builds encoded agent and workflow authoring routes', () => {
    expect(agentStudioPath('tenant / 1')).toBe('/tenant/agent/studio?tid=tenant%20%2F%201');
    expect(workflowEditorPath('tenant / 1', 'workflow / 9')).toBe(
      '/tenant/workflow?tid=tenant%20%2F%201&id=workflow%20%2F%209'
    );
    expect(workflowListPath('tenant / 1')).toBe('/tenant/workflows?tid=tenant%20%2F%201');
    expect(workflowCreatePath('tenant / 1')).toBe(
      '/tenant/workflows?tid=tenant%20%2F%201&create=workflow'
    );
    expect(agentLibraryPath('tenant / 1')).toBe('/tenant/agent?tid=tenant%20%2F%201');
  });

  it('returns to the filtered workflow page without reopening a dialog or carrying editor state', () => {
    const params = new URLSearchParams(
      'q=客户&release=stable&attention=ready&page=2&create=workflow'
    );
    const editor = withWorkflowListContext(
      workflowEditorPath('tenant', 'flow', { view: 'debug' }),
      params
    );
    const list = withWorkflowListContext(
      workflowListPath('tenant'),
      new URL(editor, 'http://localhost').searchParams
    );
    expect(decodeURIComponent(list)).toBe(
      '/tenant/workflows?tid=tenant&q=客户&release=stable&attention=ready&page=2'
    );
  });

  it('encodes Unicode exports and sends only the closed workflow scaffold', () => {
    const spec = createInitialWorkflowSpec({
      key: 'source-workflow',
      name: '来源工作流',
      goal: '验证外部导入',
      sandbox: false
    });
    const source = buildExternalWorkflowImportSource(
      'coze',
      JSON.stringify({ name: '客户支持', nodes: [] }),
      spec
    );
    if (source.kind !== 'coze') throw new Error('expected Coze source');
    const decoded = new TextDecoder().decode(
      Uint8Array.from(atob(source.coze.export), (character) => character.charCodeAt(0))
    );

    expect(JSON.parse(decoded)).toEqual({ name: '客户支持', nodes: [] });
    expect(source.coze.scaffold).toEqual({
      metadata: spec.metadata,
      executionRequirements: spec.executionRequirements,
      evaluationPolicy: spec.evaluationPolicy,
      observabilityPolicy: spec.observabilityPolicy,
      dependencyRequirements: spec.dependencyRequirements,
      graph: { schemas: [], limits: spec.graph.limits }
    });
    expect(source.coze.scaffold).not.toHaveProperty('editor');
  });
});

afterEach(cleanup);

describe('workflow import diagnostics', () => {
  it('names resolution messages and diagnostic codes in Chinese instead of English', () => {
    render(
      <WorkflowImportDiagnostics
        result={{
          status: 'needs_resolution',
          diagnosticCodes: ['source_node_llm_unsupported'],
          resolutionItems: [
            {
              code: 'source_node_llm_unsupported',
              path: '/source/coze/export/nodes/0',
              sourceElementId: 'node-0',
              message: 'LLM nodes require an explicit platform model binding.'
            }
          ]
        }}
      />
    );
    expect(screen.getAllByText('LLM 节点缺少模型绑定').length).toBeGreaterThan(0);
    expect(screen.queryByText(/source_node_llm_unsupported/)).toBeNull();
    expect(screen.queryByText(/LLM nodes require/)).toBeNull();
  });
});
