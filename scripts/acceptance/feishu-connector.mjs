// Isolated API preview for browser acceptance. Feishu HTTP is a protocol fixture;
// credentials, connector lifecycle, agenda persistence and UI are the real implementation.
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { configSchema } from '@keeco/config';
import { startPersonalLocal } from '../../apps/api/dist/local-entry.js';
import { pluginTool } from '../lib/plugin-tools.mjs';
const { createFeishuApi } = await pluginTool('feishu.api');
const root = await mkdtemp(join(tmpdir(), 'keeco-feishu-connector-'));
const evidence = resolve('.local/feishu-connector-acceptance');
let runtime;
let stopping = false;
const report = { cleaned: false, protocolFixture: true, realProvider: false };
async function close() {
  if (stopping) return;
  stopping = true;
  await runtime?.close();
  await rm(root, { recursive: true, force: true });
  report.cleaned = true;
  await writeFile(join(evidence, 'cleanup.json'), JSON.stringify(report, null, 2));
  process.exit(report.error ? 1 : 0);
}
process.on('SIGINT', () => void close());
process.on('SIGTERM', () => void close());
try {
  await mkdir(evidence, { recursive: true });
  const key = randomBytes(32);
  const start = Math.floor(Date.now() / 1000) + 7200;
  const api = createFeishuApi(async (input) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith('/oauth/token'))
      return Response.json({
        code: 0,
        access_token: 'isolated-access',
        refresh_token: 'isolated-refresh',
        expires_in: 3600,
        refresh_token_expires_in: 86400,
        scope: 'calendar:calendar:read calendar:calendar.event:read offline_access'
      });
    if (path.endsWith('/user_info'))
      return Response.json({
        code: 0,
        data: { open_id: 'isolated-person', tenant_key: 'isolated-tenant', name: '隔离验收账号' }
      });
    if (path.endsWith('/instance_view'))
      return Response.json({
        code: 0,
        data: {
          items: [
            {
              event_id: 'isolated-instance',
              summary: '连接器验收会议',
              status: 'confirmed',
              start_time: { timestamp: String(start) },
              end_time: { timestamp: String(start + 900) },
              vchat: { meeting_url: 'https://vc.feishu.cn/j/isolated' }
            }
          ]
        }
      });
    return Response.json({
      code: 0,
      data: {
        has_more: false,
        calendar_list: [
          {
            calendar_id: 'isolated-calendar',
            summary: '验收日历',
            type: 'primary',
            role: 'owner'
          }
        ]
      }
    });
  });
  runtime = await startPersonalLocal(
    configSchema.parse({
      server: { port: 24319 },
      identity: {
        mode: 'local-default',
        localOrigin: 'http://127.0.0.1:24319',
        cookieName: 'isolated_feishu_connector'
      },
      personal: { dataRoot: join(root, 'data') },
      artifacts: { directory: join(root, 'attachments') },
      logging: { level: 'silent' },
      dev: { ui: { upstream: 'http://127.0.0.1:5173' } }
    }),
    {
      feishuConnectionApi: api,
      hostKey: {
        id: 'isolated-feishu',
        state: async () => 'available',
        current: async () => ({ keyId: 'isolated-feishu', key }),
        historical: async () => null,
        close: async () => {}
      }
    }
  );
  // API startup listens on the explicit isolated port; no daily data or credentials are reused.
  console.log(JSON.stringify({ ready: true, origin: 'http://127.0.0.1:24319', pid: process.pid }));
} catch (error) {
  report.error = String(error);
  await close();
}
