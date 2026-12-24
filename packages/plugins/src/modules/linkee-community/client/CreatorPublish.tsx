import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { Button, Drawer, Space } from '@keeco/components/basic';
import { useNavigate } from 'react-router-dom';
import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { apiGet } from '@keeco/shared/api/client';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { linkeeCommunitySubmissionUrl, type LinkeeSubmissionStatus } from '@keeco/contracts';
import {
  CommunityCapabilityContribution,
  SkillCommunityContribution,
  canContribute,
  useCommunityConnection,
  useCommunityTime,
  type Connection
} from './capabilities/community.publication';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { capabilityHref } from '@keeco/shared/pluginUI/catalogLinks';

import type { PublishTarget } from '@keeco/shared/pluginUI/creatorPublication';
type PluginWork = Omit<Exclude<PublishTarget, { kind: 'skills' }>, 'kind'>;

const communityPlugin = '@keeco/plugins/linkee-community';
const communityKey = /^[a-z0-9][a-z0-9._-]{2,63}$/;
const communityVersion = /^\d+\.\d+\.\d+(-[\w.]+)?$/;

/** Where a plugin's listing starts. What the community's rules do not take is left to fill in. */
export function pluginListing(plugin: PluginWork) {
  return {
    name: plugin.name.slice(0, 100),
    key: communityKey.test(plugin.key) ? plugin.key : '',
    version: plugin.version && communityVersion.test(plugin.version) ? plugin.version : '1.0.0',
    summary: (plugin.summary.trim() || plugin.name).slice(0, 300),
    protocol: 'native' as const
  };
}

function Blocked({
  notice,
  action,
  submissionsUrl,
  review,
  onClose
}: {
  notice: string;
  /** The one step that can unblock publishing. */
  action: { label: string; run(): void };
  submissionsUrl?: string | undefined;
  review?: ReactNode;
  onClose(): void;
}) {
  return (
    <Drawer
      open
      overlaySize="form"
      title={copy('发布')}
      onClose={onClose}
      footer={
        <Space>
          {submissionsUrl && (
            <Button href={submissionsUrl} target="_blank" rel="noreferrer">
              {copy('查看社区投稿')}
            </Button>
          )}
          <Button type="primary" onClick={action.run}>
            {action.label}
          </Button>
        </Space>
      }
    >
      {review}
      <StatusNotice as="p" tone="warning" role="status">
        {notice}
      </StatusNotice>
    </Drawer>
  );
}

/** Publishing a work today goes to the community, once it is enabled and the account may submit. */
export function CreatorPublish({
  target,
  onClose
}: {
  target: PublishTarget | null;
  onClose(): void;
}) {
  // The community is read while a work is being published, not on every visit to the works.
  const community = useCommunityConnection(!!target);
  if (!target) return null;
  return <Opened target={target} onClose={onClose} community={community} />;
}

