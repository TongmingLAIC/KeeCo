import {
  ArrowUpRight,
  CalendarDays,
  ScanLine,
  FileText,
  KeyRound,
  ShieldCheck,
  Unplug,
  UserRound
} from 'lucide-react';
import { useState } from 'react';
import { feishuWorkSources, type FeishuWorkSource as WorkSource } from '@keeco/contracts';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { FeishuPhoneAuthorization, phoneAuthorizationUrl } from './FeishuPhoneAuthorization';
import { Button, CopyButton, Disclosure } from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { BrandLogoAvatar } from '@keeco/components/basic/BrandLogoAvatar';
import {
  ConnectionReview,
  ConnectionReviewDialog
} from '@keeco/shared/pluginUI/connectionAccounts';
import { resolveCommunicationLogo } from '@keeco/shared/brandLogos';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';

export type ReviewKind = 'connect' | 'documents' | 'calendar' | 'document-writing';
type WorkProgress = {
  kind: 'work';
  sources: readonly WorkSource[];
  missing?: readonly string[] | undefined;
  app?: string | undefined;
};
export type ProgressPurpose =
  ReviewKind | 'reconnect' | WorkProgress | { kind: 'permission'; title: string };

const reviews = {
  connect: {
    title: '连接飞书',
    waiting: '正在连接飞书',
    hint: '本次仅验证账号，并保持登录状态',
    items: [
      [UserRound, '验证账号身份', '在飞书中选择要连接的账号。'],
      [ShieldCheck, '按需开启权限', '读取文档或日历时，需另行授权。'],
      [Unplug, '随时断开连接', '在飞书插件的「管理连接」中断开账号。']
    ]
  },
  documents: {
    title: '访问飞书云文档',
    waiting: '等待文档授权',
    hint: '本次仅申请读取文档',
    items: [
      [FileText, '读取云文档', '查看你有权访问的文档内容。'],
      [ShieldCheck, '不申请写入权限', '追加段落前需另行授权并确认。'],
      [CalendarDays, '不包含日历', '需要时再单独开启日历同步。']
    ]
  },
  calendar: {
    title: '日历访问权限',
    waiting: '等待日历授权',
    hint: '整组授权包括修改和删除日程',
    items: [
      [CalendarDays, '查看日程', '读取日历列表和选定日历中的日程。'],
      [ShieldCheck, '修改和删除日程', '智能体执行写入时还需要 KeeCo 授权。']
    ]
  },
  'document-writing': {
    title: '文档写入权限',
    waiting: '等待文档写入授权',
    hint: '整组授权包括读取和修改文档',
    items: [
      [FileText, '新建和追加', '新建云文档或在已有文档末尾追加段落。'],
      [ShieldCheck, '替换文档段落', '先核对原文，再替换普通文本段落。']
    ]
  }
} as const;

export function FeishuConsentReview({
  kind,
  account,
  onCancel,
  onContinue,
  onDetails
}: {
  kind: ReviewKind;
  account?: string | undefined;
  onCancel(): void;
  onContinue(scan: boolean): void;
  onDetails(): void;
}) {
  const mobile = useMobileForm();
  const review = reviews[kind];
  const title = copy(review.title);
  return (
    <ConnectionReviewDialog title={title} busy={false} onCancel={onCancel}>
      <ConnectionReview
        logo={<BrandLogoAvatar logo={resolveCommunicationLogo('feishu')} size={32} />}
        title={title}
        domain="accounts.feishu.cn"
        hint={
          <>
            {account && (
              <>
                <bdi>{account}</bdi> ·{' '}
              </>
            )}
            <span>{copy(review.hint)}</span>
          </>
        }
        lines={review.items.map(
          ([Icon, label, description]) => [Icon, copy(label), copy(description)] as const
        )}
        actions={
          <>
            <Button variant="outlined" onClick={onCancel}>
              {copy('取消')}
            </Button>
            <Button
              type="primary"
              icon={<ArrowUpRight size={14} />}
              iconPlacement="end"
              onClick={() => onContinue(false)}
            >
              {copy('前往授权')}
            </Button>
          </>
        }
      >
        {kind === 'connect' && !mobile && (
          <Button
            type="link"
            icon={<ScanLine size={16} aria-hidden />}
            onClick={() => onContinue(true)}
          >
            {copy('用手机飞书扫码')}
          </Button>
        )}
        {kind === 'calendar' && (
          <Button type="link" onClick={onDetails}>
            {copy('按操作选择权限')}
          </Button>
        )}
      </ConnectionReview>
    </ConnectionReviewDialog>
  );
}

