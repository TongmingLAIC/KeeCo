import { localizedAssetField } from '@keeco/contracts';

import { i18n } from '@keeco/shared/i18n';
import {
  ASTFactory,
  createEffectFromVariableProvider,
  type FlowNodeEntity,
  type FlowNodeMeta,
  type FlowNodeRegistry,
  type FlowNodeScope,
  type Scope,
  ValidateTrigger,
  type WorkflowNodeRegistry
} from '@flowgram.ai/free-layout-editor';
import { WorkflowNodeLinesData } from '@flowgram.ai/free-layout-core';
import { FlowNodeVariableData } from '@flowgram.ai/editor';
import { JsonSchemaUtils, type IJsonSchema } from '@flowgram.ai/form-materials';
import {
  WORKFLOW_NATIVE_NODE_KINDS,
  type WorkflowNativeNodeKind,
  type WorkflowNodeSpec
} from '@keeco/contracts/graph-definition';
import { canvasCatalogKinds, nativeNodeMaterials, nodeTitle } from '../components/NodeCatalog';
import { createCatalogNode } from '../model/agentDraftFactory';
import { controlInputPorts, controlOutputPorts } from '../model/workflowPorts';
import {
  FlowgramNodeForm,
  validateFlowgramNodeConfig,
  validateFlowgramNodeInputs,
  validateFlowgramNodeOutputs
} from './FlowgramNodeForm';
import { FLOWGRAM_NODE_SIZE } from './flowgramNodeLayout';
import { flowgramPortDefinitions } from './flowgramPorts';
import { flowgramVariableDeclarationIcon } from './flowgramVariableIcon';
import {
  FLOWGRAM_OUTPUT_SCHEMA_META_KEY,
  FLOWGRAM_SCHEMA_REGISTRY_META_KEY,
  flowgramOutputSchemaForPorts,
  type FlowgramSchemaRegistry
} from './flowgramVariableSchema';

const canvasCatalogKindSet = new Set<WorkflowNativeNodeKind>(canvasCatalogKinds);
const provideFlowgramNodeOutputs = createEffectFromVariableProvider({
  namespace: 'outputs',
  parse: (_value: unknown, context) => {
    const formValues = context.formValues as Partial<WorkflowNodeSpec>;
    const outputs = formValues.outputs ?? [];
    // A control-only node (for example Loop or Condition) has no data value
    // to select.  Do not publish an empty object under the node ID, otherwise
    // the selector may offer that ID as a misleading upstream variable.
    if (outputs.length === 0) return [];
    const meta = context.node.getNodeMeta<FlowNodeMeta>();
    const schemaRegistry = meta[FLOWGRAM_SCHEMA_REGISTRY_META_KEY] as
      FlowgramSchemaRegistry | undefined;
    const schema = schemaRegistry
      ? flowgramOutputSchemaForPorts(outputs, schemaRegistry)
      : (meta[FLOWGRAM_OUTPUT_SCHEMA_META_KEY] as IJsonSchema | undefined);
    if (!schema) return [];
    const registry = context.node.getNodeRegistry<FlowNodeRegistry>();
    const displayName = localizedAssetField(formValues, 'displayName', i18n.language).trim();
    return [
      ASTFactory.createVariableDeclaration({
        key: String(context.node.id),
        meta: {
          title: displayName || registry.info?.title || String(context.node.id),
          icon: flowgramVariableDeclarationIcon(registry.info?.icon)
        },
        type: JsonSchemaUtils.schemaToAST(schema)
      })
    ];
  }
});

/**
 * Publish Loop's iteration locals into its private scope.  The regular
 * output provider intentionally exposes only declared node outputs, while a
 * loop body also needs the current item and index as lexical variables.
 */
const provideFlowgramLoopLocals = createEffectFromVariableProvider({
  namespace: 'loopLocals',
  private: true,
  parse: (value: unknown) => {
    const config = value as {
      itemName?: string;
      collection?: { kind?: string; array?: { items?: unknown[] } };
    };
    const itemName = config.itemName?.trim() || 'item';
    const first =
      config.collection?.kind === 'array' ? config.collection.array?.items?.[0] : undefined;
    const itemType =
      (first as { kind?: string } | undefined)?.kind === 'literal'
        ? (first as { literal?: { value?: { kind?: string } } }).literal?.value?.kind
        : undefined;
    const itemAST =
      itemType === 'integer'
        ? ASTFactory.createInteger()
        : itemType === 'number'
          ? ASTFactory.createNumber()
          : itemType === 'boolean'
            ? ASTFactory.createBoolean()
            : ASTFactory.createString();
    return [
      ASTFactory.createVariableDeclaration({ key: itemName, type: itemAST }),
      ASTFactory.createVariableDeclaration({ key: 'index', type: ASTFactory.createInteger() })
    ];
  }
});

