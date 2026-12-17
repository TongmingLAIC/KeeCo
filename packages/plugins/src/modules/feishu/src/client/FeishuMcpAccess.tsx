import { useId } from 'react';
import { LockKeyhole, ShieldCheck } from 'lucide-react';
import type { FeishuPermissionReport } from '@keeco/contracts';
import { Switch } from '@keeco/components/basic';
import { ConfirmActionButton } from '@keeco/components/basic/ConfirmActionButton';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { formatFullDateTime } from '@keeco/shared/format';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import './FeishuMcpAccess.css';

function CatalogStatus({ status }: { status: FeishuPermissionReport['mcpCatalogStatus'] }) {
  const language = useInterfaceLanguage();
  const { source = 'builtin', checkedAt } = status ?? {};
  const date = checkedAt ? new Date(checkedAt) : undefined;
  const now = new Date();
  const label = copy(
    source === 'online' ? '目录已同步' : source === 'cached' ? '缓存目录' : '内置目录'
  );
  const description = copy(
    source === 'online'
      ? '已同步飞书公开工具目录'
      : source === 'cached'
        ? '正在使用缓存的工具目录'
        : '正在使用插件内置的工具目录'
  );
  const time =
    date && Number.isFinite(date.getTime())
      ? new Intl.DateTimeFormat(language, {
          ...(date.toDateString() !== now.toDateString() && {
            month: '2-digit',
            day: '2-digit',
            ...(date.getFullYear() !== now.getFullYear() && { year: 'numeric' })
          }),
          hour: '2-digit',
          minute: '2-digit',
          hourCycle: 'h23'
        }).format(date)
      : undefined;
  return (
    <span title={description}>
      {label}
      {time && (
        <>
          {' '}
          <time
            dateTime={checkedAt}
            title={copy('上次同步 {{v0}}', { v0: formatFullDateTime(checkedAt) })}
          >
            {time}
          </time>
        </>
      )}
    </span>
  );
}

export function FeishuMcpAccess({
  report,
  disabled,
  onChange
}: {
  report: FeishuPermissionReport;
  disabled: boolean;
  onChange(enabled: boolean): Promise<void>;
}) {
  const summaryId = useId();
  const { mcpAuto, mcpCatalogStatus: status, account } = report;
  if (typeof mcpAuto !== 'boolean') {
    return status ? (
      <p className="feishu-permission-context">
        <CatalogStatus status={status} />
      </p>
    ) : null;
  }
  const label = copy('按飞书授权自动使用');
  const description = copy(
    mcpAuto
      ? '已授权的 MCP 工具自动可用。你可以随时停用特定工具。'
      : '开启后，智能体可自动使用飞书授权范围内的现有和新增 MCP 工具。'
  );
  return (
    <div className="feishu-mcp-access">
      <span className="feishu-mcp-shield">
        <ShieldCheck size={22} aria-hidden />
      </span>
      <div className="feishu-mcp-access-summary">
        <strong title={description}>{label}</strong>
        <small id={summaryId}>
          <bdi title={account?.label}>{account?.label}</bdi>
          <span>·</span>
          <CatalogStatus status={status} />
        </small>
      </div>
      <ConfirmActionButton
        mobileSheet
        disabled={disabled}
        danger={!mcpAuto}
        confirmTitle={
          <span className="feishu-mcp-access-title">
            <span className="feishu-mcp-shield">
              <ShieldCheck size={22} aria-hidden />
            </span>
            {copy(mcpAuto ? '为「{{account}}」关闭自动使用？' : '为「{{account}}」开启自动使用？', {
              account: account?.label
            })}
          </span>
        }
        confirmLabel={copy(mcpAuto ? '关闭自动使用' : '开启自动使用')}
        confirmContent={
          <div className="feishu-mcp-access-review">
            {mcpAuto ? (
              <p>{copy('关闭后，仅保留你单独启用的 MCP 工具。飞书授权不变。')}</p>
            ) : (
              <>
                <p>
                  {copy(
                    '智能体可使用此账号现在和今后授权范围内的常用工具和目录工具，包括以后新增的工具。手动停用的工具保持停用，开启时不会申请新的飞书权限。'
                  )}
                </p>
                <StatusNotice as="p" tone="warning">
                  {copy(
                    '包括删除数据、对外发送信息和变更权限等高风险写入。调用时仍须遵守 KeeCo 的操作策略和审批要求。'
                  )}
                </StatusNotice>
                <small>
                  <LockKeyhole size={15} aria-hidden />
                  {copy('插件会定期匿名检查 GitHub 上的飞书官方公开目录，不会向目录发送账号信息。')}
                </small>
              </>
            )}
          </div>
        }
        renderTrigger={(confirm) => (
          <Switch
            aria-label={label}
            aria-describedby={summaryId}
            checked={mcpAuto}
            disabled={disabled}
            onChange={confirm}
          />
        )}
        onConfirm={() => onChange(!mcpAuto)}
      />
    </div>
  );
}
