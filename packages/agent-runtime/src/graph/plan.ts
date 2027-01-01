import { snapshotGraphData, stableJSON, freezeGraphData } from './snapshot.js';
import { utf8ByteLength } from '@keeco/contracts/utf8';
export { GRAPH_PLAN_VERSION, GraphPlanError, type GraphPlan } from './plan-types.js';
import { requireDefaultAgentRuntimeHash } from '../platform-facilities.js';
import type {
  DependencyKind,
  Expression,
  NodeSpec,
  ValueSchema
} from '@keeco/contracts/graph-definition';
import { graphScalar } from './expression.js';
import { validateGraphValue } from './data.js';
import { compileGraphTopology } from './topology.js';
import {
  arrayType,
  assertStaticType,
  inferGraphExpression,
  objectType,
  requireStaticKind,
  scalarType,
  schemaType,
  selectStaticType,
  staticTypeSchema,
  type GraphStaticType
} from './static-types.js';
import {
  GRAPH_PLAN_VERSION,
  GraphPlanBudget,
  planFail,
  type GraphDefinition,
  type GraphPlan,
  type GraphPlanNode
} from './plan-types.js';

const digest = (text: string) => `sha256:${requireDefaultAgentRuntimeHash().sha256Hex(text)}`;

/** Input must have passed the closed definition parser. This performs semantic
 * compilation, never admission, provider resolution or runtime capability approval. */
