vi.mock('@keeco/components/advanced/CodeEditor', () => ({ default: () => null }));
import { fireEvent, render, screen, within } from '@testing-library/react';
import type { Expression, ModelCallConfig } from '@keeco/contracts/graph-definition';
import { parseWorkflowSpec } from '@keeco/contracts/graph-definition-parser';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { createCatalogNode, createInitialWorkflowSpec } from '../model/agentDraftFactory';
import {
  createDefaultInputBinding,
  FlowgramNodeValidationContext,
  ModelParametersControl,
  PromptEditorInteractionBoundary,
  patchModelParameters,
  WorkflowPredicateControl
} from './FlowgramNodeConfiguration';

vi.mock('@keeco/components/advanced/monacoWorkers', () => ({ installMonacoWorkers: vi.fn() }));

vi.mock('@flowgram.ai/form-materials', () => ({
  useVariableTree: () => [],
  EditorVariableTagInject: () => null
}));

vi.mock('@keeco/components/advanced/WorkflowFields', () => ({
  JsonCodeEditor: () => <textarea aria-label="FlowGram JSON 编辑器" />,
  PromptEditor: () => null,
  EditorVariableTagInject: () => null,
  VariableSelector: ({
    value,
    onChange,
    config
  }: {
    value?: string[];
    onChange: (value?: string[]) => void;
    config?: { placeholder?: string };
  }) => (
    <select
      aria-label={config?.placeholder ?? '选择变量'}
      value={value?.join('.') ?? ''}
      onChange={(event) => onChange(event.target.value ? event.target.value.split('.') : undefined)}
    >
      <option value="">请选择</option>
      <option value="start.request.question">开始 · request.question</option>
    </select>
  )
}));

const EMPTY_PREDICATE: Expression = {
  kind: 'literal',
  literal: { value: { kind: 'boolean', boolean: false } }
};

function PredicateHarness({
  onChange,
  initialValue = EMPTY_PREDICATE
}: {
  onChange: (value: Expression) => void;
  initialValue?: Expression;
}) {
  const [value, setValue] = useState<Expression>(initialValue);
  return (
    <WorkflowPredicateControl
      index={0}
      value={value}
      onChange={(next) => {
        setValue(next);
        onChange(next);
      }}
    />
  );
}

describe('WorkflowPredicateControl', () => {
  it('builds the common variable comparison without requiring JSON', () => {
    const onChange = vi.fn();
    render(<PredicateHarness onChange={onChange} />);

    expect(screen.queryByRole('combobox', { name: '判断关系' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '设置第 1 条判断条件' }));
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole('combobox', { name: '选择判断变量' }), {
      target: { value: 'start.request.question' }
    });
    fireEvent.change(screen.getByRole('textbox', { name: '固定值' }), {
      target: { value: '需要人工处理' }
    });

    expect(screen.getByRole('combobox', { name: '判断关系' })).toBeTruthy();
    expect(screen.getByText('等于')).toBeTruthy();
    expect(onChange).toHaveBeenLastCalledWith({
      kind: 'compare',
      compare: {
        operator: 'eq',
        left: { kind: 'ref', ref: { reference: 'start.request.question' } },
        right: {
          kind: 'literal',
          literal: { value: { kind: 'string', string: '需要人工处理' } }
        }
      }
    });
  });

  it('clears a visual condition without writing an invalid empty reference', () => {
    const onChange = vi.fn();
    const view = render(
      <PredicateHarness
        onChange={onChange}
        initialValue={{
          kind: 'compare',
          compare: {
            operator: 'eq',
            left: { kind: 'ref', ref: { reference: 'start.request.question' } },
            right: {
              kind: 'literal',
              literal: { value: { kind: 'string', string: '人工处理' } }
            }
          }
        }}
      />
    );

    fireEvent.change(within(view.container).getByRole('combobox', { name: '选择判断变量' }), {
      target: { value: '' }
    });

    expect(onChange).toHaveBeenLastCalledWith(EMPTY_PREDICATE);
    expect(JSON.stringify(onChange.mock.calls)).not.toContain('"reference":""');
  });

  it('marks an untouched branch rule as the exact validation target', () => {
    render(
      <FlowgramNodeValidationContext.Provider value={new Set(['decision_predicate_required'])}>
        <PredicateHarness onChange={vi.fn()} />
      </FlowgramNodeValidationContext.Provider>
    );

    const issue = screen.getByText('请选择上游变量并设置判断关系和值。').closest('div');
    expect(issue?.getAttribute('data-workflow-validation-reason')).toBe(
      'decision_predicate_required'
    );
    expect(issue?.getAttribute('aria-invalid')).toBe('true');
  });
});

