import { webTodoRuntime } from '@keeco/execution-plane';
import { pluginResourceRegistration } from '@keeco/plugins/composition';
import { cloudOperationProfile } from '../management-credentials.js';
import { resourceEnterpriseAuthorization } from '../plugin-resource-enterprise.js';
import {
  IdentityAuthorizationService,
  SqlIdentityAuditWriter,
  SqlIdentityTransactor,
  SqlRoleDirectoryStore,
  SqlServiceAccountStore,
  ServiceAccountService
} from '@keeco/identity';
import { SqlSkillStore, SkillService } from '@keeco/plugins/skills';
import { postgresEngine } from '@keeco/storage';
import { assembleArtifactStorage } from '../composition/web/artifact-assembly.js';
import { artifactsSkillAccess } from '../execution-binding.js';
import { type PluginOperationExecutor } from '../plugin-execution.js';
import type { RunLedgerScope } from './run-ledger.js';

/** @internal */
export async function composeStorage(d: RunLedgerScope) {
  const { accountParticipation, composition, config, identityStore, pool, runtime } = d;
  // Built-in executors belong to this API composition. A second app instance
  // may prepare its replacement while the previous one still serves Runs.
  const localTrustedExecutors: PluginOperationExecutor[] = [];
  const { resourceCoordinator, videoJobs, artifactMeta, blobStore, artifacts } =
    assembleArtifactStorage({
      pool,
      config,
      externalArtifactRetainer: () => externalArtifactRetainer
    });
  const skills = pool
    ? new SkillService(
        new SqlSkillStore(postgresEngine(pool, { detached: true })),
        undefined,
        artifacts ? artifactsSkillAccess(artifacts) : undefined
      )
    : null;
  // Identity resource-authorization plane (P01b/P01c, round-22 wiring): the
  // directory-backed services that judge user AND service subjects. Two
  // authorization instances break the create/judge cycle — the service-account
  // service gates itself through the user-subject instance, while resource
  // judgments (standard plugin platform, installed MCP, catalog admin) run on
  // the service-wired one (pattern pinned by
  // tests/identity-authorization-resource-pg.test.ts).
  const identityEngine = pool ? postgresEngine(pool, { detached: true }) : null;
  const identityTransactor = identityEngine ? new SqlIdentityTransactor(identityEngine) : null;
  const identityAudit = new SqlIdentityAuditWriter();
  const roleDirectory = identityEngine ? new SqlRoleDirectoryStore(identityEngine) : null;
  const userAuthorization =
    identityStore && identityTransactor && roleDirectory
      ? new IdentityAuthorizationService({
          operationProfile: cloudOperationProfile,
          users: identityStore,
          directory: roleDirectory,
          transactor: identityTransactor,
          audit: identityAudit,
          customRolesEnabled: config.identity.customRoles.enabled
        })
      : null;
  const serviceAccounts =
    identityEngine && userAuthorization && identityTransactor
      ? new ServiceAccountService({
          store: new SqlServiceAccountStore(identityEngine),
          authorization: userAuthorization,
          transactor: identityTransactor,
          audit: identityAudit
        })
      : null;
  const resourceAuthorization =
    identityStore && identityTransactor && roleDirectory && serviceAccounts
      ? new IdentityAuthorizationService({
          operationProfile: cloudOperationProfile,
          users: identityStore,
          directory: roleDirectory,
          serviceAccounts: serviceAccounts.authority,
          transactor: identityTransactor,
          audit: identityAudit
        })
      : null;
  Object.defineProperty(d, 'resourceAuthorization', {
    value: resourceAuthorization,
    enumerable: true,
    configurable: true,
    writable: true
  });
  const webTodos = pool
    ? await webTodoRuntime(pool, runtime.harness.capabilityCatalog.list, () =>
        runtime.context.get('personalTodos')
      )
    : null;
  if (pool && webTodos) {
    await composition.mount(
      pluginResourceRegistration({
        pool,
        adapters: {
          ...(accountParticipation && resourceAuthorization
            ? {
                enterprise: resourceEnterpriseAuthorization(
                  accountParticipation,
                  resourceAuthorization
                )
              }
            : {})
        }
      })
    );
  }
  const externalArtifactRetainer = runtime.context.get('pluginResources')?.externalStore;
  return {
    localTrustedExecutors,
    resourceCoordinator,
    videoJobs,
    artifactMeta,
    blobStore,
    artifacts,
    skills,
    identityEngine,
    roleDirectory,
    userAuthorization,
    serviceAccounts,
    resourceAuthorization,
    webTodos
  };
}

/** @internal */
export type StorageScope = RunLedgerScope & Awaited<ReturnType<typeof composeStorage>>;
