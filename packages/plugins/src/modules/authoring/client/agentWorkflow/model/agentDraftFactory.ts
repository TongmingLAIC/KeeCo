import { localizedAssetField } from '@keeco/contracts';

import { assetLocalization, type AssetLocalization } from '@keeco/contracts';
import {
  AGENT_API_VERSION,
  AGENT_GRAPH_SCHEMA_VERSION,
  AGENT_KIND,
  NODE_KIND_VERSION,
  WORKFLOW_API_VERSION,
  WORKFLOW_KIND,
  WORKFLOW_SCHEMA_VERSION,
  type AgentNodeSpec,
  type AgentSpec,
  type Expression,
  type InputBinding,
  type NativeNodeKind,
  type NodeConfigByKind,
  type NodeSpec,
  type OutputPort,
  type ValueSchema,
  type WorkflowNodeSpec,
  type WorkflowSpec
} from '@keeco/contracts/graph-definition';
import { parseAgentSpec, parseWorkflowSpec } from '@keeco/contracts/graph-definition-parser';

export const TENANT_APPROVAL_POLICY_REF = 'policy://approval/tenant-default';
export const MEMORY_RECALL_REQUEST_SCHEMA_REF = '#/schemas/MemoryRecallRequest';
export const MEMORY_RECALL_RESULT_SCHEMA_REF = '#/schemas/MemoryRecallResult';
export const MEMORY_APPEND_REQUEST_SCHEMA_REF = '#/schemas/MemoryAppendRequest';
export const WEBHOOK_REQUEST_SCHEMA_REF = '#/schemas/WebhookRequest';
export const EMAIL_REQUEST_SCHEMA_REF = '#/schemas/EmailRequest';
export const MESSAGE_REQUEST_SCHEMA_REF = '#/schemas/MessageRequest';
export const DOCUMENT_REQUEST_SCHEMA_REF = '#/schemas/DocumentRequest';
export const SPREADSHEET_REQUEST_SCHEMA_REF = '#/schemas/SpreadsheetRequest';
export const ENTERPRISE_ACTION_RESULT_SCHEMA_REF = '#/schemas/EnterpriseActionResult';
export const MEMORY_RECALL_STATE_SLOT_ID = 'session-memory-recall';
export const MEMORY_APPEND_STATE_SLOT_ID = 'session-memory-append';
export const AGENT_STEP_UNRESOLVED_PLUGIN_BINDING_ID = 'plugin-unresolved';
/** Parse-valid placeholder used while a Join merge source is being authored. */
export const JOIN_SOURCE_UNRESOLVED_REFERENCE = 'node-unresolved.output';
/**
 * Authoring drafts must stay parseable while a new Prompt is incomplete.
 * The node form renders this storage sentinel as an empty editor and the
 * product validator blocks it before save/run/release.
 */
export const PROMPT_TEMPLATE_PLACEHOLDER = '[[workflow-prompt-required]]';
export const PROTECTED_WORKFLOW_SCHEMA_NAMES = [
  'Text',
  'ModelRequest',
  'ModelResponse',
  'ModelToolCalls',
  'MemoryRecallRequest',
  'MemoryRecallResult',
  'MemoryAppendRequest',
  'WebhookRequest',
  'EmailRequest',
  'MessageRequest',
  'DocumentRequest',
  'SpreadsheetRequest',
  'EnterpriseActionResult'
] as const;

const PROTECTED_WORKFLOW_SCHEMA_NAME_SET = new Set<string>(PROTECTED_WORKFLOW_SCHEMA_NAMES);

export function isProtectedWorkflowSchemaName(name: string): boolean {
  return PROTECTED_WORKFLOW_SCHEMA_NAME_SET.has(name.trim());
}

export interface InitialAgentSpecInput extends Omit<AssetLocalization, 'name'> {
  key: string;
  name: import('@keeco/contracts').AssetText;
  goal: string;
  sandbox: boolean;
}

export interface InitialWorkflowSpecInput extends Omit<AssetLocalization, 'name'> {
  key: string;
  name: import('@keeco/contracts').AssetText;
  goal: string;
  tags?: string[];
  sandbox: boolean;
}

export interface RunnableAgentSpecInput extends InitialAgentSpecInput {
  modelId: string;
  modelCatalogId: string;
  modelRevisionDigest: string;
}

export interface RunnableWorkflowSpecInput extends InitialWorkflowSpecInput {
  modelId: string;
  modelCatalogId: string;
  modelRevisionDigest: string;
}

const STRING_SCHEMA: ValueSchema = {
  type: 'string',
  enum: [],
  properties: [],
  required: []
};

const INTEGER_SCHEMA: ValueSchema = {
  type: 'integer',
  enum: [],
  properties: [],
  required: []
};

const NUMBER_SCHEMA: ValueSchema = {
  type: 'number',
  enum: [],
  properties: [],
  required: []
};

const REQUEST_SCHEMA: ValueSchema = {
  type: 'object',
  enum: [],
  properties: [{ name: 'question', schema: STRING_SCHEMA }],
  required: ['question']
};

const RESPONSE_SCHEMA: ValueSchema = {
  type: 'object',
  enum: [],
  properties: [{ name: 'answer', schema: STRING_SCHEMA }],
  required: ['answer']
};

const MODEL_MESSAGE_SCHEMA: ValueSchema = {
  type: 'object',
  enum: [],
  properties: [
    { name: 'role', schema: STRING_SCHEMA },
    { name: 'content', schema: STRING_SCHEMA }
  ],
  required: ['role', 'content']
};

const MODEL_REQUEST_SCHEMA: ValueSchema = {
  type: 'object',
  enum: [],
  properties: [
    { name: 'model', schema: STRING_SCHEMA },
    {
      name: 'messages',
      schema: {
        type: 'array',
        enum: [],
        properties: [],
        required: [],
        items: MODEL_MESSAGE_SCHEMA
      }
    },
    {
      name: 'stream',
      schema: {
        type: 'boolean',
        enum: [],
        properties: [],
        required: []
      }
    }
  ],
  required: ['model', 'messages', 'stream']
};

const MODEL_TOOL_CALL_SCHEMA: ValueSchema = {
  type: 'object',
  enum: [],
  properties: [
    { name: 'id', schema: STRING_SCHEMA },
    { name: 'name', schema: STRING_SCHEMA },
    { name: 'arguments', schema: STRING_SCHEMA }
  ],
  required: ['id', 'name', 'arguments']
};

const MODEL_TOOL_CALLS_SCHEMA: ValueSchema = {
  type: 'array',
  enum: [],
  properties: [],
  required: [],
  items: MODEL_TOOL_CALL_SCHEMA
};

const MODEL_RESPONSE_SCHEMA: ValueSchema = {
  type: 'object',
  enum: [],
  properties: [
    { name: 'text', schema: STRING_SCHEMA },
    {
      name: 'tool_calls',
      schema: MODEL_TOOL_CALLS_SCHEMA
    }
  ],
  required: ['text']
};

const MEMORY_RECALL_REQUEST_SCHEMA: ValueSchema = {
  type: 'object',
  enum: [],
  properties: [
    { name: 'query', schema: STRING_SCHEMA },
    { name: 'top_k', schema: INTEGER_SCHEMA }
  ],
  required: ['query', 'top_k']
};

const MEMORY_BLOCK_SCHEMA: ValueSchema = {
  type: 'object',
  enum: [],
  properties: [
    { name: 'memory_id', schema: STRING_SCHEMA },
    { name: 'layer', schema: STRING_SCHEMA },
    { name: 'summary', schema: STRING_SCHEMA },
    { name: 'contributor_user_id', schema: STRING_SCHEMA },
    { name: 'score', schema: NUMBER_SCHEMA }
  ],
  required: ['memory_id', 'layer', 'summary', 'contributor_user_id', 'score']
};

