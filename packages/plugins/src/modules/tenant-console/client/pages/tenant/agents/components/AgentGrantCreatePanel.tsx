import { agentGrants } from '@keeco/shared/pluginUI/agentGrants';
import { agentAuthoring } from '@keeco/shared/pluginUI/agentAuthoring';
import { UnavailableSurface } from '@keeco/shared/pluginUI/optionalSurface';
import { useManagementFormDraft } from '@keeco/shared/auth/managementDrafts';
import { assetDisplayView } from '@keeco/shared/assetLocalization';
import { PrimaryActionButton } from '@keeco/components/basic';
import { App, Button, ContentState, Form, Select, Typography } from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import type { Agent } from '@keeco/shared/api/types/agentLifecycle';
import type { AgentVisibilityScope } from '@keeco/shared/api';

import { formatActivityDateTime } from '@keeco/shared/format';
import { useUsers } from '@keeco/shared/hooks';
import { VISIBILITY_SCOPE_OPTIONS } from './sandboxManifestConstants';

interface GrantValues {
  releaseId: string;
  scope: AgentVisibilityScope;
  userIds?: string[];
}

export function AgentGrantCreatePanel({
  agent,
  publishHref
}: {
  agent: Agent;
  /** Where this agent can be published; omitted when the console cannot publish it. */
  publishHref?: string;
}) {
  if (!agentGrants || !agentAuthoring) return <UnavailableSurface />;
  const { useAgentReleaseCatalog, useCreateAgentGrant } = agentGrants;
  const { presentReleaseChannel } = agentAuthoring;

  const { message } = App.useApp();
  const releasesQuery = useAgentReleaseCatalog();
  const createGrant = useCreateAgentGrant();
  const [form] = Form.useForm<GrantValues>();
  const scope = Form.useWatch('scope', form);
  const usersQuery = useUsers({ enabled: scope === 'users' });
  const [error, setError] = useState<string>();
  const releases = (releasesQuery.data ?? [])
    .filter((release) => release.agentId === agent.id && release.status === 'published')
    .sort((left, right) => right.publishedAt.localeCompare(left.publishedAt));

  const pageDraft = useManagementFormDraft(true, createGrant.isPending);
  async function authorize(values: GrantValues) {
    setError(undefined);
    try {
      const grant = await createGrant.mutateAsync({
        releaseId: values.releaseId,
        body: {
          displayName: assetDisplayView(agent).name,
          visibility: {
            scope: values.scope,
            userIds: values.scope === 'users' ? (values.userIds ?? []) : []
          },
          pinned: false
        }
      });
      pageDraft.saved();
      void message.success(
        grant.installationId ? '授权已创建，授权版本已安装' : '授权已创建，请继续安装授权版本'
      );
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '授权失败，请重试');
    }
  }

  if (releasesQuery.error) {
    return (
      <ContentState
        tone="error"
        title="发布版本加载失败"
        description={releasesQuery.error.message || undefined}
        actions={<Button onClick={() => void releasesQuery.refetch()}>重试</Button>}
      />
    );
  }
  if (!releasesQuery.isLoading && releases.length === 0) {
    return (
      <ContentState
        title="请先发布智能体"
        description="发布正式版、测试版或灰度版后，才能设置成员的使用范围。"
        actions={
          <>
            <Button onClick={() => void releasesQuery.refetch()}>刷新发布版本</Button>
            {publishHref && (
              <Link className="agent-grant-publish-link" to={publishHref}>
                去发布
              </Link>
            )}
          </>
        }
      />
    );
  }

  return (
    <div className="agent-grant-panel">
      {error ? (
        <StatusNotice as="div" tone="error" role="alert">
          {error}
        </StatusNotice>
      ) : null}
      <Form<GrantValues>
        onValuesChange={pageDraft.changed}
        form={form}
        layout="vertical"
        initialValues={{ scope: 'private' }}
        disabled={createGrant.isPending}
        onFinish={(values) => void authorize(values)}
      >
        <Form.Item
          name="releaseId"
          label="发布版本"
          rules={[{ required: true, message: '请选择已发布版本' }]}
        >
          <Select
            aria-label="发布版本"
            placeholder="选择已发布版本"
            loading={releasesQuery.isLoading}
            options={releases.map((release) => ({
              value: release.releaseId,
              label: `${presentReleaseChannel(release.channel)} · ${formatActivityDateTime(release.publishedAt)}`
            }))}
          />
        </Form.Item>
        <Form.Item name="scope" label="可见范围" rules={[{ required: true }]}>
          <Select aria-label="可见范围" options={VISIBILITY_SCOPE_OPTIONS} />
        </Form.Item>
        {scope === 'users' ? (
          <Form.Item
            name="userIds"
            label="可见成员"
            rules={[{ required: true, type: 'array', min: 1, message: '请至少选择一名成员' }]}
          >
            <Select
              aria-label="可见成员"
              mode="multiple"
              loading={usersQuery.isLoading}
              disabled={Boolean(usersQuery.error)}
              options={(usersQuery.data ?? [])
                .filter((user) => user.status === 'active')
                .map((user) => ({
                  value: user.id,
                  label: user.displayName || user.email || user.id
                }))}
            />
          </Form.Item>
        ) : null}
        {scope === 'users' && usersQuery.error && (
          <StatusNotice as="div" tone="error" role="alert">
            无法读取成员列表
            <Button
              type="link"
              loading={usersQuery.isFetching}
              onClick={() => void usersQuery.refetch()}
            >
              重试
            </Button>
          </StatusNotice>
        )}
        <PrimaryActionButton
          htmlType="submit"
          loading={createGrant.isPending}
          disabled={
            releasesQuery.isLoading ||
            !releases.length ||
            (scope === 'users' && (usersQuery.isLoading || Boolean(usersQuery.error)))
          }
        >
          创建授权
        </PrimaryActionButton>
        <Typography.Paragraph type="secondary" className="agent-grant-note">
          智能体的可见范围不包含模型、应用或数据的访问权限。使用时会核对发起人的资源授权。
        </Typography.Paragraph>
      </Form>
    </div>
  );
}
