import { agentPermissionOptions } from '@keeco/components/advanced/agentPermissionOptions';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { DocumentOperationSettings } from '@keeco/plugins/documents/client/OfficeReferenceSettings';
import { useSettingsLayout } from '@keeco/components/advanced/SettingsLayout';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { changeInterfaceLanguage } from '@keeco/shared/i18n';
import {
  AppearanceRow,
  appearanceSelectProps
} from '@keeco/components/advanced/AppearanceSettings';
import { LocalPerformanceSettings } from './LocalPerformanceSettings';
import { useHostFeature } from '../../shared/host/useHostFeature';
import { AgentFullAccessConfirmation } from '@keeco/components/advanced/AgentFullAccessConfirmation';
import { useAuth } from '@keeco/shared/auth';
import { useAuthChallenge } from '@keeco/shared/auth/authChallengeContext';
import { languageOptions, type LanguageCode } from '@keeco/shared/domain/i18n';
import { AppearanceSettings } from '@keeco/components/advanced';
import { Button, Select } from '@keeco/components/basic';
import { ArrowUpRight, BookOpen, History, Settings } from 'lucide-react';
import logoMarkUrl from '../../shared/assets/logo-mark.png';
import { SettingsSection } from '@keeco/components/advanced/PageSkeletons';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useLocation } from 'react-router-dom';
import { useMessageAppendMode } from '../../shared/systemAppearance/messageAppendMode';
import {
  collaborationThinkingLabels,
  useUserTaskDefaults,
  type UserTaskDefaults,
  type CollaborationPermissionMode,
  type CollaborationSpeedMode,
  type CollaborationThinkingMode
} from '../pages/userTaskDefaults';
import { useAppSitePreferences } from '../sitePreferences';
import './UserTaskDefaultsSettings.css';
import { SlotOutlet } from '@keeco/components/advanced/PluginSurface';
import { DesktopUpdateButton } from '../components/DesktopUpdateButton';
import { readHostBridge } from '../../shared/host/hostBridge';
import { hasMobileNativeCarrier } from '../../shared/api/mobileNativeTransport';

const permissionOptions = agentPermissionOptions.map((option) => ({
  value: option.value,
  get label() {
    return interfaceCopy(option.label);
  },
  get hint() {
    return interfaceCopy(option.hint);
  }
}));
const thinkingOptions: CollaborationThinkingMode[] = ['low', 'standard', 'high'];
const speedOptions: Array<{ value: CollaborationSpeedMode; label: string }> = [
  {
    value: 'fast',
    get label() {
      return interfaceCopy('快速');
    }
  },
  {
    value: 'balanced',
    get label() {
      return interfaceCopy('平衡');
    }
  },
  {
    value: 'stable',
    get label() {
      return interfaceCopy('稳定');
    }
  }
];
const appVersion = (import.meta.env.VITE_APP_VERSION ?? '').trim();

