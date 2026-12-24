import type {
  ControlEdge,
  Expression,
  ValueSchema,
  WorkflowNodeSpec,
  WorkflowSpec
} from '@keeco/contracts/graph-definition';
import { createCatalogNode, TENANT_APPROVAL_POLICY_REF } from './agentDraftFactory';

export const UCP_DAP_AUTHORIZATION_MATERIAL_KEY = 'ucp-dap-authorization' as const;
// Plugin requirements are resolved by their immutable definition key.
// Keep this value aligned with backend/internal/platform/ucpdap.PluginKey;
// a human-friendly alias cannot be used here because dependency pinning is
// intentionally exact and fails closed.
export const UCP_DAP_PLUGIN_DEPENDENCY_ID = 'ucp_dap_history';
export const UCP_DAP_PLUGIN_BINDING_ID = 'native-ucp-dap-history';
export const UCP_DAP_OPERATIONS = ['history_prepare', 'history_execute', 'history_deny'] as const;

export interface UCPDAPAuthorizationRecipeOptions {
  definitionRevisionDigest: string;
  approverUserId: string;
}

export interface UCPDAPAuthorizationRecipe {
  nodes: WorkflowNodeSpec[];
  controlEdges: ControlEdge[];
  entryNodeId: string;
  exitNodeId: string;
  schemas: WorkflowSpec['graph']['schemas'];
  pluginBinding: WorkflowSpec['pluginBindings'][number];
  dependencyRequirement: WorkflowSpec['dependencyRequirements'][number];
}

const stringSchema = (values: string[] = []): ValueSchema => ({
  type: 'string',
  enum: values.map((string) => ({ kind: 'string', string })),
  properties: [],
  required: []
});

const booleanSchema = (nullable = false): ValueSchema => ({
  type: 'boolean',
  nullable,
  enum: [],
  properties: [],
  required: []
});

const integerSchema = (): ValueSchema => ({
  type: 'integer',
  enum: [],
  properties: [],
  required: []
});

const nullableStringSchema = (): ValueSchema => ({
  ...stringSchema(),
  nullable: true
});

const stringArraySchema = (): ValueSchema => ({
  type: 'array',
  enum: [],
  properties: [],
  required: [],
  items: stringSchema()
});

const objectSchema = (properties: ValueSchema['properties'], required: string[]): ValueSchema => ({
  type: 'object',
  enum: [],
  properties,
  required
});

const intentSupplementSchema = objectSchema(
  [
    { name: 'intent', schema: stringSchema() },
    { name: 'topics', schema: stringArraySchema() },
    { name: 'dataCategories', schema: stringArraySchema() },
    { name: 'containsFinancialData', schema: booleanSchema() },
    { name: 'containsHealthData', schema: booleanSchema() },
    { name: 'containsIdentitySecret', schema: booleanSchema() },
    { name: 'signal', schema: stringSchema(['allow', 'review', 'protect']) },
    { name: 'confidence', schema: { ...integerSchema(), type: 'number' } }
  ],
  []
);

