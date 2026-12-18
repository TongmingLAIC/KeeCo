import { Link2 } from 'lucide-react';
import { Button } from '@keeco/components/basic';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import type { FeishuPermissionReport } from '@keeco/contracts';

export function FeishuConnectionSummary({
  count,
  account,
  legacy,
  documents,
  onManage,
  onConnect,
  onDocuments,
  busy
}: {
  count: number;
  account: FeishuPermissionReport['account'] | undefined;
  legacy: boolean;
  documents: boolean;
  onManage(): void;
  onConnect(): void;
  onDocuments?: (() => void) | undefined;
  busy: boolean;
}) {
  const status = !count
    ? copy('待连接')
    : account?.status === 'expired'
      ? copy('认证已过期')
      : account
        ? copy(documents ? '已授权文档' : '已连接')
        : undefined;
  const hint = !count
    ? copy('先连接飞书账号，再管理智能体可用的工具和权限。')
    : count > 1
      ? copy('已添加 {{count}} 个账号，请在管理连接中核对要使用的账号。', { count })
      : legacy
        ? copy('此账号使用旧版日历连接。')
        : account?.status === 'expired'
          ? copy('请在管理连接中重新连接原账号。')
          : documents
            ? copy('已允许访问授权范围内的云文档，日历权限单独管理。')
            : onDocuments
              ? copy('文档读取与写入需分别授权。')
              : copy('在管理连接中查看和调整每项权限。');
  return (
    <div className="feishu-connection-summary">
      <span>
        <Link2 size={19} aria-hidden />
      </span>
      <div>
        <strong>{count === 1 && account ? account.label : copy('飞书账号')}</strong>
        {status && <small data-connected={account?.status === 'active'}>{status}</small>}
        <p>{hint}</p>
      </div>
      <div>
        <Button variant="outlined" onClick={onManage} disabled={busy}>
          {count ? copy('管理连接') : copy('查看权限')}
        </Button>
        {!count && (
          <Button type="primary" onClick={onConnect} disabled={busy}>
            {copy('连接账号')}
          </Button>
        )}
        {onDocuments && (
          <Button type="primary" onClick={onDocuments} disabled={busy}>
            {copy('授权文档')}
          </Button>
        )}
      </div>
    </div>
  );
}