describe('PromptEditorInteractionBoundary', () => {
  it('keeps focus on the editor and stops the canvas node click handler', () => {
    const onNodeClick = vi.fn();
    const view = render(
      <div className="agent-design-canvas-node" draggable="true" onClick={onNodeClick}>
        <PromptEditorInteractionBoundary>
          <div className="agent-flow-node-prompt-editor">
            <div className="cm-scroller">
              <div className="cm-line">空白行</div>
              <div className="cm-content" contentEditable="true" role="textbox" />
            </div>
          </div>
        </PromptEditorInteractionBoundary>
      </div>
    );
    const node = view.container.querySelector<HTMLElement>('.agent-design-canvas-node');
    const editor = within(view.container).getByRole('textbox');

    fireEvent.click(within(view.container).getByText('空白行'));
    expect(document.activeElement).toBe(editor);
    expect(node?.getAttribute('draggable')).toBe('true');
    expect(onNodeClick).not.toHaveBeenCalled();
  });

  it('focuses the large prompt editor when its empty lower area is clicked', () => {
    const view = render(
      <PromptEditorInteractionBoundary>
        <div className="agent-prompt-template-large-editor" aria-label="提示词模板大屏编辑器">
          <div className="gedit-m-prompt-editor-container">
            <div className="cm-editor">
              <div className="cm-scroller">
                <div className="cm-content" contentEditable="true" role="textbox" />
              </div>
            </div>
          </div>
        </div>
      </PromptEditorInteractionBoundary>
    );
    const largeEditor = within(view.container).getByLabelText('提示词模板大屏编辑器');
    const editor = within(view.container).getByRole('textbox');

    fireEvent.click(largeEditor);

    expect(document.activeElement).toBe(editor);
  });

  it('leaves right-click interactions untouched', () => {
    const view = render(
      <div className="agent-design-canvas-node" draggable="true">
        <PromptEditorInteractionBoundary>
          <textarea aria-label="提示词模板" />
        </PromptEditorInteractionBoundary>
      </div>
    );
    const node = view.container.querySelector<HTMLElement>('.agent-design-canvas-node');

    fireEvent.pointerDown(within(view.container).getByRole('textbox', { name: '提示词模板' }), {
      button: 2
    });

    expect(node?.getAttribute('draggable')).toBe('true');
  });
});

describe('createDefaultInputBinding', () => {
  it('creates a schema-compatible, parse-valid input instead of an empty ref', () => {
    const spec = createInitialWorkflowSpec({
      key: 'valid-input-draft',
      name: '有效输入草稿',
      goal: '新增输入可以立即保存',
      sandbox: false
    });
    const input = createDefaultInputBinding(spec.graph.schemas, 1);
    const prompt = createCatalogNode('Prompt', 'prompt');
    prompt.inputs = [input];
    spec.graph.nodes.push(prompt);

    expect(input).toEqual({
      name: 'input-1',
      schemaRef: '#/schemas/Request',
      expression: {
        kind: 'object',
        object: {
          fields: [
            {
              name: 'question',
              value: {
                kind: 'literal',
                literal: { value: { kind: 'string', string: '' } }
              }
            }
          ]
        }
      }
    });
    expect(() => parseWorkflowSpec(spec)).not.toThrow();
  });
});

