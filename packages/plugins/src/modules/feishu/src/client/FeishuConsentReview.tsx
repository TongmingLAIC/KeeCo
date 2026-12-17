import {
  ArrowUpRight,
  CalendarDays,
  Ellipsis,
  FileText,
  Info,
  LockKeyhole,
  ShieldCheck,
  Unplug,
  UserRound
} from 'lucide-react';
import { Button, Modal } from '@keeco/components/basic';
import { BrandLogoAvatar } from '@keeco/components/basic/BrandLogoAvatar';
import { resolveBrandingAsset, useBranding } from '@keeco/shared/branding';
import { resolveCommunicationLogo } from '@keeco/shared/brandLogos';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';

export type ReviewKind = 'connect' | 'documents' | 'calendar' | 'document-writing';

const reviews = {
  connect: {
    title: '连接飞书',
    hint: '本次仅验证账号，并保持登录状态',
    items: [
      [UserRound, '验证账号身份', '在飞书网页上选择要连接的账号。'],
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
  onContinue(): void;
  onDetails(): void;
}) {
  const { profile } = useBranding();
  const review = reviews[kind];
  const title = copy(review.title);
  return (
    <Modal
      open
      overlaySize="picker"
      title={title}
      headerHidden
      mobileCentered
      footer={null}
      onCancel={onCancel}
      centered
    >
      <div className="feishu-consent-review">
        <div className="feishu-consent-brands">
          <img src={resolveBrandingAsset(profile, 'logo_mark')} alt={profile.productName} />
          <Ellipsis size={38} aria-hidden />
          <BrandLogoAvatar logo={resolveCommunicationLogo('feishu')} size={32} />
        </div>
        <h2>{title}</h2>
        <p>
          <Info size={14} aria-hidden />
          {copy(review.hint)}
        </p>
        <ul>
          {account && (
            <li>
              <span>
                <UserRound size={18} />
              </span>
              <div>
                <strong>{account}</strong>
                {copy('当前账号授权')}
              </div>
            </li>
          )}
          {review.items.map(([Icon, label, description]) => (
            <li key={label}>
              <span>
                <Icon size={18} aria-hidden />
              </span>
              <div>
                <strong>{copy(label)}</strong>
                {copy(description)}
              </div>
            </li>
          ))}
        </ul>
        {kind === 'calendar' && (
          <Button type="link" onClick={onDetails}>
            {copy('按操作选择权限')}
          </Button>
        )}
        <footer>
          <span>
            <LockKeyhole size={13} aria-hidden />
            feishu.cn
          </span>
          <Button variant="outlined" onClick={onCancel}>
            {copy('取消')}
          </Button>
          <Button
            type="primary"
            icon={<ArrowUpRight size={14} />}
            iconPlacement="end"
            onClick={onContinue}
          >
            {copy('前往授权')}
          </Button>
        </footer>
      </div>
    </Modal>
  );
}
