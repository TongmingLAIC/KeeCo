import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configSchema } from '@keeco/config';
import { externalAgentProviderSchema, type ExternalAgentCatalog } from '@keeco/contracts';
import { externalAgentPlugins } from '@keeco/plugins/external-agents';
import { expect, it } from 'vitest';
import { startPersonalLocal } from './helpers/warm-personal-local.js';
import { hostPluginBinding, setHostPluginEnabled } from './helpers/host-plugin.js';

it.skipIf(process.platform === 'win32')(
  'serves the shipped agent manifests and restores independent plugin state',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-agent-plugins-'));
    const key = randomBytes(32);
    const config = configSchema.parse({
      identity: {
        mode: 'local-default',
        localOrigin: 'http://127.0.0.1',
        cookieName: 'agent_catalog'
      },
      personal: {
        dataRoot: join(root, 'data'),
        externalAgents: {
          codex: {
            executable: process.execPath,
            home: join(root, 'codex'),
            workspaceRoot: join(root, 'work'),
            writable: false,
            timeoutMs: 1000
          }
        }
      },
      artifacts: { directory: join(root, 'attachments') },
      logging: { level: 'silent' }
    });
    const options = {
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
    try {
      host = await startPersonalLocal(config, options);
      const boot = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'isolated' });
      const headers = {
        host: '127.0.0.1',
        origin: 'http://127.0.0.1',
        cookie: 'agent_catalog=' + boot.token
      };
      const inventory = async () => {
        const response = await host!.app.inject({
          url: '/api/v1/external-agents?view=installation',
          headers
        });
        expect(response.statusCode, response.body).toBe(200);
        return response.json<ExternalAgentCatalog>().agents;
      };
      const agents = await inventory();
      expect(agents.map((a) => a.provider).sort()).toEqual(
        [...externalAgentProviderSchema.options].sort()
      );
      for (const { definition, platforms, executable, entry } of externalAgentPlugins) {
        expect(agents.find((agent) => agent.provider === definition.provider)).toMatchObject({
          namespace: 'keeco',
          name: definition.name,
          description: definition.description,
          icon: expect.stringMatching(/^data:image\//),
          aliases: definition.aliases,
          installationUrl: definition.installationUrl
        });
        expect(executable).toBe(definition.provider !== 'kimi-work');
        if (!platforms.includes(process.platform === 'darwin' ? 'macos' : 'linux')) continue;
        const binding = await hostPluginBinding(host, definition.provider);
        expect(binding.packageKey).toBe(entry.name);
      }
      const kimi = agents.find((agent) => agent.provider === 'kimi-work')!;
      expect(kimi.available).toBe(false);
      expect(kimi.connectionProtocol).toBeUndefined();
      expect(host.runtime.context.get('kimiWorkLibrary')?.read instanceof Function).toBe(
        process.platform === 'darwin'
      );
      const enable = await host.app.inject({
        method: 'POST',
        url: '/api/v1/external-agents/kimi-work/enabled',
        headers,
        payload: { enabled: true, revision: 0 }
      });
      expect(enable.statusCode).toBe(409);
      const codex = await hostPluginBinding(host, 'codex');
      const source = 'keeco://plugins/codex/keeco.yaml';
      const dependencyRequest = {
        method: 'POST' as const,
        url: '/api/v1/standard-plugins/manifest-dependencies/installations',
        headers,
        payload: {
          parentManifest: [
            'apiVersion: keeco.dev/v1alpha1',
            'kind: Agent',
            'metadata: {name: reviewer}',
            'spec:',
            '  dependencies: {codex: ' + source + '}',
            '  uses: {agents: [codex]}'
          ].join('\n'),
          alias: 'codex',
          source,
          idempotencyKey: 'match-codex'
        }
      };
      const matched = await host.app.inject(dependencyRequest);
      expect(matched.statusCode, matched.body).toBe(200);
      expect(matched.json()).toMatchObject({
        root: 'Agent/keeco/codex',
        installationId: codex.installationId,
        members: ['Agent/keeco/codex'],
        packageKey: codex.packageKey,
        revisionDigest: expect.stringMatching(/^sha256:/)
      });
      expect((await host.app.inject(dependencyRequest)).json()).toEqual(matched.json());
      const port = host.runtime.context.codexConnection;
      expect(port.tools.map((tool) => tool.id).sort()).toEqual([
        'external.codex.reconcile',
        'external.codex.run',
        'external.codex.status'
      ]);
      await setHostPluginEnabled(host, codex.installationId, false);
      expect((await inventory()).find((a) => a.provider === 'codex')).toMatchObject({
        installed: true,
        available: false,
        state: 'disabled'
      });
      expect(port.tools[0]!.lifecycle!.active).toBe(false);
      expect(host.runtime.context.get('claudeConnection')).toBeTruthy();
      await host.close();
      host = undefined;
      host = await startPersonalLocal(config, options);
      expect(host.runtime.context.get('codexConnection')).toBeFalsy();
      await setHostPluginEnabled(host, codex.installationId, true);
      expect((await inventory()).find((a) => a.provider === 'codex')).toMatchObject({
        installed: true,
        state: 'connection-required'
      });
      expect((await hostPluginBinding(host, 'codex')).installationId).toBe(codex.installationId);
      expect(host.runtime.context.codexConnection.tools[0]!.lifecycle!.active).toBe(true);
    } finally {
      await host?.close();
      await rm(root, { recursive: true, force: true });
    }
  },
  120_000
);
