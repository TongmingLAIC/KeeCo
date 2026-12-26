import type { WorkflowSpec, NamedSchema } from '@keeco/contracts/graph-definition';
import { parseWorkflowSpec } from '@keeco/contracts/graph-definition-parser';
import { isProtectedWorkflowSchemaName } from './agentDraftFactory';
import { workflowFailureText } from './workflowParseFailure';

const SCHEMA_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,127}$/;

export { isProtectedWorkflowSchemaName } from './agentDraftFactory';

export function upsertWorkflowSchema(
  spec: WorkflowSpec,
  nextSchema: NamedSchema,
  previousName?: string
): WorkflowSpec {
  const name = nextSchema.name.trim();
  if (!SCHEMA_NAME.test(name)) {
    throw new Error('数据结构名称需以字母开头，只能包含字母、数字、- 或 _。');
  }
  const editingName = previousName?.trim();
  if (editingName && !spec.graph.schemas.some((schema) => schema.name === editingName)) {
    throw new Error(`数据结构 “${editingName}” 已不存在。`);
  }
  if (editingName && isProtectedWorkflowSchemaName(editingName)) {
    throw new Error(`“${editingName}” 是平台运行契约，不能修改名称或字段。请新建业务数据结构。`);
  }
  if (isProtectedWorkflowSchemaName(name)) {
    throw new Error(`“${name}” 是平台保留的数据结构名称，请使用其他名称。`);
  }
  const duplicate = spec.graph.schemas.find(
    (schema) =>
      schema.name !== editingName &&
      schema.name.toLocaleLowerCase('en-US') === name.toLocaleLowerCase('en-US')
  );
  if (duplicate) {
    throw new Error(`数据结构 “${duplicate.name}” 已经存在。`);
  }

  const replacement: NamedSchema = {
    name,
    schema: structuredClone(nextSchema.schema)
  };
  const schemas = editingName
    ? spec.graph.schemas.map((schema) => (schema.name === editingName ? replacement : schema))
    : [...spec.graph.schemas, replacement];
  const previousRef = editingName ? schemaRef(editingName) : undefined;
  const nextRef = schemaRef(name);
  const replaceRef = (value: string) => (previousRef && value === previousRef ? nextRef : value);

  return parseWorkflowSpecOrThrow({
    ...spec,
    interface: {
      inputSchemaRef: replaceRef(spec.interface.inputSchemaRef),
      outputSchemaRef: replaceRef(spec.interface.outputSchemaRef)
    },
    stateContract: {
      slots: spec.stateContract.slots.map((slot) => ({
        ...slot,
        schemaRef: replaceRef(slot.schemaRef)
      }))
    },
    triggerContract: {
      triggers: spec.triggerContract.triggers.map((trigger) => ({
        ...trigger,
        inputSchemaRef: replaceRef(trigger.inputSchemaRef)
      }))
    },
    graph: {
      ...spec.graph,
      schemas,
      nodes: spec.graph.nodes.map((node) => ({
        ...node,
        inputs: node.inputs.map((input) => ({
          ...input,
          schemaRef: replaceRef(input.schemaRef)
        })),
        outputs: node.outputs.map((output) => ({
          ...output,
          schemaRef: replaceRef(output.schemaRef)
        }))
      }))
    }
  });
}

export function deleteWorkflowSchema(spec: WorkflowSpec, name: string): WorkflowSpec {
  if (!spec.graph.schemas.some((schema) => schema.name === name)) {
    throw new Error(`数据结构 “${name}” 已不存在。`);
  }
  if (isProtectedWorkflowSchemaName(name)) {
    throw new Error(`“${name}” 是平台运行契约，不能删除。`);
  }
  const usage = workflowSchemaUsage(spec, name);
  if (usage.length > 0) {
    throw new Error(`数据结构 “${name}” 仍被 ${usage.length} 处配置引用，请先更换这些引用。`);
  }
  return parseWorkflowSpecOrThrow({
    ...spec,
    graph: {
      ...spec.graph,
      schemas: spec.graph.schemas.filter((schema) => schema.name !== name)
    }
  });
}

export function workflowSchemaUsage(spec: WorkflowSpec, name: string): string[] {
  const reference = schemaRef(name);
  const usage: string[] = [];
  if (spec.interface.inputSchemaRef === reference) usage.push('工作流输入');
  if (spec.interface.outputSchemaRef === reference) usage.push('工作流输出');
  spec.triggerContract.triggers.forEach((trigger) => {
    if (trigger.inputSchemaRef === reference) usage.push(`触发器 ${trigger.id}`);
  });
  spec.stateContract.slots.forEach((slot) => {
    if (slot.schemaRef === reference) usage.push(`状态 ${slot.id}`);
  });
  spec.graph.nodes.forEach((node) => {
    node.inputs.forEach((input) => {
      if (input.schemaRef === reference) usage.push(`节点 ${node.id} 的输入 ${input.name}`);
    });
    node.outputs.forEach((output) => {
      if (output.schemaRef === reference) usage.push(`节点 ${node.id} 的输出 ${output.name}`);
    });
  });
  return usage;
}

function parseWorkflowSpecOrThrow(spec: WorkflowSpec): WorkflowSpec {
  try {
    return parseWorkflowSpec(spec);
  } catch (error) {
    throw new Error(workflowFailureText(error, '数据结构配置不符合工作流规则'), {
      cause: error
    });
  }
}

function schemaRef(name: string) {
  return `#/schemas/${name}`;
}
