import type { Fiber } from '@keeco/cordis';
import { builtinTemplateManifest } from '@keeco/office';
import type { SkillService } from '@keeco/skills';
import { pgTransaction, postgresEngine } from '@keeco/storage';
import { resolveProfile } from '@keeco/plugin-platform/composition';
import { openComposition } from '../../../composition/mount.js';
import { cordisHost, officeScopeBundle } from '../../../composition/profiles/index.js';
import type { WebDocumentContribution } from '../../../composition/slots/web.documents.js';
import {
  officeDocumentRegistration,
  officeRegistration
} from '../capabilities/office.registration.js';
import {
  OFFICE_DEPLOYMENT_INSTALLATION,
  createOfficePluginExecutorForHost,
  firstPartyOfficeAuthorizer,
  officeAttachmentsFromDocumentHost,
  officePluginGrantVerifier
} from '../executor.js';
import { assertOfficeControlEnabled, followOfficeHost } from '../host-follow.js';
import type { OfficeHost } from '../../../libraries/documents/runtime.js';
import type { OfficePluginOptions } from '../plugin.js';
import { createOfficeUseTarget } from '../session-tool.js';
import {
  artifactTemplateBlobs,
  membershipVisibleTenants,
  pgOfficeTemplateCatalog
} from '../template-catalog.js';
import { createOfficeUseWrites } from '../writing.js';

const install: WebDocumentContribution<SkillService> = async (deps) => {
  const { pool, runtime, monitor, documentStore, documentAttachments } = deps;
  const { skills, artifacts, runtimePluginControls, readRun } = deps;
  const writes =
    pool && readRun
      ? createOfficeUseWrites(postgresEngine(pool, { detached: true }), documentStore, readRun)
      : null;
  let officeHost: OfficeHost | null = null;
  const officePluginOptions: OfficePluginOptions = {
    store: documentStore,
    ...(writes ? { writeActivity: writes.activity } : {}),
    attachments: officeAttachmentsFromDocumentHost(documentAttachments),
    onHumanVersionCommitted: (commit) => {
      const propagate = deps.versionPropagation();
      return propagate ? propagate(commit) : Promise.resolve();
    },
    ...(pool && artifacts
      ? {
          templates: pgOfficeTemplateCatalog(
            async (sql, params) => (await pool.query(sql, params as never[])).rows,
            artifactTemplateBlobs(artifacts),
            membershipVisibleTenants(
              async (sql, params) => (await pool.query(sql, params as never[])).rows
            ),
            builtinTemplateManifest,
            (action) =>
              pgTransaction(pool, (client) =>
                action(async (sql, params) => (await client.query(sql, params as never[])).rows)
              )
          )
        }
      : {}),
    installationAuthorizer: firstPartyOfficeAuthorizer({
      installations: [OFFICE_DEPLOYMENT_INSTALLATION],
      installationPrefixes: ['session:'],
      // Agent plugin bindings seal the tenant's live plugin-platform
      // installation id — admit exactly the durable grant rows (B03/V86).
      ...(pool ? { liveGrant: officePluginGrantVerifier(pool) } : {}),
      isLive: () => officeHost !== null && !officeHost.released,
      onRefused: (reason) =>
        monitor.record({
          layer: 'L3',
          level: 'warn',
          component: 'office',
          name: 'office.dispatch_refused',
          message: reason
        })
    })
  };
  const officeFiber = await runtime.composition.mount(
    officeDocumentRegistration(
      {
        ...officePluginOptions,
        ...(skills && artifacts ? { skills, skillArtifacts: artifacts } : {})
      },
      runtimePluginControls
    )
  );
  officeHost = followOfficeHost(() => {
    try {
      return runtime.context.office ?? null;
    } catch {
      return null;
    }
  });
  const { executor } = createOfficePluginExecutorForHost(officeHost);
  const collaborationOfficeTarget = pool
    ? createOfficeUseTarget({
        engine: postgresEngine(pool, { detached: true }),
        onResourceFailure: (message) =>
          monitor.record({
            layer: 'L3',
            level: 'error',
            component: 'office',
            name: 'collaboration-office.resource_release_failed',
            message
          }),
        invoke: async (context, operation, body, key, report) => {
          // A Collaboration call owns its own Cordis scope. The root Office
          // mount above remains solely for existing Agent/HTTP contracts.
          await assertOfficeControlEnabled(runtimePluginControls);
          const scope = runtime.context.isolate('office').isolate('officeSkills');
          const officeComposition = openComposition(
            scope,
            resolveProfile([officeScopeBundle], cordisHost, deps.patches).entries
          );
          let fiber: Fiber | null = null;
          let host: OfficeHost | null = null;
          let result: unknown;
          let invocationFailure: unknown;
          try {
            fiber = await officeComposition.mount(officeRegistration(officePluginOptions));
            host = scope.office;
            result = await host.invokeWithContext(context, operation, body, key);
          } catch (cause) {
            invocationFailure = cause;
          }
          try {
            if (fiber) await fiber.dispose();
            if (host && !host.released)
              throw new Error('Collaboration Office Cordis scope was not released');
            await officeComposition.dispose();
            report({ resource: 'office-cordis-scope', released: true });
          } catch (cause) {
            report({
              resource: 'office-cordis-scope',
              released: false,
              failure: String(cause)
            });
          }
          if (invocationFailure) throw invocationFailure;
          return result;
        }
      })
    : null;
  return {
    service: officeHost,
    executor,
    fiber: officeFiber,
    target: collaborationOfficeTarget,
    writes
  };
};
export default { order: 10, value: install };