const MEMORY_RECALL_RESULT_SCHEMA: ValueSchema = {
  type: 'object',
  enum: [],
  properties: [
    { name: 'recall_id', schema: STRING_SCHEMA },
    {
      name: 'blocks',
      schema: {
        type: 'array',
        enum: [],
        properties: [],
        required: [],
        items: MEMORY_BLOCK_SCHEMA
      }
    }
  ],
  required: ['recall_id', 'blocks']
};

const MEMORY_ROLE_SCHEMA: ValueSchema = {
  type: 'string',
  enum: ['user', 'assistant', 'system', 'tool'].map((value) => ({
    kind: 'string' as const,
    string: value
  })),
  properties: [],
  required: []
};

const MEMORY_APPEND_REQUEST_SCHEMA: ValueSchema = {
  type: 'object',
  enum: [],
  properties: [
    { name: 'role', schema: MEMORY_ROLE_SCHEMA },
    { name: 'content', schema: STRING_SCHEMA }
  ],
  required: ['role', 'content']
};

const STRING_LIST_SCHEMA: ValueSchema = {
  type: 'array',
  enum: [],
  properties: [],
  required: [],
  items: STRING_SCHEMA
};

const JSON_OBJECT_SCHEMA: ValueSchema = {
  type: 'object',
  enum: [],
  properties: [],
  required: []
};

const WEBHOOK_REQUEST_SCHEMA: ValueSchema = {
  type: 'object',
  enum: [],
  properties: [{ name: 'body', schema: JSON_OBJECT_SCHEMA }],
  required: []
};

const EMAIL_REQUEST_SCHEMA: ValueSchema = {
  type: 'object',
  enum: [],
  properties: [
    { name: 'to', schema: STRING_LIST_SCHEMA },
    { name: 'subject', schema: STRING_SCHEMA },
    { name: 'body', schema: STRING_SCHEMA }
  ],
  required: ['to', 'subject', 'body']
};

const MESSAGE_REQUEST_SCHEMA: ValueSchema = {
  type: 'object',
  enum: [],
  properties: [
    { name: 'recipients', schema: STRING_LIST_SCHEMA },
    { name: 'content', schema: STRING_SCHEMA }
  ],
  required: ['recipients', 'content']
};

const DOCUMENT_REQUEST_SCHEMA: ValueSchema = {
  type: 'object',
  enum: [],
  properties: [
    { name: 'document_id', schema: STRING_SCHEMA },
    { name: 'title', schema: STRING_SCHEMA },
    { name: 'content', schema: STRING_SCHEMA }
  ],
  required: []
};

const SPREADSHEET_REQUEST_SCHEMA: ValueSchema = {
  type: 'object',
  enum: [],
  properties: [
    { name: 'spreadsheet_id', schema: STRING_SCHEMA },
    { name: 'range', schema: STRING_SCHEMA },
    {
      name: 'rows',
      schema: {
        type: 'array',
        enum: [],
        properties: [],
        required: [],
        items: JSON_OBJECT_SCHEMA
      }
    }
  ],
  required: []
};

const ENTERPRISE_ACTION_RESULT_SCHEMA: ValueSchema = {
  type: 'object',
  enum: [],
  properties: [
    { name: 'status', schema: STRING_SCHEMA },
    { name: 'id', schema: STRING_SCHEMA },
    { name: 'url', schema: STRING_SCHEMA },
    { name: 'status_code', schema: INTEGER_SCHEMA },
    { name: 'content_type', schema: STRING_SCHEMA },
    { name: 'body', schema: JSON_OBJECT_SCHEMA }
  ],
  required: []
};

const WORKFLOW_RUNTIME_SCHEMAS = [
  { name: 'Text', schema: STRING_SCHEMA },
  { name: 'JsonObject', schema: JSON_OBJECT_SCHEMA },
  { name: 'ModelRequest', schema: MODEL_REQUEST_SCHEMA },
  { name: 'ModelResponse', schema: MODEL_RESPONSE_SCHEMA },
  { name: 'ModelToolCalls', schema: MODEL_TOOL_CALLS_SCHEMA },
  { name: 'MemoryRecallRequest', schema: MEMORY_RECALL_REQUEST_SCHEMA },
  { name: 'MemoryRecallResult', schema: MEMORY_RECALL_RESULT_SCHEMA },
  { name: 'MemoryAppendRequest', schema: MEMORY_APPEND_REQUEST_SCHEMA },
  { name: 'WebhookRequest', schema: WEBHOOK_REQUEST_SCHEMA },
  { name: 'EmailRequest', schema: EMAIL_REQUEST_SCHEMA },
  { name: 'MessageRequest', schema: MESSAGE_REQUEST_SCHEMA },
  { name: 'DocumentRequest', schema: DOCUMENT_REQUEST_SCHEMA },
  { name: 'SpreadsheetRequest', schema: SPREADSHEET_REQUEST_SCHEMA },
  { name: 'EnterpriseActionResult', schema: ENTERPRISE_ACTION_RESULT_SCHEMA }
] as const;

const WORKFLOW_RUNTIME_SCHEMA_BY_NAME = new Map<string, ValueSchema>(
  WORKFLOW_RUNTIME_SCHEMAS.map((definition) => [definition.name, definition.schema] as const)
);

const ENTERPRISE_RUNTIME_SCHEMA_NAMES = new Set([
  'WebhookRequest',
  'EmailRequest',
  'MessageRequest',
  'DocumentRequest',
  'SpreadsheetRequest',
  'EnterpriseActionResult'
]);

const INITIAL_WORKFLOW_RUNTIME_SCHEMAS = WORKFLOW_RUNTIME_SCHEMAS.filter(
  ({ name }) => !ENTERPRISE_RUNTIME_SCHEMA_NAMES.has(name)
);

export function createInitialAgentSpec(input: InitialAgentSpecInput): AgentSpec {
  return parseAgentSpec({
    apiVersion: AGENT_API_VERSION,
    kind: AGENT_KIND,
    metadata: {
      ...assetLocalization(input),
      key: normalizeAgentKey(input.key),
      name: assetLocalization(input).name ?? localizedAssetField(input, 'name').trim(),
      description: assetLocalization(input).description ?? input.goal.trim(),
      tags: []
    },
    interface: {
      inputSchemaRef: '#/schemas/Request',
      outputSchemaRef: '#/schemas/Response'
    },
    graph: {
      schemaVersion: AGENT_GRAPH_SCHEMA_VERSION,
      entryNodeId: 'start',
      nodes: [
        createNode('Start', 'start', {}),
        // A blank workflow is a real pass-through flow. End forwards the latest
        // input envelope, so inserting a node into Start → End immediately
        // changes the observable result instead of being masked by placeholder
        // answer text.
        createNode('End', 'end', {})
      ],
      controlEdges: [
        {
          from: { nodeId: 'start', port: 'success' },
          to: { nodeId: 'end', port: 'control' }
        }
      ],
      schemas: structuredClone([
        { name: 'Request', schema: REQUEST_SCHEMA },
        { name: 'Response', schema: RESPONSE_SCHEMA },
        { name: 'Text', schema: STRING_SCHEMA },
        { name: 'ModelRequest', schema: MODEL_REQUEST_SCHEMA },
        { name: 'ModelResponse', schema: MODEL_RESPONSE_SCHEMA },
        { name: 'ModelToolCalls', schema: MODEL_TOOL_CALLS_SCHEMA },
        { name: 'MemoryRecallRequest', schema: MEMORY_RECALL_REQUEST_SCHEMA },
        { name: 'MemoryRecallResult', schema: MEMORY_RECALL_RESULT_SCHEMA },
        { name: 'MemoryAppendRequest', schema: MEMORY_APPEND_REQUEST_SCHEMA }
      ]),
      limits: {
        maxNodeRuns: 0,
        maxWallTimeSeconds: 300
      }
    },
    instructions: {
      system: input.goal.trim(),
      guardrails: ['只能使用当前版本已确认可用的依赖。', '不得输出秘密或越权数据。']
    },
    pluginBindings: [],
    stateContract: {
      slots: [
        {
          id: MEMORY_RECALL_STATE_SLOT_ID,
          schemaRef: MEMORY_RECALL_RESULT_SCHEMA_REF,
          persistence: 'session'
        },
        {
          id: MEMORY_APPEND_STATE_SLOT_ID,
          schemaRef: MEMORY_APPEND_REQUEST_SCHEMA_REF,
          persistence: 'session'
        }
      ]
    },
    triggerContract: {
      triggers: [
        {
          id: 'manual',
          kind: 'manual',
          inputSchemaRef: '#/schemas/Request'
        }
      ]
    },
    executionRequirements: {
      maxWallTimeSeconds: 300,
      maxNodeRuns: 0,
      networkPolicy: 'denied',
      sandbox: input.sandbox
    },
    experience: {
      surfaces: [{ id: 'chat', kind: 'chat', title: localizedAssetField(input, 'name').trim() }]
    },
    evaluationPolicy: { requiredSuites: [] },
    observabilityPolicy: {
      traceLevel: 'node',
      logRetentionDays: 30,
      metrics: ['latency', 'tokens', 'cost']
    },
    dependencyRequirements: []
  });
}

