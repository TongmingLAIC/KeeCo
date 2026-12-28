import { Socket } from 'node:net';
import { loadConfig, configPath, selectApplicationStorage } from '@keeco/config';
import { buildApp } from './app.js';
import { assertRuntimeIdentityStorage } from './runtime-identity.js';
import {
  assertPersistentMountLimits,
  acquireRuntimeAdmission,
  assertTrialEntrypoint,
  assertTrialSchema,
  assertReleaseSchema,
  RuntimeAdmissionError
} from '@keeco/storage';

async function main() {
  if (!process.send) throw new Error('plugin_host_requires_supervisor');
  const heartbeat = setInterval(() => {
    if (process.connected) process.send?.({ kind: 'heartbeat' });
  }, 500);
  heartbeat.unref();
  const args = process.argv.slice(2);
  const config = await loadConfig(configPath(args));
  selectApplicationStorage(config);
  assertRuntimeIdentityStorage(config.database);
  assertTrialEntrypoint(config, 'api');
  await assertPersistentMountLimits(config.persistentMountLimits);
  const publicationFlag = args.indexOf('--publication');
  const publicationId = publicationFlag >= 0 ? args[publicationFlag + 1] : undefined;
  if (publicationFlag >= 0 && (!publicationId || !/^sha256:[0-9a-f]{64}$/.test(publicationId)))
    throw new Error('--publication 需要精确的 SHA-256 发布标识。');
  const admission = config.database
    ? await acquireRuntimeAdmission(
        config.database,
        config.runtime.deploymentMode === 'single-process-trial',
        () => {
          console.error('Runtime admission connection lost; terminating this execution owner');
          process.exit(1);
        },
        config.runtime.authority
      )
    : null;
  let built: Awaited<ReturnType<typeof buildApp>>;
  try {
    if (config.database) await assertReleaseSchema(config.database);
    if (config.runtime.deploymentMode === 'single-process-trial')
      await assertTrialSchema(config.database!);
    built = await buildApp(config, {
      ...(publicationId ? { publishedCompositionId: publicationId } : {})
    });
  } catch (error) {
    await admission?.release();
    throw error;
  }
  const { app } = built;
  const sockets = new Set<Socket>();
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    const force = setTimeout(() => {
      console.error('Shutdown timed out');
      process.exit(1);
    }, 10000);
    force.unref();
    let closed = false;
    try {
      for (const socket of sockets) socket.destroy();
      await app.close();
      await admission?.release();
      closed = true;
      clearInterval(heartbeat);
      if (process.connected) process.disconnect();
    } catch {
      console.error('Shutdown failed');
      process.exitCode = 1;
    } finally {
      // A rejected close is not a cleanup receipt. Keep the final process
      // fence armed while any failed owner still holds an active handle.
      if (closed) clearTimeout(force);
    }
  };
  process.once('SIGTERM', () => {
    void shutdown();
  });
  process.once('disconnect', () => {
    void shutdown();
  });
  process.once('SIGINT', () => {
    void shutdown();
  });
  try {
    await app.ready();
    process.on('message', (message: unknown, socket) => {
      if (
        !message ||
        typeof message !== 'object' ||
        (message as { kind?: unknown }).kind !== 'connection' ||
        !(socket instanceof Socket)
      )
        return;
      if (stopping) {
        socket.destroy();
        return;
      }
      sockets.add(socket);
      socket.once('close', () => {
        sockets.delete(socket);
        if (process.connected) process.send?.({ kind: 'connection-closed' });
      });
      app.server.emit('connection', socket);
      socket.resume();
    });
    process.send({ kind: 'ready' });
  } catch (error) {
    await app.close();
    await admission?.release();
    throw error;
  }
}

main().catch((error: unknown) => {
  if (error instanceof RuntimeAdmissionError) console.error(error.code);
  console.error('KeeCo could not start:', error);
  console.error(
    'KeeCo could not start. Check YAML configuration, dependencies and port availability.'
  );
  process.exitCode = 1;
});
