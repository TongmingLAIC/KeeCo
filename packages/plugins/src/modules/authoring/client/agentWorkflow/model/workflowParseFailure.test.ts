import { describe, expect, it } from 'vitest';
import {
  parseAgentSpec,
  parseValueSchema,
  parseWorkflowSpec
} from '@keeco/contracts/graph-definition-parser';
import { createGuidedWorkflowSpec, createInitialAgentSpec } from './agentDraftFactory';
import { workflowFailureText } from './workflowParseFailure';

function thrown(run: () => unknown): Error {
  try {
    run();
  } catch (error) {
    if (error instanceof Error) return error;
    throw error;
  }
  throw new Error('expected validation to throw');
}

describe('workflowFailureText', () => {
  it('names schema declaration failures in Chinese without the English diagnostic', () => {
    const text = workflowFailureText(
      thrown(() => parseValueSchema({ type: 'object', enum: [], properties: [] })),
      '配置无效'
    );
    expect(text).toContain('缺少必填项');
    expect(text).not.toMatch(/Invalid specification|required property/);

    const unknown = workflowFailureText(
      thrown(() =>
        parseValueSchema({
          type: 'object',
          enum: [],
          properties: [],
          required: [],
          extra: true
        })
      ),
      '配置无效'
    );
    expect(unknown).toContain('未声明的配置项「extra」');
    expect(unknown).not.toMatch(/Invalid specification|unknown property/);

    const type = workflowFailureText(
      thrown(() => parseValueSchema({ type: 'object', enum: 'x', properties: [], required: [] })),
      '配置无效'
    );
    expect(type).not.toMatch(/Invalid specification|unsupported value/);
  });

  it('localizes agent and workflow parser failures including interpolated values', () => {
    const spec = createGuidedWorkflowSpec({
      key: 'parse-failure',
      name: '解析失败',
      goal: '解析失败',
      sandbox: false
    });
    spec.graph.nodes[0]!.id = 'INVALID ID';
    const workflow = workflowFailureText(
      thrown(() => parseWorkflowSpec(spec)),
      '配置无效'
    );
    expect(workflow).toContain('标识符格式无效');
    expect(workflow).not.toMatch(/Invalid specification|invalid normalized identifier/);

    const agent = createInitialAgentSpec({
      key: 'parse-agent',
      name: '解析失败',
      goal: '解析失败',
      sandbox: false
    });
    const wrongKind = { ...agent, kind: 'NotAgent' } as unknown as typeof agent;
    const kind = workflowFailureText(
      thrown(() => parseAgentSpec(wrongKind)),
      '配置无效'
    );
    expect(kind).toContain('类型应为智能体');
    expect(kind).not.toMatch(/Invalid specification|expected Agent/);
  });

  it('turns JSON syntax errors into UI copy and keeps localized messages verbatim', () => {
    expect(
      workflowFailureText(new SyntaxError('Unexpected token } in JSON at position 1'), '兜底')
    ).toBe('JSON 内容格式无效');
    expect(workflowFailureText(new Error('已本地化的错误'), '兜底')).toBe('已本地化的错误');
    expect(workflowFailureText(new Error('raw provider diagnostic'), '操作失败')).toBe('操作失败');
    expect(workflowFailureText(undefined, '操作失败')).toBe('操作失败');
  });
});
