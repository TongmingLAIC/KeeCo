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
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { FeishuPhoneAuthorization, phoneAuthorizationUrl } from './FeishuPhoneAuthorization';
import { Button } from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { BrandLogoAvatar } from '@keeco/components/basic/BrandLogoAvatar';
import {
  ConnectionReview,
  ConnectionReviewDialog
} from '../../../connections/client/ConnectionReview';
import { resolveCommunicationLogo } from '@keeco/shared/brandLogos';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';

export type ReviewKind = 'connect' | 'documents' | 'calendar' | 'document-writing';

const reviews = {
  connect: {
    title: '连接飞书',
    hint: '本次仅验证账号，并保持登录状态',
    items: [
      [UserRound, '验证账号身份', '在飞书中选择要连接的账号。'],
      [ShieldCheck, '按需开启权限', '读取文档或日历时，需另行授权。'],
      [Unplug, '随时断开连接', '在飞书插件的「管理连接」中断开账号。']
    ]
  },
  documents: {
    title: '访问飞书云文档',
    hint: '本次仅申请读取文档',
    items: [
      [FileText, '读取云文档', '查看你有权访问的文档内容。'],
      [ShieldCheck, '不申请写入权限', '追加段落前需另行授权并确认。'],
      [CalendarDays, '不包含日历', '需要时再单独开启日历同步。']
    ]
  },
  calendar: {
    title: '日历访问权限',
    hint: '整组授权包括修改和删除日程',
    items: [
      [CalendarDays, '查看日程', '读取日历列表和选定日历中的日程。'],
      [ShieldCheck, '修改和删除日程', '智能体执行写入时还需要 KeeCo 授权。']
    ]
  },
  'document-writing': {
    title: '文档写入权限',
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
  onConfirm(): void;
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

export function FeishuProgressReview({
  account,
  url,
  userCode,
  message,
  onCheck,
  onCancel,
  onRetry,
  busy
}: {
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
  const review = account ? reviews.documents : reviews.connect;
  const title = copy(onRetry ? '飞书授权未完成' : account ? '等待文档授权' : '正在连接飞书');
  const hint =
    message ??
    copy(
      !url ? '正在发起授权…' : account ? '请在飞书中确认文档权限后返回' : '请在飞书中确认账号后返回'
    );
  return (
    <ConnectionReviewDialog title={title} busy={false} onCancel={onCancel}>
      <ConnectionReview
        logo={<BrandLogoAvatar logo={resolveCommunicationLogo('feishu')} size={32} />}
        title={title}
        domain={url ? new URL(url).hostname : 'accounts.feishu.cn'}
        phase={onRetry ? 'failed' : 'waiting'}
        hint={userCode ? copy('如需验证码，请输入 {{code}}。', { code: userCode }) : hint}
        beforeLines={
          phone && account ? (
            <strong className="feishu-consent-account">
              <bdi>{account}</bdi>
            </strong>
          ) : null
        }
        lines={
          phone
            ? []
            : [
                ...(onRetry
                  ? [
                      [
                        ArrowUpRight,
                        copy('请使用新链接'),
                        copy('关闭旧网页，重新发起授权。')
                      ] as const,
                      account
                        ? ([UserRound, account, copy('当前账号授权')] as const)
                        : ([
                            UserRound,
                            copy('验证账号身份'),
                            copy('在飞书中选择要连接的账号。')
                          ] as const),
                      [
                        ShieldCheck,
                        copy('下次授权'),
                        copy(
                          account ? reviews.documents.hint : '仅验证账号，文档和日历仍需按需授权。'
                        )
                      ] as const
                    ]
                  : review.items.map(
                      ([Icon, label, description], index) =>
                        [
                          Icon,
                          index === 0 && account ? (
                            <>
                              <bdi>{account}</bdi> · {copy(label)}
                            </>
                          ) : (
                            copy(label)
                          ),
                          copy(description)
                        ] as const
                    ))
              ]
        }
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
