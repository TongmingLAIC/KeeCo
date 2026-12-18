// Real official OAuth/CLI, disposable owner data. No provider writes or credential export.
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { configSchema } from '@keeco/config';
import { startPersonalLocal } from '../../apps/api/dist/local-entry.js';
import { allocateLoopbackPort } from '../../apps/desktop/dist/config-bootstrap.js';

const root = await mkdtemp(join(tmpdir(), 'keeco-tencent-auth-real-'));
const evidence = resolve('.local/real-four-paths/connections/tencent-real');
await mkdir(evidence, { recursive: true, mode: 0o700 });
const report = { passed: false, cleaned: false, isolated: true, providerWrites: false, phases: [] };
const persist = () =>
  writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2), { mode: 0o600 });
let host, accountId, closing, timer, reading;
const port = await allocateLoopbackPort(),
  origin = `http://127.0.0.1:${port}`,
  key = randomBytes(32);
async function close() {
  return (closing ??= (async () => {
    clearInterval(timer);
    await reading;
    if (host && accountId) {
      const cli = host.runtime.context.tencentMeetingConnection.cli;
      await cli.cancel(accountId);
      for (const connection of (await cli.status(accountId)).connections)
        await cli.disconnect(accountId, connection.id);
      report.localDisconnected = (await cli.status(accountId)).connections.length === 0;
    }
    await host?.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    report.cleaned = true;
    await persist();
    console.log(JSON.stringify({ cleaned: true, passed: report.passed }));
  })());
}
for (const signal of ['SIGTERM', 'SIGINT'])
  process.once(signal, () => void close().then(() => process.exit(0)));
try {
  host = await startPersonalLocal(
    configSchema.parse({
      server: { port },
      identity: {
        mode: 'local-default',
        localOrigin: origin,
        cookieName: `tencent_real_${randomBytes(6).toString('hex')}`
      },
      personal: { dataRoot: join(root, 'data') },
      artifacts: { directory: join(root, 'attachments') },
      dev: { ui: { upstream: 'http://127.0.0.1:5173' } },
      logging: { level: 'silent' }
    }),
    {
      hostKey: {
        id: 'isolated-tencent-real',
        state: async () => 'available',
        current: async () => ({ keyId: 'temporary', key }),
        historical: async () => null,
        close: async () => {}
      }
    }
  );
  const login = await host.owners.bootstrap({
    ip: '127.0.0.1',
    userAgent: 'isolated-tencent-real'
  });
  accountId = login.owner.ownerId;
  report.origin = origin;
  await persist();
  console.log(JSON.stringify({ ready: true, origin, pid: process.pid, evidence }));
  timer = setInterval(() => {
    if (reading || closing) return;
    reading = (async () => {
      const cli = host.runtime.context.tencentMeetingConnection.cli;
      const status = await cli.status(accountId);
      if (report.phases.at(-1)?.phase !== status.phase) {
        report.phases.push({ phase: status.phase, at: new Date().toISOString() });
        console.log(JSON.stringify({ phase: status.phase }));
      }
      if (status.error) report.authorizationError = status.error;
      if (status.phase === 'connected' && !report.readAttempted) {
        report.readAttempted = true;
        const connection = status.connections.find((item) => item.status === 'active');
        const to = new Date(Date.now() + 7 * 86400000).toISOString(),
          from = new Date().toISOString();
        try {
          const result = await cli.read(accountId, connection.id, 'tencent-cli-meetings', from, to);
          report.read = {
            from,
            to,
            events: result.events.length,
            cancelled: result.cancelledIds.length
          };
          report.passed = true;
          console.log(JSON.stringify({ readSucceeded: true, ...report.read }));
        } catch (error) {
          report.readError = error.message;
          console.log(JSON.stringify({ readSucceeded: false }));
        }
      }
      await persist();
    })()
      .catch(async (error) => {
        report.error = error.message;
        await persist();
      })
      .finally(() => {
        reading = undefined;
      });
  }, 2000);
} catch (error) {
  report.error = error.message;
  await close();
  process.exitCode = 1;
}
