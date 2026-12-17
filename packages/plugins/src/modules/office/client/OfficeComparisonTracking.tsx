import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Bell, BellDot, RefreshCw } from 'lucide-react';
import {
  validDocumentComparison,
  type OfficeComparisonWatch,
  type SessionDocumentReference
} from '@keeco/contracts';
import { Button, Modal } from '@keeco/components/basic';
import { ConfirmActionButton } from '@keeco/components/basic/ConfirmActionButton';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { apiRequest } from '@keeco/shared/api/client';
import { comparisonEndpoint as endpoint, comparisonQuery } from './comparisonFeed';
import { ApiError } from '@keeco/shared/api/errors';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import {
  comparisonStatus,
  sameComparison,
  sameComparisonLocations,
  trackingReferences
} from './comparisonTracking';
import './OfficeComparisonTracking.css';

type Reference = SessionDocumentReference;
const emptyWatches: OfficeComparisonWatch[] = [];
type Change =
  | { method: 'POST'; references: Reference[] }
  | { method: 'PATCH'; item: OfficeComparisonWatch; references: Reference[] }
  | { method: 'DELETE'; item: OfficeComparisonWatch };

function changeTracking(change: Change) {
  const path =
    change.method === 'POST' ? endpoint : endpoint + '/' + encodeURIComponent(change.item.id);
  return apiRequest<{ id: string }>(path, {
    method: change.method,
    body: {
      ...(change.method !== 'POST' && { expectedRevision: change.item.revision }),
      ...(change.method !== 'DELETE' && { references: trackingReferences(change.references) })
    }
  });
}

function Locations({
  references,
  previous,
  onFocus
}: {
  references: Reference[];
  previous?: Reference[];
  onFocus: (selection: Reference['selection']) => void;
}) {
  return (
    <ul className="office-watch-locations">
      {references.map(({ selection, comparisonRole }, index) => {
        const prior = previous?.[index]?.selection;
        const changed =
          prior && (prior.digest !== selection.digest || prior.version !== selection.version);
        return (
          <li key={JSON.stringify(selection)} data-changed={changed || undefined}>
            <span>{comparisonRole === 'source' ? copy('基准') : copy('待核对')}</span>
            <Button type="text" htmlType="button" size="small" onClick={() => onFocus(selection)}>
              {selection.name} · {selection.label}
            </Button>
            <strong>
              {changed ? `v${prior.version} → v${selection.version}` : `v${selection.version}`}
            </strong>
          </li>
        );
      })}
    </ul>
  );
}

type TrackingProps = {
  ownerKey: string;
  references: Reference[];
  disabled?: boolean;
  canStage: boolean;
  onStage: (references: Reference[]) => void;
  onFocus: (selection: Reference['selection']) => void;
};

export function OfficeComparisonTracking({
  previewOpen,
  ...props
}: TrackingProps & { previewOpen: boolean }) {
  return previewOpen || props.references.length ? <TrackingPanel {...props} /> : null;
}