export function FeishuDisableDocumentsReview({
  account,
  busy,
  error,
  onCancel,
  onConfirm
}: {
  account: string;
  busy: boolean;
  error: string;
  onCancel(): void;
  onConfirm(): void | Promise<void>;
}) {
  const title = copy('关闭文档访问？');
  return (
    <ConnectionReviewDialog title={title} busy={busy} onCancel={onCancel}>
      <ConnectionReview
        logo={<BrandLogoAvatar logo={resolveCommunicationLogo('feishu')} size={32} />}
        title={title}
        domain="accounts.feishu.cn"
        hint={copy('飞书账号「{{account}}」会保持连接', { account })}
        lines={[
          [FileText, copy('停止读取云文档'), copy('KeeCo 不再通过此权限读取云文档。')],
          [CalendarDays, copy('保留其他授权'), copy('飞书端的原授权和其他模块保持不变。')],
          [KeyRound, copy('可随时重新开启'), copy('在飞书插件中重新启用文档读取。')]
        ]}
        actions={
          <>
            <Button variant="outlined" disabled={busy} onClick={onCancel}>
              {copy('取消')}
            </Button>
            <Button type="primary" danger data-danger loading={busy} onClick={onConfirm}>
              {copy('关闭访问')}
            </Button>
          </>
        }
      >
        {error && (
          <StatusNotice as="p" tone="error" role="alert">
            {error}
          </StatusNotice>
        )}
      </ConnectionReview>
    </ConnectionReviewDialog>
  );
}

const workScopeTitles: Record<string, string> = {
  'im:chat:read': '查看群信息',
  'im:message.group_msg:get_as_user': '读取群聊消息',
  'im:message:readonly': '读取消息记录',
  'mail:user_mailbox.message:readonly': '读取邮件信息',
  'mail:user_mailbox.message.subject:read': '读取邮件主题',
  'mail:user_mailbox.message.body:read': '读取邮件正文',
  'mail:user_mailbox.message.address:read': '读取邮件收发地址',
  'approval:task:read': '查看我的审批任务',
  'approval:instance:read': '读取审批实例详情'
};

export function workScopeSummary(sources: readonly WorkSource[], missing?: readonly string[]) {
  return sources
    .flatMap((id) => {
      const { label, scopes } = feishuWorkSources[id];
      if (!missing || scopes.every((scope) => missing.includes(scope))) return [copy(label)];
      return scopes
        .filter((scope) => missing.includes(scope))
        .map((scope) => copy(workScopeTitles[scope] ?? scope));
    })
    .join(' · ');
}

export function WorkScopeHelp({
  missing,
  app
}: {
  missing: readonly string[];
  app?: string | undefined;
}) {
  const [copyFailed, setCopyFailed] = useState(false);
  if (!missing.length) return null;
  const note = copy(
    '请为飞书应用 {{app}} 开通以下用户身份只读权限，供 KeeBot 预读和核对工作资料。请检查应用是否已发布到所在组织，并确认组织策略允许用户授予这些权限。',
    { app: app && /^cli_[a-z0-9]+$/iu.test(app) ? app : 'KeeCo' }
  );
  return (
    <>
      <Disclosure open={copyFailed || undefined}>
        <Disclosure.Summary>
          {copy('待补充 {{count}} 项读取权限', { count: missing.length })}
        </Disclosure.Summary>
        <p className="feishu-permission-context">{note}</p>
        <ul>
          {missing.map((scope) => (
            <li key={scope}>{scope}</li>
          ))}
        </ul>
      </Disclosure>
      <div>
        <CopyButton
          size="small"
          value={[note, ...missing].join('\n')}
          onCopied={() => setCopyFailed(false)}
          onCopyError={() => setCopyFailed(true)}
        >
          {copy('复制给管理员的权限说明')}
        </CopyButton>
        {copyFailed && (
          <StatusNotice tone="warning" role="status">
            {copy('复制失败，请手动复制')}
          </StatusNotice>
        )}
      </div>
    </>
  );
}