export const UCP_DAP_WORKFLOW_SCHEMAS: WorkflowSpec['graph']['schemas'] = [
  {
    name: 'UCPDAPPrepareRequest',
    schema: objectSchema(
      [
        { name: 'message', schema: stringSchema() },
        { name: 'sources', schema: stringArraySchema() },
        { name: 'maxRecords', schema: integerSchema() },
        { name: 'intentSupplement', schema: intentSupplementSchema }
      ],
      ['message']
    )
  },
  {
    name: 'UCPDAPPrepareResult',
    schema: objectSchema(
      [
        { name: 'status', schema: stringSchema(['allowed', 'approval_required', 'denied']) },
        { name: 'requestId', schema: stringSchema() },
        { name: 'approvalId', schema: nullableStringSchema() },
        { name: 'riskLevel', schema: stringSchema(['normal', 'sensitive', 'high']) },
        { name: 'policySource', schema: stringSchema() },
        { name: 'policyVersion', schema: stringSchema() },
        { name: 'reasonCodes', schema: stringArraySchema() },
        {
          name: 'authorizationSandbox',
          schema: objectSchema(
            [
              { name: 'topics', schema: stringArraySchema() },
              { name: 'sources', schema: stringArraySchema() },
              { name: 'allowedActions', schema: stringArraySchema() },
              { name: 'maxRecords', schema: integerSchema() },
              { name: 'ttlSeconds', schema: integerSchema() },
              {
                name: 'maxSensitivity',
                schema: stringSchema(['normal', 'sensitive', 'high'])
              },
              { name: 'exclusions', schema: stringArraySchema() }
            ],
            [
              'topics',
              'sources',
              'allowedActions',
              'maxRecords',
              'ttlSeconds',
              'maxSensitivity',
              'exclusions'
            ]
          )
        }
      ],
      [
        'status',
        'requestId',
        'approvalId',
        'riskLevel',
        'policySource',
        'policyVersion',
        'reasonCodes',
        'authorizationSandbox'
      ]
    )
  },
  {
    name: 'UCPDAPExecuteRequest',
    schema: objectSchema(
      [
        { name: 'requestId', schema: nullableStringSchema() },
        { name: 'approvalId', schema: nullableStringSchema() },
        { name: 'approved', schema: booleanSchema(true) }
      ],
      []
    )
  },
  {
    name: 'UCPDAPAuthorizationResult',
    schema: objectSchema(
      [
        { name: 'outcome', schema: stringSchema(['completed', 'denied']) },
        { name: 'requestId', schema: stringSchema() },
        { name: 'riskLevel', schema: stringSchema(['normal', 'sensitive', 'high']) },
        {
          name: 'records',
          schema: {
            type: 'array',
            enum: [],
            properties: [],
            required: [],
            items: objectSchema(
              [
                { name: 'id', schema: stringSchema() },
                { name: 'source', schema: stringSchema() },
                { name: 'topics', schema: stringArraySchema() },
                { name: 'sensitivity', schema: stringSchema(['normal', 'sensitive', 'high']) },
                { name: 'summary', schema: stringSchema() },
                { name: 'content', schema: stringSchema() }
              ],
              ['id', 'source', 'topics', 'sensitivity', 'summary', 'content']
            )
          }
        },
        {
          name: 'providerGuardReport',
          schema: objectSchema(
            [
              { name: 'returnedRecords', schema: integerSchema() },
              { name: 'allowedRecords', schema: integerSchema() },
              { name: 'blockedRecords', schema: integerSchema() },
              { name: 'exceededScope', schema: booleanSchema() }
            ],
            ['returnedRecords', 'allowedRecords', 'blockedRecords', 'exceededScope']
          )
        },
        { name: 'grantId', schema: nullableStringSchema() },
        { name: 'auditId', schema: nullableStringSchema() }
      ],
      ['outcome', 'requestId', 'riskLevel', 'records', 'providerGuardReport', 'grantId', 'auditId']
    )
  }
];

function literalString(value: string): Expression {
  return { kind: 'literal', literal: { value: { kind: 'string', string: value } } };
}

function literalBoolean(value: boolean): Expression {
  return { kind: 'literal', literal: { value: { kind: 'boolean', boolean: value } } };
}

function literalNull(): Expression {
  return { kind: 'literal', literal: { value: { kind: 'null' } } };
}

function reference(value: string): Expression {
  return { kind: 'ref', ref: { reference: value } };
}

function object(fields: Array<{ name: string; value: Expression }>): Expression {
  return { kind: 'object', object: { fields } };
}

function compare(referenceValue: string, expected: string): Expression {
  return {
    kind: 'compare',
    compare: {
      operator: 'eq',
      left: reference(referenceValue),
      right: literalString(expected)
    }
  };
}

function edge(fromNode: string, fromPort: string, toNode: string, toPort: string): ControlEdge {
  return {
    from: { nodeId: fromNode, port: fromPort },
    to: { nodeId: toNode, port: toPort }
  };
}

function uniqueRecipeID(spec: WorkflowSpec, preferred: string, reserved: Set<string>): string {
  const used = new Set([...spec.graph.nodes.map(({ id }) => id), ...reserved]);
  if (!used.has(preferred)) {
    reserved.add(preferred);
    return preferred;
  }
  let suffix = 2;
  while (used.has(`${preferred}-${suffix}`)) suffix += 1;
  const value = `${preferred}-${suffix}`;
  reserved.add(value);
  return value;
}

