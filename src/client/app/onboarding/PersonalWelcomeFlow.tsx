import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useEffect, useRef, useState } from 'react';
import {
  ActionCard,
  Alert,
  Button,
  KeeCoLogo,
  Modal,
  PrimaryActionButton
} from '@keeco/components/basic';
import { TextInput } from '@keeco/components/basic/TextFields';
import { readConnectionCode, type ConnectionCode } from '@keeco/contracts';
import { androidPresentation } from '@keeco/shared/host/mobilePresentation';
import { canReadClipboardText, readTextFromClipboard } from '@keeco/components/basic/copyText';
import { MobileWelcomeChoices, MobileWelcomeModel } from './MobileWelcome';
import { IconButton } from '@keeco/components/basic/Controls';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { useDefaultEnterprise } from '@keeco/shared/hooks/useAccountConnection';
import closeIcon from '@keeco/shared/assets/mobile/welcome/x.svg';
import arrow from '@keeco/shared/assets/mobile/session/arrowLeft.svg';
import chevron from '@keeco/shared/assets/mobile/session/back.svg';
import check from '@keeco/shared/assets/mobile/welcome/check.svg';
import clipboard from '@keeco/shared/assets/mobile/welcome/clipboard.svg';
import invitation from '@keeco/shared/assets/mobile/welcome/enterprise-icon.svg';
import help from '@keeco/shared/assets/mobile/welcome/enterprise-help.svg';
import shield from '@keeco/shared/assets/mobile/welcome/shield-check.svg';
import { ScanLine } from 'lucide-react';
import { useAppSitePreferences } from '../sitePreferences';
import { defaultThemePackageId } from '@keeco/shared/theme';
import personalMark from '@keeco/shared/assets/mobile/welcome/personal.png';
import modelMark from '@keeco/shared/assets/mobile/welcome/model.png';
import deviceMark from '@keeco/shared/assets/mobile/devices/connection.png';
import readyMark from '@keeco/shared/assets/mobile/welcome/ready.png';
import desktopClose from '@keeco/shared/assets/mobile/sidebar/close.svg';
import desktopCloseDark from './artwork/close-dark.svg';
import mark from './artwork/mark.svg';
import markDark from './artwork/mark-dark.svg';
import backIcon from './artwork/back.svg';
import profileIcon from './artwork/profile.svg';
import teamIcon from './artwork/team.svg';
import modelIcon from './artwork/model.svg';
import desktopIcon from './artwork/desktop.svg';
import linkIcon from './artwork/link.svg';
import nextIcon from './artwork/next.svg';
import layersIcon from './artwork/layers.svg';
import usersIcon from './artwork/users.svg';
import connectedIcon from './artwork/connected.svg';
import alertIcon from './artwork/alert.svg';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import {
  SystemScanDialog,
  ConnectionConfirmation
} from '@keeco/shared/pluginUI/workspaceConnections';
import { nativeCodeScanner } from '../../shared/scan/codeScanner';
import { ModelSetupWizard } from './ModelConnectionForm';
import { DefaultModelSetup } from './DefaultModelSetup';
import { checkModelReadiness } from './modelReadiness';
import './personalWelcome.css';

export type WelcomeModelState = 'loading' | 'available' | 'empty' | 'error' | 'unavailable';
type Step = 'choice' | 'personal' | 'model' | 'enterprise' | 'device';
export interface PersonalWelcomeFlowProps {
  storageKey: string;
  signedIn: boolean;
  draft?: string;
  modelState: WelcomeModelState;
  checkingModels?: boolean;
  dialog?: boolean;
  initialStep?: 'choice' | 'model';
  onDismiss(): void;
  onStart(): void;
  onSignIn?: () => void;
  onRetryModels?: () => void | Promise<void>;
  onInteract?: () => void;
}