export function hasEmployeeCallableTrigger(spec: AgentSpec): boolean {
  return spec.triggerContract.triggers.some(
    ({ kind }) => kind === 'conversation' || kind === 'manual' || kind === 'http'
  );
}

/** Repair legacy/imported drafts through the normal immutable release flow. */
export function ensureEmployeeCallableTrigger(spec: AgentSpec): AgentSpec {
  if (hasEmployeeCallableTrigger(spec)) return spec;
  return {
    ...spec,
    triggerContract: {
      ...spec.triggerContract,
      triggers: [
        ...spec.triggerContract.triggers,
        {
          id: 'manual',
          kind: 'manual',
          inputSchemaRef: spec.interface.inputSchemaRef
        }
      ]
    }
  };
}

export function createInitialWorkflowSpec(input: InitialWorkflowSpecInput): WorkflowSpec {
  return parseWorkflowSpec({
    apiVersion: WORKFLOW_API_VERSION,
    kind: WORKFLOW_KIND,
    metadata: {
      ...assetLocalization(input),
      key: normalizeAgentKey(input.key),
      name: assetLocalization(input).name ?? localizedAssetField(input, 'name').trim(),
      description: assetLocalization(input).description ?? input.goal.trim(),
      tags: [...new Set((input.tags ?? []).map((tag) => tag.trim()).filter(Boolean))]
    },
    interface: {
      inputSchemaRef: '#/schemas/Request',
      outputSchemaRef: '#/schemas/Response'
    },
    graph: {
      schemaVersion: WORKFLOW_SCHEMA_VERSION,
      entryNodeId: 'start',
      nodes: [createNode('Start', 'start', {}), createNode('End', 'end', {})],
      controlEdges: [
        {
          from: { nodeId: 'start', port: 'success' },
          to: { nodeId: 'end', port: 'control' }
        }
      ],
      schemas: structuredClone([
        { name: 'Request', schema: REQUEST_SCHEMA },
        { name: 'Response', schema: RESPONSE_SCHEMA },
        ...INITIAL_WORKFLOW_RUNTIME_SCHEMAS
      ]),
      limits: {
        maxNodeRuns: 0,
        maxWallTimeSeconds: 300
      }
    },
    pluginBindings: [],
    stateContract: {
      slots: [
        {
          id: MEMORY_RECALL_STATE_SLOT_ID,
          schemaRef: MEMORY_RECALL_RESULT_SCHEMA_REF,
          persistence: 'session'
        },
        {
          id: MEMORY_APPEND_STATE_SLOT_ID,
          schemaRef: MEMORY_APPEND_REQUEST_SCHEMA_REF,
          persistence: 'session'
        }
      ]
    },
    triggerContract: {
      triggers: [
        {
          id: 'manual',
          kind: 'manual',
          inputSchemaRef: '#/schemas/Request'
        }
      ]
    },
    executionRequirements: {
      maxWallTimeSeconds: 300,
      maxNodeRuns: 0,
      networkPolicy: 'denied',
      sandbox: input.sandbox
    },
    // Use the lifecycle service's executable structural validation by default.
    // Additional suites require an explicitly configured validation process.
    evaluationPolicy: { requiredSuites: [] },
    observabilityPolicy: {
      traceLevel: 'node',
      logRetentionDays: 30,
      metrics: ['latency', 'tokens', 'cost']
    },
    dependencyRequirements: []
  });
}

/**
 * Minimal guided workflow used by the visual editor and its fixtures:
 * Start → Prompt → End. Conversational Agents use AgentStep instead and
 * must not acquire Workflow-only node kinds through this helper.
 */
export function createGuidedWorkflowSpec(input: InitialWorkflowSpecInput): WorkflowSpec {
  const spec = createInitialWorkflowSpec(input);
  const prompt = createNode('Prompt', 'compose-answer', {
    prompt: { template: `${input.goal.trim()}\n\n{{start.request.question}}` }
  });
  const end = {
    ...spec.graph.nodes[1]!,
    inputs: [
      {
        name: 'result',
        schemaRef: spec.interface.outputSchemaRef,
        expression: {
          kind: 'object' as const,
          object: {
            fields: [
              {
                name: 'answer',
                value: {
                  kind: 'ref' as const,
                  ref: { reference: `${prompt.id}.text` }
                }
              }
            ]
          }
        }
      }
    ]
  };
  return parseWorkflowSpec({
    ...spec,
    graph: {
      ...spec.graph,
      nodes: [spec.graph.nodes[0], prompt, end],
      controlEdges: [
        {
          from: { nodeId: 'start', port: 'success' },
          to: { nodeId: prompt.id, port: 'control' }
        },
        {
          from: { nodeId: prompt.id, port: 'success' },
          to: { nodeId: 'end', port: 'control' }
        }
      ]
    }
  });
}

/**
 * Guided create emits the conversational Agent runtime shape:
 * Start → AgentStep → Output → End.
 *
 * The model step owns its stable task instruction. Its input mapping carries
 * the changing user message, so users do not need a separate Prompt node for
 * the usual case. Prompt remains available for reusable/deterministic template
 * composition inside an independently authored Workflow.
 */
