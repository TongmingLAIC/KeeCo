import { z } from 'zod';
import {
  OrgSyncError,
  type OrgSnapshot,
  type OrgSnapshotWarning,
  type OrgSyncSourceProof
} from '@keeco/identity';

export interface FeishuDirectorySource {
  externalOrgId: string;
  tenantName: string;
  clientId: string;
  clientSecret: string;
  complete(externalOrgId: string): OrgSyncSourceProof;
  check?: (() => Promise<void>) & { key: string };
}

// An omitted end-of-list flag must not turn a partial directory into
// evidence that previously synchronized members disappeared.
function nextPage(data: { has_more?: boolean; page_token?: string }, seen: Set<string>) {
  if (data.has_more === false) return '';
  const token = data.page_token;
  if (data.has_more !== true || typeof token !== 'string' || !token.trim() || seen.has(token))
    throw new OrgSyncError('invalid_snapshot', '飞书通讯录分页不完整，请重新同步。', 503);
  seen.add(token);
  return token;
}

/** The application owns protocol, pagination and external organization semantics. */
export function createFeishuDirectoryLoader(
  capture: (tenantId: string, hostname?: string) => Promise<FeishuDirectorySource>,
  options?: { fetchImpl?: typeof fetch }
) {
  const fetchImpl = options?.fetchImpl ?? fetch;
  return async (tenantId: string, loginHostname?: string): Promise<OrgSnapshot> => {
    const captured = await capture(tenantId, loginHostname);
    const check = captured.check;
    const settings = {
      corp_id: captured.externalOrgId,
      tenant_name: captured.tenantName,
      client_id: captured.clientId
    };
    const secret = captured.clientSecret;
    let verifiedExternalOrgId: string | undefined;
    const signal = AbortSignal.timeout(60000);
    let requests = 0;
    const call = async (
      url: string,
      body?: unknown,
      token?: string
    ): Promise<Record<string, unknown>> => {
      if (++requests > 500)
        throw new OrgSyncError(
          'org_snapshot_too_large',
          'Organization snapshot exceeded request budget',
          503
        );
      await check?.();
      const response = await fetchImpl(url, {
        signal,
        redirect: 'error',
        method: body ? 'POST' : 'GET',
        headers: {
          ...(body ? { 'content-type': 'application/json' } : {}),
          ...(token ? { authorization: `Bearer ${token}` } : {})
        },
        ...(body ? { body: JSON.stringify(body) } : {})
      });
      if (!response.ok)
        throw new OrgSyncError(
          'org_provider_unavailable',
          'Organization provider request failed',
          503
        );
      const data = (await response.json()) as Record<string, unknown>;
      if (
        (data['code'] !== undefined && data['code'] !== 0) ||
        (data['errcode'] !== undefined && data['errcode'] !== 0)
      )
        throw new OrgSyncError(
          'org_provider_unavailable',
          'Organization provider refused the directory request',
          503
        );
      return data;
    };
    const snapshot: OrgSnapshot = { externalOrgId: settings.corp_id, departments: [], users: [] };
    // Members skipped so the rest of the directory can still sync. The org-sync
    // validator requires a valid unique email per user; skipping keeps that
    // invariant while the run reports exactly who was left out.
    const warnings: OrgSnapshotWarning[] = [];
    const reported = new Set<string>();
    const warn = (warning: OrgSnapshotWarning) => {
      const key = `${warning.kind}:${warning.id}`;
      if (!reported.has(key)) {
        reported.add(key);
        warnings.push(warning);
      }
    };
    const claimedEmails = new Map<string, string>();
    const users = new Map<string, OrgSnapshot['users'][number]>();
    {
      const auth = await call(
        'https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal',
        { app_id: settings.client_id, app_secret: secret }
      );
      const token = auth['tenant_access_token'];
      if (typeof token !== 'string')
        throw new OrgSyncError('org_provider_unavailable', 'Provider token unavailable', 503);
      // Both enterprise credentials and the login Host fallback must prove the
      // configured enterprise with this exact token before any directory read.
      // tenant/query takes no target tenant parameter; corp_id is not proof.
      let tenantKey: string;
      try {
        const tenant = z
          .object({
            code: z.literal(0),
            data: z.object({ tenant: z.object({ tenant_key: z.string().min(1) }) })
          })
          .parse(
            await call('https://open.feishu.cn/open-apis/tenant/v2/tenant/query', undefined, token)
          );
        tenantKey = tenant.data.tenant.tenant_key;
      } catch {
        throw new OrgSyncError(
          'org_tenant_unverified',
          '无法核验飞书应用所属企业。请为实际使用的应用开通并发布“读取所属企业信息”权限（tenant:tenant:readonly），确认企业绑定后重试。',
          503
        );
      }
      if (tenantKey !== settings.corp_id)
        throw new OrgSyncError(
          'org_tenant_mismatch',
          '飞书应用所属企业与当前企业绑定不一致，请核对应用凭据和企业标识后重试。',
          503
        );
      verifiedExternalOrgId = tenantKey;
      snapshot.departments.push({
        id: '0',
        name: settings.tenant_name || settings.corp_id,
        parentId: null,
        representsOrganization: true
      });
      const departmentAliases = new Map<string, string>([['0', '0']]);
      const departmentPages = new Set<string>();
      let page = '';
      do {
        const data = (
          await call(
            `https://open.feishu.cn/open-apis/contact/v3/departments/0/children?department_id_type=open_department_id&fetch_child=true&page_size=50${page ? `&page_token=${encodeURIComponent(page)}` : ''}`,
            undefined,
            token
          )
        )['data'] as {
          items?: {
            open_department_id: string;
            department_id?: string;
            name: string;
            parent_department_id?: string;
          }[];
          has_more?: boolean;
          page_token?: string;
        };
        if (
          !data ||
          (!Array.isArray(data.items) && !(data.items === undefined && data.has_more === false))
        )
          throw new OrgSyncError('invalid_snapshot', 'Provider departments missing', 503);
        for (const item of data.items ?? []) {
          if (!item.open_department_id || typeof item.parent_department_id !== 'string')
            throw new OrgSyncError(
              'invalid_snapshot',
              'Provider department identity or parent missing',
              503
            );
          if (!item.name?.trim())
            throw new OrgSyncError(
              'org_directory_fields_missing',
              '飞书未返回部门名称，请为应用开通获取部门基础信息权限并发布版本。',
              503
            );
          departmentAliases.set(item.open_department_id, item.open_department_id);
          if (item.department_id)
            departmentAliases.set(item.department_id, item.open_department_id);
          snapshot.departments.push({
            id: item.open_department_id,
            name: item.name,
            parentId: item.parent_department_id
          });
        }
        page = nextPage(data, departmentPages);
      } while (page);
      for (const department of snapshot.departments) {
        if (department.parentId !== null) {
          const parentId = departmentAliases.get(department.parentId);
          if (!parentId)
            throw new OrgSyncError(
              'invalid_snapshot',
              'Provider department parent outside snapshot',
              503
            );
          department.parentId = parentId;
        }
      }
      for (const department of snapshot.departments) {
        const memberPages = new Set<string>();
        page = '';
        do {
          const data = (
            await call(
              `https://open.feishu.cn/open-apis/contact/v3/users/find_by_department?department_id_type=open_department_id&user_id_type=open_id&department_id=${encodeURIComponent(department.id)}&page_size=50${page ? `&page_token=${encodeURIComponent(page)}` : ''}`,
              undefined,
              token
            )
          )['data'] as {
            items?: { open_id: string; email?: string; enterprise_email?: string; name: string }[];
            has_more?: boolean;
            page_token?: string;
          };
          if (
            !data ||
            (!Array.isArray(data.items) && !(data.items === undefined && data.has_more === false))
          )
            throw new OrgSyncError('invalid_snapshot', 'Provider users missing', 503);
          for (const item of data.items ?? []) {
            if (typeof item.open_id !== 'string' || !item.open_id.trim())
              throw new OrgSyncError('invalid_snapshot', '飞书未返回成员标识，请重新同步。', 503);
            if (!item.name?.trim())
              throw new OrgSyncError(
                'org_directory_fields_missing',
                '飞书未返回用户姓名，请为应用开通获取用户基本信息权限并发布版本。',
                503
              );
            const existing = users.get(item.open_id);
            if (existing) {
              // The member is already known with a valid email from an earlier
              // department; only the membership accumulates here.
              if (!existing.departmentIds.includes(department.id))
                existing.departmentIds.push(department.id);
              continue;
            }
            const email = (item.enterprise_email || item.email || '').trim();
            if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
              warn({ kind: 'member_without_email', id: item.open_id, name: item.name });
              continue;
            }
            const claimedBy = claimedEmails.get(email.toLowerCase());
            if (claimedBy) {
              warn({ kind: 'duplicate_email', id: item.open_id, name: item.name });
              continue;
            }
            claimedEmails.set(email.toLowerCase(), item.open_id);
            users.set(item.open_id, {
              id: item.open_id,
              email,
              name: item.name,
              departmentIds: [department.id]
            });
          }
          page = nextPage(data, memberPages);
        } while (page);
      }
    }
    snapshot.departments.sort((a, b) => a.id.localeCompare(b.id));
    snapshot.users = [...users.values()].sort((a, b) => a.id.localeCompare(b.id));
    for (const user of snapshot.users) user.departmentIds.sort();
    if (warnings.length) snapshot.warnings = warnings;
    if (verifiedExternalOrgId) {
      const proof = captured.complete(verifiedExternalOrgId);
      snapshot.sourceProof = check
        ? { ...proof, reference: check.key + '/' + proof.reference }
        : proof;
    }
    await check?.();
    return snapshot;
  };
}
