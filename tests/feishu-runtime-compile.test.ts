import { createMcpInputValidator } from '@keeco/protocol-mcp/sdk';
import { expect, it } from 'vitest';
import { compileCatalog } from '../packages/plugins/src/modules/feishu/catalog/compile.js';

const get = {
  id: 'reports.get',
  path: 'reports/{report_id}',
  httpMethod: 'GET',
  risk: 'read',
  description: '查看报告。https://example.com',
  scopes: ['insights:report:read', 'insights:report'],
  requiredScopes: ['insights:extra'],
  accessTokens: ['user'],
  parameters: {
    report_id: { type: 'string', location: 'path', required: true },
    page: { type: 'integer', location: 'query', min: '1' }
  }
};

function service(methods: Record<string, unknown> = { get }) {
  return {
    name: 'insights',
    title: '洞察 API',
    version: 'v1',
    servicePath: '/open-apis/insights/v1',
    resources: { reports: { methods } }
  };
}

it('compiles a previously unknown authorized service and binds all required scopes to each alternative', () => {
  const { services, operations } = compileCatalog([service()]);
  expect(services).toEqual({ insights: '洞察' });
  expect(operations).toMatchObject([
    {
      name: 'insights.reports.get',
      title: '查看报告',
      method: 'GET',
      path: '/open-apis/insights/v1/reports/{report_id}',
      risk: 'read',
      scopes: [
        ['insights:report:read', 'insights:extra'],
        ['insights:report', 'insights:extra']
      ]
    }
  ]);
  const validate = createMcpInputValidator();
  const valid = (report_id: string, params = {}) =>
    validate(operations[0]!.inputSchema, { path: { report_id }, params });
  expect(valid('report-42', { page: 1 })).toBe(true);
  for (const segment of ['..', '%2f', 'id?q=1', 'a/b']) expect(valid(segment)).toBe(false);
  for (const params of [{ page: 0 }, { page: '1' }, { access_token: 'x' }])
    expect(valid('report-42', params)).toBe(false);
});

it('indexes literal routes even for excluded tools, strips unsupported inputs and checks nested bodies', () => {
  const action = {
    path: 'reports/search',
    httpMethod: 'POST',
    scopes: ['insights:report'],
    accessTokens: ['tenant'],
    id: 'reports.search',
    risk: 'read'
  };
  const methods = {
    get,
    search: action,
    create: {
      ...action,
      path: 'reports',
      id: 'reports.create',
      accessTokens: ['user'],
      risk: 'write',
      requestBody: {
        redirectUri: { type: 'string' },
        items: {
          required: true,
          type: 'array',
          properties: {
            kind: {
              type: 'string',
              required: true,
              enum: ['daily'],
              description: '周期 https://example.com'
            }
          }
        }
      }
    }
  };
  const { operations } = compileCatalog([service(methods)]);
  expect(operations.map((o) => o.name)).toEqual([
    'insights.reports.create',
    'insights.reports.get'
  ]);
  expect(JSON.stringify(operations)).not.toContain('example.com');
  const validate = createMcpInputValidator();
  expect(validate(operations[1]!.inputSchema, { path: { report_id: 'search' } })).toBe(false);
  const items = [{ kind: 'daily' }];
  const valid = (data: unknown) => validate(operations[0]!.inputSchema, { data });
  expect(valid({ items })).toBe(true);
  expect(valid({ items: [{}] })).toBe(false);
  expect(valid({ items: [{ kind: 'other' }] })).toBe(false);
  expect(valid({ items, redirectUri: 'https://example.com' })).toBe(false);
});

it('rejects malformed shards and metadata that could redirect calls, replace credentials or disguise writes', () => {
  for (const override of [
    { path: 'reports/../{report_id}' },
    { path: 'reports/{other_id}' },
    { path: 'reports/%2f/{report_id}' },
    { path: 'reports/{report_id}/delete' },
    { scopes: ['mail:user_mailbox:read'] },
    { headers: { Authorization: 'test' } },
    { parameters: { ...get.parameters, authorization: { type: 'string', location: 'query' } } },
    {
      parameters: {
        ...get.parameters,
        page: { type: 'integer', location: 'query', $ref: 'https://example.com' }
      }
    },
    { httpMethod: 'DELETE' },
    { httpMethod: 'POST' },
    { risk: 'unknown' },
    { scopes: [] },
    { accessTokens: ['tenant'] }
  ])
    expect(() => compileCatalog([service({ get: { ...get, ...override } })])).toThrow();
  const auth = { ...service(), name: 'auth', servicePath: '/open-apis/auth/v1' };
  for (const input of [
    [],
    [auth],
    [service(), service()],
    [{ ...service(), servicePath: 'https://example.com/open-apis/insights/v1' }],
    [{ ...service(), servicePath: '/open-apis/mail/v1' }],
    [{ ...service(), description: 'x'.repeat(9000) }],
    [service({ get: { ...get, responseBody: JSON.parse('{"__proto__":{}}') } })]
  ])
    expect(() => compileCatalog(input)).toThrow();
});