describe('patchModelParameters', () => {
  it('updates one human-facing preference without discarding advanced values', () => {
    const configured = patchModelParameters(
      {
        modelDependencyId: 'model-primary',
        parameters: { topPMilli: 900 }
      },
      { temperatureMilli: 700 }
    );

    expect(configured.parameters).toEqual({
      topPMilli: 900,
      temperatureMilli: 700
    });
    expect(patchModelParameters(configured, { temperatureMilli: undefined })).toEqual({
      modelDependencyId: 'model-primary',
      parameters: { topPMilli: 900 }
    });
  });

  it('keeps every extended sampling field instead of silently dropping it', () => {
    const base: ModelCallConfig = { modelDependencyId: 'model-primary' };
    const configured = patchModelParameters(base, {
      temperatureMilli: 700,
      topPMilli: 900,
      maxOutputTokens: 512,
      frequencyPenaltyMilli: -500,
      presencePenaltyMilli: 250,
      topK: 40,
      responseFormat: 'json_object'
    });

    expect(configured.parameters).toEqual({
      temperatureMilli: 700,
      topPMilli: 900,
      maxOutputTokens: 512,
      frequencyPenaltyMilli: -500,
      presencePenaltyMilli: 250,
      topK: 40,
      responseFormat: 'json_object'
    });

    const partial = patchModelParameters(configured, { topK: undefined, topPMilli: 950 });
    expect(partial.parameters).toEqual({
      temperatureMilli: 700,
      topPMilli: 950,
      maxOutputTokens: 512,
      frequencyPenaltyMilli: -500,
      presencePenaltyMilli: 250,
      responseFormat: 'json_object'
    });

    const cleared = patchModelParameters(configured, {
      temperatureMilli: undefined,
      topPMilli: undefined,
      maxOutputTokens: undefined,
      frequencyPenaltyMilli: undefined,
      presencePenaltyMilli: undefined,
      topK: undefined,
      responseFormat: undefined
    });
    expect(cleared).toEqual({ modelDependencyId: 'model-primary' });
    expect('parameters' in cleared).toBe(false);
  });
});

describe('ModelCall extended parameters schema contract', () => {
  function modelCallSpec(parameters: Record<string, unknown>) {
    const spec = createInitialWorkflowSpec({
      key: 'model-parameters-draft',
      name: '模型参数草稿',
      goal: '校验扩展采样参数',
      sandbox: false
    });
    const modelCall = createCatalogNode('ModelCall', 'model-call');
    modelCall.config.modelCall.parameters = parameters as never;
    spec.graph.nodes.push(modelCall);
    return spec;
  }

  it('accepts boundary values and rejects out-of-range or unknown fields', () => {
    expect(() =>
      parseWorkflowSpec(
        modelCallSpec({
          temperatureMilli: 2000,
          topPMilli: 1000,
          maxOutputTokens: 4096,
          frequencyPenaltyMilli: -2000,
          presencePenaltyMilli: 2000,
          topK: 1000,
          responseFormat: 'json_object'
        })
      )
    ).not.toThrow();

    expect(() => parseWorkflowSpec(modelCallSpec({ frequencyPenaltyMilli: -2001 }))).toThrow(
      /frequencyPenaltyMilli/
    );
    expect(() => parseWorkflowSpec(modelCallSpec({ presencePenaltyMilli: 2001 }))).toThrow(
      /presencePenaltyMilli/
    );
    expect(() => parseWorkflowSpec(modelCallSpec({ topK: 1001 }))).toThrow(/topK/);
    expect(() => parseWorkflowSpec(modelCallSpec({ responseFormat: 'markdown' }))).toThrow(
      /responseFormat/
    );
    expect(() => parseWorkflowSpec(modelCallSpec({ seed: 7 }))).toThrow(/seed/);
  });
});

describe('ModelParametersControl', () => {
  function parameterInput(name: string) {
    return screen
      .getAllByRole('spinbutton', { name })
      .find((element) => element.tagName === 'INPUT');
  }

  it('patches an extended sampling field without dropping existing values', () => {
    const onChange = vi.fn();
    render(<ModelParametersControl value={{ temperatureMilli: 700 }} onChange={onChange} />);

    fireEvent.change(parameterInput('频率惩罚 frequency_penalty')!, {
      target: { value: '-500' }
    });

    expect(onChange).toHaveBeenLastCalledWith({
      temperatureMilli: 700,
      frequencyPenaltyMilli: -500
    });
  });

  it('clears the parameters object once the last field is reset', () => {
    const onChange = vi.fn();
    const view = render(
      <ModelParametersControl value={{ responseFormat: 'json_object' }} onChange={onChange} />
    );

    fireEvent.click(within(view.container).getByText('跟随服务默认'));

    expect(onChange).toHaveBeenLastCalledWith(undefined);
  });
});
