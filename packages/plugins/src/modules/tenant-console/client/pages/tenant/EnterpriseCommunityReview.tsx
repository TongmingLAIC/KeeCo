import { communityReview } from '@keeco/shared/pluginUI/communityReview';
import { UnavailableSurface } from '@keeco/shared/pluginUI/optionalSurface';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import {
  Button,
  ContentState,
  Drawer,
  Form,
  Input,
  Popconfirm,
  Select,
  StatusNotice
} from '@keeco/components/basic';

import { apiGet, apiRequest } from '@keeco/shared/api/client';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { useAuth } from '@keeco/shared/auth';
import {
  linkeeCommunitySubmissionUrl,
  linkeePublicationStatementVersion,
  type LinkeeCommunityStatus,
  type LinkeeSubmissionStatus
} from '@keeco/contracts';
import type {
  CreatorReviewDetail,
  CreatorReviewKind
} from '@keeco/shared/api/enterpriseCreatorReviews';

const base = '/api/v1/agent-center/creator-reviews/';
const permissionKind = { agent: 'agents', plugin: 'plugins', skill: 'skills' } as const;
type SubmissionForm = {
  consent: boolean;
  key: string;
  version: string;
  operatingSystems?: string[];
  clientTypes?: string[];
  tags?: string[];
};

export function EnterpriseCommunityEntry({
  tenantId,
  kind,
  work
}: {
  tenantId: string;
  kind: CreatorReviewKind;
  work?: CreatorReviewDetail;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button onClick={() => setOpen(true)}>{work ? '社区投稿' : '灵玑社区连接'}</Button>
      {open && (
        <Drawer
          open
          overlaySize="form"
          title={work ? '企业作品社区投稿' : '灵玑社区连接'}
          onClose={() => setOpen(false)}
        >
          <EnterpriseCommunityPanel tenantId={tenantId} kind={kind} work={work} />
        </Drawer>
      )}
    </>
  );
}