export function createRunnableAgentSpec(input: RunnableAgentSpecInput): AgentSpec {
  const spec = createInitialAgentSpec(input);
  const dependencyId = normalizeModelDependencyID(input.modelCatalogId);
  const goal = input.goal.trim();
  const agentStep = {
    ...createNode('AgentStep', 'agent-step', {
      agentStep: {
        modelDependencyId: dependencyId,
        instructions: goal,
        tools: []
      }
    }),
    inputs: [
      {
        name: 'request',
        schemaRef: '#/schemas/ModelRequest',
        expression: {
          kind: 'object',
          object: {
            fields: [
              {
                name: 'model',
                value: stringLiteral(input.modelId.trim())
              },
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
                            { name: 'role', value: stringLiteral('user') },
                            {
                              name: 'content',
                              value: {
                                kind: 'ref',
                                ref: { reference: 'start.request.question' }
                              }
                            }
                          ]
                        }
                      }
                    ]
                  }
                }
              },
              {
                name: 'stream',
                value: {
                  kind: 'literal',
                  literal: { value: { kind: 'boolean', boolean: false } }
                }
              }
            ]
          }
        }
      }
    ],
    outputs: [{ name: 'response', schemaRef: '#/schemas/ModelResponse' }]
  } satisfies AgentNodeSpec;
  const responseExpression = {
    kind: 'object' as const,
    object: {
      fields: [
        {
          name: 'answer',
          value: {
            kind: 'ref' as const,
            ref: { reference: `${agentStep.id}.response.text` }
          }
        }
      ]
    }
  };
  const output = {
    ...createNode('Output', 'output', {}),
    inputs: [
      {
        name: 'result',
        schemaRef: '#/schemas/Response',
        expression: responseExpression
      }
    ],
    outputs: [{ name: 'result', schemaRef: '#/schemas/Response' }]
  } satisfies AgentNodeSpec;
  const end = {
    ...createNode('End', 'end', {}),
    inputs: [
      {
        name: 'result',
        schemaRef: '#/schemas/Response',
        expression: {
          kind: 'ref',
          ref: { reference: `${output.id}.result` }
        }
      }
    ]
  } satisfies AgentNodeSpec;
  return parseAgentSpec({
    ...spec,
    graph: {
      ...spec.graph,
      nodes: [spec.graph.nodes[0], agentStep, output, end],
      controlEdges: [
        {
          from: { nodeId: 'start', port: 'success' },
          to: { nodeId: agentStep.id, port: 'control' }
        },
        {
          from: { nodeId: agentStep.id, port: 'success' },
          to: { nodeId: output.id, port: 'control' }
        },
        {
          from: { nodeId: output.id, port: 'success' },
          to: { nodeId: end.id, port: 'control' }
        }
      ]
    },
    dependencyRequirements: [
      {
        id: dependencyId,
        kind: 'model',
        revisionDigest: input.modelRevisionDigest.trim()
      }
    ]
  });
}

export function createRunnableWorkflowSpec(input: RunnableWorkflowSpecInput): WorkflowSpec {
  const spec = createInitialWorkflowSpec(input);
  const dependencyId = normalizeModelDependencyID(input.modelCatalogId);
  const modelCall = {
    ...createNode('ModelCall', 'model-call', {
      modelCall: {
        modelDependencyId: dependencyId,
        instructions: input.goal.trim()
      }
    }),
    inputs: [
      {
        name: 'request',
        schemaRef: '#/schemas/ModelRequest',
        expression: {
          kind: 'object',
          object: {
            fields: [
              {
                name: 'model',
                value: stringLiteral(input.modelId.trim())
              },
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
                            { name: 'role', value: stringLiteral('user') },
                            {
                              name: 'content',
                              value: {
                                kind: 'ref',
                                ref: { reference: 'start.request.question' }
                              }
                            }
                          ]
                        }
                      }
                    ]
                  }
                }
              },
              {
                name: 'stream',
                value: {
                  kind: 'literal',
                  literal: { value: { kind: 'boolean', boolean: false } }
                }
              }
            ]
          }
        }
      }
    ],
    outputs: [{ name: 'response', schemaRef: '#/schemas/ModelResponse' }]
  } satisfies WorkflowNodeSpec;
  const output = {
    ...createNode('Output', 'output', {}),
    inputs: [
      {
        name: 'result',
        schemaRef: '#/schemas/Response',
        expression: {
          kind: 'object',
          object: {
            fields: [
              {
                name: 'answer',
                value: {
                  kind: 'ref',
                  ref: { reference: `${modelCall.id}.response.text` }
                }
              }
            ]
          }
        }
      }
    ],
    outputs: [{ name: 'result', schemaRef: '#/schemas/Response' }]
  } satisfies WorkflowNodeSpec;
  const end = {
    ...createNode('End', 'end', {}),
    inputs: [
      {
        name: 'result',
        schemaRef: '#/schemas/Response',
        expression: {
          kind: 'ref',
          ref: { reference: `${output.id}.result` }
        }
      }
    ]
  } satisfies WorkflowNodeSpec;
  return parseWorkflowSpec({
    ...spec,
    graph: {
      ...spec.graph,
      nodes: [spec.graph.nodes[0], modelCall, output, end],
      controlEdges: [
        {
          from: { nodeId: 'start', port: 'success' },
          to: { nodeId: modelCall.id, port: 'control' }
        },
        {
          from: { nodeId: modelCall.id, port: 'success' },
          to: { nodeId: output.id, port: 'control' }
        },
        {
          from: { nodeId: output.id, port: 'success' },
          to: { nodeId: end.id, port: 'control' }
        }
      ]
    },
    dependencyRequirements: [
      {
        id: dependencyId,
        kind: 'model',
        revisionDigest: input.modelRevisionDigest.trim()
      }
    ]
  });
}

function stringLiteral(value: string) {
  return {
    kind: 'literal' as const,
    literal: {
      value: {
        kind: 'string' as const,
        string: value
      }
    }
  };
}

function integerLiteral(value: number) {
  return {
    kind: 'literal' as const,
    literal: {
      value: {
        kind: 'integer' as const,
        integer: value
      }
    }
  };
}

function emptyObjectExpression(): Expression {
  return { kind: 'object', object: { fields: [] } };
}

function stringListExpression(): Expression {
  return { kind: 'array', array: { items: [] } };
}

function enterpriseRequestExpression(kind: NativeNodeKind): Expression {
  switch (kind) {
    case 'WebhookCall':
      return {
        kind: 'object',
        object: { fields: [{ name: 'body', value: emptyObjectExpression() }] }
      };
    case 'SendEmail':
      return {
        kind: 'object',
        object: {
          fields: [
            { name: 'to', value: stringListExpression() },
            { name: 'subject', value: stringLiteral('') },
            { name: 'body', value: stringLiteral('') }
          ]
        }
      };
    case 'SendMessage':
      return {
        kind: 'object',
        object: {
          fields: [
            { name: 'recipients', value: stringListExpression() },
            { name: 'content', value: stringLiteral('') }
          ]
        }
      };
    case 'DocumentOperation':
      return {
        kind: 'object',
        object: {
          fields: [
            { name: 'document_id', value: stringLiteral('') },
            { name: 'title', value: stringLiteral('') },
            { name: 'content', value: stringLiteral('') }
          ]
        }
      };
    case 'SpreadsheetOperation':
      return {
        kind: 'object',
        object: {
          fields: [
            { name: 'spreadsheet_id', value: stringLiteral('') },
            { name: 'range', value: stringLiteral('') },
            { name: 'rows', value: { kind: 'array', array: { items: [] } } }
          ]
        }
      };
    default:
      return emptyObjectExpression();
  }
}

function enterpriseRequestSchemaRef(kind: NativeNodeKind): string | undefined {
  switch (kind) {
    case 'WebhookCall':
      return WEBHOOK_REQUEST_SCHEMA_REF;
    case 'SendEmail':
      return EMAIL_REQUEST_SCHEMA_REF;
    case 'SendMessage':
      return MESSAGE_REQUEST_SCHEMA_REF;
    case 'DocumentOperation':
      return DOCUMENT_REQUEST_SCHEMA_REF;
    case 'SpreadsheetOperation':
      return SPREADSHEET_REQUEST_SCHEMA_REF;
    default:
      return undefined;
  }
}

export function createMemoryRecallRequestExpression(): InputBinding['expression'] {
  return {
    kind: 'object',
    object: {
      fields: [
        { name: 'query', value: stringLiteral('') },
        { name: 'top_k', value: integerLiteral(5) }
      ]
    }
  };
}

export function createMemoryAppendRequestExpression(): InputBinding['expression'] {
  return {
    kind: 'object',
    object: {
      fields: [
        { name: 'role', value: stringLiteral('user') },
        { name: 'content', value: stringLiteral('') }
      ]
    }
  };
}

export function isUnsetResponseExpression(expression: Expression) {
  if (expression.kind !== 'object' || expression.object.fields.length !== 1) return false;
  const field = expression.object.fields[0];
  const value =
    field?.value.kind === 'literal' && field.value.literal.value.kind === 'string'
      ? (field.value.literal.value.string ?? '').trim()
      : undefined;
  return Boolean(
    field?.name === 'answer' &&
    value !== undefined &&
    (value === '' || value === '工作流尚未配置回答节点。')
  );
}

