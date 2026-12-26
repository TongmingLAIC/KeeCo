import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { Link } from 'react-router-dom';
import { ShareAgentCard } from './ShareAgentCard';
import { App, Button, Input, Modal, Space } from '@keeco/components/basic';
import { useId, useRef, useState } from 'react';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import type { Agent, AgentRelease } from '@keeco/shared/api/types/agentLifecycle';
import type { AvailableAgentGrant } from '@keeco/shared/api';
import { formatActivityDateTime } from '@keeco/shared/format';
import {
  presentAgentSourceKind,
  presentEditingStatus,
  presentGrantVisibility,
  presentReleaseChannel
} from '../model/agentCatalogPresentation';

export function agentEditingStatus(input: {
  sourceKind?: Agent['sourceKind'];
  draftVersion?: number;
  dirty?: boolean;
  releases: AgentRelease[] | undefined;
  releasesFailed?: boolean;
}): string {
  const current = input.releases
    ?.filter(
      (release) =>
        release.channel === 'stable' && release.audience !== 'personal' && !release.revokedAt
    )
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt))[0];
  const publishedLabel = input.releasesFailed
    ? '读取失败'
    : !input.releases
      ? '读取中…'
      : current
        ? formatActivityDateTime(current.createdAt)
        : '尚未发布';
  return presentEditingStatus({
    sourceLabel: presentAgentSourceKind(input.sourceKind),
    draftVersion: input.draftVersion,
    dirty: input.dirty,
    publishedLabel
  });
}

function grantScope(grant: AvailableAgentGrant | undefined, pending?: boolean, failed?: boolean) {
  if (failed) return '授权读取失败';
  if (pending) return '读取中…';
  if (!grant) return '未授权';
  if (grant.grant.status === 'disabled') return '授权已停用';
  if (grant.grant.status === 'suspended') return '授权已暂停';
  return presentGrantVisibility(grant.grant.visibility);
}

export function AgentConsoleSideCard({
  releases,
  releasesFailed,
  grantsPending,
  grantsFailed,
  grant,
  onShowVersions,
  modelRequestsHref
}: {
  releases: AgentRelease[] | undefined;
  releasesFailed?: boolean;
  grantsPending?: boolean;
  grantsFailed?: boolean;
  grant?: AvailableAgentGrant;
  onShowVersions?: () => void;
  modelRequestsHref?: string;
}) {
  const scope = grantScope(grant, grantsPending, grantsFailed);
  const current = grant?.release;
  const currentRevoked = releases?.some(
    (release) => release.id === current?.releaseId && release.revokedAt
  );
  const hasActiveRelease = releases?.some(
    (release) => release.audience !== 'personal' && !release.revokedAt
  );
  return (
    <aside className="agent-console-side" aria-label="当前使用">
      <h2>当前使用</h2>
      <StatusNotice
        as="p"
        tone={
          currentRevoked
            ? 'warning'
            : grantsFailed || grantsPending
              ? 'info'
              : current
                ? 'info'
                : releasesFailed
                  ? 'error'
                  : !releases
                    ? 'loading'
                    : hasActiveRelease
                      ? 'info'
                      : 'neutral'
        }
      >
        {currentRevoked
          ? interfaceCopy('当前授权版本已撤销')
          : grantsFailed || grantsPending
            ? scope
            : current
              ? `${presentReleaseChannel(current.channel)} · ${formatActivityDateTime(current.publishedAt)}`
              : releasesFailed
                ? '发布版本读取失败'
                : !releases
                  ? '读取中…'
                  : hasActiveRelease
                    ? '没有授权使用的版本'
                    : '尚未发布'}
      </StatusNotice>
      <p>使用范围 {scope}</p>
      <p>草稿修改不会立即替换正式版本。</p>
      {onShowVersions ? (
        <Button variant="outlined" onClick={onShowVersions}>
          查看版本与发布
        </Button>
      ) : null}
      <p>调试调用会计量。</p>
      {modelRequestsHref ? <Link to={modelRequestsHref}>查看模型请求</Link> : null}
    </aside>
  );
}

