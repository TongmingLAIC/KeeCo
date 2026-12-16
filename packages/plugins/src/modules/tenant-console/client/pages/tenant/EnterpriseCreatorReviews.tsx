import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { ArrowLeft, Bot, ChevronRight, Puzzle, Sparkles } from 'lucide-react';
import {
  Disclosure,
  Button,
  ContentState,
  Drawer,
  Input,
  Popconfirm,
  Select,
  StatusNotice,
  Tag
} from '@keeco/components/basic';
import { ListRow } from '@keeco/components/advanced/PageSkeletons';
import { DetailSection, DetailSummary, FieldGrid } from '@keeco/components/advanced/DetailLayout';
import {
  creatorReviews,
  creatorReviewStatus,
  type CreatorReview,
  type CreatorReviewCommand,
  type CreatorReviewDetail,
  type CreatorReviewKind
} from '@keeco/shared/api/enterpriseCreatorReviews';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { useAuth } from '@keeco/shared/auth';
import { formatActivityDateTime } from '@keeco/shared/format';
import { queryKeys } from '@keeco/shared/hooks/queryKeys';
import { agentStudioPath } from './agents/agentRoutes';
import { rebaseAdminHref, tenantRoute } from '@keeco/shared/menu/consoleRoutes';
import { EnterpriseCommunityEntry } from './EnterpriseCommunityReview';

const titles = { agent: '智能体创作审核', skill: '技能创作审核', plugin: '插件创作审核' } as const;

