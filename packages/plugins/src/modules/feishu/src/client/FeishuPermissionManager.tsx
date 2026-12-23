import { useState, useRef } from 'react';
import { Check, ChevronRight, RefreshCw, X } from 'lucide-react';
import type { FeishuPermissionReport as Report } from '@keeco/contracts';
import type { CatalogDetailContext } from '@keeco/shared/pluginUI/catalogDetail';
import { Button, IconButton, ListItemButton, Modal, Select } from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { BrandLogoAvatar } from '@keeco/components/basic/BrandLogoAvatar';
import { resolveCommunicationLogo } from '@keeco/shared/brandLogos';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import {
  deniedScopes,
  grantFor,
  matchesCatalog,
  moduleGrant,
  permissionDirectory,
  type PermissionGroup,
  type PermissionOperation,
  type ScopeItem
} from './permission-directory';
import './FeishuPermissionManager.css';

type Props = {
  pkg: CatalogDetailContext['pkg'];
  report: Report;
  groups: PermissionGroup[];
  authorizing: boolean;
  onClose(): void;
  onReconnect(): void;
  onAuthorize(
    title: string,
    scopes: string[],
    check: (fresh: Report) => boolean,
    complete: (id: string) => Promise<void>
  ): Promise<void>;
  onSync(afterConsent: boolean): Promise<Report>;
  onSave(group: PermissionGroup, enabled: boolean, expected: Report): Promise<void>;
};
type Review = {
  title: string;
  scopes: string[];
  missing: string[];
  operation?: PermissionOperation;
  enable?: boolean;
  batch?: boolean;
  affected?: PermissionOperation['entry'][];
  exclude?: boolean;
  snapshot: Report;
};
type Result = {
  kind:
    'done' | 'expired' | 'failed' | 'blocked' | 'partial' | 'revoked' | 'changed' | 'save-error';
  scopes?: string[];
  verified?: boolean;
  restored?: boolean;
};
const dialogParts = {
  header: 'feishu-grants-hidden-header',
  container: 'feishu-grants-container',
  body: 'feishu-grants-panel',
  footer: 'feishu-grants-footer'
};
const riskText = { read: '只读', write: '写入', 'high-risk-write': '高风险写入' } as const;
function riskLabel(operation: PermissionOperation) {
  return copy(riskText[operation.risk]);
}
function grantedTo(report: Report) {
  const denied = deniedScopes(report);
  return report.account?.status === 'active'
    ? report.account.scopes.filter((id) => !denied.has(id))
    : [];
}
function sameAccount(a: Report, b: Report) {
  const id = a.selectedId;
  const before = a.identities.find((i) => i.id === id && i.kind === 'user');
  const after = b.identities.find((i) => i.id === id && i.kind === 'user');
  return (
    !!id &&
    !!before &&
    !!after &&
    b.selectedId === id &&
    b.userBinding?.connectionId === id &&
    a.userBinding?.appId === b.userBinding.appId &&
    a.userBinding?.authMethod === b.userBinding.authMethod &&
    before.clientId === after.clientId &&
    before.tenantKey === after.tenantKey
  );
}
function sameConsent(a: Report, b: Report) {
  return (
    sameAccount(a, b) &&
    b.account?.status === 'active' &&
    a.mcpAuto === b.mcpAuto &&
    JSON.stringify(a.account?.disabledModules) === JSON.stringify(b.account.disabledModules) &&
    a.account?.scopes.length === b.account.scopes.length &&
    a.account.scopes.every((s) => b.account?.scopes.includes(s))
  );
}

