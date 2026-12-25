import type { KeeCoCreationFile } from '@keeco/contracts';
import type { Expression, WorkflowNodeSpec } from '@keeco/contracts/graph-definition';
import { emptyGraphWorkflow } from '@keeco/agent-platform';

export function compactWorkflowExample() {
  return {
    workflow: {
      key: 'text-route',
      name: '文本分流',
      description: '去除说明首尾空格并按是否缺失分流。',
      input: { note: 'string' },
      output: { note: 'string', route: 'string' },
      steps: [{ id: 'clean', op: 'trim', input: { $ref: 'input.note' } }],
      branches: [
        {
          when: { ref: 'clean', op: 'eq', value: '' },
          result: { note: { $ref: 'clean' }, route: 'missing' }
        }
      ],
      otherwise: { note: { $ref: 'clean' }, route: 'ready' }
    }
  };
}

/** Concrete host grammar examples; identities and business behavior are supplied separately. */
export function creationWorkflowExample() {
  const workflow = emptyGraphWorkflow('文本整理');
  const ref = (reference: string): Expression => ({ kind: 'ref', ref: { reference } });
  const literal = (string: string): Expression => ({
    kind: 'literal',
    literal: { value: { kind: 'string', string } }
  });
  const base = {
    kindVersion: 'v1' as const,
    inputs: [],
    outputs: [],
    failurePolicy: { mode: 'fail' as const }
  };
  const end = (id: string, expression: Expression): WorkflowNodeSpec => ({
    ...base,
    id,
    kind: 'End',
    inputs: [{ name: 'result', schemaRef: '#/schemas/Text', expression }],
    config: {}
  });
  workflow.metadata.description =
    '手动输入字符串，去除前后空白；空字符串返回“请输入文本”。例："  你好  " → "你好"；"  " → "请输入文本"。';
  workflow.graph.nodes = [
    workflow.graph.nodes[0]!,
    {
      ...base,
      id: 'trim',
      kind: 'Text',
      outputs: [{ name: 'value', schemaRef: '#/schemas/Text' }],
      config: { text: { op: 'trim', input: ref('start.value') } }
    },
    {
      ...base,
      id: 'check',
      kind: 'Condition',
      config: {
        condition: {
          selectionMode: 'firstMatch',
          defaultPort: 'present',
          branches: [
            {
              name: 'empty',
              predicate: {
                kind: 'compare',
                compare: { operator: 'eq', left: ref('trim.value'), right: literal('') }
              }
            }
          ]
        }
      }
    },
    end('empty', literal('请输入文本')),
    end('done', ref('trim.value'))
  ];
  workflow.graph.controlEdges = [
    ['start', 'success', 'trim'],
    ['trim', 'success', 'check'],
    ['check', 'empty', 'empty'],
    ['check', 'present', 'done']
  ].map(([from, port, to]) => ({
    from: { nodeId: from!, port: port! },
    to: { nodeId: to!, port: 'control' }
  }));
  return workflow;
}

export function creationPluginExample(): KeeCoCreationFile[] {
  return [
    {
      path: 'keeco.yaml',
      text: `apiVersion: keeco.dev/v1alpha1
kind: Plugin
metadata:
  name: text-tools
  version: 0.1.0
  title: 文本工具
spec:
  patches:
    insert:
      - id: text-tools-entry
        name: text-tools
  operations:
    text.trim:
      kind: tool
      entry: text-tools-entry
      version: 1.0.0
      title: 整理文本
      description: 去除文本前后空白。
      effect: none
      input:
        type: object
        properties:
          text:
            type: string
        requiredFields: [text]
        additionalProperties: false
      output:
        type: object
        properties:
          text:
            type: string
        requiredFields: [text]
        additionalProperties: false
`
    },
    {
      path: 'package.json',
      text: JSON.stringify({
        name: 'text-tools',
        version: '0.1.0',
        type: 'module',
        main: 'index.js'
      })
    },
    {
      path: 'index.js',
      text: `export default {
  kernel: true, name: 'text-tools-entry', inject: ['tools'],
  apply(ctx) {
    ctx.tools.bind('text.trim', async (args) => {
      if (typeof args.text !== 'string') throw new Error('text 必须为字符串');
      return { text: args.text.trim() };
    });
  }
};
`
    }
  ];
}