export function EnterpriseCreatorReviewEntry({
  kind,
  tenantId
}: {
  kind: CreatorReviewKind;
  tenantId: string | null;
}) {
  const [open, setOpen] = useState(false);
  if (!tenantId) return null;
  return (
    <>
      <Button variant="outlined" onClick={() => setOpen(true)}>
        创作审核
      </Button>
      {open && (
        <ReviewInbox
          key={tenantId + kind}
          kind={kind}
          tenantId={tenantId}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}

const nouns = { agent: '智能体', skill: '技能', plugin: '插件' } as const;
const kindIcons = {
  agent: <Bot size={18} />,
  skill: <Sparkles size={18} />,
  plugin: <Puzzle size={18} />
} as const;

function reasonLabel(review: CreatorReview) {
  if (review.decision === 'returned') return '退回原因';
  if (review.delivery === 'withdrawn' || review.delivery === 'withdraw_pending') return '下架原因';
  return '审核说明';
}

function reviewTone(review: CreatorReview) {
  if (review.decision === 'returned') return 'warning';
  if (review.decision === 'pending') return 'processing';
  if (review.delivery === 'published') return 'success';
  if (review.delivery === 'withdrawn' || review.delivery === 'superseded') return 'default';
  return 'warning';
}

function ReviewStatus({ review }: { review: CreatorReview }) {
  return (
    <Tag color={reviewTone(review)} bordered={false}>
      {creatorReviewStatus(review)}
    </Tag>
  );
}

function ReviewInbox({
  kind,
  tenantId,
  onClose
}: {
  kind: CreatorReviewKind;
  tenantId: string;
  onClose(): void;
}) {
  const { user } = useAuth();
  const subject = authSubjectId(user);
  const [selectedId, setSelectedId] = useState<string>();
  const [beforeId, setBeforeId] = useState<string>();
  const query = useQuery({
    queryKey: ['enterprise-creator-reviews', tenantId, kind, subject, beforeId],
    queryFn: ({ signal }) =>
      creatorReviews.inbox({ tenantId, kind, ...(beforeId ? { beforeId } : {}) }, signal),
    retry: false
  });
  return (
    <Drawer open overlaySize="wide" title={titles[kind]} onClose={onClose}>
      {selectedId ? (
        <ReviewDetail
          key={selectedId}
          id={selectedId}
          tenantId={tenantId}
          kind={kind}
          onBack={() => setSelectedId(undefined)}
          onLeave={onClose}
        />
      ) : (
        <div className="creator-review">
          <div className="creator-review-toolbar">
            <span className="creator-review-hint">
              员工提交的{nouns[kind]}经审核通过后，才能发布到企业。
            </span>
            <Button loading={query.isFetching} onClick={() => void query.refetch()}>
              刷新
            </Button>
            <EnterpriseCommunityEntry tenantId={tenantId} kind={kind} />
          </div>
          {query.isPending && <ContentState busy title="正在读取投稿" />}
          {query.isError && (
            <ContentState
              tone="error"
              title="无法读取创作审核"
              description={query.error.message || undefined}
              actions={
                <Button loading={query.isFetching} onClick={() => void query.refetch()}>
                  重试
                </Button>
              }
            />
          )}
          {query.isSuccess && !query.data.reviews.length && (
            <ContentState
              title={beforeId ? '没有更早的投稿' : '暂无员工投稿'}
              description={beforeId ? undefined : `员工提交${nouns[kind]}送审后，会出现在这里。`}
              actions={
                beforeId ? (
                  <Button onClick={() => setBeforeId(undefined)}>查看最新记录</Button>
                ) : undefined
              }
            />
          )}
          {query.data && query.data.reviews.length > 0 && (
            <div className="creator-review-list" aria-label="投稿列表">
              {query.data.reviews.map((review) => (
                <ListRow
                  key={review.id}
                  className="creator-review-row"
                  aria-label={`${review.title} · ${creatorReviewStatus(review)}`}
                  onOpen={() => setSelectedId(review.id)}
                >
                  <div className="creator-review-row-main">
                    <strong>{review.title}</strong>
                    <span>
                      {review.submittedBy} · 版本 {review.sourceVersion} ·{' '}
                      {formatActivityDateTime(review.submittedAt)}
                    </span>
                  </div>
                  <ReviewStatus review={review} />
                  <ChevronRight size={16} aria-hidden className="creator-review-go" />
                </ListRow>
              ))}
            </div>
          )}
          {query.data && (query.data.nextCursor || beforeId) && (
            <div className="creator-review-pager">
              {beforeId && <Button onClick={() => setBeforeId(undefined)}>查看最新记录</Button>}
              {query.data.nextCursor && (
                <Button onClick={() => setBeforeId(query.data.nextCursor!)}>更早的记录</Button>
              )}
            </div>
          )}
        </div>
      )}
    </Drawer>
  );
}

function ReviewDetail({
  id,
  tenantId,
  kind,
  onBack,
  onLeave
}: {
  id: string;
  tenantId: string;
  kind: CreatorReviewKind;
  onBack(): void;
  /** Closes the review drawer before leaving for another console page. */
  onLeave(): void;
}) {
  const { user } = useAuth();
  const client = useQueryClient();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const [reason, setReason] = useState('');
  const [reasonFor, setReasonFor] = useState<'return' | 'withdraw'>();
  const [file, setFile] = useState<string>();
  const subject = authSubjectId(user);
  const detailKey = ['enterprise-creator-review', tenantId, kind, subject, id];
  const detail = useQuery({
    queryKey: detailKey,
    queryFn: ({ signal }) => creatorReviews.detail(id, { tenantId, kind }, signal),
    retry: false
  });
  const fileContents = useQuery({
    queryKey: [...detailKey, 'file', file],
    enabled: !!file,
    queryFn: ({ signal }) => creatorReviews.file(id, { tenantId, kind, path: file! }, signal),
    retry: false
  });
  const command = useMutation({
    mutationFn: (input: CreatorReviewCommand) =>
      creatorReviews.command(id, { tenantId, kind }, input),
    onSuccess: async () => {
      setReason('');
      setReasonFor(undefined);
      await Promise.all([
        client.invalidateQueries({ queryKey: detailKey }),
        client.invalidateQueries({ queryKey: ['enterprise-creator-reviews', tenantId, kind] }),
        client.invalidateQueries({ queryKey: ['employee-creator-reviews'] }),
        client.invalidateQueries({
          queryKey:
            kind === 'agent'
              ? queryKeys.agentLifecycle.all
              : kind === 'skill'
                ? queryKeys.tenantSkills.skills
                : ['cordis-governance', tenantId]
        })
      ]);
    }
  });
  const leave = (path: string) => {
    onLeave();
    navigate(rebaseAdminHref(path, pathname));
  };
  const row = detail.data;
  const awaiting = row?.delivery === 'awaiting_publish';
  const withdrawable =
    row?.delivery === 'published' ||
    row?.delivery === 'not_ready' ||
    (kind === 'skill' && row?.delivery === 'superseded');
  const plugin = row?.inspection.kind === 'plugin' ? row.inspection : undefined;
  return (
    <div className="creator-review">
      <div className="creator-review-toolbar creator-review-nav">
        <Button type="text" icon={<ArrowLeft size={16} aria-hidden />} onClick={onBack}>
          返回审核列表
        </Button>
        <Button loading={detail.isFetching} onClick={() => void detail.refetch()}>
          刷新状态
        </Button>
      </div>
      {detail.isPending && <ContentState busy title={interfaceCopy('读取中')} />}
      {detail.isError && (
        <ContentState
          tone="error"
          title="无法读取送审版本"
          description={detail.error.message || undefined}
          actions={
            <Button loading={detail.isFetching} onClick={() => void detail.refetch()}>
              重试
            </Button>
          }
        />
      )}
      {row && (
        <>
          <DetailSummary
            icon={kindIcons[kind]}
            title={row.title}
            meta={<ReviewStatus review={row} />}
            subtitle={`${row.submittedBy} 提交 · 版本 ${row.sourceVersion} · ${formatActivityDateTime(row.submittedAt)}`}
          />
          {row.reason && (
            <StatusNotice as="div" tone="warning">
              <strong>{reasonLabel(row)}</strong>
              <p className="creator-review-reason">{row.reason}</p>
            </StatusNotice>
          )}
          {command.error && (
            <StatusNotice tone="error" role="alert">
              {command.error.message}
            </StatusNotice>
          )}
          <div className="creator-review-actions">
            {row.decision === 'pending' && (
              <Button
                type="primary"
                loading={command.isPending}
                onClick={() => command.mutate({ action: 'approve' })}
              >
                审核通过
              </Button>
            )}
            {(row.decision === 'pending' || awaiting) && (
              <Button disabled={command.isPending} onClick={() => setReasonFor('return')}>
                退回修改
              </Button>
            )}
            {kind === 'agent' && row.targetId && row.decision === 'approved' && (
              <Button
                type={awaiting ? 'primary' : 'default'}
                onClick={() => leave(agentStudioPath(tenantId, row.targetId!))}
              >
                {awaiting ? '进入检测与发布' : '打开企业智能体'}
              </Button>
            )}
            {((awaiting && kind !== 'agent') || (row.delivery === 'not_ready' && plugin)) && (
              <>
                {plugin && !plugin.codeApproved && (
                  <Popconfirm
                    title="确认此摘要对应的插件代码已审查？"
                    okText="确认代码已审查"
                    cancelText="取消"
                    onConfirm={() =>
                      command.mutateAsync({ action: 'approve-code', digest: plugin.digest })
                    }
                  >
                    <Button variant="outlined" loading={command.isPending}>
                      确认代码审查
                    </Button>
                  </Popconfirm>
                )}
                <Popconfirm
                  title={`发布到企业后，企业成员即可使用此${nouns[kind]}。`}
                  okText="发布到企业"
                  cancelText="取消"
                  disabled={!!plugin && !plugin.codeApproved}
                  onConfirm={() => command.mutateAsync({ action: 'publish' })}
                >
                  <Button
                    type="primary"
                    disabled={!!plugin && !plugin.codeApproved}
                    loading={command.isPending}
                  >
                    发布到企业
                  </Button>
                </Popconfirm>
              </>
            )}
            {kind === 'skill' && row.targetId && (
              <Button
                onClick={() => leave(tenantRoute(tenantId, 'skills', { skill: row.targetId! }))}
              >
                打开企业技能
              </Button>
            )}
            {kind === 'agent' && row.targetId && row.delivery === 'published' && (
              <Button
                onClick={() => leave(tenantRoute(tenantId, 'agent', { grant: row.targetId! }))}
              >
                设置使用范围
              </Button>
            )}
            {plugin && row.targetId && (
              <Button onClick={() => leave(tenantRoute(tenantId, 'plugins'))}>打开插件治理</Button>
            )}
            {withdrawable && (
              <Button danger disabled={command.isPending} onClick={() => setReasonFor('withdraw')}>
                下架
              </Button>
            )}
            <EnterpriseCommunityEntry tenantId={tenantId} kind={kind} work={row} />
          </div>
          {reasonFor && (
            <div className="creator-review-reason-form">
              <Input.TextArea
                aria-label={reasonFor === 'return' ? '退回原因' : '下架原因'}
                placeholder={
                  reasonFor === 'return'
                    ? '写明需要修改的内容，投稿人会看到这段说明'
                    : '写明下架原因；下架后企业成员将不能再使用此版本'
                }
                value={reason}
                maxLength={2000}
                rows={3}
                onChange={(event) => setReason(event.target.value)}
              />
              <div className="creator-review-actions">
                <Button
                  type="text"
                  onClick={() => {
                    setReasonFor(undefined);
                    setReason('');
                  }}
                >
                  取消
                </Button>
                <Button
                  type="primary"
                  danger={reasonFor === 'withdraw'}
                  loading={command.isPending}
                  disabled={!reason.trim()}
                  onClick={() => command.mutate({ action: reasonFor, reason })}
                >
                  {reasonFor === 'return' ? '确认退回' : '确认下架'}
                </Button>
              </div>
            </div>
          )}
          <DetailSection title="送审信息">
            <FieldGrid
              items={[
                { label: '投稿人', value: row.submittedBy },
                { label: '送审版本', value: '版本 ' + row.sourceVersion },
                { label: '提交时间', value: formatActivityDateTime(row.submittedAt) },
                {
                  label: '审核时间',
                  value: row.reviewedAt ? formatActivityDateTime(row.reviewedAt) : '尚未审核'
                },
                { label: '投稿 ID', value: row.id, copy: true }
              ]}
            />
          </DetailSection>
          {plugin ? (
            <DetailSection title="插件代码">
              <FieldGrid
                items={[
                  {
                    label: '代码审查',
                    value: plugin.codeApproved ? '已确认审查' : '尚未确认审查'
                  },
                  { label: '文件数', value: String(plugin.files.length) },
                  { label: '版本摘要', value: plugin.digest, copy: true, wide: true }
                ]}
              />
              <Select
                aria-label="预览插件文件"
                placeholder="选择文件预览内容"
                value={file}
                onChange={setFile}
                className="creator-review-file"
                options={plugin.files.map((path) => ({ value: path, label: path }))}
              />
              {fileContents.isPending && file && (
                <ContentState busy title={interfaceCopy('读取中')} />
              )}
              {fileContents.error && (
                <StatusNotice tone="error" role="alert">
                  {fileContents.error.message}
                </StatusNotice>
              )}
              {fileContents.data && <SourceText value={fileContents.data.content} />}
              <Disclosure>
                <Disclosure.Summary>插件清单</Disclosure.Summary>
                <SourceText value={JSON.stringify(plugin.manifest, null, 2)} />
              </Disclosure>
            </DetailSection>
          ) : (
            <Inspection row={row} />
          )}
        </>
      )}
    </div>
  );
}

function Inspection({ row }: { row: CreatorReviewDetail }) {
  const { inspection } = row;
  if (inspection.kind === 'skill')
    return (
      <DetailSection title="技能正文">
        <SourceText value={inspection.entry} />
      </DetailSection>
    );
  if (inspection.kind !== 'agent') return null;
  return (
    <DetailSection title="送审检查">
      {inspection.attachmentRequired && (
        <StatusNotice tone="warning">
          原稿绑定了工作流，请在企业编辑器中关联企业可用的工作流。
        </StatusNotice>
      )}
      {inspection.issues.length > 0 ? (
        <ul className="creator-review-issues">
          {inspection.issues.map((issue, index) => (
            <li key={issue.path + index}>
              <Tag bordered={false} color={issue.severity === 'error' ? 'error' : 'warning'}>
                {issue.severity === 'error' ? '错误' : '提示'}
              </Tag>
              <span>{issue.message}</span>
              <code>{issue.path}</code>
            </li>
          ))}
        </ul>
      ) : (
        !inspection.attachmentRequired && (
          <p className="creator-review-muted">未发现需要处理的问题。</p>
        )
      )}
      <Disclosure>
        <Disclosure.Summary>送审定义</Disclosure.Summary>
        <SourceText value={JSON.stringify(inspection.spec, null, 2)} />
      </Disclosure>
    </DetailSection>
  );
}

function SourceText({ value }: { value: string }) {
  return <pre className="creator-review-source">{value}</pre>;
}