export function isUnsetTransformExpression(expression: Expression) {
  return isUnsetResponseExpression(expression);
}

/**
 * Text/Json inputs default to an empty string literal: until the author picks
 * upstream content the node has nothing to operate on, which is the same
 * "unset" state Transform detects with its own placeholder shape.
 */
export function isUnsetValueInputExpression(expression: Expression) {
  if (expression.kind === 'literal' && expression.literal.value.kind === 'string') {
    return (expression.literal.value.string ?? '').trim() === '';
  }
  return isUnsetResponseExpression(expression);
}

// Model catalog ids are case-sensitive; lowercasing them here publishes a
// dependency the runtime can never resolve.
function normalizeModelDependencyID(value: string) {
  return value.trim();
}

export function createNode<K extends NativeNodeKind>(
  kind: K,
  id: string,
  config: NodeConfigByKind[K]
): Extract<NodeSpec, { kind: K }> {
  const node = {
    id,
    kind,
    kindVersion: NODE_KIND_VERSION,
    inputs: defaultInputs(kind),
    outputs: defaultOutputs(kind),
    failurePolicy: { mode: 'fail' },
    config
  };
  return node as unknown as Extract<NodeSpec, { kind: K }>;
}

export function createCatalogNode<K extends NativeNodeKind>(
  kind: K,
  id: string
): Extract<NodeSpec, { kind: K }> {
  return createNode(kind, id, defaultConfig(kind) as never);
}

function defaultInputs(kind: NativeNodeKind): InputBinding[] {
  const requestExpression: InputBinding['expression'] = {
    kind: 'object',
    object: {
      fields: [{ name: 'question', value: stringLiteral('') }]
    }
  };
  const responseExpression: InputBinding['expression'] = {
    kind: 'object',
    object: {
      fields: [{ name: 'answer', value: stringLiteral('') }]
    }
  };
  switch (kind) {
    case 'Input':
      return [
        {
          name: 'request',
          schemaRef: '#/schemas/Request',
          expression: requestExpression
        }
      ];
    case 'Output':
      return [
        {
          name: 'result',
          schemaRef: '#/schemas/Response',
          expression: responseExpression
        }
      ];
    case 'End':
      return [
        {
          name: 'result',
          schemaRef: '#/schemas/Response',
          expression: responseExpression
        }
      ];
    case 'MemoryWrite':
      return [
        {
          name: 'message',
          schemaRef: MEMORY_APPEND_REQUEST_SCHEMA_REF,
          expression: createMemoryAppendRequestExpression()
        }
      ];
    case 'MemoryRead':
      return [
        {
          name: 'request',
          schemaRef: MEMORY_RECALL_REQUEST_SCHEMA_REF,
          expression: createMemoryRecallRequestExpression()
        }
      ];
    case 'KnowledgeRetrieve':
      return [
        {
          name: 'query',
          schemaRef: '#/schemas/Text',
          expression: stringLiteral('')
        }
      ];
    case 'MessageReply':
      return [
        {
          name: 'content',
          schemaRef: '#/schemas/Text',
          expression: stringLiteral('')
        }
      ];
    case 'ModelCall':
    case 'AgentStep':
      return [
        {
          name: 'prompt',
          schemaRef: '#/schemas/Text',
          expression: stringLiteral('')
        }
      ];
    case 'WebhookCall':
    case 'SendEmail':
    case 'SendMessage':
    case 'DocumentOperation':
    case 'SpreadsheetOperation':
      return [
        {
          name: 'request',
          schemaRef: enterpriseRequestSchemaRef(kind)!,
          expression: enterpriseRequestExpression(kind)
        }
      ];
    default:
      return [];
  }
}

function defaultOutputs(kind: NativeNodeKind): OutputPort[] {
  switch (kind) {
    case 'Start':
    case 'Input':
      return [{ name: 'request', schemaRef: '#/schemas/Request' }];
    case 'Output':
      return [{ name: 'result', schemaRef: '#/schemas/Response' }];
    case 'Prompt':
      return [{ name: 'text', schemaRef: '#/schemas/Text' }];
    case 'Text':
      return [{ name: 'result', schemaRef: '#/schemas/Text' }];
    case 'Json':
      return [{ name: 'result', schemaRef: '#/schemas/JsonObject' }];
    case 'MessageReply':
      return [{ name: 'content', schemaRef: '#/schemas/Text' }];
    case 'AuthorizationProbe':
      return [{ name: 'result', schemaRef: '#/schemas/Response' }];
    case 'ModelCall':
    case 'AgentStep':
      return [{ name: 'response', schemaRef: '#/schemas/ModelResponse' }];
    case 'MemoryRead':
      return [{ name: 'result', schemaRef: MEMORY_RECALL_RESULT_SCHEMA_REF }];
    case 'VariableAggregator':
      return [{ name: 'aggregated-1', schemaRef: '#/schemas/Text' }];
    case 'IntentDetector':
      return [
        { name: 'intent', schemaRef: '#/schemas/Text' },
        { name: 'text', schemaRef: '#/schemas/Text' }
      ];
    case 'WebhookCall':
    case 'SendEmail':
    case 'SendMessage':
    case 'DocumentOperation':
    case 'SpreadsheetOperation':
      return [{ name: 'result', schemaRef: ENTERPRISE_ACTION_RESULT_SCHEMA_REF }];
    case 'End':
    case 'Condition':
    case 'Router':
    case 'Loop':
    case 'Batch':
    case 'Parallel':
    case 'Join':
    case 'MemoryWrite':
    case 'HumanApproval':
    case 'Question':
    case 'Wait':
    case 'Schedule':
    case 'EventReceive':
    case 'Checkpoint':
    case 'Compensate':
    case 'ToolLoop':
    case 'Break':
    case 'Continue':
      return [];
    default:
      return [{ name: 'result', schemaRef: '#/schemas/Response' }];
  }
}

