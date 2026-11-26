import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import type {
  Expression,
  NodeSpec,
  ValueSchema,
  WorkflowNodeSpec
} from '@keeco/contracts/graph-definition';
import {
  parseAgentSpec,
  parseWorkflowSpec,
  isGraphAgentSpec,
  isGraphWorkflowSpec
} from '@keeco/agent-platform';
import {
  GraphEvaluationBudget,
  encodeGraphValue,
  executeGraphDataNode,
  evaluateGraphInputs,
  graphObject,
  graphSchemaRegistry,
  materializeGraphInput,
  parseGraphValue,
  validateGraphOutputs,
  validateGraphValue,
  type GraphValue
} from '@keeco/agent-runtime/graph';

const fixtures = JSON.parse(
  execFileSync(
    process.execPath,
    [
      'node_modules/tsx/dist/cli.mjs',
      '--tsconfig',
      'src/client/tsconfig.json',
      'tests/fixtures/agent-definition/from-client.mjs'
    ],
    { encoding: 'utf8' }
  )
) as Record<string, unknown>;
const schema = (type: ValueSchema['type']): ValueSchema => ({
  type,
  enum: [],
  properties: [],
  required: []
});

describe('original template graph data execution', () => {
  for (const kind of ['Agent', 'Workflow'] as const)
    it(`executes actual ${kind} template bindings and output projection around a modeled provider receipt`, () => {
      const definition =
        kind === 'Agent'
          ? parseAgentSpec(fixtures.runnableAgent)
          : parseWorkflowSpec(fixtures.runnableWorkflow);
      if (!isGraphAgentSpec(definition) && !isGraphWorkflowSpec(definition))
        throw new Error('Original template must be a graph');
      const schemas = graphSchemaRegistry(definition.graph.schemas);
      const outputs = new Map<string, GraphValue>();
      const scope = { outputs };
      const start = definition.graph.nodes.find((node) => node.kind === 'Start')!;
      const model = definition.graph.nodes.find(
        (node) => node.kind === (kind === 'Agent' ? 'AgentStep' : 'ModelCall')
      )!;
      const output = definition.graph.nodes.find((node) => node.kind === 'Output')!;
      const end = definition.graph.nodes.find((node) => node.kind === 'End')!;
      const input = parseGraphValue('{"question":"写一份报告"}');
      const started = executeGraphDataNode(start, input, scope, schemas);
      outputs.set(start.id, started.outputs);
      const request = materializeGraphInput(model, started.outputs, scope, schemas);
      expect(JSON.parse(encodeGraphValue(request))).toEqual({
        model: 'model-fixture',
        messages: [{ role: 'user', content: '写一份报告' }],
        stream: false
      });
      // This is a receipt data contract test, not evidence of a provider call.
      const receipt = parseGraphValue('{"response":{"text":"报告内容","tool_calls":[]}}');
      validateGraphOutputs(model, receipt, schemas);
      outputs.set(model.id, receipt);
      const projected = executeGraphDataNode(output, receipt, scope, schemas);
      outputs.set(output.id, projected.outputs);
      const completed = executeGraphDataNode(end, projected.outputs, scope, schemas);
      expect(encodeGraphValue(completed.outputs)).toBe('{"answer":"报告内容"}');
      expect(completed.controlPorts).toEqual([]);
      expect(() => executeGraphDataNode(model, started.outputs, scope, schemas)).toThrowError(
        expect.objectContaining({ code: 'graph_node_unsupported' })
      );
      expect(() =>
        validateGraphOutputs(model, parseGraphValue('{"text":"raw provider reply"}'), schemas)
      ).toThrow();
      expect(() =>
        validateGraphOutputs(model, parseGraphValue('{"response":{"text":42}}'), schemas)
      ).toThrow();
    });
  it('honors explicit End bindings and only forwards the incoming envelope when none exist', () => {
    const spec = parseAgentSpec(fixtures.agent);
    if (!isGraphAgentSpec(spec)) throw new Error('graph required');
    const end = spec.graph.nodes.find((node) => node.kind === 'End')!;
    const incoming = parseGraphValue('{"request":{"question":"keep me"}}');
    const scope = { outputs: new Map<string, GraphValue>() };
    const schemas = graphSchemaRegistry(spec.graph.schemas);
    expect(
      encodeGraphValue(
        executeGraphDataNode({ ...end, inputs: [] }, incoming, scope, schemas).outputs
      )
    ).toBe(encodeGraphValue(incoming));
    // The frozen factory actually supplies a literal blank answer; never silently rewrite it.
    expect(encodeGraphValue(executeGraphDataNode(end, incoming, scope, schemas).outputs)).toBe(
      '{"answer":""}'
    );
  });
  it('preserves named enterprise/tool input envelopes', () => {
    const node: WorkflowNodeSpec = {
      id: 'doc',
      kind: 'DocumentOperation',
      kindVersion: 'v1',
      inputs: [
        {
          name: 'request',
          schemaRef: '#/schemas/Text',
          expression: { kind: 'literal', literal: { value: { kind: 'string', string: 'content' } } }
        }
      ],
      outputs: [],
      failurePolicy: { mode: 'fail' },
      config: {
        enterpriseAction: {
          setupMode: 'extension',
          operation: 'create-document',
          pluginBindingId: 'document'
        }
      }
    };
    const result = materializeGraphInput(
      node,
      parseGraphValue('{}'),
      { outputs: new Map() },
      new Map([['#/schemas/Text', schema('string')]])
    );
    expect(encodeGraphValue(result)).toBe('{"request":"content"}');
  });
  it('selects the first matching branch and never evaluates later guarded references', () => {
    const node: NodeSpec = {
      id: 'condition',
      kind: 'Condition',
      kindVersion: 'v1',
      inputs: [],
      outputs: [],
      failurePolicy: { mode: 'fail' },
      config: {
        condition: {
          selectionMode: 'firstMatch',
          defaultPort: 'other',
          branches: [
            {
              name: 'first',
              predicate: { kind: 'literal', literal: { value: { kind: 'boolean', boolean: true } } }
            },
            { name: 'unresolved', predicate: { kind: 'ref', ref: { reference: 'missing.port' } } }
          ]
        }
      }
    };
    expect(
      executeGraphDataNode(node, parseGraphValue('{}'), { outputs: new Map() }, new Map())
        .controlPorts
    ).toEqual(['first']);
    const fallback: NodeSpec = {
      ...node,
      config: { condition: { ...node.config.condition, branches: [] } }
    };
    expect(
      executeGraphDataNode(fallback, parseGraphValue('{}'), { outputs: new Map() }, new Map())
        .controlPorts
    ).toEqual(['other']);
  });
});

