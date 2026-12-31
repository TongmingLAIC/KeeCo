import type { Plugin } from 'vite';

/** The Vite port serves assets; local identity belongs to the trusted host origin. */
export function localDevelopmentEntryPlugin(hostOrigin: string | null): Plugin {
  return {
    name: 'keeco-local-development-entry',
    apply: 'serve',
    transformIndexHtml: {
      order: 'pre',
      handler: () => {
        if (!hostOrigin) return [];
        const host = new URL(hostOrigin).origin;
        return [
          {
            tag: 'script',
            injectTo: 'head-prepend',
            // Evaluate the visible origin, not Vite's request Host: the gateway
            // rewrites Host when proxying HTML for both desktop and browser views.
            children: `if (location.origin !== ${JSON.stringify(host)}) location.replace(${JSON.stringify(host)} + location.pathname + location.search + location.hash);`
          }
        ];
      }
    }
  };
}

interface ProxyResponseLike {
  headers: Record<string, string | string[] | undefined>;
}

interface ProxyServerLike {
  on(event: 'proxyRes', listener: (response: ProxyResponseLike) => void): void;
}

export function allowHttpDevelopmentSessionCookies(proxy: ProxyServerLike): void {
  proxy.on('proxyRes', (response) => {
    // Development origins and proxy targets are frequently restarted or
    // changed. Never let browsers retain an old redirect or session-scoped API
    // response across those topology changes.
    response.headers['cache-control'] = 'no-store';
    const cookies = response.headers['set-cookie'];
    if (!Array.isArray(cookies)) return;
    response.headers['set-cookie'] = cookies.map((cookie) =>
      cookie.replace(/;\s*Secure(?=;|$)/gi, '')
    );
  });
}

export function resolveApiProxyTarget(configuredTarget: string): string {
  const target = configuredTarget.trim();
  let parsed: URL;
  try {
    parsed = new URL(target);
  } catch {
    throw new Error('API 代理目标必须是绝对 HTTP(S) URL');
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.host) {
    throw new Error('API 代理目标必须是绝对 HTTP(S) URL');
  }
  return target.replace(/\/$/, '');
}