export function ensureWorkflowRuntimeSchemas(spec: WorkflowSpec): WorkflowSpec {
  const next = structuredClone(spec);
  const nodeKinds = new Set(next.graph.nodes.map(({ kind }) => kind));
  const requiredSchemaNames = new Set<string>();
  if (nodeKinds.has('Prompt') || nodeKinds.has('ModelCall') || nodeKinds.has('KnowledgeRetrieve')) {
    requiredSchemaNames.add('Text');
  }
  if (nodeKinds.has('VariableAggregator') || nodeKinds.has('IntentDetector')) {
    requiredSchemaNames.add('Text');
  }
  if (nodeKinds.has('Text')) {
    requiredSchemaNames.add('Text');
  }
  if (nodeKinds.has('MessageReply')) {
    requiredSchemaNames.add('Text');
  }
  if (nodeKinds.has('Json')) {
    requiredSchemaNames.add('JsonObject');
  }
  if (nodeKinds.has('ModelCall')) {
    requiredSchemaNames.add('ModelRequest');
    requiredSchemaNames.add('ModelResponse');
    requiredSchemaNames.add('ModelToolCalls');
  }
  if (nodeKinds.has('MemoryRead')) {
    requiredSchemaNames.add('MemoryRecallRequest');
    requiredSchemaNames.add('MemoryRecallResult');
  }
  if (nodeKinds.has('MemoryWrite')) {
    requiredSchemaNames.add('MemoryAppendRequest');
  }
  if (nodeKinds.has('WebhookCall')) requiredSchemaNames.add('WebhookRequest');
  if (nodeKinds.has('SendEmail')) requiredSchemaNames.add('EmailRequest');
  if (nodeKinds.has('SendMessage')) requiredSchemaNames.add('MessageRequest');
  if (nodeKinds.has('DocumentOperation')) requiredSchemaNames.add('DocumentRequest');
  if (nodeKinds.has('SpreadsheetOperation')) requiredSchemaNames.add('SpreadsheetRequest');
  if (
    nodeKinds.has('WebhookCall') ||
    nodeKinds.has('SendEmail') ||
    nodeKinds.has('SendMessage') ||
    nodeKinds.has('DocumentOperation') ||
    nodeKinds.has('SpreadsheetOperation')
  ) {
    requiredSchemaNames.add('EnterpriseActionResult');
  }

  let changed = false;
  const schemas = [...next.graph.schemas];
  const schemasToCanonicalize = new Set([
    ...requiredSchemaNames,
    ...schemas
      .map(({ name }) => name)
      .filter((name) => PROTECTED_WORKFLOW_SCHEMA_NAME_SET.has(name))
  ]);
  for (const name of schemasToCanonicalize) {
    const requiredSchema = WORKFLOW_RUNTIME_SCHEMA_BY_NAME.get(name);
    if (!requiredSchema) throw new Error(`缺少工作流运行时 Schema 定义：${name}`);
    const existingIndex = schemas.findIndex((schema) => schema.name === name);
    if (existingIndex >= 0) {
      const existingSchema = schemas[existingIndex]!;
      if (sameValueSchema(existingSchema.schema, requiredSchema)) continue;
      schemas[existingIndex] = { name, schema: structuredClone(requiredSchema) };
      changed = true;
      continue;
    }
    schemas.push({ name, schema: structuredClone(requiredSchema) });
    changed = true;
  }

  const schemaByReference = new Map<string, ValueSchema>(
    schemas.map(({ name, schema }) => [`#/schemas/${name}`, schema] as const)
  );
  const modelReferenceMigrations = new Map<string, string>();

  for (const node of next.graph.nodes) {
    if (node.kind !== 'ModelCall') continue;
    if (node.outputs.length !== 1) {
      throw new Error(`模型调用节点「${node.id}」的历史输出无法安全迁移`);
    }
    const output = node.outputs[0]!;
    if (output.schemaRef === '#/schemas/ModelResponse') continue;
    const legacyPath = safeLegacyModelTextPath(schemaByReference.get(output.schemaRef));
    if (!legacyPath) {
      throw new Error(`模型调用节点「${node.id}」的历史输出无法安全迁移`);
    }
    const outputReference = `${node.id}.${output.name}`;
    const legacyReference = [outputReference, ...legacyPath].join('.');
    modelReferenceMigrations.set(legacyReference, `${outputReference}.text`);
    output.schemaRef = '#/schemas/ModelResponse';
    changed = true;
  }

  const hasMemoryRead = next.graph.nodes.some(({ kind }) => kind === 'MemoryRead');
  const hasMemoryWrite = next.graph.nodes.some(({ kind }) => kind === 'MemoryWrite');

  for (const node of next.graph.nodes) {
    if (node.kind === 'MemoryRead') {
      if (node.inputs.length > 1 || node.outputs.length > 1) {
        throw new Error(`记忆读取节点「${node.id}」的历史端口无法安全迁移`);
      }
      const inputExpression = node.inputs[0]?.expression ?? createMemoryRecallRequestExpression();
      const canonicalInputs = [
        {
          name: 'request',
          schemaRef: MEMORY_RECALL_REQUEST_SCHEMA_REF,
          expression: inputExpression
        }
      ];
      const canonicalOutputs = [{ name: 'result', schemaRef: MEMORY_RECALL_RESULT_SCHEMA_REF }];
      if (
        node.config.memoryRead.stateSlotId !== MEMORY_RECALL_STATE_SLOT_ID ||
        JSON.stringify(node.inputs) !== JSON.stringify(canonicalInputs) ||
        JSON.stringify(node.outputs) !== JSON.stringify(canonicalOutputs)
      ) {
        node.config.memoryRead.stateSlotId = MEMORY_RECALL_STATE_SLOT_ID;
        node.inputs = canonicalInputs;
        node.outputs = canonicalOutputs;
        changed = true;
      }
    }
    if (node.kind === 'MemoryWrite') {
      if (node.inputs.length > 1 || node.outputs.length > 0) {
        throw new Error(`记忆写入节点「${node.id}」的历史端口无法安全迁移`);
      }
      const inputExpression = node.inputs[0]?.expression ?? createMemoryAppendRequestExpression();
      const canonicalInputs = [
        {
          name: 'message',
          schemaRef: MEMORY_APPEND_REQUEST_SCHEMA_REF,
          expression: inputExpression
        }
      ];
      if (
        node.config.memoryWrite.stateSlotId !== MEMORY_APPEND_STATE_SLOT_ID ||
        JSON.stringify(node.inputs) !== JSON.stringify(canonicalInputs)
      ) {
        node.config.memoryWrite.stateSlotId = MEMORY_APPEND_STATE_SLOT_ID;
        node.inputs = canonicalInputs;
        changed = true;
      }
    }
  }

  if (modelReferenceMigrations.size > 0) {
    next.graph.nodes = next.graph.nodes.map((node) =>
      rewriteLegacyModelOutputReferences(node, modelReferenceMigrations)
    );
  }

  if (repairUnsetWorkflowEndBindings(next, schemaByReference)) {
    changed = true;
  }

  const requiredMemorySlots = [
    ...(hasMemoryRead
      ? [
          {
            id: MEMORY_RECALL_STATE_SLOT_ID,
            schemaRef: MEMORY_RECALL_RESULT_SCHEMA_REF,
            persistence: 'session' as const
          }
        ]
      : []),
    ...(hasMemoryWrite
      ? [
          {
            id: MEMORY_APPEND_STATE_SLOT_ID,
            schemaRef: MEMORY_APPEND_REQUEST_SCHEMA_REF,
            persistence: 'session' as const
          }
        ]
      : [])
  ];
  const stateSlots = [...next.stateContract.slots];
  for (const requiredSlot of requiredMemorySlots) {
    const index = stateSlots.findIndex(({ id }) => id === requiredSlot.id);
    if (index < 0) {
      stateSlots.push(requiredSlot);
      changed = true;
      continue;
    }
    const current = stateSlots[index]!;
    if (
      current.schemaRef !== requiredSlot.schemaRef ||
      current.persistence !== requiredSlot.persistence
    ) {
      stateSlots[index] = requiredSlot;
      changed = true;
    }
  }
  if (!changed) return spec;
  return parseWorkflowSpec({
    ...next,
    graph: {
      ...next.graph,
      schemas
    },
    stateContract: {
      ...next.stateContract,
      slots: stateSlots
    }
  });
}

function repairUnsetWorkflowEndBindings(
  spec: WorkflowSpec,
  schemas: ReadonlyMap<string, ValueSchema>
) {
  let changed = false;
  const nodes = new Map(spec.graph.nodes.map((node) => [node.id, node] as const));
  for (const end of spec.graph.nodes) {
    if (end.kind !== 'End') continue;
    const currentInput = end.inputs[0];
    if (
      end.inputs.length > 1 ||
      (currentInput !== undefined && !isUnsetResponseExpression(currentInput.expression))
    ) {
      continue;
    }
    const incoming = spec.graph.controlEdges.filter(
      ({ to }) => to.nodeId === end.id && to.port === 'control'
    );
    if (incoming.length !== 1) continue;
    const source = nodes.get(incoming[0]!.from.nodeId);
    if (!source) continue;
    const expression = uniqueWorkflowOutputExpression(
      source,
      spec.interface.outputSchemaRef,
      schemas
    );
    if (!expression) continue;
    end.inputs = [
      {
        name: currentInput?.name || 'result',
        schemaRef: spec.interface.outputSchemaRef,
        expression
      }
    ];
    changed = true;
  }
  return changed;
}

