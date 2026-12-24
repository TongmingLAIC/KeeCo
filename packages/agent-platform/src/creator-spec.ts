import { assetLocalization } from '@keeco/contracts';
import { isGraphAgentSpec, type GraphAgentSpec } from './graph-definition/index.js';
import { parseAgentSpec } from './spec.js';
import type { Expression, ValueSchema } from '@keeco/contracts/graph-definition';

export interface CreatorAgentResources {
  execution?: import('@keeco/contracts').AuthoringExecution;
  model?: { id: string; catalogId: string; revisionDigest: string } | undefined;
  skills: { id: string; revisionId: string; revisionDigest: string }[];
  plugins: {
    bindingId: string;
    dependencyId: string;
    revisionDigest: string;
    operations: string[];
    selection: {
      bindingId: string;
      package: {
        installationHandle: string;
        projectionDigest: string;
        componentKey: string;
        definitionRevisionDigest: string;
      };
    };
  }[];
}

export interface CreatorAgentContent {
  sourceCandidate?: import('@keeco/agent-platform').AgentDerivationSource | undefined;
  authoringExecution?: import('@keeco/contracts').AuthoringExecution | undefined;
  target?: { agentId: string; expectedDraftVersion: number } | undefined;
  research?: import('@keeco/contracts').AgentResearch | undefined;
  name: import('@keeco/contracts').AssetText;
  description: import('@keeco/contracts').AssetText;
  instruction: string;
  modelId?: string | undefined;
  existingSkillIds: string[];
  pluginSelections: { installationHandle: string; componentKey: string; operations: string[] }[];
  sandbox: boolean;
  workflowId?: string | undefined;
}

const scalar = (type: 'string' | 'boolean'): ValueSchema => ({
  type,
  enum: [],
  properties: [],
  required: []
});
const object = (
  fields: Record<string, ValueSchema>,
  required = Object.keys(fields)
): ValueSchema => ({
  type: 'object',
  enum: [],
  properties: Object.entries(fields).map(([name, schema]) => ({ name, schema })),
  required
});
const array = (items: ValueSchema): ValueSchema => ({
  type: 'array',
  enum: [],
  properties: [],
  required: [],
  items
});
const text = (value: string): Expression => ({
  kind: 'literal',
  literal: { value: { kind: 'string', string: value } }
});
const ref = (reference: string): Expression => ({ kind: 'ref', ref: { reference } });
const fields = (values: Record<string, Expression>): Expression => ({
  kind: 'object',
  object: { fields: Object.entries(values).map(([name, value]) => ({ name, value })) }
});

/** Same graph grammar, compiler and domain validation as the authoring page.
 * Node/dependency keys are graph-local names, not resource entity IDs. */
