import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { expect, it, vi } from 'vitest';
import { configSchema } from '@keeco/config';
import { startPersonalLocal } from './helpers/warm-personal-local.js';
import { setHostPluginEnabled, hostPluginBinding } from './helpers/host-plugin.js';

// The local-host admission compares Host against the configured origin, so a
// real (non-inject) request needs the listener bound to the advertised port.
const reservePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as { port: number }).port;
      server.close(() => resolve(port));
    });
  });

// Task8 D14 end-to-end on the REAL composition: the live SSE stream keeps its
// original protocol, and a revoke through the original policy API stops all
// protected disclosure (durable pages; previews are exercised with the same
// seam in tests/session-event-routes.test.ts) until the permission returns.
it('stops SSE content disclosure after a real policy revoke and recovers on re-grant', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-sessions-disclosure-')),
    key = randomBytes(32),
    port = await reservePort();
  const config = configSchema.parse({
    identity: {
      mode: 'local-default',
      localOrigin: `http://127.0.0.1:${port}`,
      cookieName: 'isolated_sessions_disclosure'
    },
    personal: { dataRoot: join(root, 'data') },
    server: { port },
    artifacts: { directory: join(root, 'attachments') },
    logging: { level: 'silent' }
  });
  const options = {
    hostProfile: 'desktop' as const,
    admissionRuns: true,
    userTerminalHome: join(root, 'home'),
    hostKey: {
      id: 'isolated',
      state: async () => 'available' as const,
      current: async () => ({ keyId: 'isolated', key }),
      historical: async () => null,
      close: async () => {}
    }
  };
  let host: Awaited<ReturnType<typeof startPersonalLocal>> | undefined;
  const abort = new AbortController();
  let reading: Promise<void> | undefined;
  try {
    host = await startPersonalLocal(config, options);
    const boot = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'isolated' });
    const headers = {
      host: `127.0.0.1:${port}`,
      origin: `http://127.0.0.1:${port}`,
      cookie: `isolated_sessions_disclosure=${boot.token}`
    };
    const base = `http://127.0.0.1:${host.port}`;
    expect(host.port).toBe(port);
    const get = (url: string) => host!.app.inject({ url, headers });
    const post = (url: string, payload: object) =>
      host!.app.inject({ method: 'POST', url, headers, payload });
    const patch = (url: string, payload: object) =>
      host!.app.inject({ method: 'PATCH', url, headers, payload });

    const created = await post('/api/v1/sessions', {
      commandKey: 'disclosure-e2e-baseline',
      title: '披露验收初始标题'
    });
    expect(created.statusCode, created.body).toBe(201);
    const sessionId = created.json().sessionId as string;
    // Management create records the session row only — the durable log the
    // stream replays starts with the first announced rename fact.
    const detail = (await get(`/api/v1/sessions/${sessionId}`)).json();
    const revision = detail.session.revision as number;

    const sessions = await hostPluginBinding(host, 'sessions');
    // ---- open the REAL SSE tail ------------------------------------------------
    const response = await fetch(`${base}/api/v1/sessions/${sessionId}/events?stream=1`, {
      headers: { ...headers, accept: 'text/event-stream' },
      signal: abort.signal
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/event-stream');
    let text = '';
    const stream = response.body!.getReader();
    reading = (async () => {
      try {
        for (;;) {
          const next = await stream.read();
          if (next.done) break;
          text += new TextDecoder().decode(next.value);
        }
      } catch {
        /* canceled by test */
      }
    })();
    // Allowed positive: a rename while read is granted becomes the first
    // durable fact and arrives on the stream — this is also the proof the
    // subscription is live before the revoke.
    const allowedRename = await patch(`/api/v1/sessions/${sessionId}`, {
      title: '授权窗口期标题',
      expectedRevision: revision
    });
    expect(allowedRename.statusCode, allowedRename.body).toBe(200);
    await vi.waitFor(() => expect(text).toContain('授权窗口期标题'), { timeout: 5000 });

    // ---- revoke through the ORIGINAL policy API --------------------------------
    await setHostPluginEnabled(host, sessions.installationId, false);
    // Produce new durable content without needing send: a management rename
    // (manage stays allowed). Its revision comes from the previous original
    // response, not from any protected read.
    const deniedRename = await patch(`/api/v1/sessions/${sessionId}`, {
      title: '撤销窗口期标题',
      expectedRevision: allowedRename.json().revision as number
    });
    expect(deniedRename.statusCode, deniedRename.body).toBe(503);

    // Give the stream several poll beats: the revoked-window title must
    // never be disclosed.
    await new Promise((resolve) => setTimeout(resolve, 3000));
    expect(text).not.toContain('撤销窗口期标题');

    // ---- re-grant recovers disclosure through the guarded reads -----------------
    await setHostPluginEnabled(host, sessions.installationId, true);
    const recoveredRename = await patch(`/api/v1/sessions/${sessionId}`, {
      title: '恢复后验收标题',
      expectedRevision: allowedRename.json().revision as number
    });
    expect(recoveredRename.statusCode, recoveredRename.body).toBe(200);
    await vi.waitFor(() => expect(text).toContain('恢复后验收标题'), { timeout: 5000 });
  } finally {
    abort.abort();
    await reading;
    // Root removal must happen even when close() itself fails; original errors propagate.
    try {
      await host?.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
}, 120_000);