export function compileGraphPlan(source: GraphDefinition): GraphPlan {
  const budget = new GraphPlanBudget();
  const spec = snapshotGraphData(source, budget);
  const topology = compileGraphTopology(spec, budget);
  const schemas = new Map(
    spec.graph.schemas.map(({ name, schema }) => [`#/schemas/${name}`, schema])
  );
  if (schemas.size !== spec.graph.schemas.length)
    planFail('graph_plan_structure', '/graph/schemas', 'duplicate schema');
  const schema = (ref: string): ValueSchema =>
    schemas.get(ref) ?? planFail('graph_plan_type', ref, 'schema not declared');
  schema(spec.interface.inputSchemaRef);
  schema(spec.interface.outputSchemaRef);
  const declarations = new Map(spec.dependencyRequirements.map((item) => [item.id, item]));
  const bindings = new Map(spec.pluginBindings.map((item) => [item.id, item]));
  const slots = new Map(spec.stateContract.slots.map((item) => [item.id, item]));
  for (const [size, length, path] of [
    [declarations.size, spec.dependencyRequirements.length, '/dependencyRequirements'],
    [bindings.size, spec.pluginBindings.length, '/pluginBindings'],
    [slots.size, spec.stateContract.slots.length, '/stateContract/slots']
  ] as const)
    if (size !== length) planFail('graph_plan_dependency', path, 'duplicate declaration');
  const dependency = (id: string, kind: DependencyKind, path: string) => {
    const declaration = declarations.get(id);
    if (
      !declaration ||
      declaration.kind !== kind ||
      !/^sha256:[a-f0-9]{64}$/.test(declaration.revisionDigest)
    )
      planFail('graph_plan_dependency', path, `missing pinned ${kind} dependency '${id}'`);
    return id;
  };
  for (const binding of bindings.values()) {
    dependency(binding.pluginDependencyId, 'plugin', `/pluginBindings/${binding.id}`);
    if (new Set(binding.operations).size !== binding.operations.length)
      planFail('graph_plan_dependency', `/pluginBindings/${binding.id}`, 'duplicate operation');
  }
  for (const slot of slots.values()) schema(slot.schemaRef);
  for (const node of topology.nodes.values()) {
    for (const list of [node.inputs, node.outputs]) {
      if (new Set(list.map(({ name }) => name)).size !== list.length)
        planFail('graph_plan_structure', `/graph/nodes/${node.id}`, 'duplicate data port');
      for (const port of list) schema(port.schemaRef);
    }
  }
  const localsByNode = new Map<string, Map<string, GraphStaticType>>();
  const loopLocals = new Map<string, Map<string, GraphStaticType>>();
  const dependenciesByNode = new Map<string, Set<string>>();
  const completionByNode = new Map<string, Set<string>>();
  const branchesByNode = new Map<string, Map<string, Set<string>>>();
  const records = new Map<string, GraphPlanNode>();
  const outputType = (id: string, port: string, path: string): GraphStaticType => {
    const output = topology.nodes.get(id)?.outputs.find(({ name }) => name === port);
    if (!output) return planFail('graph_plan_scope', path, 'reference must name a declared output');
    return schemaType(schema(output.schemaRef), budget);
  };
  const resolveFor =
    (
      nodeId: string,
      allowed: ReadonlySet<string>,
      dependencies = dependenciesByNode.get(nodeId)!
    ) =>
    (reference: string, path: string): GraphStaticType => {
      const [id, port, ...properties] = reference.trim().split('.');
      if (!id || !port || properties.some((name) => !name) || id === nodeId || !allowed.has(id))
        return planFail(
          'graph_plan_scope',
          path,
          `output '${reference}' is not available on every admitted path`
        );
      dependencies.add(id);
      return selectStaticType(outputType(id, port, path), properties, budget, path);
    };
  const inferFor = (
    nodeId: string,
    expression: Expression,
    path: string,
    allowed = topology.available.get(nodeId)!,
    locals = localsByNode.get(nodeId)!
  ) => inferGraphExpression(expression, resolveFor(nodeId, allowed), locals, budget, path);
  const expectOutput = (node: NodeSpec, type: GraphStaticType, path: string) => {
    if (node.outputs.length !== 1)
      planFail('graph_plan_type', path, 'node requires one data output');
    assertStaticType(type, schema(node.outputs[0]!.schemaRef), budget, path);
  };
  const controlOnly = new Set<NodeSpec['kind']>([
    'End',
    'Condition',
    'Router',
    'Parallel',
    'HumanApproval',
    'Wait',
    'Schedule',
    'EventReceive',
    'Checkpoint',
    'Compensate',
    'ToolLoop',
    'Break',
    'Continue'
  ]);
  const namedInputs = new Set<NodeSpec['kind']>([
    'PluginCall',
    'WebhookCall',
    'SendEmail',
    'SendMessage',
    'DocumentOperation',
    'SpreadsheetOperation',
    'KnowledgeRetrieve'
  ]);

  for (const id of topology.order) {
    const node = topology.nodes.get(id)!;
    const path = `/graph/nodes/${id}`;
    const locals = new Map<string, GraphStaticType>();
    for (const owner of topology.owners.get(id)!)
      for (const [name, type] of loopLocals.get(owner) ?? []) locals.set(name, type);
    localsByNode.set(id, locals);
    dependenciesByNode.set(id, new Set());
    completionByNode.set(id, new Set());
    branchesByNode.set(id, new Map());
    const dependencyIds = new Set<string>();
    const stateSlotIds = new Set<string>();
    const use = (target: string, kind: DependencyKind) =>
      dependencyIds.add(dependency(target, kind, path));
    const plugin = (bindingId: string, operation: string) => {
      const binding = bindings.get(bindingId);
      if (!binding || !binding.operations.includes(operation))
        return planFail(
          'graph_plan_dependency',
          path,
          'plugin operation is not declared by its binding'
        );
      use(binding.pluginDependencyId, 'plugin');
    };
    const infer = (expression: Expression, suffix: string) =>
      inferFor(id, expression, `${path}/${suffix}`);
    const inputs = node.inputs.map((input, index) => {
      const inputPath = `${path}/inputs/${index}`;
      const type = infer(input.expression, `inputs/${index}/expression`);
      assertStaticType(type, schema(input.schemaRef), budget, inputPath);
      return { name: input.name, type };
    });
    const inputType =
      inputs.length === 1 && !namedInputs.has(node.kind) ? inputs[0]!.type : objectType(inputs);
    if (controlOnly.has(node.kind) && node.outputs.length)
      planFail('graph_plan_type', path, 'control-only node must not declare data outputs');
    for (const fallback of node.failurePolicy.defaults ?? []) {
      const output = node.outputs.find(({ name }) => name === fallback.output);
      if (!output) planFail('graph_plan_type', path, 'fallback output does not exist');
      try {
        validateGraphValue(graphScalar(fallback.value), schema(output!.schemaRef));
      } catch {
        planFail('graph_plan_type', path, 'fallback does not satisfy its output schema');
      }
    }
    switch (node.kind) {
      case 'Start':
        if (inputs.length)
          planFail(
            'graph_plan_scope',
            path,
            'Start receives interface input, not upstream expressions'
          );
        expectOutput(node, schemaType(schema(spec.interface.inputSchemaRef), budget), path);
        break;
      case 'Input':
      case 'Output':
        if (inputs.length) expectOutput(node, inputType, path);
        else if (node.outputs.length !== 1)
          planFail('graph_plan_type', path, 'node requires one output');
        break;
      case 'End':
        if (inputs.length)
          assertStaticType(inputType, schema(spec.interface.outputSchemaRef), budget, path);
        break;
      case 'Transform':
        expectOutput(
          node,
          infer(node.config.transform.expression, 'config/transform/expression'),
          path
        );
        break;
      case 'Condition':
        node.config.condition.branches.forEach((branch, index) =>
          requireStaticKind(
            infer(branch.predicate, `config/condition/branches/${index}`),
            'boolean',
            path
          )
        );
        break;
      case 'Router':
        node.config.router.routes.forEach((branch, index) =>
          requireStaticKind(
            infer(branch.predicate, `config/router/routes/${index}`),
            'boolean',
            path
          )
        );
        break;
      case 'ModelCall':
        use(node.config.modelCall.modelDependencyId, 'model');
        break;
      case 'AgentStep':
        use(node.config.agentStep.modelDependencyId, 'model');
        node.config.agentStep.tools.forEach((tool) => plugin(tool.pluginBindingId, tool.operation));
        break;
      case 'IntentDetector':
        use(node.config.intentDetector.modelDependencyId, 'model');
        break;
      case 'PluginCall':
        plugin(node.config.pluginCall.pluginBindingId, node.config.pluginCall.operation);
        break;
      case 'KnowledgeRetrieve':
        plugin(
          node.config.knowledgeRetrieve.pluginBindingId,
          node.config.knowledgeRetrieve.operation
        );
        break;
      case 'WebhookCall':
      case 'SendEmail':
      case 'SendMessage':
      case 'DocumentOperation':
      case 'SpreadsheetOperation':
        if (node.config.enterpriseAction.pluginBindingId)
          plugin(
            node.config.enterpriseAction.pluginBindingId,
            node.config.enterpriseAction.operation
          );
        break;
      case 'MemoryRead':
      case 'MemoryWrite': {
        const slotId =
          node.kind === 'MemoryRead'
            ? node.config.memoryRead.stateSlotId
            : node.config.memoryWrite.stateSlotId;
        if (!slots.has(slotId))
          planFail('graph_plan_dependency', path, 'state slot is not declared');
        stateSlotIds.add(slotId);
        break;
      }
      case 'AgentCall':
        use(node.config.agentCall.agentDependencyId, 'agent');
        break;
      case 'SubWorkflow':
        use(node.config.subWorkflow.workflowDependencyId, 'workflow');
        if (node.config.subWorkflow.compensation)
          use(node.config.subWorkflow.compensation.workflowDependencyId, 'workflow');
        break;
      case 'ArtifactExecution':
        use(node.config.artifactExecution.artifactDependencyId, 'artifact');
        node.config.artifactExecution.configuration.forEach((binding, index) => {
          if (binding.value)
            infer(binding.value, `config/artifactExecution/configuration/${index}`);
        });
        break;
      case 'Compensate': {
        const target = topology.nodes.get(node.config.compensate.targetNodeId);
        if (
          target?.kind !== 'SubWorkflow' ||
          !target.config.subWorkflow.compensation ||
          !topology.available.get(id)!.has(target.id)
        )
          return planFail(
            'graph_plan_dependency',
            path,
            'compensation requires an available SubWorkflow with a compensation binding'
          );
        use(target!.config.subWorkflow.compensation!.workflowDependencyId, 'workflow');
        break;
      }
      case 'Text': {
        const type = infer(node.config.text.input, 'config/text/input');
        if (node.config.text.op === 'join') {
          requireStaticKind(type, 'array', path);
          const items = type.flatMap((shape) => shape.items ?? []);
          if (items.length) requireStaticKind(items, 'string', path);
        } else requireStaticKind(type, 'string', path);
        expectOutput(
          node,
          node.config.text.op === 'split' ? arrayType(scalarType('string')) : scalarType('string'),
          path
        );
        break;
      }
      case 'Json': {
        const type = infer(node.config.json.input, 'config/json/input');
        if (node.config.json.op === 'parse') {
          requireStaticKind(type, 'string', path);
          if (!node.config.json.schema)
            planFail('graph_plan_type', path, 'JSON parse requires an output schema');
          expectOutput(node, schemaType(node.config.json.schema!, budget), path);
        } else expectOutput(node, scalarType('string'), path);
        break;
      }
      case 'Question':
        requireStaticKind(
          infer(node.config.question.question, 'config/question/question'),
          'string',
          path
        );
        break;
      case 'Loop':
      case 'Batch': {
        const config = node.kind === 'Loop' ? node.config.loop : node.config.batch;
        const type = infer(config.collection, 'config/collection');
        requireStaticKind(type, 'array', path);
        const items = type.flatMap((shape) => shape.items ?? []);
        const own = new Map<string, GraphStaticType>([
          [config.itemName, node.kind === 'Batch' ? arrayType(items) : items],
          ['index', scalarType('integer')]
        ]);
        loopLocals.set(id, own);
        if (node.kind === 'Loop') {
          const key = inferFor(
            id,
            node.config.loop.itemKey,
            `${path}/config/loop/itemKey`,
            topology.available.get(id)!,
            new Map([...locals, ...own])
          );
          if (key.some(({ kind }) => !['string', 'integer', 'number'].includes(kind)))
            planFail('graph_plan_type', path, 'loop item key must be a string or number');
        }
        break;
      }
      case 'ToolLoop':
        break; // Its expression reads completed body outputs; checked below.
      case 'VariableAggregator':
        for (const group of node.config.variableAggregator.groups) {
          const output = node.outputs.find(({ name }) => name === group.outputName);
          if (!output) planFail('graph_plan_type', path, 'aggregation output is not declared');
          for (const reference of group.sources)
            assertStaticType(
              resolveFor(id, topology.available.get(id)!)(reference, path),
              schema(output!.schemaRef),
              budget,
              path
            );
        }
        if (
          new Set(node.config.variableAggregator.groups.map(({ outputName }) => outputName))
            .size !== node.outputs.length
        )
          planFail('graph_plan_type', path, 'every output requires one aggregation group');
        break;
      case 'Prompt': {
        const template = node.config.prompt.template;
        const token = /\{\{\s*([^{}]+?)\s*\}\}/g;
        for (const match of template.matchAll(token))
          infer({ kind: 'ref', ref: { reference: match[1]!.trim() } }, 'config/prompt/template');
        if (/[{}]{2}/.test(template.replace(token, '')))
          planFail('graph_plan_scope', path, 'unclosed prompt reference');
        expectOutput(node, scalarType('string'), path);
        break;
      }
      case 'Join':
      case 'Parallel':
      case 'HumanApproval':
      case 'Wait':
      case 'Schedule':
      case 'EventReceive':
      case 'Checkpoint':
      case 'Break':
      case 'Continue':
      case 'MessageReply':
      case 'AuthorizationProbe':
        break;
      default: {
        const exhaustive: never = node;
        throw new Error(`未处理的图节点 ${String(exhaustive)}`);
      }
    }
    records.set(id, {
      node,
      incoming: topology.incoming.get(id)!,
      outgoing: topology.outgoing.get(id)!,
      availableOutputs: [...topology.available.get(id)!]
        .filter((source) => topology.nodes.get(source)!.outputs.length > 0)
        .sort(),
      dataDependencies: [],
      completionDependencies: [],
      branchDependencies: [],
      loopOwners: topology.owners.get(id)!,
      localSchemas: [...locals].map(([name, type]) => ({
        name,
        schema: type.length ? staticTypeSchema(type, path) : null
      })),
      dependencyIds: [...dependencyIds].sort(),
      stateSlotIds: [...stateSlotIds].sort()
    });
  }

  // Reducer references are scoped to a completed branch/iteration, never all historical outputs.
  for (const loop of topology.loops) {
    const node = topology.nodes.get(loop.nodeId)!;
    const edge = topology.incoming.get(node.id)!.find((item) => item.to.port === 'continue')!;
    const allowed = topology.edgeAvailable.get(edge)!;
    const path = `/graph/nodes/${node.id}/config`;
    if (node.kind === 'ToolLoop') {
      requireStaticKind(
        inferGraphExpression(
          node.config.toolLoop.toolCalls,
          resolveFor(node.id, allowed, completionByNode.get(node.id)!),
          localsByNode.get(node.id)!,
          budget,
          path
        ),
        'array',
        path
      );
      continue;
    }
    if (node.kind !== 'Loop' && node.kind !== 'Batch') continue;
    const config = node.kind === 'Loop' ? node.config.loop : node.config.batch;
    const names = config.aggregations.map(({ outputName }) => outputName);
    if (
      new Set(names).size !== names.length ||
      names.length !== node.outputs.length ||
      node.outputs.some(({ name }) => !names.includes(name))
    )
      planFail('graph_plan_type', path, 'loop outputs and aggregations must match exactly');
    for (const aggregation of config.aggregations) {
      const sourceId = aggregation.sourceReference.split('.')[0]!;
      if (!loop.body.includes(sourceId))
        planFail('graph_plan_scope', path, 'aggregation source must belong to this loop body');
      let type = resolveFor(
        node.id,
        allowed,
        completionByNode.get(node.id)!
      )(aggregation.sourceReference, path);
      switch (aggregation.mode) {
        case 'collect':
          type = arrayType(type);
          break;
        case 'concat':
          requireStaticKind(type, 'array', path);
          break;
        case 'join':
          requireStaticKind(type, 'string', path);
          type = scalarType('string');
          break;
        case 'sum':
          requireStaticKind(type, 'number', path);
          type = type.every(({ kind }) => kind === 'integer')
            ? scalarType('integer')
            : scalarType('number');
          break;
        case 'last':
          type = [...type, { kind: 'null' }];
          break;
      }
      assertStaticType(
        type,
        schema(node.outputs.find(({ name }) => name === aggregation.outputName)!.schemaRef),
        budget,
        path
      );
    }
  }
  for (const join of topology.joins) {
    const node = topology.nodes.get(join.nodeId)!;
    if (node.kind !== 'Join') continue;
    const path = `/graph/nodes/${node.id}/config/join`;
    const names = node.config.join.merges.map(({ outputName }) => outputName);
    if (
      new Set(names).size !== names.length ||
      names.length !== node.outputs.length ||
      node.outputs.some(({ name }) => !names.includes(name))
    )
      planFail('graph_plan_type', path, 'join outputs and merges must match exactly');
    for (const merge of node.config.join.merges) {
      const branchNames = merge.sources.map(({ branch }) => branch);
      if (
        new Set(branchNames).size !== branchNames.length ||
        branchNames.length !== join.branches.length ||
        join.branches.some(({ name }) => !branchNames.includes(name))
      )
        planFail('graph_plan_scope', path, 'merge must cover each branch exactly once');
      const fields = merge.sources.map((item) => {
        const branch = join.branches.find(({ name }) => name === item.branch)!;
        if (!branch.nodes.includes(item.sourceReference.split('.')[0]!))
          planFail('graph_plan_scope', path, 'merge source must belong to its declared branch');
        const edge = topology.incoming.get(node.id)!.find((edge) => edge.to.port === item.branch)!;
        const dependencies = branchesByNode.get(node.id)!.get(item.branch) ?? new Set<string>();
        branchesByNode.get(node.id)!.set(item.branch, dependencies);
        return {
          name: item.branch,
          type: resolveFor(
            node.id,
            topology.edgeAvailable.get(edge)!,
            dependencies
          )(item.sourceReference, path)
        };
      });
      if ((merge.strategy === 'object') !== (join.mode === 'all'))
        planFail(
          'graph_plan_type',
          path,
          'Join all requires object merge; Join any requires select'
        );
      const type =
        merge.strategy === 'object' ? objectType(fields) : fields.flatMap(({ type }) => type);
      assertStaticType(
        type,
        schema(node.outputs.find(({ name }) => name === merge.outputName)!.schemaRef),
        budget,
        path
      );
    }
  }
  const nodes = topology.order.map((id) => ({
    ...records.get(id)!,
    dataDependencies: [...dependenciesByNode.get(id)!].sort(),
    completionDependencies: [...completionByNode.get(id)!].sort(),
    branchDependencies: [...branchesByNode.get(id)!].map(([branch, dependencies]) => ({
      branch,
      nodeIds: [...dependencies].sort()
    }))
  }));
  const body: Omit<GraphPlan, 'digest'> = {
    version: GRAPH_PLAN_VERSION,
    definitionDigest: digest(`${GRAPH_PLAN_VERSION}\ndefinition\n${stableJSON(spec)}`),
    definition: spec,
    entryNodeId: spec.graph.entryNodeId,
    order: topology.order,
    nodes,
    loops: topology.loops,
    joins: topology.joins,
    requiredNodeKinds: [...new Set(spec.graph.nodes.map(({ kind }) => kind))].sort()
  };
  const serialized = stableJSON(body);
  if (utf8ByteLength(serialized) > 8 * 1024 * 1024)
    planFail('graph_plan_budget', '/graph', 'compiled plan exceeds 8 MiB');
  return freezeGraphData({ ...body, digest: digest(`${GRAPH_PLAN_VERSION}\n${serialized}`) });
}

/** Recompile serialized plans after a trust boundary; a hash alone is not authority. */
export function verifyGraphPlan(plan: GraphPlan): GraphPlan {
  const snapshot = snapshotGraphData(plan, new GraphPlanBudget(), 8 * 1024 * 1024, 96);
  if (snapshot.version !== GRAPH_PLAN_VERSION)
    planFail('graph_plan_structure', '/version', 'unsupported plan version');
  const expected = compileGraphPlan(snapshot.definition);
  if (stableJSON(expected) !== stableJSON(snapshot))
    planFail('graph_plan_structure', '/digest', 'compiled plan changed');
  return expected;
}