function uniqueWorkflowOutputExpression(
  source: WorkflowNodeSpec,
  targetSchemaRef: string,
  schemas: ReadonlyMap<string, ValueSchema>
): Expression | undefined {
  const exact = source.outputs.filter(({ schemaRef }) => schemaRef === targetSchemaRef);
  if (exact.length === 1) {
    return { kind: 'ref', ref: { reference: `${source.id}.${exact[0]!.name}` } };
  }
  if (exact.length > 1) return undefined;

  const target = schemas.get(targetSchemaRef);
  if (target?.type !== 'object' || target.required.length !== 1) return undefined;
  const fieldName = target.required[0]!;
  const fieldSchema = target.properties.find(({ name }) => name === fieldName)?.schema;
  if (!fieldSchema) return undefined;
  const references = source.outputs.flatMap((output) => {
    const outputSchema = schemas.get(output.schemaRef);
    return outputSchema
      ? compatibleScalarReferences(outputSchema, fieldSchema, `${source.id}.${output.name}`)
      : [];
  });
  if (references.length !== 1) return undefined;
  return {
    kind: 'object',
    object: {
      fields: [
        {
          name: fieldName,
          value: { kind: 'ref', ref: { reference: references[0]! } }
        }
      ]
    }
  };
}

function compatibleScalarReferences(
  actual: ValueSchema,
  expected: ValueSchema,
  reference: string
): string[] {
  if (
    actual.type === expected.type &&
    actual.type !== 'object' &&
    actual.type !== 'array' &&
    (!expected.format || !actual.format || expected.format === actual.format)
  ) {
    return [reference];
  }
  if (actual.type !== 'object') return [];
  return actual.properties.flatMap(({ name, schema }) =>
    compatibleScalarReferences(schema, expected, `${reference}.${name}`)
  );
}

function safeLegacyModelTextPath(schema: ValueSchema | undefined): string[] | undefined {
  if (!schema) return undefined;
  if (schema.type === 'string') return [];
  if (schema.type !== 'object' || schema.properties.length !== 1) return undefined;
  const property = schema.properties[0];
  return property?.schema.type === 'string' ? [property.name] : undefined;
}

function rewriteLegacyModelOutputReferences(
  source: WorkflowNodeSpec,
  migrations: ReadonlyMap<string, string>
): WorkflowNodeSpec {
  const node = structuredClone(source);
  node.inputs = node.inputs.map((input) => ({
    ...input,
    expression: rewriteLegacyModelExpression(input.expression, migrations)
  }));

  switch (node.kind) {
    case 'Prompt':
      node.config.prompt.template = rewriteLegacyModelPrompt(
        node.config.prompt.template,
        migrations
      );
      break;
    case 'Transform':
      node.config.transform.expression = rewriteLegacyModelExpression(
        node.config.transform.expression,
        migrations
      );
      break;
    case 'Text':
      node.config.text.input = rewriteLegacyModelExpression(node.config.text.input, migrations);
      break;
    case 'Json':
      node.config.json.input = rewriteLegacyModelExpression(node.config.json.input, migrations);
      break;
    case 'Condition':
      node.config.condition.branches = node.config.condition.branches.map((branch) => ({
        ...branch,
        predicate: rewriteLegacyModelExpression(branch.predicate, migrations)
      }));
      break;
    case 'Router':
      node.config.router.routes = node.config.router.routes.map((route) => ({
        ...route,
        predicate: rewriteLegacyModelExpression(route.predicate, migrations)
      }));
      break;
    case 'Loop':
      node.config.loop.collection = rewriteLegacyModelExpression(
        node.config.loop.collection,
        migrations
      );
      node.config.loop.itemKey = rewriteLegacyModelExpression(node.config.loop.itemKey, migrations);
      node.config.loop.aggregations = node.config.loop.aggregations.map((aggregation) => ({
        ...aggregation,
        sourceReference: migrations.get(aggregation.sourceReference) ?? aggregation.sourceReference
      }));
      break;
    case 'Batch':
      node.config.batch.collection = rewriteLegacyModelExpression(
        node.config.batch.collection,
        migrations
      );
      node.config.batch.aggregations = node.config.batch.aggregations.map((aggregation) => ({
        ...aggregation,
        sourceReference: migrations.get(aggregation.sourceReference) ?? aggregation.sourceReference
      }));
      break;
    case 'ToolLoop':
      node.config.toolLoop.toolCalls = rewriteLegacyModelExpression(
        node.config.toolLoop.toolCalls,
        migrations
      );
      break;
    case 'VariableAggregator':
      node.config.variableAggregator.groups = node.config.variableAggregator.groups.map(
        (group) => ({
          ...group,
          sources: group.sources.map(
            (sourceReference) => migrations.get(sourceReference) ?? sourceReference
          )
        })
      );
      break;
    case 'Join':
      node.config.join.merges = node.config.join.merges.map((merge) => ({
        ...merge,
        sources: merge.sources.map((sourceReference) => ({
          ...sourceReference,
          sourceReference:
            migrations.get(sourceReference.sourceReference) ?? sourceReference.sourceReference
        }))
      }));
      break;
    case 'ArtifactExecution':
      node.config.artifactExecution.configuration = node.config.artifactExecution.configuration.map(
        (binding) =>
          binding.value
            ? {
                ...binding,
                value: rewriteLegacyModelExpression(binding.value, migrations)
              }
            : binding
      );
      break;
  }
  return node;
}

function rewriteLegacyModelExpression(
  expression: Expression,
  migrations: ReadonlyMap<string, string>
): Expression {
  switch (expression.kind) {
    case 'literal':
      return expression;
    case 'ref':
      return {
        ...expression,
        ref: {
          ...expression.ref,
          reference: migrations.get(expression.ref.reference) ?? expression.ref.reference
        }
      };
    case 'object':
      return {
        ...expression,
        object: {
          ...expression.object,
          fields: expression.object.fields.map((field) => ({
            ...field,
            value: rewriteLegacyModelExpression(field.value, migrations)
          }))
        }
      };
    case 'array':
      return {
        ...expression,
        array: {
          ...expression.array,
          items: expression.array.items.map((item) =>
            rewriteLegacyModelExpression(item, migrations)
          )
        }
      };
    case 'select': {
      if (expression.select.source.kind === 'ref') {
        const selectedReference = [
          expression.select.source.ref.reference,
          ...expression.select.path
        ].join('.');
        const migratedReference = migrations.get(selectedReference);
        if (migratedReference) {
          return { kind: 'ref', ref: { reference: migratedReference } };
        }
      }
      return {
        ...expression,
        select: {
          ...expression.select,
          source: rewriteLegacyModelExpression(expression.select.source, migrations)
        }
      };
    }
    case 'coalesce':
      return {
        ...expression,
        coalesce: {
          ...expression.coalesce,
          values: expression.coalesce.values.map((value) =>
            rewriteLegacyModelExpression(value, migrations)
          )
        }
      };
    case 'compare':
      return {
        ...expression,
        compare: {
          ...expression.compare,
          left: rewriteLegacyModelExpression(expression.compare.left, migrations),
          right: rewriteLegacyModelExpression(expression.compare.right, migrations)
        }
      };
    case 'boolean':
      return {
        ...expression,
        boolean: {
          ...expression.boolean,
          operands: expression.boolean.operands.map((operand) =>
            rewriteLegacyModelExpression(operand, migrations)
          )
        }
      };
    case 'map':
      return {
        ...expression,
        map: {
          ...expression.map,
          source: rewriteLegacyModelExpression(expression.map.source, migrations),
          value: rewriteLegacyModelExpression(expression.map.value, migrations)
        }
      };
  }
}

function rewriteLegacyModelPrompt(
  template: string,
  migrations: ReadonlyMap<string, string>
): string {
  return template.replace(/\{\{([^{}]+)\}\}/g, (placeholder, content: string) => {
    const reference = content.trim();
    const migrated = migrations.get(reference);
    return migrated ? placeholder.replace(reference, migrated) : placeholder;
  });
}