export function createUCPDAPAuthorizationRecipe(
  spec: WorkflowSpec,
  options: UCPDAPAuthorizationRecipeOptions,
  preferredEntryId = 'ucp-dap-prepare'
): UCPDAPAuthorizationRecipe {
  const digest = options.definitionRevisionDigest.trim();
  const approverUserId = options.approverUserId.trim();
  if (!/^sha256:[a-f0-9]{64}$/.test(digest)) {
    throw new Error('UCP/DAP 插件版本摘要无效，请刷新安全物料');
  }
  if (!approverUserId) {
    throw new Error('无法识别当前审批人，请重新登录后再添加授权节点');
  }
  const reserved = new Set<string>();
  const prepareId = uniqueRecipeID(spec, preferredEntryId, reserved);
  const conditionId = uniqueRecipeID(spec, 'ucp-dap-status', reserved);
  const allowedExecuteId = uniqueRecipeID(spec, 'ucp-dap-execute-allowed', reserved);
  const approvalId = uniqueRecipeID(spec, 'ucp-dap-approval', reserved);
  const approvedExecuteId = uniqueRecipeID(spec, 'ucp-dap-execute-approved', reserved);
  const deniedId = uniqueRecipeID(spec, 'ucp-dap-denied', reserved);
  const approvalTimeoutDeniedId = uniqueRecipeID(spec, 'ucp-dap-approval-timeout', reserved);
  const approvalJoinId = uniqueRecipeID(spec, 'ucp-dap-approval-result', reserved);
  const joinId = uniqueRecipeID(spec, 'ucp-dap-result', reserved);

  const prepare = createCatalogNode('PluginCall', prepareId);
  prepare.config.pluginCall = {
    pluginBindingId: UCP_DAP_PLUGIN_BINDING_ID,
    operation: 'history_prepare'
  };
  prepare.inputs = [
    {
      name: 'request',
      schemaRef: '#/schemas/UCPDAPPrepareRequest',
      expression: object([
        { name: 'message', value: literalString('') },
        {
          name: 'sources',
          value: { kind: 'array', array: { items: [literalString('qwen')] } }
        }
      ])
    }
  ];
  prepare.outputs = [{ name: 'result', schemaRef: '#/schemas/UCPDAPPrepareResult' }];

  const condition = createCatalogNode('Condition', conditionId);
  condition.config.condition = {
    selectionMode: 'firstMatch',
    branches: [
      {
        name: 'allowed',
        predicate: compare(`${prepareId}.result.status`, 'allowed')
      },
      {
        name: 'approval_required',
        predicate: compare(`${prepareId}.result.status`, 'approval_required')
      }
    ],
    defaultPort: 'denied'
  };

  const allowedExecute = createCatalogNode('PluginCall', allowedExecuteId);
  allowedExecute.config.pluginCall = {
    pluginBindingId: UCP_DAP_PLUGIN_BINDING_ID,
    operation: 'history_execute'
  };
  allowedExecute.inputs = [
    {
      name: 'request',
      schemaRef: '#/schemas/UCPDAPExecuteRequest',
      expression: object([{ name: 'requestId', value: reference(`${prepareId}.result.requestId`) }])
    }
  ];
  allowedExecute.outputs = [{ name: 'result', schemaRef: '#/schemas/UCPDAPAuthorizationResult' }];

  const approval = createCatalogNode('HumanApproval', approvalId);
  approval.config.humanApproval = {
    policyRef: TENANT_APPROVAL_POLICY_REF,
    approverUserIds: [approverUserId],
    approvalMode: 'any',
    timeoutSeconds: 3600
  };

  const approvedExecute = createCatalogNode('PluginCall', approvedExecuteId);
  approvedExecute.config.pluginCall = {
    pluginBindingId: UCP_DAP_PLUGIN_BINDING_ID,
    operation: 'history_execute'
  };
  approvedExecute.inputs = [
    {
      name: 'request',
      schemaRef: '#/schemas/UCPDAPExecuteRequest',
      expression: object([
        { name: 'approvalId', value: reference(`${prepareId}.result.approvalId`) },
        { name: 'approved', value: literalBoolean(true) }
      ])
    }
  ];
  approvedExecute.outputs = [{ name: 'result', schemaRef: '#/schemas/UCPDAPAuthorizationResult' }];

  const denied = createCatalogNode('Transform', deniedId);
  denied.config.transform.expression = object([
    { name: 'outcome', value: literalString('denied') },
    { name: 'requestId', value: reference(`${prepareId}.result.requestId`) },
    { name: 'riskLevel', value: reference(`${prepareId}.result.riskLevel`) },
    { name: 'records', value: { kind: 'array', array: { items: [] } } },
    {
      name: 'providerGuardReport',
      value: object([
        {
          name: 'returnedRecords',
          value: { kind: 'literal', literal: { value: { kind: 'integer', integer: 0 } } }
        },
        {
          name: 'allowedRecords',
          value: { kind: 'literal', literal: { value: { kind: 'integer', integer: 0 } } }
        },
        {
          name: 'blockedRecords',
          value: { kind: 'literal', literal: { value: { kind: 'integer', integer: 0 } } }
        },
        { name: 'exceededScope', value: literalBoolean(false) }
      ])
    },
    { name: 'grantId', value: literalNull() },
    { name: 'auditId', value: literalNull() }
  ]);
  denied.outputs = [{ name: 'result', schemaRef: '#/schemas/UCPDAPAuthorizationResult' }];

  const approvalTimeoutDenied = structuredClone(denied);
  approvalTimeoutDenied.id = approvalTimeoutDeniedId;

  const approvalJoin = createCatalogNode('Join', approvalJoinId);
  approvalJoin.config.join = {
    sourceNodeId: approvalId,
    mode: 'any',
    branches: ['success', 'timeout'],
    merges: [
      {
        outputName: 'result',
        strategy: 'select',
        sources: [
          { branch: 'success', sourceReference: `${approvedExecuteId}.result` },
          { branch: 'timeout', sourceReference: `${approvalTimeoutDeniedId}.result` }
        ]
      }
    ]
  };
  approvalJoin.outputs = [{ name: 'result', schemaRef: '#/schemas/UCPDAPAuthorizationResult' }];

  const join = createCatalogNode('Join', joinId);
  join.config.join = {
    sourceNodeId: conditionId,
    mode: 'any',
    branches: ['allowed', 'approval_required', 'denied'],
    merges: [
      {
        outputName: 'result',
        strategy: 'select',
        sources: [
          { branch: 'allowed', sourceReference: `${allowedExecuteId}.result` },
          {
            branch: 'approval_required',
            sourceReference: `${approvalJoinId}.result`
          },
          { branch: 'denied', sourceReference: `${deniedId}.result` }
        ]
      }
    ]
  };
  join.outputs = [{ name: 'result', schemaRef: '#/schemas/UCPDAPAuthorizationResult' }];

  return {
    nodes: [
      prepare,
      condition,
      allowedExecute,
      approval,
      approvedExecute,
      approvalTimeoutDenied,
      approvalJoin,
      denied,
      join
    ],
    controlEdges: [
      edge(prepareId, 'success', conditionId, 'control'),
      edge(conditionId, 'allowed', allowedExecuteId, 'control'),
      edge(allowedExecuteId, 'success', joinId, 'allowed'),
      edge(conditionId, 'approval_required', approvalId, 'control'),
      edge(approvalId, 'success', approvedExecuteId, 'control'),
      edge(approvedExecuteId, 'success', approvalJoinId, 'success'),
      edge(approvalId, 'timeout', approvalTimeoutDeniedId, 'control'),
      edge(approvalTimeoutDeniedId, 'success', approvalJoinId, 'timeout'),
      edge(approvalJoinId, 'success', joinId, 'approval_required'),
      edge(conditionId, 'denied', deniedId, 'control'),
      edge(deniedId, 'success', joinId, 'denied')
    ],
    entryNodeId: prepareId,
    exitNodeId: joinId,
    schemas: structuredClone(UCP_DAP_WORKFLOW_SCHEMAS),
    pluginBinding: {
      id: UCP_DAP_PLUGIN_BINDING_ID,
      pluginDependencyId: UCP_DAP_PLUGIN_DEPENDENCY_ID,
      operations: [...UCP_DAP_OPERATIONS]
    },
    dependencyRequirement: {
      id: UCP_DAP_PLUGIN_DEPENDENCY_ID,
      kind: 'plugin',
      revisionDigest: digest
    }
  };
}

