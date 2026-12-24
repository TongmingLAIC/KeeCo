import { useEffect, useState, type RefObject } from 'react';
import type { NativeBrowserGrant, NativeBrowserPage } from '@keeco/contracts';
import { readHostBridge } from '@keeco/shared/host/hostBridge';
import { bindNativeBrowser } from '@keeco/shared/host/nativeBrowserPool';
import { interactionsApi } from '@keeco/shared/api/interactions';

/** Desktop uses a persistent webview exclusively. Failed grants show a failure,
 * never start a screenshot stream or substitute another Chromium page. */
export function useNativeBrowser(
  surface: RefObject<HTMLDivElement | null>,
  resourceId: string,
  controllerToken: string | null,
  enabled: boolean,
  originalSize = false
) {
  const [page, setPage] = useState<NativeBrowserPage | null>(null);
  const [overlay, setOverlay] = useState<HTMLElement | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const element = surface.current;
    if (!enabled || !element) return;
    const host = readHostBridge()?.nativeBrowser;
    if (host?.kind !== 'webview') {
      setError('桌面浏览器未就绪，请重启 KeeCo 开发版。');
      return;
    }
    let disposed = false;
    let refreshing = false;
    let grant: NativeBrowserGrant | null = null;
    const binding = bindNativeBrowser(
      resourceId,
      element,
      (next) =>
        setPage((previous) =>
          previous?.id === next?.id &&
          previous?.width === next?.width &&
          previous?.height === next?.height
            ? previous
            : next
        ),
      originalSize
    );
    setOverlay(binding.overlay);
    const present = async () => {
      if (!grant || disposed) return;
      const { width, height } = element.getBoundingClientRect();
      if (width < 1 || height < 1) return;
      const accepted = await host.present({
        token: grant.token,
        viewport: {
          width: Math.round(width),
          height: Math.round(height)
        }
      });
      if (!disposed) setError(accepted ? null : '原生网页显示连接已断开，正在重连。');
    };
    const refresh = async () => {
      if (refreshing || disposed) return;
      refreshing = true;
      try {
        const next = (
          await interactionsApi.nativePresentation(resourceId, controllerToken ?? undefined)
        ).grant;
        if (disposed) {
          if (next) await host.present({ token: next.token, viewport: null });
          return;
        }
        if (!next) throw Error('该网页没有可用的桌面 webview，请重新打开网页。');
        grant = next;
        await present();
      } catch (cause) {
        if (!disposed) {
          setError(cause instanceof Error ? cause.message : '原生网页连接失败');
          if (grant) void host.present({ token: grant.token, viewport: null }).catch(() => {});
          grant = null;
        }
      } finally {
        refreshing = false;
      }
    };
    const observer = new ResizeObserver(() => {
      void present().catch(() => {});
    });
    observer.observe(element);
    const timer = setInterval(() => {
      void refresh();
    }, 3000);
    void refresh();
    return () => {
      disposed = true;
      binding.release();
      setPage(null);
      setOverlay(null);
      if (grant) void host.present({ token: grant.token, viewport: null }).catch(() => {});
      observer.disconnect();
      clearInterval(timer);
    };
  }, [surface, resourceId, controllerToken, enabled, originalSize]);
  return {
    ready: enabled && !!page,
    page: enabled ? page : null,
    overlay: enabled ? overlay : null,
    error: enabled ? error : null
  };
}
