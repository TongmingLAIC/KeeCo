import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { CommunityAuthorization } from './CommunityAuthorization';
import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { Button, Drawer, Form, Input, Select, Space } from '@keeco/components/basic';
import { apiCommand } from '@keeco/shared/api/client';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { SkillCommunityContribution } from '@keeco/plugins/skills/client';
import {
  communityPath,
  type Connection,
  type HubKind,
  canContribute,
  useCommunityTime
} from './connection';

export function CommunityAccount({
  category,
  status,
  reload
}: {
  category: HubKind;
  status: Extract<Connection, { enabled: true }>;
  reload: () => Promise<unknown>;
}) {
  const [open, setOpen] = useState(false);
  const [publisherId, setPublisherId] = useState<string>();
  const [receipt, setReceipt] = useState('');
  const [form] = Form.useForm();
  const now = useCommunityTime();
  const allowed = canContribute(status, category, now);
  const remaining = status.expiresAt ? Date.parse(status.expiresAt) - now : Infinity;
  const expiry = status.expiresAt ? new Date(status.expiresAt).toLocaleDateString() : null;
  const publish = useMutation({
    mutationFn: (fields: Record<string, unknown>) =>
      apiCommand<{ id: string; reviewStatus: string }>(communityPath + '/contributions', {
        ...fields,
        expectedPublisherId: publisherId,
        kind: category === 'agents' ? 'agent' : 'plugin'
      }),
    onError: () => reload(),
    onSuccess: (result) => {
      setReceipt(result.id);
      form.resetFields();
    }
  });
  return (
    <Space wrap>
      {status.reconnectRequired && (
        <StatusNotice as="span" tone="warning" role="status">
          {copy('社区授权已失效，请重新授权。')}
        </StatusNotice>
      )}
      {remaining <= 7 * 86400000 && (
        <StatusNotice as="span" tone="info" role="status">
          {copy(
            remaining <= 0 ? '灵玑授权已到期，请重新授权。' : '灵玑授权即将到期，可在社区续期。'
          )}{' '}
          {expiry}
        </StatusNotice>
      )}
      <Button onClick={() => setOpen(true)}>
        {status.account ? status.account.username : copy('关联社区账号')}
      </Button>
      {allowed && category === 'skills' && (
        <SkillCommunityContribution attribution={status.attribution} />
      )}
      {allowed && (category === 'plugins' || category === 'agents') && (
        <Button
          onClick={() => {
            setReceipt('');
            publish.reset();
            setPublisherId(status.account?.id);
          }}
        >
          {copy('向社区投稿')}
        </Button>
      )}
      <Drawer
        open={open}
        overlaySize="standard"
        title={copy('灵玑社区账号')}
        onClose={() => setOpen(false)}
      >
        {open && (
          <CommunityAuthorization
            key={JSON.stringify([status.attribution, status.account?.id, status.settingsUrl])}
            status={status}
            now={now}
            reload={reload}
          />
        )}
      </Drawer>
      <Drawer
        open={!!publisherId && publisherId === status.account?.id && allowed}
        overlaySize="standard"
        title={copy('向社区投稿')}
        onClose={() => setPublisherId(undefined)}
      >
        {receipt ? (
          <StatusNotice as="p" tone="success" role="status">
            {copy('提交成功，等待社区审核')} · {receipt}
          </StatusNotice>
        ) : (
          <Form
            form={form}
            layout="vertical"
            onFinish={(fields) => publish.mutate(fields)}
            initialValues={{
              version: '1.0.0',
              protocol: category === 'agents' ? 'agent' : 'native'
            }}
          >
            <Form.Item
              name="name"
              label={copy('名称')}
              rules={[{ required: true, whitespace: true }]}
            >
              <Input maxLength={100} />
            </Form.Item>
            <Form.Item
              name="key"
              label={copy('社区标识')}
              extra={copy('更新已上架条目时，沿用原社区标识和协议，填写新版本号。')}
              rules={[{ required: true, pattern: /^[a-z0-9][a-z0-9._-]{2,63}$/ }]}
            >
              <Input placeholder="my.community-item" />
            </Form.Item>
            <Form.Item name="version" label={copy('版本')} rules={[{ required: true }]}>
              <Input />
            </Form.Item>
            <Form.Item name="protocol" label={copy('协议')} rules={[{ required: true }]}>
              <Select
                options={['native', 'http', 'mcp', 'agent', 'genui'].map((value) => ({
                  value,
                  label: value
                }))}
              />
            </Form.Item>
            <Form.Item
              name="summary"
              label={copy('摘要')}
              rules={[{ required: true, whitespace: true }]}
            >
              <Input.TextArea maxLength={300} />
            </Form.Item>
            <Form.Item name="description" label={copy('说明')}>
              <Input.TextArea maxLength={20000} />
            </Form.Item>
            <p>
              {copy('公开投稿署名')} · {status.attribution}
            </p>
            <Button type="primary" htmlType="submit" loading={publish.isPending}>
              {copy('提交社区审核')}
            </Button>
            {publish.isError && (
              <StatusNotice as="p" tone="error" role="alert">
                {publish.error.message}
              </StatusNotice>
            )}
          </Form>
        )}
      </Drawer>
    </Space>
  );
}
