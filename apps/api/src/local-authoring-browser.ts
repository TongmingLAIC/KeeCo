import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { newEntityId } from '@keeco/ids';
import { browserIntegration } from '@keeco/plugins/composition/libraries/browser-integration';

import { BrowserUseService } from '@keeco/browser-use';
import {
  InMemoryInteractionStore,
  InteractionAuthority,
  type OwnedAttachmentPort
} from '@keeco/interaction-runtime';
import {
  createAuthoringInteractionExecution,
  type AuthoringExecutionPort
} from '@keeco/execution-plane';

/** Disposable fixture browser: the actual Browser core, without daily cookies,
 * business tables, remote mutations or any public/private-network egress. */
export function createLocalAuthoringBrowser(options: {
  authorize: AuthoringExecutionPort['validate'];
  subjectId(actor: Parameters<AuthoringExecutionPort['validate']>[0]): Promise<string>;
}): AuthoringExecutionPort {
  const integration = browserIntegration;
  if (!integration) throw Error('browser_provider_unavailable');
  const attachments: OwnedAttachmentPort = {
    async write() {
      throw new Error('authoring_browser_images_unavailable');
    },
    async open() {
      return { refused: 'not-found' };
    }
  };
  const probe = integration.driver({
    launch: { rootDir: tmpdir(), headless: true, allowPublicNetwork: false },
    attachments
  });
  const port = createAuthoringInteractionExecution({
    family: 'browser',
    tools: [
      'browser.open',
      'browser.observe',
      'browser.read',
      'browser.tabs',
      'browser.act',
      'browser.wait',
      'browser.diagnostics',
      'browser.close'
    ],
    ready: async () => (await probe.describe()).available,
    authorize: options.authorize,
    async open(input) {
      if (!input.policy.browserFixture) throw new Error('authoring_browser_fixture_required');
      await options.authorize(input.actor, input.policy);
      const subjectId = await options.subjectId(input.actor);
      const root = await mkdtemp(join(tmpdir(), 'keeco-authoring-browser-'));
      const server = createServer((_request, response) => {
        response.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'content-security-policy':
            "default-src 'self' 'unsafe-inline'; connect-src 'self'; frame-src 'self'; form-action 'self'"
        });
        response.end(input.policy.browserFixture!.html);
      });
      const store = new InMemoryInteractionStore();
      let service: BrowserUseService | undefined;
      let closed = false;
      const close = async () => {
        closed = true;
        const outcomes = await Promise.allSettled(
          (await store.listResourcesByOwner(subjectId))
            .filter((resource) => resource.status !== 'closed')
            .map(async (resource) => {
              const result = await service?.stop({
                resourceId: resource.id,
                reason: 'authoring-test-cleanup'
              });
              if (result && ('error' in result || result.close?.closed === false))
                throw new Error('authoring_browser_cleanup_failed');
            })
        );
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await rm(root, { recursive: true, force: true });
        if (outcomes.some((result) => result.status === 'rejected'))
          throw new Error('authoring_browser_cleanup_failed');
      };
      try {
        await new Promise<void>((resolve, reject) => {
          server.once('error', reject);
          server.listen(0, '127.0.0.1', resolve);
        });
        const address = server.address();
        if (!address || typeof address === 'string')
          throw new Error('authoring_browser_fixture_unavailable');
        const provider = integration.driver({
          launch: {
            rootDir: root,
            headless: true,
            allowPublicNetwork: false,
            devServices: [{ host: '127.0.0.1', port: address.port, label: 'authoring-fixture' }]
          },
          attachments
        });
        const runId = newEntityId(),
          grantRef = newEntityId(),
          policyRevision = newEntityId();
        const source = {
          async resolve() {
            input.signal.throwIfAborted();
            if (closed) throw new Error('authoring_environment_closed');
            await options.authorize(input.actor, input.policy);
            return {
              facts: { subjectId, grantRef, policyRevision, selection: {} },
              epoch: policyRevision
            };
          },
          async currentEpoch() {
            await this.resolve();
            return policyRevision;
          }
        };
        service = new BrowserUseService({
          store,
          provider,
          authority: new InteractionAuthority({ source, cacheTtlMs: 0 }),
          node: { nodeId: newEntityId(), authorityDomain: 'authoring-test' },
          capacity: { maxLive: 1 }
        });
        return {
          family: 'browser',
          isolated: true,
          service,
          defaultUrl: `http://127.0.0.1:${address.port}/`,
          context: {
            scope: { tenantId: input.actor.tenantId, workspaceId: newEntityId() },
            run: { runId, subjectId, grantRef, policyRevision }
          },
          close
        };
      } catch (error) {
        await close();
        throw error;
      }
    }
  });
  return {
    ...port,
    async validate(actor, policy) {
      if (!policy.browserFixture) throw new Error('authoring_browser_fixture_required');
      await port.validate(actor, policy);
    },
    async catalog(actor) {
      const catalog = await port.catalog(actor);
      return {
        ...catalog,
        limitations: [
          ...catalog.limitations,
          'Browser 测试须提供 authoringExecution.browserFixture.html；仅访问本样例的临时页面，使用 DOM 观察，不访问真实业务网站或日常浏览器。'
        ]
      };
    }
  };
}