export function AgentConsoleReleasePanel({
  dirty,
  releases,
  releasesFailed,
  grantsPending,
  grantsFailed,
  grant,
  grantHref,
  onRetry,
  onRevoke
}: {
  dirty?: boolean;
  releases: AgentRelease[] | undefined;
  releasesFailed?: boolean;
  grantsPending?: boolean;
  grantsFailed?: boolean;
  grant?: AvailableAgentGrant;
  grantHref?: string;
  onRetry?: () => void;
  onRevoke?: (releaseId: string, reason: string) => Promise<void>;
}) {
  const { message } = App.useApp();
  const reasonId = useId();
  const [target, setTarget] = useState<AgentRelease>();
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const revoking = useRef(false);
  const rows = (releases ?? [])
    .filter(({ audience }) => audience !== 'personal')
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  const activeStoreRelease = rows.find(
    (release) => release.audience === 'store' && !release.revokedAt
  );

  async function confirmRevoke() {
    if (!target || !onRevoke || !reason.trim() || revoking.current) return;
    revoking.current = true;
    setBusy(true);
    setError('');
    try {
      await onRevoke(target.id, reason.trim());
      setTarget(undefined);
      message.success(interfaceCopy('已撤销发布'));
    } catch (cause) {
      const raw = cause instanceof Error ? cause.message.trim() : '';
      setError(raw && /[\u4e00-\u9fff]/u.test(raw) ? raw : interfaceCopy('撤销发布失败，请重试。'));
    } finally {
      revoking.current = false;
      setBusy(false);
    }
  }
  return (
    <section aria-label="版本与发布">
      {dirty ? (
        <p className="agent-console-note">
          有未保存修改。发布会保存当前配置并检查发布条件；成员使用范围保持原设置。
        </p>
      ) : null}
      {releasesFailed ? (
        <StatusNotice as="p" tone="error" role="alert">
          发布版本读取失败{' '}
          {onRetry && (
            <Button type="text" onClick={onRetry}>
              {interfaceCopy('重试')}
            </Button>
          )}
        </StatusNotice>
      ) : null}
      {!releases && !releasesFailed ? <ContentState busy title={'正在读取发布版本…'} /> : null}
      {releases && rows.length === 0 && !releasesFailed ? (
        <StatusNotice as="p" tone="neutral" className="agent-console-empty">
          尚未发布
        </StatusNotice>
      ) : null}
      {rows.length > 0 ? (
        <div className="agent-console-table" role="table" aria-label="发布版本">
          <div className="agent-console-table-head" role="row">
            <span role="columnheader">发布版本</span>
            <span role="columnheader">发布时间</span>
            <span role="columnheader">使用状态</span>
            <span role="columnheader">发布说明</span>
          </div>
          {rows.map((release) => (
            <div className="agent-console-table-row" role="row" key={release.id}>
              <span role="cell">{presentReleaseChannel(release.channel)}</span>
              <span role="cell">{formatActivityDateTime(release.createdAt)}</span>
              <span role="cell">
                {release.revokedAt
                  ? interfaceCopy('已撤销')
                  : grantsPending ||
                      grantsFailed ||
                      (grant?.grant.currentReleaseId === release.id &&
                        grant.grant.status !== 'enabled')
                    ? grantScope(grant, grantsPending, grantsFailed)
                    : grant?.grant.currentReleaseId === release.id
                      ? '当前授权使用'
                      : '未纳入当前授权'}
              </span>
              <div role="cell">
                <span>{release.releaseNotes.trim() || '无发布说明'}</span>
                {release.revokedAt && (
                  <div>
                    {formatActivityDateTime(release.revokedAt)} ·{' '}
                    {release.revocationReasonCode || interfaceCopy('未说明原因')}
                  </div>
                )}
                {onRevoke && release.canRevoke && !release.revokedAt && !releasesFailed && (
                  <Button
                    danger
                    type="text"
                    onClick={() => {
                      setReason('');
                      setError('');
                      setTarget(release);
                    }}
                  >
                    {interfaceCopy('撤销发布')}
                  </Button>
                )}
              </div>
            </div>
          ))}
        </div>
      ) : null}
      <p>当前版本的使用范围 {grantScope(grant, grantsPending, grantsFailed)}</p>
      {activeStoreRelease && (
        <ShareAgentCard key={activeStoreRelease.agentId} agentId={activeStoreRelease.agentId} />
      )}
      {grantHref ? (
        <Link to={grantHref}>调整使用范围</Link>
      ) : (
        <Button type="text" disabled>
          调整使用范围
        </Button>
      )}
      <p>发布新版本不自动扩大使用范围，也不替换正在执行的运行。</p>
      <Modal
        open={!!target}
        title={interfaceCopy('撤销智能体发布？')}
        overlaySize="compact"
        okText={interfaceCopy('撤销发布')}
        cancelText={interfaceCopy('取消')}
        confirmLoading={busy}
        closable={!busy}
        keyboard={!busy}
        mask={{ closable: !busy }}
        okButtonProps={{ danger: true, disabled: !reason.trim() }}
        onOk={() => void confirmRevoke()}
        onCancel={() => {
          if (!revoking.current) setTarget(undefined);
        }}
      >
        <Space orientation="vertical">
          {target && (
            <strong>
              {presentReleaseChannel(target.channel)} · {formatActivityDateTime(target.createdAt)}
            </strong>
          )}
          <p>
            {interfaceCopy(
              '撤销后，服务会拒绝此版本的新调用和安装请求，并保留发布记录与撤销原因。'
            )}
          </p>
          <label htmlFor={reasonId}>{interfaceCopy('撤销原因')}</label>
          <Input.TextArea
            id={reasonId}
            value={reason}
            maxLength={128}
            disabled={busy}
            aria-required
            onChange={(event) => setReason(event.target.value)}
          />
          {error && (
            <StatusNotice as="p" tone="error" role="alert">
              {error}
            </StatusNotice>
          )}
        </Space>
      </Modal>
    </section>
  );
}