export function applyUCPDAPAuthorizationRecipe(
  spec: WorkflowSpec,
  recipe: UCPDAPAuthorizationRecipe,
  insertion: {
    edgeIndexesToDelete: readonly number[];
    edgesToAdd: readonly ControlEdge[];
  } = { edgeIndexesToDelete: [], edgesToAdd: [] }
): WorkflowSpec {
  const schemas = [...spec.graph.schemas];
  for (const required of recipe.schemas) {
    const index = schemas.findIndex(({ name }) => name === required.name);
    if (index >= 0) schemas[index] = required;
    else schemas.push(required);
  }
  const pluginBindings = spec.pluginBindings.filter(({ id }) => id !== recipe.pluginBinding.id);
  pluginBindings.push(recipe.pluginBinding);
  const dependencyRequirements = spec.dependencyRequirements.filter(
    ({ id, kind }) => !(kind === 'plugin' && id === recipe.dependencyRequirement.id)
  );
  dependencyRequirements.push(recipe.dependencyRequirement);
  const deletedEdgeIndexes = new Set(insertion.edgeIndexesToDelete);
  const externalEdges = insertion.edgesToAdd.map((candidate) =>
    candidate.from.nodeId === recipe.entryNodeId
      ? {
          ...candidate,
          from: { ...candidate.from, nodeId: recipe.exitNodeId }
        }
      : candidate
  );
  return {
    ...spec,
    pluginBindings,
    dependencyRequirements,
    graph: {
      ...spec.graph,
      schemas,
      nodes: [...spec.graph.nodes, ...recipe.nodes],
      controlEdges: [
        ...spec.graph.controlEdges.filter((_, index) => !deletedEdgeIndexes.has(index)),
        ...recipe.controlEdges,
        ...externalEdges
      ]
    }
  };
}
