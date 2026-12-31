import { loadConfig, configPath, selectApplicationStorage } from '@keeco/config';
import { startPluginHost } from './process-supervisor.js';
import { assertRuntimeIdentityStorage } from './runtime-identity.js';

async function main() {
  const args = process.argv.slice(2);
  const config = await loadConfig(configPath(args));
  selectApplicationStorage(config);
  assertRuntimeIdentityStorage(config.database);
  const host = await startPluginHost({
    entry: new URL('./plugin-host.js', import.meta.url),
    args,
    host: config.server.host,
    port: config.server.port
  });
  const shutdown = () => {
    void host
      .close()
      .catch(() => {
        process.exitCode = 1;
      })
      .finally(() => {
        if (process.connected) process.disconnect();
      });
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  if (process.connected) process.once('disconnect', shutdown);
}
main().catch(() => {
  console.error('KeeCo 入口无法启动；请检查配置与端口可用性。');
  process.exitCode = 1;
});
