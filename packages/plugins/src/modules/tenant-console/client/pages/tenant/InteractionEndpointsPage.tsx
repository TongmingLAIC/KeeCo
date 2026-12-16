import { Form, Input } from '@keeco/components/basic';
import { enterpriseAttachApi } from '@keeco/shared/api/interactions';
import {
  EnterpriseRegistryPage,
  trimRegistryField,
  type RegistryRow
} from './EnterpriseRegistryPage';

async function listEndpoints() {
  const { endpoints, manageableTenantId } = await enterpriseAttachApi.list();
  return {
    rows: endpoints.map((endpoint) => ({
      ...endpoint,
      name: endpoint.ref,
      displayId: endpoint.id
    })),
    manageableTenantId
  };
}

async function registerEndpoint(
  { ref, url }: { ref: string; url: string },
  expectedTenantId: string
) {
  await enterpriseAttachApi.register({ ref, url, expectedTenantId });
  return '端点 ' + ref + ' 已注册生效。';
}

async function revokeEndpoint(row: RegistryRow) {
  const { sweep } = await enterpriseAttachApi.revoke(row.id);
  return sweep === 'failed'
    ? {
        type: 'warning' as const,
        text:
          '端点 ' + row.name + ' 已撤销，后续访问将被拒绝。已打开资源的清理失败，请等待租约到期。'
      }
    : { type: 'success' as const, text: '端点 ' + row.name + ' 已撤销。' };
}

export default function TenantInteractionEndpointsPage() {
  return (
    <EnterpriseRegistryPage
      kind="endpoints"
      list={listEndpoints}
      register={registerEndpoint}
      revoke={revokeEndpoint}
    >
      <Form.Item
        name="ref"
        label="引用名称"
        normalize={trimRegistryField}
        rules={[
          { required: true, message: '请输入引用名称' },
          {
            pattern: /^[a-z][a-z0-9-]{0,63}$/,
            message: '以小写字母开头，仅含小写字母、数字和连字符，最多 64 个字符'
          }
        ]}
      >
        <Input aria-label="引用名称" placeholder="例如：team-browser" />
      </Form.Item>
      <Form.Item
        name="url"
        label="端点 URL"
        normalize={trimRegistryField}
        rules={[
          { required: true, message: '请输入端点 URL' },
          { max: 2048, message: '端点 URL 最多 2048 个字符' },
          {
            validator: async (_, value: string | undefined) => {
              if (value && (!URL.canParse(value) || !/^(?:https?|wss?):\/\//.test(value)))
                throw new Error('请输入完整的 HTTP、HTTPS、WS 或 WSS 地址');
            }
          }
        ]}
      >
        <Input aria-label="端点 URL" placeholder="http(s)/ws(s) 端点 URL" />
      </Form.Item>
    </EnterpriseRegistryPage>
  );
}