function TrackingPanel({
  ownerKey,
  references,
  disabled,
  canStage,
  onStage,
  onFocus
}: TrackingProps) {
  useInterfaceLanguage();
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const [checking, setChecking] = useState(false);
  const query = comparisonQuery(ownerKey);
  const tracking = useQuery(query);
  const change = useMutation({
    mutationFn: changeTracking,
    onSettled: async () => {
      await client.invalidateQueries({ queryKey: query.queryKey });
    }
  });
  const items = tracking.isError ? emptyWatches : (tracking.data?.items ?? emptyWatches);
  const groups = useMemo(
    () => items.map((item) => ({ item, status: comparisonStatus(item) })),
    [items]
  );
  const pending = groups.filter(({ status }) => !status || status.changed.size > 0).length;
  const comparing =
    references.some((entry) => entry.comparisonRole) && validDocumentComparison(references);
  const matched = comparing && items.find((item) => sameComparison(item.references, references));
  const starting = comparing && !matched;
  const busy = change.isPending || disabled;
  const showError = tracking.isError || change.isError;
  const focus = (selection: Reference['selection']) => {
    setOpen(false);
    onFocus(selection);
  };
  if (!open && !comparing && !tracking.data?.items?.length && !tracking.isError) return null;
  return (
    <div className="office-watch">
      <Button
        type="text"
        size="small"
        htmlType="button"
        loading={checking}
        onClick={async () => {
          change.reset();
          setChecking(true);
          try {
            await tracking.refetch();
            setOpen(true);
          } finally {
            setChecking(false);
          }
        }}
      >
        {pending ? <BellDot size={14} aria-hidden /> : <Bell size={14} aria-hidden />}
        {starting
          ? copy('持续跟踪')
          : tracking.isError
            ? copy('跟踪检查失败')
            : pending
              ? copy('{{count}} 组文档待复核', { count: pending })
              : copy('跟踪中 · {{count}} 组文档', { count: items.length })}
      </Button>
      <Modal
        title={copy('跨文档跟踪')}
        open={open}
        footer={null}
        destroyOnHidden
        onCancel={() => setOpen(false)}
        overlaySize="form"
      >
        <div className="office-watch-panel">
          <div className="office-watch-intro">
            <p>
              {copy(
                '预览文档或在草稿中引用文档时，KeeCo 每 30 秒在前台检查一次版本。只记录引用位置和版本，不会自动调用模型或修改文件。'
              )}
            </p>
            <Button
              type="text"
              htmlType="button"
              icon={<RefreshCw size={14} aria-hidden />}
              loading={tracking.isFetching}
              onClick={() => {
                change.reset();
                void tracking.refetch();
              }}
            >
              {copy('刷新')}
            </Button>
          </div>
          {showError && (
            <StatusNotice role="alert" tone="error">
              {change.error instanceof ApiError && change.error.status === 409
                ? copy('版本或跟踪设置已变化，请核对最新记录并重新选择引用。')
                : copy('暂时无法确认跟踪状态，请检查文档访问权限并刷新。')}
            </StatusNotice>
          )}
          {starting && !tracking.isError && (
            <section>
              <strong>{copy('当前引用')}</strong>
              <Locations references={trackingReferences(references)} onFocus={focus} />
              <Button
                type="primary"
                disabled={busy || tracking.isFetching}
                onClick={() => change.mutate({ method: 'POST', references })}
              >
                {copy('开始跟踪')}
              </Button>
            </section>
          )}
          {groups.map(({ item, status }, index) => {
            const replacement =
              matched &&
              matched.id === item.id &&
              !sameComparisonLocations(references, item.references);
            const updated = Boolean(status?.changed.size);
            const next = replacement ? trackingReferences(references) : status?.latest;
            return (
              <section key={item.id}>
                <strong>
                  {!status
                    ? copy('第 {{index}} 组暂不可访问', { index: index + 1 })
                    : updated
                      ? copy('版本已变化，待复核')
                      : copy('版本未变')}
                </strong>
                {status && (
                  <Locations
                    references={status.latest}
                    previous={item.references}
                    onFocus={focus}
                  />
                )}
                {updated && (
                  <p>
                    {copy('版本更新不一定影响结论。请点开文件核对原位置，内容移动后请重新引用。')}
                  </p>
                )}
                {replacement && (
                  <>
                    <strong>{copy('改用当前引用的位置')}</strong>
                    <Locations references={trackingReferences(references)} onFocus={focus} />
                  </>
                )}
                <div className="office-watch-actions">
                  {status && !replacement && (
                    <Button
                      disabled={busy || tracking.isFetching || !canStage}
                      onClick={() => {
                        onStage(status.latest);
                        setOpen(false);
                      }}
                    >
                      {copy('按原位置放入只读草稿')}
                    </Button>
                  )}
                  {next && (updated || replacement) && (
                    <ConfirmActionButton
                      key={JSON.stringify([item.revision, next])}
                      disabled={busy || tracking.isFetching}
                      danger={false}
                      confirmTitle={copy('已复核所列版本？')}
                      confirmContent={copy(
                        '确认后从这些版本继续跟踪。此操作不会采纳提案或修改文件。'
                      )}
                      confirmLabel={copy('确认更新')}
                      onConfirm={() => change.mutate({ method: 'PATCH', item, references: next })}
                    >
                      {replacement ? copy('更新跟踪范围') : copy('标记已复核')}
                    </ConfirmActionButton>
                  )}
                  <ConfirmActionButton
                    disabled={busy}
                    type="text"
                    confirmTitle={copy('停止跟踪这组文档？')}
                    confirmContent={copy('将删除此跟踪记录，保留原文档和会话。')}
                    confirmLabel={copy('停止跟踪')}
                    onConfirm={() => change.mutate({ method: 'DELETE', item })}
                  >
                    {copy('停止跟踪')}
                  </ConfirmActionButton>
                </div>
              </section>
            );
          })}
          {!canStage && items.length > 0 && <p>{copy('请先处理当前草稿，再放入新的复核请求。')}</p>}
          {!items.length && !starting && !showError && !tracking.isFetching && (
            <p>{copy('暂无跟踪记录。选择跨文档核对的基准后，可在这里开始跟踪。')}</p>
          )}
        </div>
      </Modal>
    </div>
  );
}