export function FeishuPermissionManager({
  pkg,
  groups,
  report,
  authorizing,
  onClose,
  onReconnect,
  onAuthorize,
  onSync,
  onSave
}: Props) {
  const [byScope, setByScope] = useState(false);
  const [domain, setDomain] = useState('');
  const [review, setReview] = useState<Review>();
  const [result, setResult] = useState<Result>();
  const [busy, setBusy] = useState<'sync' | 'save'>();
  const [stale, setStale] = useState(false);
  const [platform, setPlatform] = useState(report.platform);
  const directory = permissionDirectory(pkg, groups, report);
  const scopes = new Map(directory.flatMap((d) => d.scopes).map((item) => [item.id, item]));
  const granted = grantedTo({ ...report, platform });
  const blocked = deniedScopes({ ...report, platform });
  const label = report.account!.label;
  const expired = report.account!.status === 'expired';
  const disabled = new Set(report.account!.disabledModules);
  const count = (d: (typeof directory)[number]) =>
    byScope ? d.scopes.length : d.operations.length;
  const visible = directory.filter((d) => count(d));
  const current = visible.find((d) => d.id === domain) ?? visible[0];
  const list = useRef<HTMLDivElement>(null);
  const choose = (id: string) => {
    setDomain(id);
    if (list.current) list.current.scrollTop = 0;
  };
  const titleOf = (id: string) => scopes.get(id)?.title ?? report.scopeTitles?.[id] ?? id;
  function showScopes(title: string, items: ScopeItem[], batch: boolean) {
    const ids = items.map((i) => i.id);
    setReview({
      title,
      scopes: ids,
      missing: ids.filter((i) => !granted.includes(i)),
      batch,
      snapshot: report
    });
  }
  function showOperation(operation: PermissionOperation) {
    const { group, entry } = operation;
    const ids = grantFor(entry, granted);
    const missing = ids.filter((id) => !granted.includes(id));
    const enable = disabled.has(group.id) || !!missing.length;
    const { grantedIds } = moduleGrant(group, [...granted, ...missing]);
    const affected = group.entries.filter((e) => grantedIds.has(e.id));
    setReview({
      title: entry.title,
      scopes: ids,
      missing,
      enable,
      operation,
      affected,
      snapshot: report
    });
  }
  async function sync(approved?: Review, id?: string) {
    setReview(undefined);
    setBusy('sync');
    setResult(undefined);
    try {
      if (approved && id !== approved.snapshot.selectedId) {
        setResult({ kind: 'changed' });
        return;
      }
      const value = await onSync(!!approved);
      if (!sameAccount(report, value) || !value.account) {
        setResult({ kind: 'changed' });
        return;
      }
      setStale(false);
      setPlatform(value.platform);
      if (value.account.status === 'expired') {
        setResult({ kind: 'expired' });
        return;
      }
      const actual = grantedTo(value);
      const denied = deniedScopes(value);
      const requested = approved?.scopes ?? [];
      const unavailable = (approved ? requested : granted).filter((s) => denied.has(s));
      const missing = requested.filter((s) => !actual.includes(s));
      const lost = granted.filter((s) => scopes.has(s) && !actual.includes(s));
      const op = approved?.operation;
      if (unavailable.length) {
        setResult({ kind: 'blocked', scopes: unavailable });
        return;
      }
      if (missing.length) {
        setResult({ kind: 'partial', scopes: missing });
        return;
      }
      let restored = false;
      if (op && approved?.enable) {
        if (
          !matchesCatalog(op.group, value) ||
          value.mcpAuto !== approved.snapshot.mcpAuto ||
          value.account.disabledModules?.includes(op.group.id) !==
            approved.snapshot.account?.disabledModules?.includes(op.group.id)
        ) {
          setResult({ kind: 'changed' });
          return;
        }
        const { grantedIds } = moduleGrant(op.group, actual);
        if (value.account.disabledModules?.includes(op.group.id)) {
          if (
            op.group.entries.some(
              (e) => grantedIds.has(e.id) && !approved.affected?.some((item) => item.id === e.id)
            )
          ) {
            setResult({ kind: 'changed' });
            return;
          }
          try {
            await onSave(op.group, true, value);
            restored = true;
          } catch {
            setResult({ kind: 'save-error' });
            return;
          }
        }
      }
      if (lost.length) {
        setResult({ kind: 'revoked', scopes: lost });
        return;
      }
      setResult({ kind: 'done', verified: value.platform?.status === 'verified', restored });
    } catch {
      setStale(true);
      setResult({ kind: 'failed' });
    } finally {
      setBusy(undefined);
    }
  }
  async function submit(change: Review, forceOff = false) {
    if (busy) return;
    const group = change.operation?.group;
    if (forceOff && group) {
      setReview({ ...change, missing: [], enable: false, exclude: true, affected: group.entries });
      return;
    }
    if (change.missing.length) {
      const denied = change.missing.filter((s) => blocked.has(s));
      if (denied.length) {
        setReview(undefined);
        setResult({ kind: 'blocked', scopes: denied });
        return;
      }
      setBusy('save');
      try {
        await onAuthorize(
          change.title,
          change.missing,
          (fresh) => {
            if (!sameConsent(change.snapshot, fresh) || (group && !matchesCatalog(group, fresh)))
              return false;
            const available = new Set(
              permissionDirectory(pkg, groups, fresh).flatMap((d) => d.scopes.map((s) => s.id))
            );
            return change.missing.every((s) => available.has(s));
          },
          (id) => sync(change, id)
        );
        setReview(undefined);
      } catch {
        setReview(undefined);
        setResult({ kind: 'changed' });
      } finally {
        setBusy(undefined);
      }
      return;
    }
    if (!group) {
      setReview(undefined);
      setByScope(false);
      return;
    }
    setBusy('save');
    try {
      await onSave(group, !!change.enable, change.snapshot);
      setReview(undefined);
    } catch {
      setReview(undefined);
      setResult({ kind: 'save-error' });
    } finally {
      setBusy(undefined);
    }
  }
  const clickSync = () => void sync();
  const dialogTitle = copy('管理权限');
  const accountCaption = expired ? copy('授权失效') : stale ? copy('上次同步结果') : '';
  const isOpen = !authorizing && !result && !review && busy !== 'sync';
  const options = visible.map((d) => ({ label: d.title + '  ' + count(d), value: d.id }));
  return (
    <>
      <Modal
        open={isOpen}
        title={dialogTitle}
        className="feishu-grants"
        classNames={dialogParts}
        headerHidden
        bodyLayout="canvas"
        overlaySize="standard"
        mobileFullscreen
        closable={false}
        footer={null}
        onCancel={onClose}
      >
        <div className="feishu-grants-frame">
          <header>
            <strong>{dialogTitle}</strong>
            <bdi title={label}>{label}</bdi>
            {accountCaption && <small role="status">{accountCaption}</small>}
            <div className="feishu-grant-modes" role="group" aria-label={copy('管理视图')}>
              {[false, true].map((view) => (
                <ListItemButton
                  key={String(view)}
                  aria-pressed={view === byScope}
                  onClick={() => {
                    if (view !== byScope) {
                      setByScope(view);
                      choose(current?.id ?? '');
                    }
                  }}
                >
                  {copy(view ? '按权限' : '按操作')}
                </ListItemButton>
              ))}
            </div>
            <Button type="link" icon={<RefreshCw size={16} />} onClick={clickSync}>
              {copy('同步权限')}
            </Button>
            <IconButton label={copy('关闭权限')} icon={<X size={18} />} onClick={onClose} />
          </header>
          <div className="feishu-grants-content">
            <nav aria-label={copy('权限领域')}>
              {visible.map((d) => (
                <ListItemButton
                  key={d.id}
                  variant="row"
                  aria-label={d.title}
                  aria-pressed={d.id === current?.id}
                  onClick={() => choose(d.id)}
                >
                  {d.title}
                  <small>{count(d)}</small>
                </ListItemButton>
              ))}
            </nav>
            <section>
              <div className="feishu-grants-domain">
                <strong>{current?.title}</strong>
                <Select
                  className="feishu-grants-picker"
                  aria-label={copy('权限领域')}
                  value={current?.id}
                  options={options}
                  onChange={choose}
                />
                <small>
                  {copy(byScope ? '{{count}} 项飞书权限' : '{{count}} 项操作', {
                    count: current ? count(current) : 0
                  })}
                </small>
              </div>
              <div className="feishu-grants-list" ref={list}>
                {!current && <p>{copy('当前账号暂无可管理的权限。')}</p>}
                {byScope
                  ? current?.sections.map((section) => {
                      const complete = section.items.every((item) => granted.includes(item.id));
                      return (
                        <div key={section.title}>
                          <div className="feishu-grant-section" data-scope>
                            {section.title}
                            <small>{section.items.length}</small>
                            {section.batch &&
                              (complete ? (
                                <span data-grant="on">{copy('已授权')}</span>
                              ) : (
                                <Button
                                  type="link"
                                  disabled={expired}
                                  aria-label={copy('按组授权 · {{name}}', { name: section.title })}
                                  onClick={() => showScopes(section.title, section.items, true)}
                                >
                                  {copy('按组授权')}
                                </Button>
                              ))}
                          </div>
                          {section.items.map((s) => {
                            const has = granted.includes(s.id);
                            return (
                              <ListItemButton
                                key={s.id}
                                variant="row"
                                className="feishu-grant-row"
                                aria-label={s.title}
                                title={s.id}
                                disabled={expired}
                                onClick={() => showScopes(s.title, [s], false)}
                              >
                                <span>{s.title}</span>
                                <small data-risk={s.write ? 'mixed' : undefined}>
                                  {s.write === undefined ? null : copy(s.write ? '含写入' : '只读')}
                                </small>
                                <span data-grant={has ? 'on' : 'given'}>
                                  {copy(has ? '已授权' : blocked.has(s.id) ? '未开通' : '授权')}
                                </span>
                              </ListItemButton>
                            );
                          })}
                        </div>
                      );
                    })
                  : current &&
                    Array.from(
                      new Set(current.operations.map((op) => op.section)),
                      (s) => [s, current.operations.filter((op) => op.section === s)] as const
                    ).map(([section, ops]) => (
                      <div key={section}>
                        <div className="feishu-grant-section">
                          {section}
                          <small>{ops.length}</small>
                        </div>
                        {ops.map((op) => {
                          const has = grantFor(op.entry, granted).every((s) => granted.includes(s));
                          const enabled = has && !disabled.has(op.group.id);
                          return (
                            <ListItemButton
                              key={op.group.id + '/' + op.entry.id}
                              variant="row"
                              className="feishu-grant-row"
                              aria-label={op.entry.title}
                              disabled={expired}
                              onClick={() => showOperation(op)}
                            >
                              <span>{op.entry.title}</span>
                              <small data-risk={op.risk}>{riskLabel(op)}</small>
                              <span data-grant={enabled ? 'on' : has ? 'given' : 'need'}>
                                {copy(enabled ? '已启用' : has ? '已授权' : '待授权')}
                              </span>
                              <ChevronRight size={14} aria-hidden />
                            </ListItemButton>
                          );
                        })}
                      </div>
                    ))}
              </div>
            </section>
          </div>
        </div>
      </Modal>
      {review && !authorizing && (
        <GrantReview
          review={review}
          account={label}
          automatic={!!report.mcpAuto}
          scopes={scopes}
          busy={!!busy}
          onSubmit={(off) => void submit(review, off)}
          onCancel={() => setReview(undefined)}
        />
      )}
      {(busy === 'sync' || result) && !authorizing && (
        <SyncResult
          result={result}
          account={label}
          titleOf={titleOf}
          onCancel={() => setResult(undefined)}
          onRetry={() => void sync()}
          onReconnect={onReconnect}
        />
      )}
    </>
  );
}

