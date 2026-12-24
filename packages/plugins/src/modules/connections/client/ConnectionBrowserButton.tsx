import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Alert, Button } from '@keeco/components/basic';
import { performMobileDeviceAction } from '@keeco/shared/api/mobileDevice';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';

export function useConnectionBrowser() {
  const controller = useRef<AbortController | null>(null);
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => () => controller.current?.abort(), []);
  const native = hostCapability('deviceActions');
  async function openBrowser(url: string) {
    if (controller.current) return;
    const request = new AbortController();
    controller.current = request;
    setError('');
    setOpening(true);
    try {
      if (native) await performMobileDeviceAction('browser.open', { url }, request.signal);
      else window.open(url, '_blank', 'noopener,noreferrer');
    } catch {
      if (!request.signal.aborted) setError('无法打开系统浏览器，请重试。');
    } finally {
      controller.current = null;
      if (!request.signal.aborted) setOpening(false);
    }
  }
  return { openBrowser, opening, error, native };
}

export function ConnectionBrowserButton({
  url,
  children,
  icon
}: {
  url: string;
  children: ReactNode;
  icon?: ReactNode;
}) {
  const { openBrowser, opening, error, native } = useConnectionBrowser();
  if (!native)
    return (
      <Button type="primary" href={url} target="_blank" rel="noopener noreferrer" icon={icon}>
        {children}
      </Button>
    );
  return (
    <>
      <Button type="primary" loading={opening} icon={icon} onClick={() => void openBrowser(url)}>
        {children}
      </Button>
      {error && <Alert type="error" title={interfaceCopy(error)} />}
    </>
  );
}
