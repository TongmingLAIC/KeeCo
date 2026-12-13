import { expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configSchema } from '@keeco/config';
import { ArtifactService, FsBlobStore, SqlArtifactMetaStore } from '@keeco/artifacts';
import { resolvePersonalDataRoot, sqliteEngine } from '@keeco/storage';
import { startPersonalLocal } from './helpers/warm-personal-local.js';

it.each(['disposal', 'unexpected'] as const)(
  'preserves the original publication boundary and safe HTTP error: %s',
  async (mode) => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-whiteboard-disposal-'));
    const key = randomBytes(32),
      original = FsBlobStore.prototype.commit;
    let release = () => {},
      disposing: Promise<void> | undefined;
    let host: Awaited<ReturnType<typeof startPersonalLocal>> | undefined;
    try {
      host = await startPersonalLocal(
        configSchema.parse({
          identity: {
            mode: 'local-default',
            localOrigin: 'http://127.0.0.1',
            cookieName: 'whiteboard_disposal'
          },
          personal: { dataRoot: join(root, 'data') },
          artifacts: { directory: join(root, 'attachments') },
          logging: { level: 'silent' }
        }),
        {
          admissionRuns: true,
          userTerminalHome: join(root, 'home'),
          hostKey: {
            id: 'isolated',
            state: async () => 'available',
            current: async () => ({ keyId: 'isolated', key }),
            historical: async () => null,
            close: async () => {}
          }
        }
      );
      const running = host;
      const boot = await running.owners.bootstrap({
        ip: '127.0.0.1',
        userAgent: 'isolated-lifecycle'
      });
      const headers = {
        host: '127.0.0.1',
        origin: 'http://127.0.0.1',
        cookie: `whiteboard_disposal=${boot.token}`
      };
      const post = async (url: string, payload: Record<string, unknown>) => {
        const response = await running.app.inject({ method: 'POST', url, headers, payload });
        expect(response.statusCode, response.body).toBe(200);
        return response.json();
      };
      await expect.poll(async () => !!(await hostPluginBinding(running, 'whiteboard'))).toBe(true);
      let board = await post('/api/v1/whiteboards', { title: 'Disposal boundary' });
      board = await post(`/api/v1/whiteboards/${board.id}`, {
        action: 'apply',
        batch: {
          key: 'source',
          creates: [
            { ref: 'r', body: { kind: 'rect', x: 0, y: 0, width: 80, height: 80, fill: '#ff0000' } }
          ]
        }
      });
      if (mode === 'unexpected') {
        FsBlobStore.prototype.commit = async function (...args) {
          await original.apply(this, args);
          throw new Error('private byte-store failure detail');
        };
        const response = await running.app.inject({
          method: 'POST',
          url: `/api/v1/whiteboards/${board.id}/share`,
          headers,
          payload: {
            version: board.version,
            ids: board.objects.map((object: { id: string }) => object.id)
          }
        });
        expect(response.statusCode).toBe(500);
        expect(response.json()).toMatchObject({
          error: { code: 'INTERNAL_ERROR', message: 'Request could not be completed' }
        });
        expect(response.body).not.toContain('private byte-store');
        return;
      }
      let entered!: () => void;
      const reached = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      FsBlobStore.prototype.commit = async function (...args) {
        const result = await original.apply(this, args);
        entered();
        await gate;
        return result;
      };
      const pending = running.app.inject({
        method: 'POST',
        url: `/api/v1/whiteboards/${board.id}/share`,
        headers,
        payload: {
          version: board.version,
          ids: board.objects.map((object: { id: string }) => object.id)
        }
      });
      await Promise.race([
        reached,
        pending.then((response) => {
          throw new Error(`Publication completed before commit gate: ${response.body}`);
        })
      ]);
      disposing = running.runtime.context.whiteboard.dispose();
      release();
      const response = await pending;
      await disposing;
      expect(response.statusCode).toBeGreaterThanOrEqual(400);
      expect(running.runtime.context.whiteboard.lifecycle.active).toBe(false);
      const rows = (
        await running.runtime.context.sqliteDatabase.query(
          "SELECT status FROM artifacts WHERE idempotency_key LIKE 'whiteboard-image-v%'"
        )
      ).rows;
      expect(rows).toHaveLength(1);
      expect(
        rows.filter((row) => row.status === 'available'),
        response.body
      ).toEqual([]);
      expect(response.statusCode).toBe(503);
      expect(response.json()).toMatchObject({
        error: { code: 'WHITEBOARD_UNAVAILABLE', message: '白板插件暂不可用，请在插件设置中重试。' }
      });
      const owner = (await running.owners.current())!;
      const artifacts = new ArtifactService(
        new SqlArtifactMetaStore(sqliteEngine(running.runtime.context.sqliteDatabase)),
        new FsBlobStore(resolvePersonalDataRoot(join(root, 'data')).objectsDir)
      );
      const ordinary = await artifacts.put({
        tenantId: owner.tenantId,
        createdBy: owner.userId,
        name: 'ordinary.txt',
        mediaType: 'text/plain',
        content: (async function* () {
          yield Buffer.from('ordinary source');
        })()
      });
      expect(ordinary.record.status).toBe('available');
    } finally {
      release();
      FsBlobStore.prototype.commit = original;
      await disposing;
      await host?.close();
      await rm(root, { recursive: true, force: true });
    }
  },
  120_000
);
import { hostPluginBinding } from './helpers/host-plugin.js';