function GrantHeader({
  title,
  account,
  status
}: {
  title?: string;
  account: string;
  status?: string;
}) {
  return (
    <header className="feishu-grant-heading">
      <BrandLogoAvatar logo={resolveCommunicationLogo('feishu')} size={26} />
      <strong>{title ?? account}</strong>
      <bdi>{status ?? account}</bdi>
    </header>
  );
}

function GrantReview({
  review: r,
  account,
  scopes,
  automatic,
  busy,
  onSubmit,
  onCancel
}: {
  review: Review;
  account: string;
  scopes: Map<string, ScopeItem>;
  automatic: boolean;
  busy: boolean;
  onSubmit(forceOff?: boolean): void;
  onCancel(): void;
}) {
  const op = r.operation;
  const granted = !r.missing.length;
  const stopping = !!op && !r.enable;
  const existing = granted && !op;
  const batch = (r.affected?.length ?? 0) > 1;
  const title = op
    ? granted
      ? copy(
          stopping
            ? batch
              ? '停用整组操作？'
              : '停用操作？'
            : batch
              ? '启用整组操作？'
              : '启用操作？'
        )
      : op.entry.title
    : copy(existing ? '飞书已授权' : r.batch ? '按组授权' : '单项授权');
  const items = granted ? r.scopes : r.missing;
  const optOut = !!op && !granted && !r.snapshot.account?.disabledModules?.includes(op.group.id);
  const action = copy(
    existing ? '查看操作' : !granted ? '前往飞书授权' : stopping ? '确认停用' : '在 KeeCo 启用'
  );
  return (
    <Modal
      title={title}
      open
      classNames={dialogParts}
      headerHidden
      className="feishu-grant-review"
      overlaySize="compact"
      closable={false}
      confirmLoading={busy}
      onCancel={onCancel}
      onOk={() => onSubmit()}
      okText={action}
      okButtonProps={{
        danger: stopping,
        className: stopping ? undefined : 'feishu-grants-confirm'
      }}
      cancelText={copy(existing ? '返回' : '取消')}
      cancelButtonProps={{ disabled: busy, variant: 'outlined' }}
    >
      <GrantHeader
        account={account}
        {...(op
          ? { status: copy(!granted || r.exclude ? '待授权' : stopping ? '已启用' : '已授权') }
          : { title })}
      />
      <div className="feishu-grant-body">
        {(op || r.batch || existing) && <h3>{op ? title : r.title}</h3>}
        {op && (
          <small data-risk={op.risk}>
            {op.section} · {riskLabel(op)}
          </small>
        )}
        {op && !stopping && op.risk !== 'read' && (
          <p className="feishu-grant-warning">
            {copy(
              op.group.id === 'mcp-messages-writing'
                ? '消息将以当前飞书账号的身份发给收件人或群聊。'
                : op.risk === 'high-risk-write'
                  ? '此操作可能影响他人或无法撤销，请核对账号和操作范围。'
                  : '此操作会修改飞书数据。'
            )}
          </p>
        )}
        {!op && existing && <p>{copy('当前账号已具备所选权限。')}</p>}
        {!granted && <p>{copy(op ? '需要补充的飞书权限' : '本次新增的飞书权限')}</p>}
        {(!op || !granted) && (
          <ul>
            {items.map((id) => (
              <li key={id}>
                {scopes.get(id)?.title ?? id}
                {scopes.get(id)?.title !== id && <small>{id}</small>}
              </li>
            ))}
          </ul>
        )}
        {!op && !granted && items.some((id) => scopes.get(id)?.write !== false) && (
          <p data-risk="mixed">{copy('请核对权限范围，其中可能包含写入权限。')}</p>
        )}
        {op && (
          <>
            <p>
              {copy(
                stopping
                  ? '将在 KeeCo 中停用'
                  : granted
                    ? '将在 KeeCo 中启用'
                    : '授权后在 KeeCo 启用'
              )}
            </p>
            <ul>
              {r.affected?.map((entry) => (
                <li key={entry.id}>{entry.title}</li>
              ))}
            </ul>
          </>
        )}
        {stopping && (
          <p>
            {copy(
              r.exclude ? '之后即使获得飞书授权，也不会自动启用这些操作。' : '飞书侧的授权将保留。'
            )}
          </p>
        )}
        {!op && !existing && <p>{copy('保留 KeeCo 中的启停设置。')}</p>}
        {automatic && !granted && (
          <p>{copy('自动使用已开启，共用这些权限的工具将可用，已停用的工具除外。')}</p>
        )}
        {optOut && (
          <Button type="link" danger disabled={busy} onClick={() => onSubmit(true)}>
            {copy('仅在 KeeCo 停用')}
          </Button>
        )}
      </div>
    </Modal>
  );
}

