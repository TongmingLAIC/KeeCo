// Child process for real-model recovery acceptance. IPC contains ephemeral
// isolated host keys; no model output or protocol response is fabricated.
import { startPersonalLocal } from '../../apps/api/dist/local-entry.js';
import { configSchema } from '@keeco/config';
import { pluginTool } from '../lib/plugin-tools.mjs';
const { AgentRpc, CodexNativeLibrary } = await pluginTool('agents.codex');
const { DesktopExternalAgentLibrary } = await pluginTool('agents.desktop');

let host,
  library,
  disconnected = false;
const observers = new Set();
const send = (value) => {
  if (process.connected) process.send(value);
};
process.on('message', async ({ id, operation, input }) => {
  try {
    if (operation === 'start') {
      disconnected = input.startDisconnected === true;
      library = new DesktopExternalAgentLibrary(input.root, {
        codex: new CodexNativeLibrary(async () => {
          const rpc = new AgentRpc(input.launch, 15000);
          // Fault injection acts on the actual child OS process, not its data.
          observers.add(rpc);
          send({ observerPid: rpc.child.pid });
          rpc.onFailure(() => {
            observers.delete(rpc);
            send({ observerClosed: rpc.child.pid });
          });
          const request = rpc.request.bind(rpc);
          rpc.request = (method, params) => {
            send({ observedMethod: method });
            return request(method, params);
          };
          if (disconnected) {
            rpc.child.kill('SIGKILL');
            send({ observerKilled: rpc.child.pid });
          }
          return rpc;
        })
      });
      const key = Buffer.from(input.key, 'base64');
      host = await startPersonalLocal(configSchema.parse(input.config), {
        admissionRuns: true,
        nativeAgentLibrary: library,
        hostKey: {
          id: 'isolated-recovery',
          state: async () => 'available',
          current: async () => ({ keyId: 'isolated-recovery', key }),
          historical: async () => null,
          close: async () => {}
        }
      });
      const login = await host.accounts.localDefault({ ip: null, userAgent: 'isolated-recovery' });
      const owner = await host.accounts.ownerUser(login.login.principal.authentication.accountId);
      if (!owner) throw new Error('owner_missing');
      const sessionId = await host.runtime.context.nativeAgentCatalog.links.linkObservedSession(
        { tenantId: owner.tenantId, userId: owner.userId },
        'codex',
        {
          externalRef: input.threadId,
          title: '外部事件断连恢复验收',
          projectPath: input.launch.cwd
        }
      );
      send({ id, result: { sessionId, token: login.login.token, pid: process.pid } });
    } else if (operation === 'disconnect' || operation === 'reconnect') {
      disconnected = operation === 'disconnect';
      if (disconnected)
        for (const rpc of observers) {
          rpc.child.kill('SIGKILL');
          send({ observerKilled: rpc.child.pid });
        }
      send({ id, result: true });
    } else if (operation === 'close') {
      await host?.close();
      await library?.close();
      send({ id, result: true });
      process.disconnect();
    } else throw new Error('unknown_operation');
  } catch (error) {
    send({ id, error: String(error) });
  }
});
