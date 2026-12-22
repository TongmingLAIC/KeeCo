import { EgressError } from '@keeco/connections';
import { z } from 'zod';
import { catalogByName } from './catalog.js';
import { isFeishuMcpTool } from './mcp-tools.js';

const mcpOrigin = 'https://mcp.feishu.cn';
const apiOrigins = ['https://open.feishu.cn', 'https://accounts.feishu.cn'];
export const feishuProviderOrigins = Object.freeze([...apiOrigins, mcpOrigin]);
export const feishuMcpEndpoint = `${mcpOrigin}/mcp`;

const toolHeader = 'x-lark-mcp-allowed-tools';
const mcpHeaders = new Set([
  'accept',
  'content-type',
  'mcp-protocol-version',
  'mcp-session-id',
  toolHeader
]);
// Only completed, account-bound OAuth and device grants have this storage shape.
const userCredential = z.strictObject({
  token: z
    .string()
    .max(64 * 1024)
    .regex(/^[A-Za-z0-9._~+/-]+=*$/),
  subject: z
    .string()
    .trim()
    .min(1)
    .refine((subject) => !subject.startsWith('app:')),
  tenant: z.string().trim().min(1),
  label: z.string().min(1),
  refreshToken: z.string().optional(),
  refreshExpiresAt: z.number().optional()
});
const refused = () => new EgressError('egress_origin_refused', '飞书请求与授权范围不符。');

export function injectFeishuCredential(credential: unknown, request: Request): Request {
  request.signal.throwIfAborted();
  const origin = new URL(request.url).origin;
  const headers = new Headers(request.headers);
  if (origin === mcpOrigin) {
    const tool = headers.get(toolHeader);
    if (
      request.url !== feishuMcpEndpoint ||
      request.method !== 'POST' ||
      !request.body ||
      headers.get('content-type')?.toLowerCase() !== 'application/json' ||
      [...headers.keys()].some((name) => !mcpHeaders.has(name)) ||
      !tool ||
      (!isFeishuMcpTool(tool) && !catalogByName.get(tool)?.remote)
    )
      throw refused();
    const grant = userCredential.safeParse(credential);
    if (!grant.success) throw refused();
    headers.set('x-lark-mcp-uat', grant.data.token);
    return new Request(request, { headers, redirect: 'manual' });
  }
  if (
    !apiOrigins.includes(origin) ||
    [...headers.keys()].some((name) => name.startsWith('x-lark-mcp-') || name.startsWith('mcp-'))
  )
    throw refused();
  const record =
    credential && typeof credential === 'object' ? (credential as Record<string, unknown>) : null;
  const token =
    typeof credential === 'string'
      ? credential
      : (record?.accessToken ?? record?.access_token ?? record?.token);
  // Device authorization and refresh supply their own authentication with no stored grant.
  if (!token) return request;
  if (typeof token !== 'string' || /[\r\n\0]/.test(token)) throw refused();
  headers.set('authorization', `Bearer ${token}`);
  return new Request(request, { headers });
}
