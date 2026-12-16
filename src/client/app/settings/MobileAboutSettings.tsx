import { useEffect, useRef, useState } from 'react';
import { performMobileDeviceAction } from '@keeco/shared/api/mobileDevice';
import { Button, CopyButton, ListItemButton } from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { BottomSheet } from '@keeco/components/mobile/BottomSheet';
import { useMobilePageChrome } from '@keeco/components/mobile/MobileShell';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { androidPresentation } from '@keeco/shared/host/mobilePresentation';
import logo from '@keeco/shared/assets/mobile/settings/logo.svg';
import footer from '@keeco/shared/assets/mobile/settings/footer.svg';
import { MobileSettingsRow } from './MobileSettingsRow';
import { MobileAppUpdate, useMobileAppUpdate } from './MobileAppUpdate';
import './MobileAboutSettings.css';

type Resource = {
  title: string;
  description: string;
  href: string;
};

export function MobileAboutSettings({
  resources,
  version
}: {
  resources: Resource[];
  version: string;
}) {
  const [selection, setSelection] = useState<
    'version' | (Resource & { status: 'opening' | 'opened' | 'failed' })
  >();
  const browser = useRef<AbortController | null>(null);
  useEffect(() => () => browser.current?.abort(), []);
  const [copyFailed, setCopyFailed] = useState(false);
  const native = hostCapability('mobileRuntime');
  const update = useMobileAppUpdate(native);
  const android = androidPresentation();
  const platform = android
    ? 'Android'
    : native || /iPhone|iPad/i.test(navigator.userAgent)
      ? 'iOS'
      : 'Web';
  const { chrome } = useMobilePageChrome({
    actions: <></>,
    title: (
      <span className="mobile-about-title" data-android={android || undefined}>
        {interfaceCopy('版本与帮助')}
      </span>
    )
  });
  const displayVersion = update.state?.currentVersion || version;
  const current = displayVersion
    ? platform + '  ' + displayVersion
    : interfaceCopy('版本信息暂不可用');
  const close = () => {
    browser.current?.abort();
    browser.current = null;
    setSelection(undefined);
    setCopyFailed(false);
  };
  async function openHelp(item: Resource) {
    if (browser.current) return;
    const request = new AbortController();
    browser.current = request;
    const resource = { ...item, href: 'https://keeco.ac.cn' + item.href };
    setSelection({ ...resource, status: 'opening' });
    try {
      const result = await performMobileDeviceAction(
        'browser.open',
        { url: resource.href },
        request.signal
      );
      if (request.signal.aborted) return;
      if (result.status === 'cancelled') close();
      else setSelection({ ...resource, status: result.status === 'opened' ? 'opened' : 'failed' });
    } catch {
      if (!request.signal.aborted) setSelection({ ...resource, status: 'failed' });
    } finally {
      if (browser.current === request) browser.current = null;
    }
  }
  const help = selection === 'version' ? undefined : selection;
  return (
    <section
      className="mobile-about-settings"
      id="settings-about"
      aria-label={interfaceCopy('关于 KeeCo')}
    >
      {chrome}
      <header>
        <img src={logo} width="39" alt="" />
        <strong>KeeCo</strong>
        <span>{current}</span>
      </header>
      <div className="mobile-setting-rows">
        {resources.map((item) => {
          const content = (
            <MobileSettingsRow
              icon={item.href === '/docs/app/' ? 'knowledge' : 'history'}
              large
              title={item.title}
              detail={item.description}
            />
          );
          return hostCapability('deviceActions') ? (
            <ListItemButton
              variant="row"
              key={item.href}
              aria-haspopup="dialog"
              onClick={() => void openHelp(item)}
            >
              {content}
            </ListItemButton>
          ) : (
            <a
              key={item.href}
              href={item.href}
              target="_blank"
              rel="noopener noreferrer"
              aria-label={item.title}
            >
              {content}
            </a>
          );
        })}
        <ListItemButton
          variant="row"
          aria-haspopup="dialog"
          onClick={() => setSelection('version')}
        >
          <MobileSettingsRow
            icon="mobile"
            large
            title={interfaceCopy('版本与更新')}
            detail={
              native
                ? update.state?.phase === 'available'
                  ? interfaceCopy('新版本 {{v0}}', { v0: update.state.version })
                  : interfaceCopy('检查更新')
                : interfaceCopy('查看当前版本')
            }
          />
        </ListItemButton>
      </div>
      <footer>
        <img src={footer} alt="" /> KeeCo
      </footer>
      <BottomSheet
        className="keeco-sheet-actions mobile-help-sheet"
        title={help?.title ?? interfaceCopy('版本与更新')}
        open={!!selection}
        onClose={close}
        footer={
          <Button mobileAction="primary" block onClick={close}>
            {interfaceCopy(help?.status === 'opening' ? '取消' : '完成')}
          </Button>
        }
      >
        {help?.status === 'opening' ? (
          <p role="status">{interfaceCopy('正在打开网页')}</p>
        ) : help?.status === 'opened' ? (
          <>
            <p>{interfaceCopy('已请求在浏览器中打开 KeeCo {{v0}}。', { v0: help.title })}</p>
            <p>{help.description}</p>
          </>
        ) : help ? (
          <>
            <StatusNotice as="p" role="alert" tone="error">
              {interfaceCopy('网页打开失败')}
            </StatusNotice>
            <p className="mobile-help-url">{help.href}</p>
            <CopyButton
              value={help.href}
              onCopied={() => setCopyFailed(false)}
              onCopyError={() => setCopyFailed(true)}
            >
              {interfaceCopy('复制地址')}
            </CopyButton>
            {copyFailed && (
              <StatusNotice as="p" tone="error" role="alert">
                {interfaceCopy('复制失败，请手动复制')}
              </StatusNotice>
            )}
          </>
        ) : native ? (
          <MobileAppUpdate update={update} />
        ) : (
          <>
            <strong>{interfaceCopy('当前版本')}</strong>
            <p>KeeCo {current}</p>
          </>
        )}
      </BottomSheet>
    </section>
  );
}