function EnterpriseCommunityPanel({
  tenantId,
  kind,
  work
}: {
  tenantId: string;
  kind: CreatorReviewKind;
  work?: CreatorReviewDetail | undefined;
}) {
  if (!communityReview) return <UnavailableSurface />;
  const { useCommunityTime, canContribute, CommunityPublishConsent } = communityReview;

  const { user } = useAuth();
  const now = useCommunityTime();
  const cache = useQueryClient();
  const query = { tenantId, kind };
  const scope = ['enterprise-community', tenantId, kind, authSubjectId(user)];
  const connection = useQuery({
    queryKey: scope,
    queryFn: ({ signal }) =>
      apiGet<LinkeeCommunityStatus & { canManageConnection: boolean }>(base + 'community', {
        query,
        signal
      }),
    retry: false,
    refetchInterval: ({ state }) => (state.data?.authorizationRequest ? 3000 : false)
  });
  const change = useMutation({
    mutationFn: (action: 'authorize' | 'disconnect') =>
      apiRequest(base + 'community', { query, body: { action } }),
    onSuccess: () => cache.invalidateQueries({ queryKey: scope })
  });
  const status = connection.data;
  const linked =
    status?.team &&
    status.account &&
    !status.reconnectRequired &&
    status.authorization.state === 'verified';
  const workPath = base + work?.id + '/community';
  const workKey = [...scope, 'review', status?.team?.id, status?.account?.id, work?.id];
  const history = useQuery({
    queryKey: workKey,
    enabled: !!linked && !!work,
    queryFn: ({ signal }) =>
      apiGet<{ review: LinkeeSubmissionStatus | null }>(workPath, { query, signal }),
    retry: false,
    refetchInterval: 15_000
  });
  const submit = useMutation({
    mutationFn: ({ consent, operatingSystems, clientTypes, tags, ...fields }: SubmissionForm) => {
      if (!consent || !status?.account || !status.team)
        throw new Error('请先确认内容授权声明和发布团队。');
      return apiRequest(workPath, {
        query,
        body: {
          ...fields,
          expectedPublisherId: status.account.id,
          expectedTeamId: status.team.id,
          authorization: { agreed: true, statementVersion: linkeePublicationStatementVersion },
          ...(kind === 'skill' ? { tags, compatibility: { operatingSystems, clientTypes } } : {})
        }
      });
    },
    onSuccess: () => cache.invalidateQueries({ queryKey: workKey })
  });
  const current = history.data?.review;
  const canSubmit =
    work?.delivery === 'published' &&
    linked &&
    status &&
    canContribute(status, permissionKind[kind], now) &&
    history.isSuccess &&
    current?.reviewStatus !== 'pending';

  return (
    <div className="creator-review">
      <div className="creator-review-toolbar">
        {status?.team && (
          <span className="creator-review-hint">
            已关联 {status.team.name} · {status.account?.username}
          </span>
        )}
        <Button loading={connection.isFetching} onClick={() => void connection.refetch()}>
          刷新状态
        </Button>
        {status?.account && status.canManageConnection && (
          <Popconfirm
            title="断开灵玑社区连接？"
            description="断开后不能再向社区投稿，已投稿的作品不受影响。"
            okText="断开连接"
            okButtonProps={{ danger: true }}
            cancelText="取消"
            onConfirm={() => change.mutateAsync('disconnect')}
          >
            <Button danger loading={change.isPending}>
              断开连接
            </Button>
          </Popconfirm>
        )}
      </div>
      {connection.isPending && <ContentState busy title="正在读取社区连接" />}
      {connection.error && (
        <StatusNotice tone="error" role="alert">
          {connection.error.message}
        </StatusNotice>
      )}
      {change.error && <StatusNotice tone="error">{change.error.message}</StatusNotice>}
      {status?.canManageConnection &&
        !linked &&
        (status.authorizationRequest ? (
          <Button href={status.authorizationRequest.url} target="_blank" rel="noreferrer">
            前往社区选择团队并授权
          </Button>
        ) : (
          <Button
            type="primary"
            loading={change.isPending}
            onClick={() => change.mutate('authorize')}
          >
            关联社区企业团队
          </Button>
        ))}
      {history.error && <StatusNotice tone="error">{history.error.message}</StatusNotice>}
      {current && (
        <StatusNotice tone={current.reviewStatus === 'rejected' ? 'warning' : 'info'} role="status">
          <div>
            {current.key} · v{current.version} ·{' '}
            {current.reviewStatus === 'rejected'
              ? '已退回修改'
              : current.reviewStatus === 'pending'
                ? '待社区审核'
                : current.reviewStatus === 'approved'
                  ? current.isListed
                    ? '社区已上架'
                    : '社区已下架'
                  : '社区状态不可用'}
          </div>
          {current.reviewNote && <div>{current.reviewNote}</div>}
          {current.publishedVersion && <div>当前上架版本 v{current.publishedVersion}</div>}
        </StatusNotice>
      )}
      {status?.submissionsUrl && linked && (
        <Button
          href={linkeeCommunitySubmissionUrl(status.submissionsUrl, current?.id)}
          target="_blank"
          rel="noreferrer"
        >
          查看社区投稿
        </Button>
      )}
      {status && !linked && !status.canManageConnection && (
        <StatusNotice tone="info">请联系企业管理员关联社区团队。</StatusNotice>
      )}
      {canSubmit && (
        <Form<SubmissionForm>
          layout="vertical"
          key={status.team?.id}
          initialValues={{
            key: current?.key ?? '',
            version: current?.reviewStatus === 'rejected' ? current.version : current ? '' : '1.0.0'
          }}
          onFinish={(fields) => submit.mutate(fields)}
        >
          <Form.Item
            label="社区标识"
            name="key"
            rules={[{ required: true, pattern: /^[a-z0-9][a-z0-9.-]{2,63}$/ }]}
          >
            <Input disabled={!!current} />
          </Form.Item>
          <Form.Item
            label="版本"
            name="version"
            rules={[{ required: true, pattern: /^\d+\.\d+\.\d+$/ }]}
          >
            <Input placeholder="1.0.0" />
          </Form.Item>
          {kind === 'skill' && (
            <>
              <Form.Item
                label="社区标签"
                name="tags"
                rules={[
                  { type: 'array', required: true, min: 1, max: 12 },
                  { type: 'array', defaultField: { type: 'string', whitespace: true, max: 32 } }
                ]}
              >
                <Select mode="tags" maxCount={12} />
              </Form.Item>
              <Form.Item label="支持平台" name="operatingSystems" rules={[{ required: true }]}>
                <Select
                  mode="multiple"
                  options={['darwin', 'win32', 'linux', 'ios', 'android'].map((value) => ({
                    value
                  }))}
                />
              </Form.Item>
              <Form.Item label="客户端" name="clientTypes" rules={[{ required: true }]}>
                <Select
                  mode="multiple"
                  options={['desktop', 'web', 'mobile'].map((value) => ({ value }))}
                />
              </Form.Item>
            </>
          )}
          <Form.Item
            name="consent"
            rules={[
              {
                validator: (_, value: unknown) =>
                  value === true
                    ? Promise.resolve()
                    : Promise.reject(new Error('请先同意内容授权声明'))
              }
            ]}
          >
            <CommunityPublishConsent />
          </Form.Item>
          <Button type="primary" htmlType="submit" loading={submit.isPending}>
            提交社区审核
          </Button>
        </Form>
      )}
      {submit.error && (
        <StatusNotice tone="error" role="alert">
          {submit.error.message}
        </StatusNotice>
      )}
      {!!work && work.delivery !== 'published' && !current && (
        <StatusNotice tone="info">企业发布后可向社区投稿。</StatusNotice>
      )}
    </div>
  );
}