function Opened({
  target,
  onClose,
  community
}: {
  target: PublishTarget;
  onClose(): void;
  community: UseQueryResult<Connection>;
}) {
  const go = useNavigate();
  const now = useCommunityTime();
  const status = community.data?.enabled ? community.data : null;
  const review =
    status?.submissionsUrl && status.account ? (
      <WorkReview
        target={target}
        publisherId={status.account.id}
        submissionsUrl={status.submissionsUrl}
      />
    ) : undefined;
  const toCommunity = () =>
    go(capabilityHref(new URLSearchParams(), { plugin: communityPlugin }, '/market/plugins'));
  if (community.isPending && !community.data) return null;
  if (community.isError && !community.data)
    return (
      <Blocked
        notice={copy('无法读取灵玑社区状态')}
        action={{ label: copy('重试'), run: () => void community.refetch() }}
        onClose={onClose}
      />
    );
  if (!status)
    return (
      <Blocked
        notice={copy('请先在插件中心启用灵玑社区。')}
        action={{ label: copy('前往灵玑社区'), run: toCommunity }}
        onClose={onClose}
      />
    );
  if (!canContribute(status, target.kind, now))
    return (
      <Blocked
        notice={copy(
          status.submissionsUrl
            ? '当前社区账号暂不可提交此类作品。'
            : '请先启用灵玑社区并关联账号。'
        )}
        action={{ label: copy('前往灵玑社区'), run: toCommunity }}
        submissionsUrl={status.submissionsUrl}
        review={review}
        onClose={onClose}
      />
    );
  if (target.kind === 'skills')
    return (
      <SkillCommunityContribution
        key={JSON.stringify([target.skillId, status.account?.id, status.settingsUrl])}
        skillId={target.skillId}
        attribution={status.attribution}
        submissionsUrl={status.submissionsUrl}
        reviewStatus={review}
        open
        onClose={onClose}
      />
    );
  return (
    <CommunityCapabilityContribution
      key={JSON.stringify([target.key, status.settingsUrl])}
      kind={target.kind}
      publisherId={status.account?.id ?? ''}
      attribution={status.attribution}
      submissionsUrl={status.submissionsUrl}
      defaults={{
        ...pluginListing(target),
        protocol: target.kind === 'agents' ? 'agent' : 'native'
      }}
      sourceId={target.sourceId ?? target.key}
      review={review}
      open
      onClose={onClose}
    />
  );
}

function WorkReview({
  target,
  publisherId,
  submissionsUrl
}: {
  target: PublishTarget;
  publisherId: string;
  submissionsUrl: string;
}) {
  const { user } = useAuth();
  const work = target.kind === 'skills' ? target.skillId : (target.sourceId ?? target.key);
  const query = useQuery({
    queryKey: [
      'linkee-work-review',
      authSubjectId(user),
      user?.tenantId,
      submissionsUrl,
      publisherId,
      target.kind,
      work
    ],
    queryFn: ({ signal }) =>
      apiGet<{ review: LinkeeSubmissionStatus | null }>(
        target.kind === 'skills'
          ? '/api/v1/skills/hub/contributions'
          : '/api/v1/linkee-community/contributions',
        {
          signal,
          query:
            target.kind === 'skills'
              ? { skillId: work }
              : {
                  kind: target.kind === 'agents' ? 'agent' : 'plugin',
                  sourceId: work,
                  key: pluginListing(target).key
                }
        }
      ),
    retry: false,
    refetchInterval: 15_000
  });
  if (query.isError)
    return (
      <StatusNotice tone="warning">
        {copy('暂时无法读取社区审核状态')}
        <Button type="link" onClick={() => void query.refetch()}>
          {copy('重试')}
        </Button>
        <Button type="link" href={submissionsUrl} target="_blank" rel="noreferrer">
          {copy('查看社区投稿')}
        </Button>
      </StatusNotice>
    );
  const row = query.data?.review;
  if (!row) return null;
  const label =
    row.reviewStatus === 'pending'
      ? '提交成功，等待社区审核'
      : row.reviewStatus === 'rejected'
        ? '社区审核未通过'
        : row.reviewStatus === 'approved'
          ? row.isListed
            ? '已发布到社区'
            : '社区已下架'
          : row.reviewStatus === 'draft'
            ? '草稿'
            : '社区投稿状态不可用';
  return (
    <StatusNotice tone={row.reviewStatus === 'rejected' ? 'warning' : 'info'} role="status">
      <div>
        {copy(label)} · {row.key} · v{row.version}
      </div>
      {row.reviewNote && <div>{row.reviewNote}</div>}
      {row.publishedVersion && row.publishedVersion !== row.version && (
        <div>
          {copy('当前上架版本')} v{row.publishedVersion}
        </div>
      )}
      <Button
        href={linkeeCommunitySubmissionUrl(submissionsUrl, row.id)}
        target="_blank"
        rel="noreferrer"
        type="link"
      >
        {copy('查看社区投稿')}
      </Button>
    </StatusNotice>
  );
}