function progressSummary(purpose: ProgressPurpose) {
  if (purpose === 'reconnect')
    return {
      waiting: copy('正在重新连接飞书'),
      label: copy('重新连接账号'),
      detail: copy('请使用原飞书账号，保留已有授权。')
    };
  if (typeof purpose === 'object')
    return purpose.kind === 'work'
      ? {
          waiting: copy('等待工作资料只读授权'),
          label: copy('KeeBot 工作资料只读权限'),
          detail: workScopeSummary(purpose.sources, purpose.missing)
        }
      : {
          waiting: copy('等待 {{v0}} 授权', { v0: copy('飞书') }),
          label: copy('本次操作'),
          detail: purpose.title
        };
  const review = reviews[purpose];
  return { waiting: copy(review.waiting), label: copy(review.title), detail: copy(review.hint) };
}

export function FeishuProgressReview({
  purpose = 'connect',
  account,
  url,
  userCode,
  message,
  onCheck,
  onCancel,
  onRetry,
  busy
}: {
  purpose?: ProgressPurpose | undefined;
  account?: string | undefined;
  url?: string | null | undefined;
  userCode?: string | undefined;
  message?: string | undefined;
  onCheck?: (() => void) | undefined;
  onCancel(): void;
  onRetry?: (() => void) | undefined;
  busy?: boolean;
}) {
  const mobile = useMobileForm();
  const phone = url && !onRetry && phoneAuthorizationUrl(url, mobile);
  const summary = progressSummary(purpose);
  const lines =
    phone && purpose === 'connect' ? [] : [[ShieldCheck, summary.label, summary.detail] as const];
  const work = typeof purpose === 'object' && purpose.kind === 'work' ? purpose : undefined;
  const retryHint = work
    ? copy('若飞书提示“无法授予”，请先联系管理员检查应用权限。授权过期时请重新获取链接。')
    : copy('关闭旧网页，重新发起授权。');
  const title = onRetry ? copy('飞书授权未完成') : summary.waiting;
  const hint =
    message ??
    (userCode
      ? copy('如需验证码，请输入 {{code}}。', { code: userCode })
      : !url
        ? copy('正在发起授权…')
        : purpose === 'connect' || purpose === 'reconnect'
          ? copy('请在飞书中确认账号后返回')
          : copy('核对飞书账号和权限，确认后返回 KeeCo。'));
  return (
    <ConnectionReviewDialog title={title} busy={false} onCancel={onCancel}>
      <ConnectionReview
        logo={<BrandLogoAvatar logo={resolveCommunicationLogo('feishu')} size={32} />}
        title={title}
        domain={url ? new URL(url).hostname : 'accounts.feishu.cn'}
        phase={onRetry ? 'failed' : 'waiting'}
        hint={hint}
        beforeLines={
          account ? (
            <strong className="feishu-consent-account">
              <bdi>{account}</bdi>
            </strong>
          ) : null
        }
        lines={onRetry ? [...lines, [ArrowUpRight, copy('请使用新链接'), retryHint]] : lines}
        actions={
          <>
            <Button variant="outlined" onClick={onCancel}>
              {copy(onRetry ? '返回' : '取消')}
            </Button>
            {onRetry ? (
              <Button type="primary" loading={busy} onClick={onRetry}>
                {copy('重新授权')}
              </Button>
            ) : (
              onCheck && (
                <Button type="primary" onClick={onCheck}>
                  {copy('检查状态')}
                </Button>
              )
            )}
          </>
        }
      >
        {onRetry && work?.missing && <WorkScopeHelp missing={work.missing} app={work.app} />}
        {url && phone && <FeishuPhoneAuthorization url={url} onCheck={onCheck} />}
        {url && !onRetry && (
          <Button
            type="link"
            href={url}
            target="_blank"
            rel="noopener noreferrer"
            icon={<ArrowUpRight size={14} aria-hidden />}
          >
            {copy('打开飞书授权网页')}
          </Button>
        )}
      </ConnectionReview>
    </ConnectionReviewDialog>
  );
}
