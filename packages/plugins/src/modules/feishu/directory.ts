import { z } from 'zod';
import { OrgSyncError, type OrgSnapshot, type OrgSyncSourceProof } from '@keeco/identity';

export interface FeishuDirectorySource {
  externalOrgId: string;
  tenantName: string;
  clientId: string;
  clientSecret: string;
  complete(externalOrgId: string): OrgSyncSourceProof;
  check?: (() => Promise<void>) & { key: string };
}
/** The application owns protocol, pagination and external organization semantics. */
export function createFeishuDirectoryLoader(
  capture: (tenantId: string, hostname?: string) => Promise<FeishuDirectorySource>
) {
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
      const response = await fetch(url, {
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
        if (data.has_more && (!data.page_token || data.page_token === page))
          throw new OrgSyncError('invalid_snapshot', 'Provider pagination did not advance', 503);
        page = data.has_more ? data.page_token! : '';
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
            if (!item.name?.trim())
              throw new OrgSyncError(
                'org_directory_fields_missing',
                '飞书未返回用户姓名，请为应用开通获取用户基本信息权限并发布版本。',
                503
              );
            if (!(item.enterprise_email || item.email)?.trim())
              throw new OrgSyncError(
                'org_directory_fields_missing',
                '飞书通讯录有成员缺少邮箱，无法安全关联账号；请检查邮箱字段权限并补全成员邮箱。',
                503
              );
            const user = users.get(item.open_id) ?? {
              id: item.open_id,
              email: item.enterprise_email || item.email || '',
              name: item.name,
              departmentIds: []
            };
            if (!user.departmentIds.includes(department.id)) user.departmentIds.push(department.id);
            users.set(item.open_id, user);
          }
          if (data.has_more && (!data.page_token || data.page_token === page))
            throw new OrgSyncError('invalid_snapshot', 'Provider pagination did not advance', 503);
          page = data.has_more ? data.page_token! : '';
        } while (page);
      }
    }
    snapshot.departments.sort((a, b) => a.id.localeCompare(b.id));
    snapshot.users = [...users.values()].sort((a, b) => a.id.localeCompare(b.id));
    for (const user of snapshot.users) user.departmentIds.sort();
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