/** Add Loop private scopes to the dependency list of body nodes only. */
export function transformFlowgramLoopLocals(
  scopes: Scope[],
  { scope }: { scope: FlowNodeScope }
): Scope[] {
  const currentNode = scope.meta?.node;
  if (!currentNode) return scopes;
  const result = [...scopes];
  const pending = [currentNode];
  const visited = new Set<FlowNodeEntity>();
  while (pending.length) {
    const node = pending.pop();
    if (!node || visited.has(node)) continue;
    visited.add(node);
    for (const line of node.getData(WorkflowNodeLinesData).inputLines) {
      const fromPort = line.fromPort;
      const sourceNode = fromPort?.node;
      if (!sourceNode) continue;
      const portID = String(fromPort.portID ?? '');
      if (portID.endsWith('::output::body')) {
        const privateScope = sourceNode.getData(FlowNodeVariableData).private;
        if (privateScope && !result.includes(privateScope)) result.push(privateScope);
      } else if (!portID.endsWith('::output::control') && !portID.endsWith('::output::done')) {
        pending.push(sourceNode);
      }
    }
  }
  return result;
}

export { FLOWGRAM_NODE_SIZE } from './flowgramNodeLayout';

/**
 * One FlowGram registry per WorkflowNativeNodeKind.
 * type === kind so WorkflowJSON.type aligns with WorkflowNodeSpec.kind without remapping.
 * Ports come from the closed WorkflowSpec control-port contract.
 */
export const flowgramNodeRegistries: WorkflowNodeRegistry[] = WORKFLOW_NATIVE_NODE_KINDS.map(
  (kind) => registryForKind(kind)
);

function registryForKind(kind: WorkflowNativeNodeKind): WorkflowNodeRegistry {
  const isStart = kind === 'Start';
  const isBoundary = isStart || kind === 'End';
  const material = nativeNodeMaterials.find((candidate) => candidate.kind === kind);
  return {
    type: kind,
    meta: {
      isStart,
      deleteDisable: isStart,
      copyDisable: isBoundary,
      nodePanelVisible: canvasCatalogKindSet.has(kind),
      expandable: true,
      defaultExpanded: false,
      autoResizeDisable: false,
      size: FLOWGRAM_NODE_SIZE,
      wrapperStyle: {
        width: FLOWGRAM_NODE_SIZE.width
      }
    },
    info: {
      title: nodeTitle(kind),
      description: material?.description ?? nodeTitle(kind),
      icon: material?.icon,
      formMaterials: material?.formMaterials ?? []
    },
    formMeta: {
      validateTrigger: ValidateTrigger.onChange,
      effect: {
        outputs: provideFlowgramNodeOutputs,
        displayName: provideFlowgramNodeOutputs,
        ...(kind === 'Loop' ? { 'config.loop': provideFlowgramLoopLocals } : {})
      },
      validate: {
        id: ({ value }) => (value ? undefined : '节点 ID 不能为空'),
        config: ({ value }) => validateFlowgramNodeConfig(kind, value),
        inputs: ({ value }) => validateFlowgramNodeInputs(value),
        outputs: ({ value }) => validateFlowgramNodeOutputs(value)
      },
      render: () => (
        <FlowgramNodeForm
          kind={kind}
          title={nodeTitle(kind)}
          description={material?.description ?? nodeTitle(kind)}
          icon={material?.icon}
        />
      )
    },
    canAdd() {
      return canvasCatalogKindSet.has(kind);
    },
    onAdd() {
      const id = `${kind.toLowerCase()}-${Math.random().toString(36).slice(2, 8)}`;
      const node = createCatalogNode(kind, id);
      return {
        id: node.id,
        type: node.kind,
        data: node,
        meta: {
          defaultPorts: portsFromNode(node)
        }
      };
    }
  };
}

function portsFromNode(node: WorkflowNodeSpec) {
  return [
    ...flowgramPortDefinitions(node.id, 'input', controlInputPorts(node)),
    ...flowgramPortDefinitions(node.id, 'output', controlOutputPorts(node))
  ];
}
