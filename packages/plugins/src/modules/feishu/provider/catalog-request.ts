import { ConnectorInvokeError } from '@keeco/connections';
import { createMcpInputValidator } from '@keeco/protocol-mcp/sdk';
import { z } from 'zod';
import type { CatalogOperation } from '../catalog/operations.generated.js';
import type { OfficeLookup, OfficePlan, RegisterFeishuOfficeTool } from './office-mcp.js';

export function localTool<S extends z.ZodObject>(
  spec: Omit<CatalogOperation, 'inputSchema'>,
  description: string,
  schema: S,
  plan: (
    args: z.output<S>,
    requestId: () => string,
    get: OfficeLookup
  ) => OfficePlan | Promise<OfficePlan>
) {
  return {
    operation: { ...spec, inputSchema: z.toJSONSchema(schema) },
    register(register: RegisterFeishuOfficeTool, requestId: () => string) {
      register(spec.name, description, schema, (args, get) => plan(args, requestId, get));
    }
  };
}

const request = z.strictObject({
  path: z.record(z.string(), z.union([z.string(), z.number().int()])).optional(),
  params: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
  data: z.record(z.string(), z.unknown()).optional()
});
const invalid = () =>
  new ConnectorInvokeError(
    'feishu_invalid_input',
    '请按此工具的授权参数定义提供 path、params 和 data。'
  );
const methods = z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);

export function registerCatalogTool(
  register: RegisterFeishuOfficeTool,
  operation: CatalogOperation
) {
  const { name, title, inputSchema } = operation;
  const schema = z.fromJSONSchema(inputSchema);
  if (!(schema instanceof z.ZodObject)) throw invalid();
  const method = methods.parse(operation.method);
  if (
    !operation.path.startsWith('/open-apis/') ||
    (operation.risk === 'read' && method !== 'GET' && method !== 'POST')
  )
    throw invalid();
  register(name, title, schema, (input) => {
    if (!createMcpInputValidator()(inputSchema, input)) throw invalid();
    const { path, params, data } = request.parse(input);
    const resource = operation.path
      .slice('/open-apis/'.length)
      .replace(/\{(\w+)\}/g, (_, key: string) => {
        const raw = path?.[key];
        if (raw === undefined || (key === 'user_mailbox_id' && raw !== 'me')) throw invalid();
        const segment = String(raw);
        if (!/^[A-Za-z0-9_.@+=-]+$/.test(segment) || segment === '.' || segment === '..')
          throw invalid();
        return encodeURIComponent(segment);
      });
    return {
      method,
      path: resource,
      ...(params ? { params } : {}),
      ...(data ? { data } : {}),
      read(value) {
        if (value == null) return { success: true };
        return z.record(z.string(), z.unknown()).parse(value);
      }
    };
  });
}
