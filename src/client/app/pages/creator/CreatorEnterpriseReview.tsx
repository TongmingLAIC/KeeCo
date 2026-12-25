import { ContentState } from '@keeco/components/basic/ContentState';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import {
  Building2,
  CircleCheck,
  CircleMinus,
  Clock3,
  CornerUpLeft,
  TriangleAlert
} from 'lucide-react';
import { Button, Drawer, Space, StatusNotice, Tag } from '@keeco/components/basic';
import { ListRow } from '@keeco/components/advanced/PageSkeletons';
import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import {
  creatorReviews,
  creatorReviewStatus,
  type CreatorReviewKind,
  type CreatorReview,
  type EmployeeReviews
} from '@keeco/shared/api/enterpriseCreatorReviews';
import { formatActivityDateTime } from '@keeco/shared/format';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { useNavigate } from 'react-router-dom';
import { catalogAccountConnectionHref } from '../../plugins/catalog/managementContributions';

export interface CreatorEnterpriseTarget {
  kind: CreatorReviewKind;
  sourceId: string;
  workId: string;
  name: string;
}

export function CreatorReviewBadge({
  review,
  showEnterprise
}: {
  review: CreatorReview;
  showEnterprise?: boolean;
}) {
  const [Icon, color] =
    review.decision === 'returned'
      ? [CornerUpLeft, 'warning']
      : review.decision === 'pending'
        ? [Clock3, 'processing']
        : review.delivery === 'published'
          ? [CircleCheck, 'success']
          : review.delivery === 'withdrawn' || review.delivery === 'superseded'
            ? [CircleMinus, 'default']
            : review.delivery === 'withdraw_pending' || review.delivery === 'not_ready'
              ? [TriangleAlert, 'warning']
              : [Clock3, 'processing'];
  return (
    <Tag
      className="creator-review-badge"
      color={color}
      icon={<Icon size={13} aria-hidden />}
      style={{ color: 'var(--keeco-color-text-body)' }}
    >
      {showEnterprise && review.tenantName && <>{review.tenantName} · </>}
      {creatorReviewStatus(review)}
    </Tag>
  );
}

export function CreatorEnterpriseReview({
  target,
  enterprise,
  scope,
  onClose
}: {
  target: CreatorEnterpriseTarget;
  enterprise: EmployeeReviews['targets'][number];
  scope: string;
  onClose(): void;
}) {
  const client = useQueryClient();
  const go = useNavigate();
  const [beforeId, setBeforeId] = useState<string>();
  const history = useQuery({
    queryKey: ['employee-creator-reviews', scope, target.kind, target.workId, beforeId],
    queryFn: ({ signal }) =>
      creatorReviews.employee(
        { kind: target.kind, workId: target.workId, ...(beforeId ? { beforeId } : {}) },
        signal
      ),
    retry: false,
    refetchInterval: 15_000
  });
  const active = history.data?.targets.find((item) => item.id === enterprise.id);
  const reviews = history.data?.reviews.filter((review) => review.tenantId === enterprise.id) ?? [];
  const latest = beforeId ? undefined : reviews[0];
  const blocked =
    latest?.decision === 'pending' ||
    latest?.delivery === 'awaiting_publish' ||
    latest?.delivery === 'not_ready' ||
    latest?.delivery === 'withdraw_pending';
  const submit = useMutation({
    mutationFn: (tenantId: string) =>
      creatorReviews.submit({ tenantId, kind: target.kind, sourceId: target.sourceId }),
    onSuccess: async () => {
      setBeforeId(undefined);
      await client.invalidateQueries({ queryKey: ['employee-creator-reviews', scope] });
    }
  });

  return (
    <Drawer
      open
      overlaySize="form"
      title={copy('企业审核')}
      onClose={onClose}
      footer={
        active && !history.isError ? (
          <Button
            type="primary"
            loading={submit.isPending}
            disabled={blocked || !!beforeId}
            onClick={() => submit.mutate(active.id)}
          >
            {copy(latest ? '提交更新审核' : '提交企业审核')}
          </Button>
        ) : undefined
      }
    >
      <Space orientation="vertical" size="middle" style={{ width: '100%' }}>
        <div className="creator-enterprise-heading">
          <Building2 size={21} aria-hidden />
          <div>
            <strong>{active?.name ?? enterprise.name}</strong>
            <div>{target.name}</div>
          </div>
        </div>
        {history.isPending && <ContentState busy title={copy('读取中')} />}
        {history.isError && (
          <LoadFailure title={copy('无法读取企业审核记录')} onRetry={history.refetch} />
        )}
        {history.isSuccess && !active && (
          <StatusNotice
            tone="warning"
            role="status"
            actions={
              history.data.desktop ? (
                <Button
                  variant="outlined"
                  size="small"
                  onClick={() => go(catalogAccountConnectionHref('enterprise'))}
                >
                  {copy('管理企业连接')}
                </Button>
              ) : undefined
            }
          >
            {copy(history.data.desktop ? '企业连接暂不可用' : '当前账号没有可投稿的企业')}
          </StatusNotice>
        )}
        {submit.error && (
          <StatusNotice tone="error" role="alert">
            {submit.error.message}
          </StatusNotice>
        )}
        {reviews.map((review) => (
          <ListRow key={review.id}>
            <div className="creator-enterprise-history-entry">
              <div className="creator-work-heading">
                <strong>
                  {copy('版本')} {review.sourceVersion}
                </strong>
                <CreatorReviewBadge review={review} />
                <span className="creator-work-detail">
                  {copy('提交于')} {formatActivityDateTime(review.submittedAt)}
                  {review.reviewedAt && (
                    <>
                      {' '}
                      · {copy('审核于')} {formatActivityDateTime(review.reviewedAt)}
                    </>
                  )}
                </span>
              </div>
              {review.reason && (
                <StatusNotice as="p" tone={review.decision === 'returned' ? 'warning' : 'info'}>
                  {review.reason}
                </StatusNotice>
              )}
            </div>
          </ListRow>
        ))}
        {(history.data?.nextCursor || beforeId) && (
          <Space>
            {beforeId && (
              <Button type="text" onClick={() => setBeforeId(undefined)}>
                {copy('查看最新记录')}
              </Button>
            )}
            {history.data?.nextCursor && (
              <Button type="text" onClick={() => setBeforeId(history.data!.nextCursor!)}>
                {copy('更早的记录')}
              </Button>
            )}
          </Space>
        )}
      </Space>
    </Drawer>
  );
}
