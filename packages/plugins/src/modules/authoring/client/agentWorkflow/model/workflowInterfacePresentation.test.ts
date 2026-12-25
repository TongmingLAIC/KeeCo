import { describe, expect, it } from 'vitest';
import { createInitialWorkflowSpec } from './agentDraftFactory';
import {
  presentWorkflowCanvasMeta,
  presentWorkflowSchemaFields,
  presentWorkflowTriggers
} from './workflowInterfacePresentation';

describe('workflowInterfacePresentation', () => {
  it('lists required input fields and configured triggers from the draft', () => {
    const spec = createInitialWorkflowSpec({
      key: 'doc-qa',
      name: '文档问答',
      goal: '基于文档回答问题',
      sandbox: false
    });
    expect(presentWorkflowSchemaFields(spec, spec.interface.inputSchemaRef)).toEqual([
      { name: 'question', type: '文本', required: true }
    ]);
    expect(presentWorkflowSchemaFields(spec, '#/schemas/Missing')).toBe('尚未定义');
    expect(presentWorkflowTriggers(spec)[0]).toBeTruthy();
  });

  it('shows the webhook path like http and schedule triggers show their own detail', () => {
    const spec = createInitialWorkflowSpec({
      key: 'doc-qa',
      name: '文档问答',
      goal: '基于文档回答问题',
      sandbox: false
    });
    spec.triggerContract = {
      ...spec.triggerContract,
      triggers: [
        {
          id: 'hook',
          inputSchemaRef: spec.interface.inputSchemaRef,
          kind: 'webhook',
          webhook: { path: '/hooks/doc-qa', signaturePolicy: 'hmac-sha256' }
        }
      ]
    };
    // A webhook trigger carries its own path; presenting only the bare label
    // hides which endpoint the workflow listens on.
    expect(presentWorkflowTriggers(spec)).toEqual(['Webhook · /hooks/doc-qa']);
  });

  it('names unknown schema types and trigger kinds instead of leaking raw codes', () => {
    const spec = createInitialWorkflowSpec({
      key: 'doc-qa',
      name: '文档问答',
      goal: '基于文档回答问题',
      sandbox: false
    });
    spec.graph.schemas.push({
      name: 'Odd',
      schema: {
        type: 'object',
        required: [],
        properties: [{ name: 'x', schema: { type: 'future_type' } }]
      }
    } as never);
    expect(presentWorkflowSchemaFields(spec, '#/schemas/Odd')).toEqual([
      { name: 'x', type: '未知类型', required: false }
    ]);
    spec.triggerContract = {
      ...spec.triggerContract,
      triggers: [{ id: 't', inputSchemaRef: spec.interface.inputSchemaRef, kind: 'future_kind' }]
    } as never;
    expect(presentWorkflowTriggers(spec)).toEqual(['其他触发方式']);
  });

  it('keeps the canvas status on live checks without inventing a published revision', () => {
    expect(
      presentWorkflowCanvasMeta({
        scopeName: '星河科技',
        draftVersion: 18,
        issueCount: 0,
        authoredNodeCount: 5,
        releaseStatus: 'stable'
      })
    ).toBe('星河科技资源 · 草稿修订 18 · 检查通过 · 正式版已发布');
    expect(
      presentWorkflowCanvasMeta({
        draftVersion: 1,
        issueCount: 2,
        authoredNodeCount: 0,
        releaseStatus: 'not_released'
      })
    ).toBe('草稿修订 1 · 尚未编排 · 尚未发布');
  });
});