function SyncResult({
  result,
  account,
  titleOf,
  onCancel,
  onRetry,
  onReconnect
}: {
  result: Result | undefined;
  account: string;
  titleOf(id: string): string;
  onCancel(): void;
  onRetry(): void;
  onReconnect(): void;
}) {
  const kind = result?.kind;
  const title = copy('权限同步');
  const content = {
    done: ['已核对当前账号权限', '', '完成'],
    failed: ['同步失败', '暂时无法核对飞书权限。已保留上次核对结果。', '重试'],
    blocked: ['应用尚未开通所需权限', '请联系飞书应用管理员开通所缺权限并发布应用。', '重新核对'],
    expired: ['账号授权已失效', '请重新连接当前飞书账号。', '重新授权'],
    partial: ['部分权限未获授', '仅更新飞书返回的权限，缺少权限的操作暂不可用。', '查看权限'],
    revoked: ['飞书权限已收回', '相关操作已不可用，其他权限保持不变。', '查看权限'],
    changed: ['授权状态已变化', '请重新核对账号和所选权限。', '查看权限'],
    'save-error': ['未能更新启停设置', '请核对当前账号的授权状态后重试。', '查看权限']
  } as const;
  const [heading, body, action] = kind ? content[kind] : ['正在核对飞书权限', '', ''];
  const confirm =
    kind === 'expired' ? onReconnect : kind === 'failed' || kind === 'blocked' ? onRetry : onCancel;
  return (
    <Modal
      open
      title={title}
      classNames={dialogParts}
      headerHidden
      className="feishu-grant-review feishu-grant-result"
      overlaySize="compact"
      closable={false}
      keyboard={!!result}
      mask={{ closable: !!result }}
      onCancel={onCancel}
      footer={
        !kind ? null : (
          <>
            {confirm !== onCancel && (
              <Button variant="outlined" onClick={onCancel}>
                {copy('返回')}
              </Button>
            )}
            <Button type="primary" onClick={confirm}>
              {copy(action)}
            </Button>
          </>
        )
      }
    >
      <GrantHeader title={title} account={account} />
      <div className="feishu-grant-body" role="status">
        <h3>
          {kind === 'done' ? (
            <Check size={18} data-grant="on" />
          ) : !kind ? (
            <RefreshCw size={18} className="state-icon state-icon--loading" />
          ) : null}
          {copy(heading)}
        </h3>
        {kind === 'failed' || kind === 'save-error' ? (
          <StatusNotice role="alert" tone="error">
            {copy(body)}
          </StatusNotice>
        ) : (
          body && <p>{copy(body)}</p>
        )}
        {kind === 'done' && (
          <dl>
            <div>
              <dt>{copy('飞书应用')}</dt>
              <dd>{copy(result?.verified ? '已核验' : '未核验')}</dd>
            </div>
            <div>
              <dt>{copy('当前账号')}</dt>
              <dd data-grant="on">{copy('已同步')}</dd>
            </div>
            <div>
              <dt>{copy('KeeCo 启停设置')}</dt>
              <dd>{copy(result?.restored ? '已更新' : '已保留')}</dd>
            </div>
          </dl>
        )}
        {!!result?.scopes?.length && (
          <ul>
            {result.scopes.map((s) => (
              <li key={s}>{titleOf(s)}</li>
            ))}
          </ul>
        )}
      </div>
    </Modal>
  );
}
