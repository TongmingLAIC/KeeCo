import type { IJsonSchema } from '@flowgram.ai/form-materials';
import type {
  WorkflowSpec,
  NodeSpec,
  ScalarValue,
  SchemaFormat,
  SchemaType,
  ValueSchema
} from '@keeco/contracts/graph-definition';

export const FLOWGRAM_OUTPUT_SCHEMA_META_KEY = 'keecoOutputSchema';
export const FLOWGRAM_SCHEMA_REGISTRY_META_KEY = 'keecoSchemaRegistry';

export type FlowgramSchemaRegistry = Readonly<Record<string, IJsonSchema>>;
type CanonicalSchemaCollection = readonly WorkflowSpec['graph']['schemas'][number][];

const flowgramSchemaRegistryCache = new WeakMap<
  CanonicalSchemaCollection,
  FlowgramSchemaRegistry
>();

export function flowgramOutputSchema(
  node: NodeSpec,
  schemas: WorkflowSpec['graph']['schemas']
): IJsonSchema {
  return flowgramOutputSchemaForPorts(node.outputs, flowgramSchemaRegistry(schemas));
}

export function flowgramOutputSchemaForPorts(
  outputs: NodeSpec['outputs'],
  registry: FlowgramSchemaRegistry
): IJsonSchema {
  return {
    type: 'object',
    properties: Object.fromEntries(
      outputs.map((output) => [output.name, registry[output.schemaRef] ?? {}])
    ),
    required: outputs.map(({ name }) => name)
  };
}

export function flowgramSchemaRegistry(schemas: CanonicalSchemaCollection): FlowgramSchemaRegistry {
  const cached = flowgramSchemaRegistryCache.get(schemas);
  if (cached) return cached;
  const registry = Object.freeze(
    Object.fromEntries(
      schemas.map(({ name, schema }) => [`#/schemas/${name}`, flowgramValueSchema(schema)])
    )
  );
  flowgramSchemaRegistryCache.set(schemas, registry);
  return registry;
}

export function flowgramSchemaForReference(
  reference: string,
  schemas: readonly WorkflowSpec['graph']['schemas'][number][]
): IJsonSchema | undefined {
  if (!reference.startsWith('#/schemas/')) return undefined;
  return flowgramSchemaRegistry(schemas)[reference];
}

export function flowgramValueSchema(schema: ValueSchema): IJsonSchema {
  const enumValues = schema.enum
    .map(scalarValue)
    .filter((value): value is number | string => value !== undefined);
  const description = schema.description?.trim();
  return {
    type: schema.type,
    ...(schema.presentation ? { 'x-keeco-presentation': schema.presentation } : {}),
    ...(description ? { description } : {}),
    ...(schema.format ? { format: schema.format } : {}),
    ...(schema.nullable ? { nullable: true } : {}),
    ...(enumValues.length > 0 ? { enum: enumValues } : {}),
    ...(schema.properties.length > 0
      ? {
          properties: Object.fromEntries(
            schema.properties.map(({ name, schema: propertySchema }) => [
              name,
              flowgramValueSchema(propertySchema)
            ])
          )
        }
      : {}),
    ...(schema.required.length > 0 ? { required: schema.required } : {}),
    ...(schema.items ? { items: flowgramValueSchema(schema.items) } : {})
  };
}

export function canonicalValueSchema(schema: IJsonSchema): ValueSchema {
  const type = canonicalSchemaType(schema);
  const description = schema.description?.trim();
  const properties = Object.entries(schema.properties ?? {}).map(([name, propertySchema]) => ({
    name,
    schema: canonicalValueSchema(propertySchema)
  }));
  const propertyNames = new Set(properties.map(({ name }) => name));
  const required = (schema.required ?? []).filter((name) => propertyNames.has(name));
  const format = canonicalSchemaFormat(schema.type === 'date-time' ? 'date-time' : schema.format);
  const nullable = Boolean((schema as IJsonSchema & { nullable?: boolean }).nullable);
  if (type === 'array' && !schema.items) {
    throw new Error('数组数据结构需要声明元素类型。');
  }
  return {
    type,
    ...((schema as IJsonSchema & { 'x-keeco-presentation'?: ValueSchema['presentation'] })[
      'x-keeco-presentation'
    ]
      ? {
          presentation: (
            schema as IJsonSchema & {
              'x-keeco-presentation': NonNullable<ValueSchema['presentation']>;
            }
          )['x-keeco-presentation']
        }
      : {}),
    ...(description ? { description } : {}),
    ...(nullable ? { nullable: true } : {}),
    ...(format ? { format } : {}),
    enum: (schema.enum ?? []).map((value): ScalarValue => {
      if (typeof value === 'string') {
        return { kind: 'string', string: value };
      }
      if (type === 'integer' && Number.isSafeInteger(value)) {
        return { kind: 'integer', integer: value };
      }
      return { kind: 'number', number: String(value) };
    }),
    properties,
    required,
    ...(schema.items ? { items: canonicalValueSchema(schema.items) } : {})
  };
}

function canonicalSchemaType(schema: IJsonSchema): SchemaType {
  if (schema.type === 'enum') return 'string';
  if (schema.type === 'date-time') return 'string';
  if (schema.type === 'map') {
    throw new Error('当前工作流规范暂不支持 FlowGram Map 类型，请改用对象字段。');
  }
  if (
    schema.type === 'null' ||
    schema.type === 'boolean' ||
    schema.type === 'integer' ||
    schema.type === 'number' ||
    schema.type === 'string' ||
    schema.type === 'object' ||
    schema.type === 'array'
  ) {
    return schema.type;
  }
  return schema.properties ? 'object' : 'string';
}

function canonicalSchemaFormat(value: string | undefined): SchemaFormat | undefined {
  return value === 'date-time' || value === 'duration' || value === 'uri' ? value : undefined;
}

function scalarValue(value: ScalarValue): number | string | undefined {
  switch (value.kind) {
    case 'null':
      return undefined;
    case 'boolean':
      return undefined;
    case 'integer':
      return value.integer ?? 0;
    case 'number': {
      const number = Number(value.number);
      return Number.isFinite(number) ? number : undefined;
    }
    case 'string':
      return value.string ?? '';
  }
}
