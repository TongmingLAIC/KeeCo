import { Form, Input } from '@keeco/components/basic';
import { enterpriseDevicesApi } from '@keeco/shared/api/interactions';
import {
  EnterpriseRegistryPage,
  trimRegistryField,
  type RegistryRow
} from './EnterpriseRegistryPage';

async function listDevices() {
  const { devices, manageableTenantId } = await enterpriseDevicesApi.list();
  return {
    rows: devices.map((device) => ({
      ...device,
      name: device.label,
      displayId: device.nodeId,
      credentialActive: device.credentialActive
    })),
    manageableTenantId
  };
}

async function registerDevice(
  { nodeId, label }: { nodeId: string; label?: string },
  expectedTenantId: string
) {
  await enterpriseDevicesApi.register({ nodeId, ...(label ? { label } : {}), expectedTenantId });
  return '设备已注册，企业有效成员可使用该节点。';
}

async function revokeDevice(row: RegistryRow) {
  await enterpriseDevicesApi.revoke(row.displayId, row.id);
  return {
    type: 'success' as const,
    text: '设备 ' + (row.name || row.displayId) + ' 已撤销企业授权。'
  };
}

export default function TenantInteractionDevicesPage() {
  return (
    <EnterpriseRegistryPage
      kind="devices"
      list={listDevices}
      register={registerDevice}
      revoke={revokeDevice}
    >
      <Form.Item
        name="nodeId"
        label="节点 ID"
        normalize={trimRegistryField}
        rules={[
          { required: true, message: '请输入节点 ID' },
          {
            pattern: /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
            message: '请从节点配对页复制完整的节点 ID'
          }
        ]}
      >
        <Input aria-label="节点 ID" placeholder="从节点配对页复制" />
      </Form.Item>
      <Form.Item
        name="label"
        label="设备标注（可选）"
        normalize={trimRegistryField}
        rules={[{ max: 120, message: '标注最多 120 个字符' }]}
      >
        <Input placeholder="例如：前台 MacBook" />
      </Form.Item>
    </EnterpriseRegistryPage>
  );
}