export function UserTaskDefaultsSettings({
  collapsed,
  onNavigate
}: {
  collapsed: boolean;
  onNavigate?: () => void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const location = useLocation();
  const active = location.pathname === '/settings';
  const returnTo = `${location.pathname}${location.search}`;

  return (
    <Link
      to="/settings"
      state={{ from: returnTo }}
      className={`app-app-sidebar-settings${active ? ' is-active' : ''}`}
      aria-label={interfaceCopy('设置')}
      aria-current={active ? 'page' : undefined}
      onClick={onNavigate}
    >
      <Settings size={18} aria-hidden />
      {collapsed ? null : (
        <span className="app-app-sidebar-settings-label">{interfaceCopy('设置')}</span>
      )}
    </Link>
  );
}

export function UserTaskDefaultsSettingsPage({ section = 'all' }: { section?: string }) {
  const settingsLayout = useSettingsLayout();
  const show = (id: string) =>
    section === 'all' || section === id || (section === 'general' && id !== 'about');
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const { t, i18n } = useTranslation();
  const location = useLocation();
  const { status, user } = useAuth();
  const signedIn = status === 'authenticated';
  const localPerformanceAvailable = useHostFeature('localPerformance');
  const nativeMobile = hasMobileNativeCarrier();
  const [appendMode, setAppendMode] = useMessageAppendMode(user?.id);
  const {
    themeMode,
    resolvedThemeMode,
    setThemeMode,
    themePackageId,
    setThemePackageId,
    customThemeColor,
    setCustomThemeColor,
    fontId,
    setFontId,
    fontSize,
    setFontSize
  } = useAppSitePreferences();
  const [preferenceSaveError, setPreferenceSaveError] = useState(false);
  const [confirmFullAccess, setConfirmFullAccess] = useState(false);
  const [defaults, updateDefaults] = useUserTaskDefaults();
  const currentLanguage = languageOptions.some((option) => option.value === i18n.language)
    ? (i18n.language as LanguageCode)
    : 'zh-CN';

  useEffect(() => {
    const requested = new URLSearchParams(location.search).get('section') ?? '';
    const anchors: Record<string, string> = {
      appearance: 'appearance',
      preferences: 'task-preferences',
      documents: 'document-operations',
      collaboration: 'task-preferences',
      decisions: 'task-preferences',
      about: 'about',
      voice: 'voice',
      performance: 'performance'
    };
    const anchor = location.hash === '#settings-about' ? 'about' : anchors[requested];
    if (anchor) {
      document.getElementById(`settings-${anchor}`)?.scrollIntoView?.({ block: 'start' });
    }
  }, [location.search, location.hash]);

  function persist(patch: Partial<UserTaskDefaults>) {
    setPreferenceSaveError(!updateDefaults(patch));
  }

  const [languageError, setLanguageError] = useState(false);

  const appearanceProps = {
    currentLanguage,
    onLanguageChange: (value: LanguageCode) => {
      setLanguageError(false);
      void changeInterfaceLanguage(value).catch(() => setLanguageError(true));
    },
    themeMode,
    resolvedThemeMode,
    themePackageId,
    customThemeColor,
    onThemeModeChange: setThemeMode,
    onThemePackageChange: setThemePackageId,
    onCustomThemeColorChange: setCustomThemeColor,
    fontId,
    onFontIdChange: setFontId,
    fontSize,
    onFontSizeChange: setFontSize
  };

  return (
    <main className="app-settings-page" aria-label={t('settings.common.root')}>
      <div className="app-settings-page-body">
        {!settingsLayout && (
          <header className="app-settings-page-heading">
            <h1>{t('settings.common.root')}</h1>
          </header>
        )}
        {(show('general') || show('appearance')) && (
          <>
            <SettingsSection title={interfaceCopy('外观')} className="general-settings-card">
              <AppearanceSettings
                {...appearanceProps}
                sections={['language', 'themeMode', 'themePackage', 'fontFamily', 'fontSize']}
                themeModeDisplay="cards"
              />
              {languageError ? (
                <StatusNotice as="p" tone="error" role="alert">
                  {t('errors.language_save_failed')}
                </StatusNotice>
              ) : null}
            </SettingsSection>
          </>
        )}
        {(show('general') || show('preferences')) && (
          <SettingsSection title={interfaceCopy('会话')} className="general-settings-card">
            <div className="keeco-appearance">
              {show('general') && (
                <AppearanceRow title={t('settings.general.messageAppendMode')}>
                  <Select
                    aria-label={t('settings.general.messageAppendMode')}
                    value={appendMode}
                    onChange={setAppendMode}
                    options={[
                      { value: 'queue', label: t('settings.general.queue') },
                      { value: 'immediate', label: t('settings.general.immediate') }
                    ]}
                    {...appearanceSelectProps}
                  />
                </AppearanceRow>
              )}

              {show('preferences') && (
                <>
                  <AppearanceRow
                    id="settings-task-preferences"
                    title={interfaceCopy('执行权限')}
                    description={interfaceCopy('新任务默认权限。{{v0}}。', {
                      v0: interfaceCopy(
                        permissionOptions.find((option) => option.value === defaults.permission)
                          ?.hint ?? ''
                      )
                    })}
                  >
                    <Select
                      aria-label={interfaceCopy('执行权限')}
                      value={defaults.permission}
                      options={permissionOptions.map((option) => ({
                        ...option,
                        label: interfaceCopy(option.label),
                        hint: interfaceCopy(option.hint)
                      }))}
                      onChange={(permission: CollaborationPermissionMode) => {
                        if (permission === 'full_access') setConfirmFullAccess(true);
                        else persist({ permission });
                      }}
                      {...appearanceSelectProps}
                    />
                  </AppearanceRow>
                  <AppearanceRow
                    title={interfaceCopy('推理强度')}
                    description={interfaceCopy('用于新任务，需模型支持')}
                  >
                    <Select
                      aria-label={interfaceCopy('推理强度')}
                      value={defaults.thinking}
                      options={thinkingOptions.map((value) => ({
                        value,
                        label: interfaceCopy(collaborationThinkingLabels[value])
                      }))}
                      onChange={(thinking: CollaborationThinkingMode) => persist({ thinking })}
                      {...appearanceSelectProps}
                    />
                  </AppearanceRow>
                  <AppearanceRow
                    title={interfaceCopy('速度')}
                    description={interfaceCopy('用于新任务，需模型支持')}
                  >
                    <Select
                      aria-label={interfaceCopy('速度')}
                      value={defaults.speed}
                      options={speedOptions.map((option) => ({
                        ...option,
                        label: interfaceCopy(option.label)
                      }))}
                      onChange={(speed: CollaborationSpeedMode) => persist({ speed })}
                      {...appearanceSelectProps}
                    />
                  </AppearanceRow>
                  {preferenceSaveError && (
                    <StatusNotice as="p" tone="error" role="alert">
                      {interfaceCopy('偏好尚未保存，当前仅临时生效。请检查本机存储后重新选择。')}
                    </StatusNotice>
                  )}
                </>
              )}
            </div>
          </SettingsSection>
        )}
        {(show('general') || show('preferences')) && (
          <SettingsSection title={interfaceCopy('文档')} className="general-settings-card">
            <div id="settings-document-operations">
              <DocumentOperationSettings subjectId={authSubjectId(user)} />
            </div>
          </SettingsSection>
        )}
        {!nativeMobile && (
          <>
            {section === 'voice' && (
              <section
                id="settings-voice"
                className="app-settings-section general-settings-card"
                aria-label={interfaceCopy('语音输入')}
              >
                {signedIn ? (
                  <>
                    <h2 className="app-settings-subheading">{interfaceCopy('语音输入')}</h2>
                    <SlotOutlet
                      name="plugin.settings"
                      entryKey="speech"
                      owner={{ scopeKey: user?.id ?? 'voice-settings' }}
                      fallback={
                        <p role="status">{interfaceCopy('请在插件中启用语音与录制能力。')}</p>
                      }
                    />
                  </>
                ) : (
                  <SignedOutSettingsHint label={interfaceCopy('语音输入')} />
                )}
              </section>
            )}
            {show('performance') && signedIn && localPerformanceAvailable && (
              <SettingsSection
                title={interfaceCopy('性能与存储')}
                className="general-settings-card"
              >
                <div id="settings-performance">
                  <LocalPerformanceSettings />
                </div>
              </SettingsSection>
            )}
          </>
        )}
        {show('about') && (
          <SettingsSection title={interfaceCopy('版本与帮助')} className="general-settings-card">
            <AboutSettingsPanel />
          </SettingsSection>
        )}
      </div>
      {confirmFullAccess ? (
        <AgentFullAccessConfirmation
          scope="defaults"
          onCancel={() => setConfirmFullAccess(false)}
          onConfirm={() => {
            persist({ permission: 'full_access' });
            setConfirmFullAccess(false);
          }}
        />
      ) : null}
    </main>
  );
}

function AboutSettingsPanel() {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const desktop = Boolean(readHostBridge());
  const resources = [
    {
      icon: BookOpen,
      title: interfaceCopy('产品文档'),
      description: interfaceCopy('使用手册与功能说明'),
      href: '/docs/app/'
    },
    {
      icon: History,
      title: interfaceCopy('更新记录'),
      description: interfaceCopy('版本变更与改进'),
      href: '/docs/app/changelog'
    }
  ];
  return (
    <div className="about-settings" id="settings-about">
      <div className="about-settings-identity">
        <img className="about-settings-logo" src={logoMarkUrl} alt="" />
        <div className="about-settings-name">
          <strong>KeeCo</strong>
          <span>{interfaceCopy('桌面与网页端的个人智能体应用')}</span>
        </div>
      </div>
      <section className="about-settings-update" aria-label={interfaceCopy('关于 KeeCo')}>
        <span className="about-settings-update-label">{interfaceCopy('版本与更新')}</span>
        {desktop ? (
          <DesktopUpdateButton details />
        ) : (
          <span className="about-settings-update-value">
            {appVersion ? (
              <span>{interfaceCopy('版本 {{v0}}', { v0: appVersion })}</span>
            ) : (
              <span>{interfaceCopy('版本信息暂不可用')}</span>
            )}
            <Link to="/download">{interfaceCopy('下载应用')}</Link>
          </span>
        )}
      </section>
      <div className="about-settings-resources">
        <h3>{interfaceCopy('帮助资源')}</h3>
        <ul className="settings-resource-links">
          {resources.map((resource) => (
            <li key={resource.href}>
              <a href={resource.href} target="_blank" rel="noreferrer" aria-label={resource.title}>
                <resource.icon size={16} aria-hidden="true" />
                <span>
                  <strong>{resource.title}</strong>
                  <small>{resource.description}</small>
                </span>
                <ArrowUpRight size={14} aria-hidden="true" className="about-settings-arrow" />
              </a>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

function SignedOutSettingsHint({ label }: { label: string }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const { requestLogin } = useAuthChallenge();
  return (
    <div className="settings-detail">
      <header className="settings-detail-intro">
        <h2>{label}</h2>
        <p>
          {interfaceCopy('登录后可管理')}
          {label}。
        </p>
      </header>
      <Button type="primary" onClick={() => requestLogin('manual')}>
        {interfaceCopy('登录 KeeCo')}
      </Button>
    </div>
  );
}