function sameValueSchema(left: ValueSchema, right: ValueSchema): boolean {
  return JSON.stringify(normalizeValueSchema(left)) === JSON.stringify(normalizeValueSchema(right));
}

function normalizeValueSchema(schema: ValueSchema): ValueSchema {
  return {
    type: schema.type,
    ...(schema.nullable ? { nullable: true } : {}),
    ...(schema.format ? { format: schema.format } : {}),
    enum: [...schema.enum].sort((left, right) =>
      JSON.stringify(left).localeCompare(JSON.stringify(right), 'en-US')
    ),
    properties: [...schema.properties]
      .sort((left, right) => left.name.localeCompare(right.name, 'en-US'))
      .map((property) => ({
        name: property.name,
        schema: normalizeValueSchema(property.schema)
      })),
    required: [...schema.required].sort((left, right) => left.localeCompare(right, 'en-US')),
    ...(schema.items ? { items: normalizeValueSchema(schema.items) } : {})
  };
}

function defaultConfig(kind: NativeNodeKind): NodeConfigByKind[NativeNodeKind] {
  switch (kind) {
    case 'Prompt':
      return { prompt: { template: PROMPT_TEMPLATE_PLACEHOLDER } };
    case 'ModelCall':
      return { modelCall: { modelDependencyId: 'model-unresolved' } };
    case 'AgentStep':
      return {
        agentStep: {
          modelDependencyId: 'model-unresolved',
          instructions: '根据上游输入完成任务；必要时使用已授权插件，并返回清晰、可核验的结果。',
          tools: []
        }
      };
    case 'Transform':
      return {
        transform: {
          expression: {
            kind: 'object',
            object: {
              fields: [{ name: 'answer', value: stringLiteral('') }]
            }
          }
        }
      };
    case 'Text':
      return { text: { input: stringLiteral(''), op: 'trim' } };
    case 'Json':
      return {
        json: { input: stringLiteral(''), op: 'parse', schema: JSON_OBJECT_SCHEMA }
      };
    case 'Condition':
      return {
        condition: {
          selectionMode: 'firstMatch',
          branches: [
            {
              name: 'if',
              predicate: {
                kind: 'literal',
                literal: { value: { kind: 'boolean', boolean: false } }
              }
            }
          ],
          defaultPort: 'else'
        }
      };
    case 'Router':
      return {
        router: {
          selectionMode: 'firstMatch',
          routes: [
            {
              name: 'route-1',
              predicate: {
                kind: 'literal',
                literal: { value: { kind: 'boolean', boolean: false } }
              }
            }
          ],
          defaultPort: 'default'
        }
      };
    case 'Loop':
      return {
        loop: {
          collection: {
            kind: 'array',
            array: { items: [] }
          },
          itemName: 'item',
          itemKey: { kind: 'ref', ref: { reference: 'item' } },
          maxIterations: 0,
          maxConcurrency: 1,
          aggregations: []
        }
      };
    case 'Batch':
      return {
        batch: {
          collection: {
            kind: 'array',
            array: { items: [] }
          },
          itemName: 'items',
          batchSize: 10,
          maxBatches: 0,
          aggregations: []
        }
      };
    case 'ToolLoop':
      return {
        toolLoop: {
          maxTurns: 0,
          toolCalls: {
            kind: 'array',
            array: { items: [] }
          }
        }
      };
    case 'VariableAggregator':
      return {
        variableAggregator: {
          groups: [{ outputName: 'aggregated-1', sources: ['node-unresolved.output'] }]
        }
      };
    case 'IntentDetector':
      return {
        intentDetector: {
          modelDependencyId: 'model-unresolved',
          intents: [
            { name: 'refund', description: '客户要求退款', examples: ['我要退款', '申请退款'] },
            { name: 'complaint', description: '客户投诉服务问题', examples: ['我要投诉'] }
          ],
          defaultPort: 'other'
        }
      };
    case 'Parallel':
      return {
        parallel: {
          branches: ['branch-1', 'branch-2'],
          joinNodeId: 'join-unresolved'
        }
      };
    case 'Join':
      return {
        join: {
          sourceNodeId: 'parallel-unresolved',
          mode: 'all',
          branches: [],
          merges: []
        }
      };
    case 'PluginCall':
      return {
        pluginCall: {
          pluginBindingId: 'plugin-unresolved',
          operation: 'invoke'
        }
      };
    case 'WebhookCall':
      return {
        enterpriseAction: {
          setupMode: 'direct',
          endpoint: '',
          method: 'POST',
          operation: 'request'
        }
      };
    case 'SendEmail':
      return {
        enterpriseAction: {
          setupMode: 'connection',
          connectionId: 'connection-unresolved',
          operation: 'send-email'
        }
      };
    case 'SendMessage':
      return {
        enterpriseAction: {
          setupMode: 'connection',
          connectionId: 'connection-unresolved',
          operation: 'send-message'
        }
      };
    case 'DocumentOperation':
      return {
        enterpriseAction: {
          setupMode: 'connection',
          connectionId: 'connection-unresolved',
          operation: 'create-document'
        }
      };
    case 'SpreadsheetOperation':
      return {
        enterpriseAction: {
          setupMode: 'connection',
          connectionId: 'connection-unresolved',
          operation: 'append-rows'
        }
      };
    case 'KnowledgeRetrieve':
      return {
        knowledgeRetrieve: {
          pluginBindingId: 'knowledge-unresolved',
          operation: 'retrieve'
        }
      };
    case 'AuthorizationProbe':
      return { authorizationProbe: { scenario: 'allow' } };
    case 'MemoryRead':
      return { memoryRead: { stateSlotId: MEMORY_RECALL_STATE_SLOT_ID } };
    case 'MemoryWrite':
      return { memoryWrite: { stateSlotId: MEMORY_APPEND_STATE_SLOT_ID } };
    case 'AgentCall':
      return {
        agentCall: {
          agentDependencyId: 'agent-unresolved',
          mode: 'synchronous'
        }
      };
    case 'SubWorkflow':
      return {
        subWorkflow: {
          workflowDependencyId: 'workflow-unresolved',
          mode: 'synchronous'
        }
      };
    case 'HumanApproval':
      return {
        humanApproval: {
          policyRef: TENANT_APPROVAL_POLICY_REF,
          approverUserIds: [],
          approvalMode: 'any',
          timeoutSeconds: 3600
        }
      };
    case 'Question':
      return {
        question: {
          question: {
            kind: 'literal',
            literal: { value: { kind: 'string', string: '' } }
          },
          options: [],
          timeoutSeconds: 3600
        }
      };
    case 'Wait':
      return { wait: { durationSeconds: 60, timeoutSeconds: 3600 } };
    case 'Schedule':
      return { schedule: { cron: '0 * * * *', timezone: 'Asia/Shanghai' } };
    case 'EventReceive':
      return {
        eventReceive: {
          eventType: 'event-unresolved',
          timeoutSeconds: 3600
        }
      };
    case 'Checkpoint':
      return { checkpoint: { name: idFromKind(kind) } };
    case 'Compensate':
      return { compensate: { targetNodeId: 'node-unresolved' } };
    case 'ArtifactExecution':
      return {
        artifactExecution: {
          artifactDependencyId: 'artifact-unresolved',
          serviceName: 'api',
          configuration: []
        }
      };
    default:
      return {};
  }
}

function normalizeAgentKey(value: string) {
  const normalized = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63);
  return normalized || 'agent';
}

function idFromKind(kind: NativeNodeKind) {
  return kind.replace(/[A-Z]/g, (letter, index) =>
    index === 0 ? letter.toLowerCase() : `-${letter.toLowerCase()}`
  );
}
