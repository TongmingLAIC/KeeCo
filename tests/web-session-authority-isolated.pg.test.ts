import { existsSync } from 'node:fs';
import { hashSessionToken } from '@keeco/identity';
import { expect, it } from 'vitest';
import { cloudCredentialWorld } from './helpers/cloud-credentials.js';

it.skipIf(!existsSync(process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml'))(
  'fences Session operations, commits and open subscriptions by account and plugin installation',
  async () => {
    const world = await cloudCredentialWorld();
    const controller = new AbortController();
    try {
      const email = 'session@example.test',
        password = 'Session-isolated-example-123';
      const call = (method: 'POST' | 'GET' | 'PATCH', url: string, cookie = '', payload?: object) =>
        world.app.inject({
          method,
          url,
          headers: { cookie, host: 'localhost', origin: 'http://localhost' },
          ...(payload ? { payload } : {})
        });
      const register = await call('POST', '/api/v1/auth/register', '', { email, password });
      expect(register.statusCode, register.body).toBe(201);
      const owner = world.cookieOf(register);
      const session = await call('POST', '/api/v1/sessions', owner, {
        commandKey: 'policy-create',
        title: 'Initial'
      });
      expect(session.statusCode, session.body).toBe(201);
      const sessionId: string = session.json().sessionId,
        path = '/api/v1/sessions/' + sessionId;
      const installations = await call('GET', '/api/v1/standard-plugins/installations', owner);
      expect(installations.statusCode, installations.body).toBe(200);
      const installed = installations
        .json()
        .find(
          (entry: { revision: { packageKey: string } }) =>
            entry.revision.packageKey === '@keeco/plugins/sessions'
        );
      expect(installed).toBeDefined();
      const settings = `/api/v1/plugins/installations/${installed.installation.id}/permissions`;
      const installationPath = `/api/v1/standard-plugins/installations/${installed.installation.id}`;
      const setSessionsEnabled = async (enabled: boolean) => {
        const before = await call('GET', installationPath, owner);
        expect(before.statusCode, before.body).toBe(200);
        const changed = await call(
          'POST',
          installationPath + (enabled ? '/enable' : '/disable'),
          owner,
          {
            expectedControlVersion: before.json().installation.controlVersion
          }
        );
        expect(changed.statusCode, changed.body).toBe(200);
      };
      const unavailable = (response: { statusCode: number; json(): unknown }) => {
        expect(response.statusCode).toBe(503);
        expect(response.json()).toMatchObject({
          error: { code: 'session_application_unavailable' }
        });
      };
      const revision = (await call('GET', path, owner)).json().session.revision;
      const draft = await call('POST', '/api/v1/session-drafts', owner, {});
      expect(draft.statusCode, draft.body).toBe(201);
      await setSessionsEnabled(false);
      unavailable(
        await call('POST', '/api/v1/sessions', owner, {
          commandKey: 'denied-create',
          title: 'Forbidden'
        })
      );
      unavailable(
        await call('POST', '/api/v1/session-inputs', owner, {
          sessionId,
          submissionToken: draft.json().submissionToken,
          kind: 'advance',
          text: 'Forbidden'
        })
      );
      await setSessionsEnabled(true);
      const blocker = await world.pool.connect();
      try {
        await blocker.query('BEGIN');
        await blocker.query('SELECT 1 FROM sessions WHERE id=$1 FOR UPDATE', [sessionId]);
        const patch = call('PATCH', path, owner, {
          title: 'Forbidden',
          expectedRevision: revision
        }).then((r) => r);
        await expect
          .poll(
            async () =>
              Number(
                (
                  await world.pool.query(
                    "SELECT count(*) AS count FROM pg_stat_activity WHERE pid<>pg_backend_pid() AND cardinality(pg_blocking_pids(pid))>0 AND query LIKE '%UPDATE sessions SET revision=revision WHERE id = $1 AND tenant_id = $2%'"
                  )
                ).rows[0].count
              ),
            { timeout: 5000 }
          )
          .toBeGreaterThan(0);
        await setSessionsEnabled(false);
        await blocker.query('COMMIT');
        unavailable(await patch);
      } finally {
        await blocker.query('ROLLBACK');
        blocker.release();
      }
      await setSessionsEnabled(true);
      expect((await call('GET', path, owner)).json().session.title).toBe('Initial');
      const origin = await world.app.listen({ host: '127.0.0.1', port: 0 });
      const stream = (cookie: string) =>
        fetch(origin + path + '/events?stream=1&from=head', {
          headers: { cookie },
          signal: controller.signal
        });
      const sub = await stream(owner);
      expect(sub.status).toBe(200);
      const reader = sub.body!.getReader();
      await setSessionsEnabled(false);
      for (const url of [
        path,
        path + '/events',
        path + '/items',
        '/api/v1/sessions',
        '/api/v1/session-attention'
      ])
        unavailable(await call('GET', url, owner));
      unavailable(
        await call('PATCH', path, owner, { title: 'Read-denied', expectedRevision: revision })
      );
      const control = new TextDecoder().decode((await reader.read()).value);
      expect(control).toContain('resync_required');
      expect(control).not.toContain('Read-denied');
      await reader.cancel();
      await setSessionsEnabled(true);
      const stranger = await call('POST', '/api/v1/auth/register', '', {
        email: 'stranger@example.test',
        password
      });
      expect([403, 404]).toContain((await call('GET', path, world.cookieOf(stranger))).statusCode);
      expect((await call('GET', settings, world.cookieOf(stranger))).statusCode).toBe(403);

      for (const reason of ['logout', 'expiry', 'device']) {
        const login = await call('POST', '/api/v1/auth/login', '', { email, password });
        const cookie = world.cookieOf(login);
        const sse = await stream(cookie);
        expect(sse.status).toBe(200);
        const deadline = setTimeout(() => controller.abort(), 7000);
        try {
          const hash = hashSessionToken(cookie.slice(cookie.indexOf('=') + 1));
          if (reason === 'logout')
            expect((await call('POST', '/api/v1/auth/logout', cookie, {})).statusCode).toBe(200);
          if (reason === 'expiry')
            expect(
              (
                await world.pool.query(
                  'UPDATE identity_account_sessions SET expires_at=now() WHERE token_hash=$1',
                  [hash]
                )
              ).rowCount
            ).toBe(1);
          if (reason === 'device') {
            const device = (
              await world.pool.query(
                'SELECT device_id FROM identity_account_sessions WHERE token_hash=$1',
                [hash]
              )
            ).rows[0].device_id;
            const blocked = await call('POST', '/api/v1/account/devices/' + device, owner, {
              action: 'block'
            });
            expect(blocked.statusCode, blocked.body).toBe(200);
          }
          expect((await call('GET', path, cookie)).statusCode).toBe(401);
          expect((await stream(cookie)).status).toBe(401);
          const current = await call('GET', path, owner);
          expect(current.statusCode, current.body).toBe(200);
          const canary = 'After-' + reason;
          const rename = await call('PATCH', path, owner, {
            title: canary,
            expectedRevision: current.json().session.revision
          });
          expect(rename.statusCode, rename.body).toBe(200);
          expect(await sse.text()).not.toContain(canary);
        } finally {
          clearTimeout(deadline);
        }
      }
    } finally {
      controller.abort();
      await world.close();
    }
  },
  120_000
);
