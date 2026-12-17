import type { FastifyInstance } from 'fastify';
import helmet from '@fastify/helmet';
import {
  downloadConnectSources,
  downloadPublisherPath,
  type DownloadPublisher
} from '@keeco/contracts/download-publisher';
import { registerHtmlRenderer } from '../../html-renderer.js';

/** The TLS edge preserves Host. Select an operator-configured publisher without building URLs from headers. */
export function selectDownloadPublisher(
  publisher: DownloadPublisher | null,
  downloadHost: string | null,
  host: string | undefined
): DownloadPublisher | null {
  return publisher && host?.toLowerCase().replace(/:443$/, '') === downloadHost ? publisher : null;
}

export interface SecuritySurfaceDeps {
  readonly publisher: DownloadPublisher | null;
  readonly downloadWebOrigin?: string | undefined;
  readonly devUi: URL | null;
}

/** HTTP security headers, the HTML renderer and the public download publisher. */
export async function registerSecuritySurface(
  app: FastifyInstance,
  deps: SecuritySurfaceDeps
): Promise<void> {
  const downloadHost = deps.publisher
    ? new URL(deps.downloadWebOrigin ?? deps.publisher.origin).host
    : null;
  const publisherForHost = (host: string | undefined): DownloadPublisher | null =>
    selectDownloadPublisher(deps.publisher, downloadHost, host);
  await app.register(helmet, {
    // The Node origin is HTTP. Helmet's HTTPS-only defaults (HSTS and
    // upgrade-insecure-requests) make browsers rewrite LAN http://host:8080
    // module URLs to https and blank the SPA. A TLS edge may add them.
    strictTransportSecurity: false,
    contentSecurityPolicy: {
      directives: {
        styleSrc: ["'self'", "'unsafe-inline'", 'https://cdn.jsdelivr.net'],
        fontSrc: ["'self'", 'data:', 'https://cdn.jsdelivr.net'],
        imgSrc: ["'self'", 'data:', 'blob:', 'https:'],
        connectSrc: [
          (request) => {
            const active = publisherForHost(request.headers.host);
            return active ? `'self' ${downloadConnectSources(active).join(' ')}` : "'self'";
          },
          ...(deps.devUi ? [`ws://${deps.devUi.host}`, `wss://${deps.devUi.host}`] : [])
        ],
        workerSrc: ["'self'", 'blob:'],
        // Shiki compiles its bundled WebAssembly in a worker. This permits
        // WASM only; JavaScript eval remains forbidden in both profiles.
        scriptSrc: ["'self'", "'wasm-unsafe-eval'", ...(deps.devUi ? ["'unsafe-inline'"] : [])],
        upgradeInsecureRequests: null
      }
    }
  });
  registerHtmlRenderer(app);
  app.get(downloadPublisherPath, async (request) => ({
    publisher: publisherForHost(request.headers.host)
  }));
}