/** The choices select setup actions, never a personal/enterprise identity mode. */
export function PersonalWelcomeFlow({
  storageKey,
  signedIn,
  draft,
  modelState,
  checkingModels = false,
  dialog = false,
  initialStep = 'choice',
  onDismiss,
  onStart,
  onSignIn,
  onRetryModels,
  onInteract
}: PersonalWelcomeFlowProps) {
  useInterfaceLanguage();
  const mobile = useMobileForm();
  const { resolvedThemeMode, themePackageId } = useAppSitePreferences();
  const dark = resolvedThemeMode === 'dark';
  const startupClass = `keeco-startup keeco-startup-${themePackageId === defaultThemePackageId ? 'brand' : themePackageId}`;
  const [step, setStep] = useState<Step>(initialStep);
  const [modelVisited, setModelVisited] = useState(initialStep === 'model');
  const [connected, setConnected] = useState(false);
  const [service, setService] = useState('');
  const [busy, setBusy] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [selecting, setSelecting] = useState(false);
  const [checking, setChecking] = useState(false);
  const [connectionStatus, setConnectionStatus] = useState('');
  const [connectionValue, setConnectionValue] = useState('');
  const [showInvitationForm, setShowInvitationForm] = useState(false);
  const preset = useDefaultEnterprise();
  const [presetOpen, setPresetOpen] = useState(false);
  const [connectionError, setConnectionError] = useState('');
  const [connection, setConnection] = useState<ConnectionCode | null>(null);
  const [review, setReview] = useState<Extract<
    ConnectionCode,
    { kind: 'enterprise' | 'service' }
  > | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const alive = useRef(true);
  const request = useRef(0);
  const clipboardRequest = useRef(0);
  const canScan = Boolean(nativeCodeScanner());
  const showPaste = mobile && step === 'enterprise' && canReadClipboardText();
  const ready = connected || modelState === 'available';
  const activeStep = ready ? 'ready' : step;
  const stepMark = {
    choice: dark ? markDark : mark,
    personal: personalMark,
    enterprise: null,
    device: deviceMark,
    model: modelMark,
    ready: readyMark
  }[activeStep];
  const previous = step === 'model' || step === 'device' ? 'personal' : 'choice';
  const back = () => {
    if (busy || checking) return;
    if (ready) onStart();
    else if (review) setReview(null);
    else if (step === 'choice' || step === initialStep) onDismiss();
    else go(previous);
  };
  const splash = mobile && (ready || (step !== 'model' && step !== 'device'));
  const headline = ready
    ? '模型已就绪'
    : step === 'personal'
      ? '选择模型来源'
      : step === 'enterprise'
        ? review
          ? '核对企业邀请'
          : '填写企业邀请'
        : '选择使用方式';
  const subtitle = ready
    ? draft?.trim()
      ? '现在可以继续刚才的会话了。'
      : '模型已连接。'
    : step === 'personal'
      ? '之后可以在设置中切换默认模型。'
      : step === 'enterprise'
        ? review
          ? '请确认站点与收到的邀请一致。'
          : '使用邀请链接或网页端生成的连接码。'
        : draft?.trim()
          ? '连接模型后，就能继续刚才的会话。'
          : '为第一条消息选择模型来源';
  const title = ready
    ? mobile
      ? headline
      : '准备好了，开始使用 KeeCo'
    : step === 'choice'
      ? '欢迎使用 KeeCo'
      : step === 'personal'
        ? mobile
          ? '个人使用'
          : '从哪里开始？'
        : step === 'model'
          ? '连接你的模型'
          : step === 'enterprise'
            ? '连接企业资源'
            : '连接已有设备';
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      request.current++;
      clipboardRequest.current++;
    };
  }, []);
  useEffect(() => {
    heading.current?.focus({ preventScroll: true });
    const surface = heading.current?.closest(
      '.personal-welcome-body, .personal-welcome:not([data-desktop])'
    );
    if (surface) surface.scrollTop = 0;
  }, [step, ready, review]);
  useEffect(() => {
    if (modelState === 'unavailable') {
      setStep('model');
      setModelVisited(true);
    }
  }, [modelState]);
  const go = (next: Step) => {
    onInteract?.();
    clipboardRequest.current++;
    setReview(null);
    setConnectionStatus('');
    if (next === 'enterprise' || next === 'device') {
      setConnectionValue('');
      setShowInvitationForm(false);
      setConnectionError('');
    }
    if (next === 'enterprise' && preset) {
      setPresetOpen(true);
      return;
    }
    setStep(next);
    if (next === 'model') setModelVisited(true);
  };
  const verifyConnection = async () => {
    if (checking) return;
    const current = ++request.current;
    setChecking(true);
    setConnectionStatus('');
    try {
      const result = await checkModelReadiness();
      if (!alive.current || request.current !== current) return;
      if (result.status === 'available') setConnected(true);
      else
        setConnectionStatus(
          result.status === 'empty'
            ? '尚未获得可用的默认模型，请选择已有模型或配置模型。'
            : '默认模型暂不可用，请检查连接与授权，或选择其他模型。'
        );
    } catch {
      if (alive.current && request.current === current)
        setConnectionStatus('暂时无法检查默认模型，请重试。');
    } finally {
      if (alive.current && request.current === current) setChecking(false);
    }
  };
  const choice = (
    label: string,
    next: Step,
    icon: string,
    description: string,
    action: string,
    detail?: string
  ) => (
    <ActionCard
      label={interfaceCopy(label)}
      description={
        <>
          {interfaceCopy(description)}
          {detail && (
            <>
              <br />
              {interfaceCopy(detail)}
            </>
          )}
        </>
      }
      icon={<img src={icon} alt="" />}
      action={interfaceCopy(action)}
      emphasis={next === 'model' || next === (dark ? 'enterprise' : 'personal')}
      onClick={() => go(next)}
    />
  );
  const modelCheckNotice = connectionStatus && (
    <>
      <Alert type="warning" title={interfaceCopy(connectionStatus)} />
      <div className="personal-welcome-actions">
        <Button type="text" loading={checking} onClick={() => void verifyConnection()}>
          {interfaceCopy('检查默认模型')}
        </Button>
        <Button type="text" disabled={checking} onClick={() => setSelecting(true)}>
          {interfaceCopy('选择已有模型')}
        </Button>
      </div>
    </>
  );
  const content = (
    <div
      className={!mobile && !dialog ? `personal-welcome ${startupClass}` : 'personal-welcome'}
      data-desktop={!mobile || undefined}
      data-step={activeStep}
    >
      {mobile && (
        <div className="welcome-bar" data-android={androidPresentation() || undefined}>
          {step !== 'choice' && !ready ? (
            <>
              <IconButton
                surface="canvas"
                label={interfaceCopy('上一步')}
                icon={<img src={androidPresentation() ? arrow : chevron} alt="" />}
                disabled={busy || checking}
                onClick={back}
              />
              {splash ? (
                <strong>{interfaceCopy(title)}</strong>
              ) : (
                <h1 ref={heading} tabIndex={-1}>
                  {interfaceCopy(title)}
                </h1>
              )}
            </>
          ) : null}
          {(ready || step === 'choice' || !splash) && (
            <IconButton
              surface="canvas"
              label={interfaceCopy('关闭')}
              icon={<img src={closeIcon} alt="" />}
              disabled={busy || checking}
              onClick={ready ? onStart : onDismiss}
            />
          )}
        </div>
      )}
      {splash && (
        <header className="welcome-hero">
          {ready ? (
            <span className="welcome-check">
              <img src={check} alt="" />
            </span>
          ) : step === 'choice' ? (
            <KeeCoLogo wordmark />
          ) : (
            step === 'enterprise' && (
              <span className="welcome-progress">
                <i />
                <i data-filled={review ? true : undefined} />
                {review ? 2 : 1} / 2
              </span>
            )
          )}
          <h1 ref={heading} tabIndex={-1}>
            {interfaceCopy(headline)}
          </h1>
          <p>{interfaceCopy(subtitle)}</p>
        </header>
      )}
      {!mobile && (
        <header className="personal-welcome-heading">
          {step !== 'choice' && !ready && (
            <Button
              className="personal-welcome-back"
              presentation="onboarding-back"
              type="text"
              icon={<img src={backIcon} alt="" />}
              disabled={busy || checking}
              onClick={() => go(previous)}
            >
              {interfaceCopy('上一步')}
            </Button>
          )}
          {stepMark && <img className="personal-welcome-mark" src={stepMark} alt="" />}
          <h1 ref={heading} tabIndex={-1}>
            {interfaceCopy(title)}
          </h1>
          {step === 'choice' && !ready && <p>{interfaceCopy('选择你的开始方式')}</p>}
        </header>
      )}
      {ready ? (
        <div className="personal-welcome-ready">
          {mobile ? (
            <MobileWelcomeModel
              service={service}
              draft={draft}
              onChoose={() => setSelecting(true)}
            />
          ) : (
            <dl className="personal-welcome-result" role="status">
              <div>
                <dt>
                  <img src={layersIcon} alt="" />
                  {interfaceCopy('默认模型')}
                </dt>
                <dd className="personal-welcome-connected">
                  <img src={connectedIcon} alt="" />
                  {interfaceCopy('已连接')}
                </dd>
              </div>
              <div>
                <dt>
                  <img src={usersIcon} alt="" />
                  {interfaceCopy('使用范围')}
                </dt>
                <dd>{interfaceCopy('当前用户')}</dd>
              </div>
            </dl>
          )}
          <PrimaryActionButton
            presentation="onboarding"
            mobileAction={mobile ? 'primary' : undefined}
            size="large"
            block
            onClick={onStart}
          >
            {interfaceCopy(mobile && draft?.trim() ? '继续编辑' : '进入 KeeCo')}
          </PrimaryActionButton>
        </div>
      ) : !signedIn ? (
        <Button type="primary" onClick={onSignIn}>
          {interfaceCopy('登录并继续')}
        </Button>
      ) : modelState === 'loading' ? (
        <ContentState busy title={interfaceCopy('正在检查默认模型…')} />
      ) : (
        <>
          {modelState === 'error' && (
            <Alert
              type="warning"
              title={interfaceCopy('默认模型检查失败')}
              action={
                <Button type="text" loading={checkingModels} onClick={() => void onRetryModels?.()}>
                  {interfaceCopy('重试')}
                </Button>
              }
            />
          )}
          {mobile && (step === 'choice' || step === 'personal') && (
            <MobileWelcomeChoices
              step={step}
              draft={draft}
              go={go}
              enterpriseName={preset && (preset.name ?? interfaceCopy('使用组织提供的模型与设备'))}
            />
          )}
          {!mobile && step === 'choice' && (
            <div className="personal-welcome-choices">
              {choice(
                '个人使用',
                'personal',
                profileIcon,
                '使用自己的模型，或连接已有设备',
                '开始设置'
              )}
              {choice(
                '连接企业资源',
                'enterprise',
                teamIcon,
                '使用组织提供的模型与设备',
                '连接企业'
              )}
            </div>
          )}
          {step === 'choice' && modelCheckNotice}
          {!mobile && step === 'personal' && (
            <div className="personal-welcome-choices">
              {choice(
                '配置模型',
                'model',
                modelIcon,
                '选择供应商并填写 API Key',
                '配置模型',
                '使用自己的模型服务'
              )}
              {choice(
                '连接设备',
                'device',
                desktopIcon,
                '连接已运行 KeeCo 的设备',
                '连接设备',
                '按授权使用设备上的资源'
              )}
            </div>
          )}
          {step === 'model' && modelState === 'unavailable' && (
            <Alert
              type="warning"
              title={interfaceCopy('默认模型暂不可用')}
              action={
                <Button type="text" onClick={() => setSelecting(true)}>
                  {interfaceCopy('选择已有模型')}
                </Button>
              }
            />
          )}
          {/* Keep draft and successful partial writes when navigating back. */}
          {modelVisited && (
            <div hidden={step !== 'model'}>
              <ModelSetupWizard
                embedded
                welcome={!mobile}
                storageKey={storageKey}
                canConfigure={step === 'model'}
                onBusyChange={setBusy}
                onClose={onDismiss}
                onConnected={(_, provider) => {
                  setService(provider?.alias || provider?.name || '');
                  setBusy(false);
                  setConnected(true);
                }}
              />
            </div>
          )}
          {(step === 'enterprise' || step === 'device') && (
            <div className="personal-welcome-connect">
              {step === 'device' && (
                <ol className="personal-welcome-instructions">
                  <li>{interfaceCopy('在另一台设备打开「设备名片」')}</li>
                  <li>
                    {interfaceCopy(
                      mobile || canScan
                        ? '扫描二维码，或粘贴设备名片内容'
                        : '复制设备名片内容，粘贴到下方'
                    )}
                  </li>
                </ol>
              )}
              {step === 'enterprise' && !mobile && (
                <p className="personal-welcome-connection-note">
                  {interfaceCopy('在 KeeCo 网页发起连接，或使用企业邀请。')}
                </p>
              )}
              {review ? (
                <>
                  <div className="welcome-site">
                    <span className="welcome-option-icon">
                      <img src={invitation} alt="" />
                    </span>
                    <div>
                      <strong>{interfaceCopy('站点')}</strong>
                      <bdi>{new URL(review.origin).host}</bdi>
                    </div>
                  </div>
                  <p className="welcome-hint">
                    <img src={shield} alt="" />
                    {interfaceCopy(
                      '可用资源由企业授权决定。连接后，KeeCo 会检查是否有可用的默认模型。'
                    )}
                  </p>
                  <div className="welcome-actions">
                    <Button mobileAction="secondary" onClick={back}>
                      {interfaceCopy('取消')}
                    </Button>
                    <PrimaryActionButton
                      mobileAction="primary"
                      onClick={() => {
                        setConnection(review);
                        setReview(null);
                      }}
                    >
                      {interfaceCopy('连接企业资源')}
                    </PrimaryActionButton>
                  </div>
                </>
              ) : step === 'enterprise' && !mobile && !showInvitationForm ? (
                <div className="personal-welcome-actions">
                  {canScan && (
                    <Button type="primary" onClick={() => setScanning(true)}>
                      {interfaceCopy('扫一扫')}
                    </Button>
                  )}
                  <PrimaryActionButton
                    presentation="onboarding"
                    onClick={() => setShowInvitationForm(true)}
                  >
                    {interfaceCopy('使用已有邀请')}
                  </PrimaryActionButton>
                </div>
              ) : (
                <form
                  className={
                    mobile && step === 'enterprise'
                      ? 'personal-welcome-connect-form keeco-sheet-fields'
                      : 'personal-welcome-connect-form'
                  }
                  onSubmit={(event) => {
                    event.preventDefault();
                    clipboardRequest.current++;
                    setConnectionError('');
                    if (!connectionValue.trim() && canScan) {
                      setScanning(true);
                      return;
                    }
                    try {
                      const parsed = readConnectionCode(connectionValue);
                      if (
                        mobile &&
                        step === 'enterprise' &&
                        (parsed.kind === 'enterprise' || parsed.kind === 'service')
                      )
                        setReview(parsed);
                      else setConnection(parsed);
                    } catch {
                      setConnectionError(
                        canScan || mobile
                          ? '连接内容无效，请扫描或粘贴完整的连接码或邀请链接。'
                          : step === 'enterprise'
                            ? '连接内容无效，请粘贴完整的连接码或企业邀请链接。'
                            : '连接内容无效，请粘贴完整的设备名片。'
                      );
                    }
                  }}
                >
                  <label htmlFor="welcome-connection">
                    {interfaceCopy(
                      step === 'enterprise'
                        ? mobile
                          ? '邀请链接或连接码'
                          : '连接码或企业邀请'
                        : '连接码'
                    )}
                  </label>
                  <TextInput
                    id="welcome-connection"
                    presentation="onboarding"
                    size="large"
                    autoComplete="off"
                    prefix={mobile ? undefined : <img src={linkIcon} alt="" />}
                    status={connectionError ? 'error' : undefined}
                    aria-invalid={Boolean(connectionError)}
                    aria-describedby={connectionError ? 'welcome-connection-error' : undefined}
                    value={connectionValue}
                    onChange={(event) => {
                      clipboardRequest.current++;
                      setConnectionValue(event.target.value);
                      setConnectionError('');
                    }}
                    placeholder={interfaceCopy(
                      step === 'enterprise' ? '粘贴连接码或企业邀请链接' : '粘贴设备名片内容'
                    )}
                    suffix={
                      showPaste || canScan ? (
                        <>
                          {showPaste && (
                            <IconButton
                              surface="soft"
                              label={interfaceCopy('粘贴')}
                              icon={<img src={clipboard} alt="" />}
                              onClick={async () => {
                                const current = ++clipboardRequest.current;
                                try {
                                  const text = await readTextFromClipboard();
                                  if (current !== clipboardRequest.current) return;
                                  setConnectionValue(text.trim());
                                  setConnectionError('');
                                } catch {
                                  if (current === clipboardRequest.current)
                                    setConnectionError('无法读取剪贴板，请手动粘贴。');
                                }
                              }}
                            />
                          )}
                          {canScan && (
                            <IconButton
                              surface={mobile && step === 'enterprise' ? 'soft' : undefined}
                              label={interfaceCopy('扫一扫')}
                              icon={<ScanLine size={18} />}
                              onClick={() => setScanning(true)}
                            />
                          )}
                        </>
                      ) : undefined
                    }
                  />
                  {mobile && step === 'enterprise' && (
                    <>
                      <p className="welcome-hint">
                        {interfaceCopy('下一步可以核对站点，确认后再连接。')}
                      </p>
                      <div className="welcome-help">
                        <img src={help} alt="" />
                        <div>
                          <strong>{interfaceCopy('如何获取邀请？')}</strong>
                          <p>{interfaceCopy('请联系企业管理员，或在 KeeCo 网页端发起连接。')}</p>
                        </div>
                      </div>
                    </>
                  )}
                  {connectionError && (
                    <StatusNotice
                      as="p"
                      tone="error"
                      role="alert"
                      id="welcome-connection-error"
                      icon={mobile ? undefined : <img src={alertIcon} alt="" />}
                      className="personal-welcome-connection-error"
                    >
                      {interfaceCopy(connectionError)}
                    </StatusNotice>
                  )}
                  {mobile && step === 'enterprise' && (
                    <Button
                      type="link"
                      size="large"
                      disabled={checking}
                      onClick={() => go('model')}
                    >
                      {interfaceCopy('改为配置本机模型')}
                    </Button>
                  )}
                  <PrimaryActionButton
                    presentation="onboarding"
                    mobileAction={mobile ? 'primary' : undefined}
                    size="large"
                    block
                    htmlType="submit"
                    disabled={checking || (!connectionValue.trim() && !canScan)}
                  >
                    {interfaceCopy(
                      !connectionValue.trim() && canScan
                        ? '扫一扫'
                        : step === 'enterprise'
                          ? '继续'
                          : '连接设备'
                    )}
                  </PrimaryActionButton>
                </form>
              )}
              {step === 'device' && (
                <p className="personal-welcome-connection-note">
                  {interfaceCopy('连接成功后，检查设备资源授权与默认模型。')}
                </p>
              )}
              {modelCheckNotice}
              {step === 'enterprise' && !mobile ? (
                <p className="personal-welcome-connection-note">
                  {interfaceCopy('没有可用模型时，可联系管理员。')}
                </p>
              ) : (
                step === 'device' && (
                  <Button
                    type="link"
                    className="personal-welcome-alternative"
                    presentation="onboarding-alternative"
                    disabled={checking}
                    onClick={() => go('model')}
                  >
                    {interfaceCopy('改为配置本机模型')}
                    {!mobile && <img src={nextIcon} alt="" />}
                  </Button>
                )
              )}
            </div>
          )}
        </>
      )}
      {mobile && !ready && step === 'choice' && (
        <footer className="welcome-foot">
          <Button type="link" size="large" onClick={onDismiss}>
            {interfaceCopy('稍后设置')}
          </Button>
        </footer>
      )}
    </div>
  );
  return (
    <>
      {dialog ? (
        <Modal
          open={!scanning && !selecting && !connection}
          headerHidden
          rootClassName={mobile ? undefined : startupClass}
          classNames={
            mobile
              ? undefined
              : {
                  wrapper: 'personal-welcome-viewport',
                  mask: 'personal-welcome-mask',
                  container: 'personal-welcome-panel',
                  body: 'personal-welcome-body',
                  close: 'personal-welcome-close'
                }
          }
          closeIcon={
            mobile ? undefined : <img src={dark ? desktopCloseDark : desktopClose} alt="" />
          }
          title={mobile ? undefined : interfaceCopy(title)}
          aria-label={interfaceCopy(title)}
          footer={null}
          overlaySize="form"
          mobileFullscreen={mobile}
          bodyLayout={mobile ? 'canvas' : 'scroll'}
          afterOpenChange={(open) => {
            if (open) heading.current?.focus();
          }}
          closable={!mobile && !busy && !checking}
          keyboard={!busy && !checking}
          onCancel={mobile ? back : busy || checking ? undefined : onDismiss}
          mask={{ closable: false }}
        >
          {content}
        </Modal>
      ) : (
        content
      )}
      {presetOpen && preset && (
        <ConnectionConfirmation
          open
          connection={{ kind: 'service', origin: preset.origin }}
          enterpriseName={preset.name}
          onClose={() => setPresetOpen(false)}
          onUseInvitation={() => {
            setPresetOpen(false);
            setStep('enterprise');
            setShowInvitationForm(true);
          }}
          onAccountConnected={() => {
            setPresetOpen(false);
            void verifyConnection();
          }}
        />
      )}
      {scanning && (
        <SystemScanDialog
          open
          title={interfaceCopy(step === 'enterprise' ? '连接企业资源' : '连接设备')}
          onClose={() => {
            setScanning(false);
            void verifyConnection();
          }}
        />
      )}
      {connection && (
        <ConnectionConfirmation
          open
          connection={connection}
          onClose={() => {
            setConnection(null);
            void verifyConnection();
          }}
          onRescan={() => {
            setConnection(null);
            setScanning(true);
          }}
        />
      )}
      {selecting && (
        <DefaultModelSetup
          onClose={() => setSelecting(false)}
          onReady={() => {
            setSelecting(false);
            setService('');
            setConnected(true);
          }}
        />
      )}
    </>
  );
}