describe('graph evaluation charges each value once', () => {
  const text = schema('string');
  const string = (value: string): GraphValue => ({ kind: 'string', value });
  const literal = (value: string): Expression => ({
    kind: 'literal',
    literal: { value: { kind: 'string', string: value } }
  });
  const ref = (reference: string): Expression => ({ kind: 'ref', ref: { reference } });
  const bytes = (payload: string) => Buffer.byteLength(JSON.stringify(payload));
  const port = { name: 'value', schemaRef: '#/schemas/text' };
  const consumer = (expression: Expression, schemaRef: string): NodeSpec => ({
    id: 'consumer',
    kind: 'Output',
    kindVersion: 'v1',
    inputs: [{ name: 'text', schemaRef, expression }],
    outputs: [port],
    failurePolicy: {},
    config: {}
  });
  const source = (payload: string) => ({
    outputs: new Map([['source', graphObject([['value', string(payload)]])]])
  });

  it('charges only the port a reference selects, once, at its exact size', () => {
    const payload = 'x'.repeat(1_000_000);
    const scope = {
      outputs: new Map([
        [
          'source',
          graphObject([
            ['value', string(payload)],
            ['other', string(payload)]
          ])
        ]
      ])
    };
    const schemas = new Map([['#/schemas/text', text]]);
    const binding = consumer(ref('source.value'), '#/schemas/text');
    const exact = new GraphEvaluationBudget({ maxBytes: bytes(payload) });
    expect(encodeGraphValue(evaluateGraphInputs(binding, scope, schemas, exact))).toBe(
      `{"text":${JSON.stringify(payload)}}`
    );
    expect(() =>
      evaluateGraphInputs(
        binding,
        scope,
        schemas,
        new GraphEvaluationBudget({ maxBytes: bytes(payload) - 1 })
      )
    ).toThrowError(expect.objectContaining({ code: 'graph_evaluation_budget' }));
  });

  it('charges a value wrapped in object and array expressions once per occurrence', () => {
    const schemas = new Map([
      ['#/schemas/text', text],
      [
        '#/schemas/request',
        {
          ...schema('object'),
          properties: [
            {
              name: 'messages',
              schema: {
                ...schema('array'),
                items: {
                  ...schema('object'),
                  properties: [
                    { name: 'role', schema: text },
                    { name: 'content', schema: text }
                  ],
                  required: ['role', 'content']
                }
              }
            }
          ],
          required: ['messages']
        }
      ],
      ['#/schemas/list', { ...schema('array'), items: text }]
    ]);
    const scope = source('x'.repeat(1_500_000));
    const wrapped: Expression = {
      kind: 'object',
      object: {
        fields: [
          {
            name: 'messages',
            value: {
              kind: 'array',
              array: {
                items: [
                  {
                    kind: 'object',
                    object: {
                      fields: [
                        { name: 'role', value: literal('user') },
                        { name: 'content', value: ref('source.value') }
                      ]
                    }
                  }
                ]
              }
            }
          }
        ]
      }
    };
    expect(() =>
      evaluateGraphInputs(consumer(wrapped, '#/schemas/request'), scope, schemas)
    ).not.toThrow();
    const twice: Expression = {
      kind: 'array',
      array: { items: [ref('source.value'), ref('source.value')] }
    };
    expect(() =>
      evaluateGraphInputs(consumer(twice, '#/schemas/list'), scope, schemas)
    ).toThrowError(expect.objectContaining({ code: 'graph_evaluation_budget' }));
    expect(() =>
      evaluateGraphInputs(
        consumer(ref('source.value'), '#/schemas/text'),
        source('x'.repeat(2 * 1024 * 1024)),
        schemas
      )
    ).toThrowError(expect.objectContaining({ code: 'graph_evaluation_budget' }));
  });

  it('charges a single-port output envelope once', () => {
    const producer: NodeSpec = {
      ...consumer(literal('unused'), '#/schemas/text'),
      id: 'producer',
      kind: 'Transform',
      inputs: [],
      config: { transform: { expression: literal('unused') } }
    };
    const schemas = new Map([['#/schemas/text', text]]);
    const payload = 'x'.repeat(1_500_000);
    const output = graphObject([['value', string(payload)]]);
    expect(() => validateGraphOutputs(producer, output, schemas)).not.toThrow();
    const passthrough: NodeSpec = { ...producer, id: 'passthrough', kind: 'Input', config: {} };
    const transform: NodeSpec = {
      ...producer,
      config: { transform: { expression: ref('producer.value') } }
    };
    const scope = { outputs: new Map([['producer', output]]) };
    const expected = `{"value":${JSON.stringify(payload)}}`;
    // Passthrough forwards the value that reached the node; a Transform reads its expression
    // and never the envelope that reached it.
    expect(
      encodeGraphValue(executeGraphDataNode(passthrough, string(payload), scope, schemas).outputs)
    ).toBe(expected);
    expect(encodeGraphValue(executeGraphDataNode(transform, output, scope, schemas).outputs)).toBe(
      expected
    );
  });
});

