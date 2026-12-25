import { z } from 'zod';
import { digest, McpBoundaryError, type McpTool } from './types.js';

export const MCP_OPERATION_KEY = 'ac.cn.tlaic.keeco/operation';

const name = z.string().regex(/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$/);
const field = z
  .string()
  .regex(/^[a-zA-Z_][a-zA-Z0-9_-]{0,63}$/)
  .refine(
    (key) =>
      !['__proto__', 'prototype', 'constructor', '_meta', 'operationId', 'inputDigest'].includes(
        key
      )
  );
const declaration = z.strictObject({
  scope: name,
  objectFields: z.array(field).min(1).max(8),
  checkTool: name
});
export type McpBusinessOperation = z.infer<typeof declaration>;

export function mcpOperationDeclaration(tool: {
  name: string;
  _meta?: Record<string, unknown> | undefined;
  annotations?:
    { readOnlyHint?: boolean | undefined; destructiveHint?: boolean | undefined } | undefined;
}) {
  const value = tool._meta?.[MCP_OPERATION_KEY];
  if (value === undefined) return {};
  const parsed = declaration.safeParse(value);
  if (
    !parsed.success ||
    !name.safeParse(tool.name).success ||
    ['resource.list', 'resource.read'].includes(tool.name)
  )
    throw new McpBoundaryError('invalid_operation_declaration');
  const operation = parsed.data;
  const check = operation.checkTool === tool.name;
  if (
    new Set(operation.objectFields).size !== operation.objectFields.length ||
    check !== (tool.annotations?.readOnlyHint === true) ||
    (check && tool.annotations?.destructiveHint)
  )
    throw new McpBoundaryError('invalid_operation_declaration');
  operation.objectFields.sort();
  return { businessOperation: { ...operation, ...(check ? { check: true as const } : {}) } };
}

/** Resolve references only after the complete, single-provider catalog has been observed. */
export function validateMcpOperationCatalog(tools: readonly McpTool[]): void {
  const scopes = new Map<string, { signature: string; check: boolean; write: boolean }>();
  for (const tool of tools) {
    const operation = tool.businessOperation;
    if (!operation) continue;
    const { properties, required } = tool.inputSchema;
    if (!properties || typeof properties !== 'object' || !Array.isArray(required))
      throw new McpBoundaryError('invalid_operation_fields');
    const fields = operation.objectFields.map((key) => {
      const property = (properties as Record<string, unknown>)[key];
      if (
        !Object.hasOwn(properties, key) ||
        !required.includes(key) ||
        !property ||
        typeof property !== 'object' ||
        !('type' in property) ||
        (property.type !== 'string' && property.type !== 'integer')
      )
        throw new McpBoundaryError('invalid_operation_fields');
      return [key, property.type];
    });
    if (operation.check && Object.keys(properties).length !== fields.length)
      throw new McpBoundaryError('invalid_operation_fields');
    const signature = digest([operation.checkTool, fields]);
    const prior = scopes.get(operation.scope);
    if (prior && prior.signature !== signature)
      throw new McpBoundaryError('conflicting_operation_scope');
    scopes.set(operation.scope, {
      signature,
      check: !!(prior?.check || operation.check),
      write: !!(prior?.write || !operation.check)
    });
  }
  for (const scope of scopes.values())
    if (!scope.check || !scope.write) throw new McpBoundaryError('incomplete_operation_scope');
}

export function mcpInterfaceSchemaDigest(tools: readonly McpTool[]): string {
  const ordered = tools.some((tool) => tool.businessOperation)
    ? [...tools].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    : tools;
  return `sha256:${digest(
    ordered.map(({ name, inputSchema, outputSchema, businessOperation }) => ({
      name,
      inputSchema,
      ...(outputSchema ? { outputSchema } : {}),
      ...(businessOperation ? { businessOperation } : {})
    }))
  )}`;
}

export function matchesMcpInterface(tools: readonly McpTool[], pin: string | undefined) {
  if (pin === undefined) return !tools.some((tool) => tool.businessOperation);
  // The ordinary session and published catalog predate operation declarations and use different ordering.
  return (
    pin === mcpInterfaceSchemaDigest(tools) ||
    (!tools.some((tool) => tool.businessOperation) &&
      pin === mcpInterfaceSchemaDigest([...tools].sort((a, b) => a.name.localeCompare(b.name))))
  );
}

const referencePart = z.string().min(1).max(256).regex(/^\S+$/);
const reference = z.strictObject({ operationId: referencePart, inputDigest: referencePart });
export type McpOperationRef = z.infer<typeof reference>;

export function mcpOperationReference(value: unknown): McpOperationRef | undefined {
  return reference.safeParse(value).data;
}

const evidence = z.object({
  state: z.literal('succeeded'),
  result: z.object({
    isError: z.literal(false).optional(),
    structuredContent: z.strictObject({
      [MCP_OPERATION_KEY]: z.discriminatedUnion('status', [
        reference.extend({ status: z.literal('applied'), postconditionsVerified: z.literal(true) }),
        reference.extend({ status: z.literal('not_applied'), noLateEffect: z.literal(true) })
      ])
    })
  })
});

export function mcpOperationEvidence(value: unknown) {
  return evidence.safeParse(value).data?.result.structuredContent[MCP_OPERATION_KEY];
}
