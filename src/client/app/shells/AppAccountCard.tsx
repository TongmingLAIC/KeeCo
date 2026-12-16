import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import AccountQuotaSummary from '../components/AccountQuotaSummary';
import type { LoginCandidate } from '@keeco/shared/api';
import { loginCandidateKey } from '@keeco/shared/auth';
import { useAccountQuotas } from '@keeco/shared/hooks';
import { NameAvatar } from '@keeco/components/basic';
import { Button, Button as TextButton } from '@keeco/components/basic';
import {
  QrCode,
  Bell,
  BookOpen,
  KeyRound,
  LineChart,
  LogOut,
  MessageSquarePlus,
  ReceiptText,
  ShieldCheck,
  UserCircle,
  type LucideIcon
} from 'lucide-react';
import { type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { NavLink } from 'react-router-dom';
import { appSiteConfig } from '../siteConfig';
import './AppAccountCard.css';
import { useAccountConnection } from '../../shared/hooks/useAccountConnection';

interface AccountNavItem {
  key: string;
  to: string;
  label: string;
  icon: LucideIcon;
  external?: boolean;
}

const accountNavItems: AccountNavItem[] = [
  {
    key: 'card',
    to: '/profile',
    get label() {
      return interfaceCopy('我的 KeeCo');
    },
    icon: QrCode
  },
  {
    key: 'devices',
    to: '/profile/devices',
    get label() {
      return interfaceCopy('登录设备');
    },
    icon: ShieldCheck,
    external: true
  },
  {
    key: 'token',
    to: '/profile/token',
    get label() {
      return interfaceCopy('Token 用量');
    },
    icon: LineChart,
    external: true
  },
  {
    key: 'billing',
    to: '/profile/billing',
    get label() {
      return interfaceCopy('费用账单');
    },
    icon: ReceiptText,
    external: true
  },
  {
    key: 'docs',
    to: '/docs/',
    get label() {
      return interfaceCopy('帮助中心');
    },
    icon: BookOpen,
    external: true
  },
  { key: 'api-keys', to: '/profile/api-keys', label: 'API Keys', icon: KeyRound, external: true },
  {
    key: 'notifications',
    to: '/notifications',
    get label() {
      return interfaceCopy('通知中心');
    },
    icon: Bell
  }
];

export interface AppAccountCardProps {
  userName: string;
  activePath: string;
  availableContexts: LoginCandidate[];
  themeStyle?: CSSProperties;
  onNavigate: () => void;
  onFeedback: () => void;
  onSwitchWorkspace: (tenantId: string) => void;
  onLogout: () => void;
}

export default function AppAccountCard({
  userName,
  activePath,
  availableContexts,
  themeStyle,
  onNavigate,
  onFeedback,
  onSwitchWorkspace,
  onLogout
}: AppAccountCardProps) {
  useInterfaceLanguage();
  const { t } = useTranslation();
  const connection = useAccountConnection();
  // 不传 month：后端按租户账期（BillingCycleDay）解析当前结算周期，
  // 与 Check/Reserve/RecordUsage 的入账桶保持同一口径。
  const quotaQuery = useAccountQuotas({ retry: false, staleTime: 60_000 });

  return (
    <div className="app-account-card" aria-label={interfaceCopy('账户菜单')} style={themeStyle}>
      <section className="app-account-card-summary">
        <div className="app-account-card-identity">
          <span className="app-account-card-avatar-wrap" aria-hidden="true">
            <NameAvatar
              backgroundColor="transparent"
              className="app-account-card-avatar"
              color="#ffffff"
              fullText={userName}
              size={40}
            />
          </span>
          <a
            href="/profile"
            className="app-account-card-name"
            aria-label={interfaceCopy('{{v0}}，个人中心', { v0: userName })}
            onClick={onNavigate}
          >
            {userName}
          </a>
        </div>

        <div className="app-account-card-quota" aria-label={interfaceCopy('已用与额度')}>
          <AccountQuotaSummary data={quotaQuery.data} hasError={quotaQuery.isError} />
        </div>
      </section>

      <nav className="app-account-card-nav" aria-label={interfaceCopy('账户功能入口')}>
        {accountNavItems
          .filter(
            (item) => connection.data?.mode !== 'local' || !['token', 'billing'].includes(item.key)
          )
          .map((item) => {
            const Icon = item.icon;
            const active = activePath === item.to || activePath.startsWith(`${item.to}/`);
            const content = (
              <>
                <Icon size={16} aria-hidden="true" />
                <span>{item.label}</span>
              </>
            );
            return item.external ? (
              <a
                key={item.key}
                href={item.to}
                className={`app-account-card-link${active ? ' app-account-card-link-active' : ''}`}
                onClick={onNavigate}
              >
                {content}
              </a>
            ) : (
              <NavLink
                key={item.key}
                to={item.to}
                className={`app-account-card-link${active ? ' app-account-card-link-active' : ''}`}
                onClick={onNavigate}
              >
                {content}
              </NavLink>
            );
          })}
        <TextButton
          autoInsertSpace={false}
          htmlType="button"
          className="app-account-card-link"
          onClick={onFeedback}
          type="text"
        >
          <MessageSquarePlus size={16} aria-hidden="true" />
          <span>{interfaceCopy('功能反馈')}</span>
        </TextButton>
      </nav>

      {availableContexts.length > 0 ? (
        <section className="app-account-card-switch" aria-label={t('auth.switchAccessGroup')}>
          <span className="app-account-card-section-label">{t('auth.switchAccessGroup')}</span>
          {availableContexts.map((candidate) => (
            <TextButton
              autoInsertSpace={false}
              key={loginCandidateKey(candidate)}
              htmlType="button"
              className="app-account-card-link"
              onClick={() => onSwitchWorkspace(candidate.tenantId)}
              type="text"
            >
              <UserCircle size={16} aria-hidden="true" />
              <span>{candidate.tenantName || t('auth.switchTo.app')}</span>
            </TextButton>
          ))}
        </section>
      ) : null}

      <div className="app-account-card-footer">
        <Button
          type="text"
          danger
          className="app-account-card-logout"
          icon={<LogOut size={16} aria-hidden="true" />}
          onClick={onLogout}
        >
          {appSiteConfig.header.signOut}
        </Button>
      </div>
    </div>
  );
}
