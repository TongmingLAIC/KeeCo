import { MCP_OPERATION_KEY } from '@keeco/protocol-mcp';

export const declaration = {
  scope: 'order.submit',
  objectFields: ['orderId'],
  checkTool: 'lookup'
};

export function operationCatalog(scope = declaration.scope) {
  return ['submit', 'confirm', 'lookup'].map((name) => ({
    name,
    inputSchema: {
      type: 'object',
      properties: { orderId: { type: 'string' } },
      required: ['orderId'],
      additionalProperties: false
    },
    annotations: { readOnlyHint: name === 'lookup' },
    _meta: { [MCP_OPERATION_KEY]: { ...declaration, scope } }
  }));
}