describe('graph node schemas and limits', () => {
  it('checks exact integers, enum, nullability, closed objects and typed arrays', () => {
    validateGraphValue(parseGraphValue('9007199254740993'), schema('integer'));
    validateGraphValue(parseGraphValue('1.0'), schema('integer'));
    expect(() =>
      validateGraphValue(parseGraphValue('0.000000000000000001'), schema('integer'))
    ).toThrow();
    validateGraphValue(parseGraphValue('null'), { ...schema('string'), nullable: true });
    const allowed = {
      ...schema('number'),
      enum: [{ kind: 'number' as const, number: '9007199254740993' }]
    };
    validateGraphValue(parseGraphValue('9007199254740993'), allowed);
    expect(() => validateGraphValue(parseGraphValue('9007199254740992'), allowed)).toThrow();
    const object = {
      ...schema('object'),
      properties: [{ name: 'text', schema: schema('string') }],
      required: ['text']
    };
    for (const bad of ['{}', '{"text":1}', '{"text":"ok","unknown":1}'])
      expect(() => validateGraphValue(parseGraphValue(bad), object)).toThrow();
    validateGraphValue(parseGraphValue('["a","b"]'), {
      ...schema('array'),
      items: schema('string')
    });
    expect(() =>
      validateGraphValue(parseGraphValue('["a",2]'), {
        ...schema('array'),
        items: schema('string')
      })
    ).toThrow();
  });
  it.each([
    ['date-time', '2026-09-22T10:00:00+08:00', '2026-02-30T10:00:00Z'],
    ['duration', 'PT30S', 'tomorrow'],
    ['uri', 'https://example.test/path', 'relative/path']
  ] as const)('enforces %s string formats', (format, good, bad) => {
    validateGraphValue(parseGraphValue(JSON.stringify(good)), { ...schema('string'), format });
    expect(() =>
      validateGraphValue(parseGraphValue(JSON.stringify(bad)), { ...schema('string'), format })
    ).toThrow();
  });
  it('rejects missing schemas, duplicate outputs and total input amplification', () => {
    const spec = parseAgentSpec(fixtures.runnableAgent);
    if (!isGraphAgentSpec(spec)) throw new Error('graph required');
    const node = spec.graph.nodes.find((node) => node.kind === 'AgentStep')!;
    const values = parseGraphValue('{"response":{"text":"ok"}}');
    expect(() => validateGraphOutputs(node, values, new Map())).toThrow();
    expect(() =>
      validateGraphOutputs(
        { ...node, outputs: [node.outputs[0]!, node.outputs[0]!] },
        values,
        graphSchemaRegistry(spec.graph.schemas)
      )
    ).toThrow();
    expect(() => graphSchemaRegistry([spec.graph.schemas[0]!, spec.graph.schemas[0]!])).toThrow();
    const input = parseGraphValue('"' + '大'.repeat(20) + '"');
    expect(() =>
      validateGraphValue(input, schema('string'), new GraphEvaluationBudget({ maxBytes: 30 }))
    ).toThrow();
  });
});
