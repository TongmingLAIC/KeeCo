import type { LoginEventReader, LoginEventFilter } from './storage/login-event-reader.js';
import type { Pool } from 'pg';
import type { FastifyRequest } from 'fastify';
import { newEntityId } from '@keeco/ids';
import { describeLoginDevice } from '@keeco/identity';

export interface LoginEventInput {
  method: 'password' | 'feishu';
  result: 'success' | 'failure' | 'limited';
  accountId?: string | null;
  userId?: string;
  email?: string;
  reason?: string;
  failureCount?: number;
  remainingAttempts?: number;
}
export type LoginEventWriter = (request: FastifyRequest, event: LoginEventInput) => Promise<void>;

/** Audit only the authenticated owner context. Membership alone never exposes
 * personal sign-in history to an organization. Unknown/ambiguous failures have
 * no tenant attribution and are not returned by the tenant history endpoint. */
export function loginEventWriter(pool: Pool): LoginEventWriter {
  return async (request, event) => {
    const subjects = await pool.query<{
      id: string;
      tenant_id: string;
      email: string;
      account_id: string;
    }>(
      `SELECT u.id,u.tenant_id,u.email,coalesce(m.account_id,'') AS account_id FROM identity_users u
       LEFT JOIN identity_account_memberships m ON m.user_id=u.id
       WHERE ($1::text IS NOT NULL AND u.id=$1)
          OR ($1::text IS NULL AND $2::text IS NOT NULL AND u.id=(SELECT owner_user_id FROM identity_accounts WHERE id=$2))
          OR ($1::text IS NULL AND $2::text IS NULL AND lower(btrim(u.email))=$3)`,
      [event.userId ?? null, event.accountId ?? null, event.email?.trim().toLowerCase() ?? '']
    );
    const subject = subjects.rows.length === 1 ? subjects.rows[0] : undefined;
    if (event.result === 'success' && !subject) throw new Error('已认证登录审计主体不可用。');
    await pool.query(
      `INSERT INTO login_events(id,tenant_id,user_id,account_id,email,outcome,method,surface,reason,ip,user_agent,request_id,failure_count,remaining_attempts)
       VALUES($1,$2,$3,$4,$5,$6,$7,'app',$8,$9,$10,$11,$12,$13)`,
      [
        newEntityId(),
        subject?.tenant_id ?? '',
        subject?.id ?? '',
        subject?.account_id ?? event.accountId ?? '',
        subject?.email ?? event.email?.trim().toLowerCase().slice(0, 320) ?? '',
        event.result,
        event.method,
        event.reason ?? '',
        request.ip,
        request.headers['user-agent']?.slice(0, 1024) ?? '',
        request.id.slice(0, 200),
        event.failureCount ?? 0,
        event.remainingAttempts ?? 0
      ]
    );
  };
}

export class LoginEventQueryError extends Error {}
export async function listLoginEvents(
  store: LoginEventReader,
  tenantId: string,
  query: Record<string, unknown>
) {
  const integer = (key: string, fallback: number, max: number) => {
    const value = query[key] === undefined ? fallback : Number(query[key]);
    if (!Number.isSafeInteger(value) || value < 1 || value > max)
      throw new LoginEventQueryError('分页参数无效');
    return value;
  };
  const page = integer('page', 1, 1000000),
    pageSize = integer('pageSize', 20, 200);
  const filters: Record<string, string> = {};
  for (const [key, column, allowed] of [
    ['method', 'method', ['password', 'feishu', 'email_otp', 'wecom', 'dingtalk', 'unknown']],
    ['result', 'outcome', ['success', 'failure', 'limited']],
    ['surface', 'surface', ['app', 'admin', 'platform', 'unknown']]
  ] as const)
    if (query[key] !== undefined) {
      if (!allowed.includes(query[key] as never)) throw new LoginEventQueryError('筛选参数无效');
      filters[column] = String(query[key]);
    }
  if (query.userId !== undefined) {
    if (typeof query.userId !== 'string' || !query.userId.length || query.userId.length > 200)
      throw new LoginEventQueryError('成员标识无效');
    filters.user_id = query.userId;
  }
  if (query['search'] !== undefined) {
    if (typeof query['search'] !== 'string' || query['search'].length > 320)
      throw new LoginEventQueryError('搜索参数无效');
    filters.search = query['search'].trim();
  }
  for (const key of ['from', 'to'])
    if (query[key!] !== undefined) {
      const value = query[key!];
      if (typeof value !== 'string' || !Number.isFinite(Date.parse(value)))
        throw new LoginEventQueryError('登录时间无效');
      filters[key!] = new Date(value).toISOString();
    }
  if (
    query['from'] &&
    query['to'] &&
    Date.parse(String(query['from'])) > Date.parse(String(query['to']))
  )
    throw new LoginEventQueryError('开始时间不能晚于结束时间');
  const order = query['order'] === 'asc' ? 'ASC' : 'DESC';
  const columns: Record<string, string> = {
    occurredAt: 'created_at',
    account: 'email',
    method: 'method',
    result: 'outcome'
  };
  const sort =
    typeof query['sort'] === 'string' ? (columns[query['sort']] ?? 'created_at') : 'created_at';
  const result = await store.loginEvents(tenantId, {
    ...filters,
    sort,
    order,
    page,
    pageSize
  } as LoginEventFilter);
  return {
    data: result.data.map((row: Record<string, unknown>) => {
      const device = describeLoginDevice(String(row['user_agent'] ?? ''));
      return {
        id: row['id'],
        userId: row['user_id'] || undefined,
        account: row['email'],
        method: row['method'],
        result: row['outcome'],
        reason: row['reason'],
        ipAddress: row['ip'],
        userAgent: row['user_agent'],
        browser: device.browser,
        operatingSystem: device.platform,
        deviceType:
          device.kind === 'phone' ? 'mobile' : device.kind === 'unknown' ? 'other' : device.kind,
        surface: row['surface'],
        failureCount: row['failure_count'],
        remainingAttempts: row['remaining_attempts'],
        requestId: row['request_id'],
        occurredAt: new Date(String(row['created_at'])).toISOString()
      };
    }),
    pagination: { current: page, pageSize, total: result.total }
  };
}