export function creatorAgentSpec(input: {
  key: string;
  content: CreatorAgentContent;
  resources: CreatorAgentResources;
  newSkills: { id: string; digest: string }[];
  output?: 'text';
}): GraphAgentSpec {
  const { content, resources } = input;
  const string = scalar('string');
  const answer = ref('agent-step.response.text');
  const base = { kindVersion: 'v1', failurePolicy: { mode: 'fail' } };
  // Unresolved graph-local port, not a model identity or fabricated revision.
  // Authoring may save this incomplete graph; candidate freezing refuses it.
  const modelDependencyId = resources.model
    ? `model-${resources.model.catalogId}`
    : 'model-unselected';
  const result = parseAgentSpec({
    apiVersion: 'agent.tlaic.io/v1alpha1',
    kind: 'Agent',
    ...((resources.execution ?? content.authoringExecution)
      ? { authoringExecution: resources.execution ?? content.authoringExecution }
      : {}),
    ...(content.research ? { research: content.research } : {}),
    metadata: {
      ...assetLocalization(content),
      key: input.key,
      name: assetLocalization(content).name ?? assetLocalization({ name: content.name }).name ?? '',
      description:
        assetLocalization(content).description ??
        assetLocalization({ description: content.description }).description ??
        '',
      tags: []
    },
    interface: { inputSchemaRef: '#/schemas/Request', outputSchemaRef: '#/schemas/Response' },
    graph: {
      schemaVersion: 'agent-graph.tlaic.io/v1alpha1',
      entryNodeId: 'start',
      schemas: [
        { name: 'Request', schema: object({ question: string }) },
        { name: 'Response', schema: input.output === 'text' ? string : object({ answer: string }) },
        {
          name: 'ModelRequest',
          schema: object({
            model: string,
            messages: array(object({ role: string, content: string })),
            stream: scalar('boolean')
          })
        },
        {
          name: 'ModelResponse',
          schema: object(
            {
              text: string,
              tool_calls: array(object({ id: string, name: string, arguments: string }))
            },
            ['text']
          )
        }
      ],
      nodes: [
        {
          ...base,
          id: 'start',
          kind: 'Start',
          inputs: [],
          outputs: [{ name: 'request', schemaRef: '#/schemas/Request' }],
          config: {}
        },
        {
          ...base,
          id: 'agent-step',
          kind: 'AgentStep',
          inputs: [
            {
              name: 'request',
              schemaRef: '#/schemas/ModelRequest',
              expression: fields({
                model: text(resources.model?.id ?? ''),
                messages: {
                  kind: 'array',
                  array: {
                    items: [fields({ role: text('user'), content: ref('start.request.question') })]
                  }
                },
                stream: { kind: 'literal', literal: { value: { kind: 'boolean', boolean: false } } }
              })
            }
          ],
          outputs: [{ name: 'response', schemaRef: '#/schemas/ModelResponse' }],
          config: {
            agentStep: {
              modelDependencyId,
              instructions: content.instruction,
              tools: resources.plugins.flatMap((plugin) =>
                plugin.operations.map((operation) => ({
                  pluginBindingId: plugin.bindingId,
                  operation,
                  description: operation
                }))
              )
            }
          }
        },
        {
          ...base,
          id: 'output',
          kind: 'Output',
          inputs: [
            {
              name: 'result',
              schemaRef: '#/schemas/Response',
              expression: input.output === 'text' ? answer : fields({ answer })
            }
          ],
          outputs: [{ name: 'result', schemaRef: '#/schemas/Response' }],
          config: {}
        },
        {
          ...base,
          id: 'end',
          kind: 'End',
          inputs: [
            { name: 'result', schemaRef: '#/schemas/Response', expression: ref('output.result') }
          ],
          outputs: [],
          config: {}
        }
      ],
      controlEdges: [
        ['start', 'agent-step'],
        ['agent-step', 'output'],
        ['output', 'end']
      ].map(([from, to]) => ({
        from: { nodeId: from, port: 'success' },
        to: { nodeId: to, port: 'control' }
      })),
      limits: { maxNodeRuns: 0, maxWallTimeSeconds: 300 }
    },
    instructions: {
      system: content.instruction,
      guardrails: ['只能使用当前版本已确认可用的依赖。', '不得输出秘密或越权数据。']
    },
    pluginBindings: resources.plugins.map((plugin) => ({
      id: plugin.bindingId,
      pluginDependencyId: plugin.dependencyId,
      packageSource: {
        installationHandle: plugin.selection.package.installationHandle,
        componentKey: plugin.selection.package.componentKey
      },
      operations: plugin.operations
    })),
    stateContract: { slots: [] },
    triggerContract: {
      triggers: [{ id: 'manual', kind: 'manual', inputSchemaRef: '#/schemas/Request' }]
    },
    executionRequirements: {
      maxWallTimeSeconds: 300,
      maxNodeRuns: 0,
      networkPolicy: content.research?.sources.length ? 'declared' : 'denied',
      sandbox: content.sandbox
    },
    experience: { surfaces: [{ id: 'chat', kind: 'chat', title: content.name }] },
    evaluationPolicy: { requiredSuites: [] },
    observabilityPolicy: {
      traceLevel: 'node',
      logRetentionDays: 30,
      metrics: ['latency', 'tokens', 'cost']
    },
    dependencyRequirements: [
      ...(resources.model
        ? [{ id: modelDependencyId, kind: 'model', revisionDigest: resources.model.revisionDigest }]
        : []),
      ...resources.skills.map((skill) => ({
        id: `skill-${skill.id}`,
        kind: 'skill',
        revisionDigest: skill.revisionDigest
      })),
      ...input.newSkills.map((skill) => ({
        id: `skill-${skill.id}`,
        kind: 'skill',
        revisionDigest: skill.digest
      })),
      ...resources.plugins.map((plugin) => ({
        id: plugin.dependencyId,
        kind: 'plugin',
        revisionDigest: plugin.revisionDigest
      }))
    ],
    ...(content.workflowId ? { workflowId: content.workflowId } : {})
  });
  if (!isGraphAgentSpec(result)) throw new Error('creator_agent_graph_required');
  return result;
}
