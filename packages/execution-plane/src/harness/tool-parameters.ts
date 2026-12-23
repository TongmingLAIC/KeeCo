import { modelFacingToolSchema } from '@keeco/agent-runtime/portable';
import type { JsonSchemaNode } from '@keeco/harness/runtime/tools';

/** The exact schema registered with ToolRuntime and committed in native intent. */
export function nativeToolParameters(
  schema: Record<string, unknown> | undefined,
  sealed?: { capability?: string; operations: readonly string[]; application?: object | null }
): Record<string, unknown> {
  const parameters = { ...schema, additionalProperties: false };
  return sealed ? modelFacingToolSchema(parameters, sealed) : parameters;
}

type Schema = Record<string, unknown>;
const isSchema = (value: unknown): value is Schema =>
  !!value && typeof value === 'object' && !Array.isArray(value);

/** No value can match two of these: their types differ, or a required constant does. */
function exclusive(nodes: readonly JsonSchemaNode[]): boolean {
  const distinct = (values: unknown[]) =>
    !values.includes(undefined) && new Set(values).size === nodes.length;
  return (
    distinct(nodes.map(({ type }) => (type === 'integer' ? 'number' : type))) ||
    !!nodes[0]?.required?.some((key) =>
      distinct(
        nodes.map((node) =>
          node.required?.includes(key) ? node.properties?.[key]?.const : undefined
        )
      )
    )
  );
}

/**
 * The part of a declared output ToolRuntime enforces: structure, enums and
 * constants. Formats and ranges stay with the owner, and alternatives that
 * could both match are left open, since a valid result must never be refused.
 */
export function nativeToolOutput(schema: unknown): JsonSchemaNode {
  if (!isSchema(schema)) return {};
  const branches =
    schema.oneOf ??
    schema.anyOf ??
    (Array.isArray(schema.type)
      ? schema.type.map((type) => ({ ...schema, type, enum: undefined }))
      : undefined);
  if (Array.isArray(branches)) {
    const nodes = branches.map(nativeToolOutput);
    if (nodes.length === 1) return nodes[0]!;
    return exclusive(nodes) ? { oneOf: nodes } : {};
  }
  const { type } = schema;
  if (type === 'object') {
    const properties = Object.fromEntries(
      Object.entries(isSchema(schema.properties) ? schema.properties : {}).map(([key, child]) => [
        key,
        nativeToolOutput(child)
      ])
    );
    const required = Array.isArray(schema.required) ? schema.required.map(String) : [];
    for (const key of required) properties[key] ??= {};
    return {
      type,
      properties,
      required,
      ...(schema.additionalProperties === false ? { additionalProperties: false } : {})
    };
  }
  if (type === 'array') return { type, items: nativeToolOutput(schema.items) };
  if (typeof type !== 'string') return {};
  return {
    type,
    ...(schema.enum ? { enum: schema.enum } : {}),
    ...(Object.hasOwn(schema, 'const') ? { const: schema.const } : {})
  } as JsonSchemaNode;
}

/** Whether a dotted path names a declared field, in any alternative; `*` is any list entry. */
export function declaresField(schema: unknown, path: string): boolean {
  const [key, ...rest] = path.split('.');
  if (!isSchema(schema)) return false;
  const branches = schema.oneOf ?? schema.anyOf;
  if (Array.isArray(branches)) return branches.some((branch) => declaresField(branch, path));
  const child =
    key === '*' ? schema.items : isSchema(schema.properties) ? schema.properties[key!] : undefined;
  return child !== undefined && (!rest.length || declaresField(child, rest.join('.')));
}
