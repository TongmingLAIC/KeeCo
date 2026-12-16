import type { AccountRoutesScope } from './account-routes.js';

/** @internal */
export async function openListener(d: AccountRoutesScope) {
  const { app, config, layout } = d;
  await d.database.finishInitialSchema();
  await d.product.mount();
  // Listener port (A05 desktop startup protocol, frozen 2026-10-18): the host
  // allocates a loopback port, writes it into the config as BOTH
  // server.port and identity.localOrigin (same value), and probes
  // /health/ready on it. The local entry honors an EXPLICIT origin port
  // only — an origin without a port (or none at all) keeps the historical
  // ephemeral bind, because the schema's server.port default (4310) is the
  // CLOUD gateway's port and a bare local host must never squat it.
  const originPort = (() => {
    const origin = config.identity?.localOrigin;
    if (!origin) return 0;
    const parsed = URL.parse(origin);
    if (!parsed) throw new Error('Invalid local origin URL');
    return parsed.port === '' ? 0 : Number(parsed.port);
  })();
  if (originPort !== 0 && config.server?.port !== undefined && config.server.port !== originPort) {
    await app.close();
    throw new Error(
      `local_origin_port_mismatch: identity.localOrigin port ${originPort} and server.port ${config.server.port} disagree — the local host refuses to serve one origin while advertising another`
    );
  }
  await app.listen({ host: '127.0.0.1', port: originPort });
  const address = app.server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  if (originPort !== 0 && port !== originPort) {
    // Belt-and-braces: listen() either binds the exact requested port or
    // throws — anything else here means the socket layer lied to us.
    await app.close();
    throw new Error(
      `local_origin_port_mismatch: bound port ${port} differs from the configured origin port ${originPort}`
    );
  }
  app.log.info({ port, dataRoot: layout.root }, 'personal-local runtime listening');

  let closing: Promise<void> | undefined;
  return {
    port,
    get closing() {
      return closing;
    },
    set closing(value) {
      closing = value;
    }
  };
}

/** @internal */
export type ListenScope = AccountRoutesScope & Awaited<ReturnType<typeof openListener>>;
