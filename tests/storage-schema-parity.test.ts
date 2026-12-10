import { newEntityId } from '@keeco/ids';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import {
  SqliteDatabase,
  createPool,
  postgresEngine,
  schemaMismatches,
  sqliteEngine,
  type StorageEngine,
  type TableDefinition
} from '@keeco/storage';
import {
  documentCollaborationStatesTable,
  openSqliteDocumentCollaboration
} from '../apps/api/src/document-collaboration.js';
import {
  SqliteDocumentStore,
  documentHandoffStagingTable,
  documentIdentityBindingsTable,
  documentProposalsTable,
  documentReceiptsTable,
  documentRevisionsTable
} from '@keeco/document';
import {
  feedbackRecordsTable,
  openSqliteReplyFeedbackStore
} from '../apps/api/src/feedback-store.js';
import {
  enterpriseAuthSettingsTable,
  openSqliteEnterpriseAuthStore
} from '../apps/api/src/storage/enterprise-auth-store.js';
import {
  loginHostOauthSettingsTable,
  loginHostsTable,
  openSqliteLoginHostStore
} from '../apps/api/src/storage/login-host-store.js';
import {
  billingProviderBillsTable,
  loginEventsTable,
  openSqliteAdminDirectory
} from '../apps/api/src/storage/admin-directory-store.js';
import {
  openSqliteStandardSkillOwnerStore,
  standardSkillOwnersTable
} from '../apps/api/src/standard-skill-owner-store.js';
import { openSqliteStandardPluginStore, standardPluginTables } from '@keeco/plugin-platform';
import { openSqliteOpsStore, opsAuditTrailTable } from '../apps/api/src/storage/ops-store.js';
import {
  openSqliteSessionMemoryStore,
  sessionMemoryTable
} from '../apps/api/src/session-memory.js';
import {
  globalTagsTable,
  openSqliteTags,
  tagsAuditLogTable
} from '../apps/api/src/storage/tag-store.js';
import {
  brandingAssetsTable,
  brandingAuditLogTable,
  brandingProfilesTable,
  openSqliteBranding
} from '../apps/api/src/storage/branding-store.js';
import {
  connectionAuthAttemptsTable,
  connectionEgressAuditTable,
  connectionExternalAccountsTable,
  connectionLegacyMigrationsTable,
  connectionPreferencesTable,
  connectionProviderAppsTable,
  connectionsTable,
  openSqliteConnectionCoreStore,
  openSqliteEgressAuditStore
} from '@keeco/connections';
import {
  artifactHandoffStagingTable,
  artifactsTable,
  openSqliteArtifactMetaStore
} from '@keeco/artifacts';
import { credentialRecordsTable, openSqliteCredentialStore } from '@keeco/credentials';
import { asrSettingsTable, asrUserPreferencesTable, openSqliteAsrStore } from '@keeco/asr';
import {
  openSqliteSkillStore,
  skillAssetsTable,
  skillDraftsTable,
  skillOwnerStateTable,
  skillRevisionRevocationsTable,
  skillRevisionsTable,
  skillsTable
} from '@keeco/plugins/skills';
import {
  memoryCommandsTable,
  memoryEntryVersionsTable,
  memoryHandoffStagingTable,
  memoryRecordsTable,
  memoryVersionsTable,
  openSqliteCoreMemory
} from '@keeco/plugins/memory';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import {
  openSqliteExternalAppDataStorage,
  pluginResourceDataRecordsTable
} from '../apps/api/src/external-app-data-storage.js';
import {
  accountIdHistoryTable,
  accountMergePlansTable,
  accountMergeReceiptsTable,
  authorizationDecisionsTable,
  identityAuditLogTable,
  openSqliteAccountMergeStore,
  openSqliteAuthorizationAuditStore,
  openSqliteIdentityStore,
  openSqlitePeerTrustStore
} from '@keeco/identity';
import {
  deviceAuthorizationCacheTable,
  deviceConnectionsTable,
  deviceEndpointsTable,
  openSqliteDeviceTrustStore,
  outboundTargetCredentialsTable,
  pairingInvitationsTable,
  trustClockTable
} from '../packages/identity/src/device-trust-store.js';
import { interactionStoreTables, openSqliteInteractionStore } from '@keeco/interaction-runtime';
import { openSqliteBudgetReservations, resourceBudgetReservationsTable } from '@keeco/quota';
import { openSqliteModelPublicationRevisionStore } from '../packages/model-gateway/src/catalog/revisions-sqlite.js';
import {
  dataModelAdmissionsTable,
  openSqliteDataModelBudget
} from '../packages/plugins/src/modules/data/budget.js';
import {
  dataGenerationContentTable,
  dataGenerationRowsTable,
  dataGenerationsTable,
  dataHeadsTable,
  dataSessionSourcesTable
} from '../packages/plugins/src/modules/data/repository-sql.js';
import { openSqliteDataRepository } from '../packages/plugins/src/modules/data/repository-sqlite.js';
import { modelPublicationRevisionsTable } from '../packages/model-gateway/src/catalog/revisions.js';
import {
  modelCatalogDefaultsTable,
  modelDescriptorRevisionsTable,
  modelGrantsTable,
  modelListValuesTable,
  modelProvidersTable,
  modelRouteComplianceTagsTable,
  modelSourceEvidenceTable,
  modelSourceHeadsTable,
  modelRoutesTable,
  modelsTable,
  gatewaySecurityPoliciesTable,
  providerModelCapabilitiesTable,
  providerProtocolChecksTable
} from '../packages/model-gateway/src/catalog/sql-store.js';
import { openSqliteModelCatalogStore } from '../packages/model-gateway/src/catalog/sqlite.js';
import {
  notificationSystemDeliveryTable,
  notificationsTable,
  openSqliteNotificationStore
} from '../packages/notifications/src/sql-store.js';
import {
  credentialReferencesTable,
  openSqliteAppStoreCredentialReferences
} from '../packages/plugin-platform/src/resources/credential-reference-store.js';
import {
  catalogItemHeadsTable,
  catalogItemsTable,
  catalogPublicationAdmissionsTable,
  catalogVersionsTable,
  openSqliteAppStoreCatalog
} from '../packages/plugin-platform/src/resources/sql-catalog.js';
import {
  meetingAgendaEventsTable,
  meetingAgendaProjectsTable,
  meetingAgendaSourcesTable
} from '../packages/plugins/src/modules/meeting-agenda/sql-store.js';
import { openSqliteAgendaStore } from '../packages/plugins/src/modules/meeting-agenda/sqlite.js';
import {
  compositionArtifactPinsTable,
  compositionHeadsTable,
  compositionOwnersTable,
  compositionPublicationsTable
} from '../packages/plugins/src/composition/publication.js';
import { openSqliteCompositionPublicationStore } from '../packages/plugins/src/composition/publication-sqlite.js';
import {
  sessionMeetingCallsTable,
  sessionMeetingRevisionsTable,
  sessionMeetingSourcesTable,
  sessionMeetingsTable
} from '../packages/plugins/src/modules/meeting/sql-store.js';
import { createSqliteMeetingStore } from '../packages/plugins/src/modules/meeting/sqlite.js';
import {
  agentPlatformTables,
  openSqliteAgentPlatformTables
} from '../packages/plugins/src/modules/agents/platform/src/sql-store.js';
import {
  openSqliteHubContributionStore,
  skillHubContributionsTable
} from '../packages/plugins/src/modules/skills/service/src/hub-contribution.js';
import {
  skillHubAcquisitionsTable,
  skillUseFactsTable
} from '../packages/plugins/src/modules/skills/service/src/hub-store-sql.js';
import { openSqliteSkillHubStore } from '../packages/plugins/src/modules/skills/service/src/hub-store-sqlite.js';
import { openSqliteSkillPublicationStore } from '../packages/plugins/src/modules/skills/service/src/publication-sqlite.js';
import { skillPublicationRevisionsTable } from '../packages/plugins/src/modules/skills/service/src/publication.js';
import {
  openSqliteWhiteboardStore,
  whiteboardsTable
} from '../packages/plugins/src/modules/whiteboard/store.js';
import {
  mcpInputDecisionsTable,
  openSqliteMcpInputDecisionStore
} from '../packages/protocol-mcp/src/input-decisions.js';
import {
  mcpInstalledApprovalsTable,
  mcpInstalledBindingsTable,
  mcpInstalledTenantsTable,
  mcpIntentsTable,
  openSqliteMcpIntentStore
} from '../packages/protocol-mcp/src/sql-store.js';
import { agentRunToolApprovalsTable } from '../packages/plugin-platform/src/run-tool-approvals.js';
import { migrateSessionLogs } from '../packages/plugin-platform/src/runtime-session-schema.js';
import {
  agentSessionEventsTable,
  agentSessionLogsTable
} from '../packages/plugin-platform/src/session-log.js';
import { SqliteRunStore } from '@keeco/agent-runtime';
import { SqliteCapabilityPermissionStorage } from '../packages/execution-plane/src/capability-permissions-sqlite.js';
import {
  capabilityPermissionDecisionsTable,
  capabilityRunRefusalsTable,
  capabilityTaskDelegationsTable,
  toolPermissionDecisionsTable,
  accountCapabilitySettingsTable,
  accountCapabilitySettingEventsTable,
  capabilityAuthorizationRecordsTable
} from '../packages/execution-plane/src/capability-permission-storage.js';
import { billingAccountSubjectsTable } from '../packages/usage/src/budget-store.js';
import { highlightsTable } from '../packages/highlights/src/store.js';
import { peerGrantsTable } from '../packages/identity/src/peer-trust-store.js';
import {
  accountConnectionsTable,
  openSqliteAccountConnections
} from '../packages/identity/src/account-connections.js';
import { syncHandoffLocalOwnersTable } from '../packages/plugins/src/modules/sessions/service/src/sync/handoff-store.js';
import {
  sessionDraftsTable,
  sessionEventsTable,
  sessionInputsTable,
  sessionItemsTable,
  sessionsTable
} from '../packages/plugins/src/modules/sessions/service/src/session-store.js';
import {
  sessionDelegationsTable,
  sessionQuestionsTable
} from '../packages/plugins/src/modules/sessions/service/src/delegation-store.js';
import { sessionDeliveryManifestsTable } from '../packages/plugins/src/modules/sessions/service/src/resources-store.js';
import {
  accountClaimPlansTable,
  accountClaimReceiptsTable,
  openSqliteAccountClaimStore,
  delegationInboxCancellationsTable,
  delegationInboxOrdersTable,
  delegationInboxRenewalsTable,
  delegationInboxWatermarksTable,
  openSqliteDelegationInboxStore,
  delegationInitiatorSeqsTable,
  delegationOutboxOrdersTable,
  openSqliteDelegationCommands,
  openSqliteDelegationOutboxStore,
  openSqliteDelegationUsageStore,
  delegationUnpricedCallsTable,
  delegationUsageRecordsTable,
  openSqliteSyncStateStore,
  openSqliteHandoffStore,
  syncHandoffsTable,
  artifactValidationDependenciesTable,
  artifactValidationsTable,
  openSqliteSessionResourceStore,
  sessionDeliveryClaimsTable,
  sessionDeliveryReceiptsTable,
  sessionResourceLinksTable,
  sessionDelegationCommandsTable,
  syncAuthorizationsTable,
  syncCursorsTable,
  syncPendingOpsTable,
  syncTombstonesTable,
  openSqliteSessionStore,
  migrateSqliteSessionHandoff,
  sessionHandoffStagingTable,
  SqliteSessionDelegationStore,
  SqliteSessionPeerAccess
} from '@keeco/session';
import {
  billingCurrencyRatesTable,
  monthlyQuotaReservationSubjectsTable,
  monthlyQuotaReservationsTable,
  monthlyQuotasTable,
  teamMembersTable,
  teamsTable,
  tenantQuotasTable,
  usageEventsTable,
  usageOutboxTable,
  usageRollupsTable
} from '@keeco/usage';
import { openSqliteMonthlyBudget } from '../apps/api/src/storage/budget-store-sqlite.js';
import { openSqliteUsageStore } from '../apps/api/src/storage/usage-store-sqlite.js';
import {
  genuiSurfaceIdentitiesTable,
  openSqliteGenuiStore,
  sessionSurfacesTable,
  surfaceActionExecutionsTable
} from '@keeco/genui';
import { sessionCreationsTable } from '@keeco/creator-runtime';
import {
  automationExecutionsTable,
  openSqliteAutomationExecutionRecords,
  openSqliteWorkflowExecutionStore,
  openSqliteWorkflowInteractionStore,
  sessionCreationTestsTable,
  workflowEffectAttestationsTable,
  workflowEffectResolutionsTable,
  workflowExecutionsTable,
  workflowRuntimeWaitsTable
} from '@keeco/execution-plane';
import {
  highlightEvidenceItemsTable,
  highlightOpsTable,
  highlightProjectFeaturesTable,
  highlightSuppressionsTable,
  highlightUserStateTable,
  openSqliteHighlights
} from '@keeco/highlights';
import {
  optimizationHoldoutUsesTable,
  sessionOptimizationsTable
} from '@keeco/optimization-runtime';
import {
  akoCandidatesTable,
  akoReportsTable,
  akoSuitesTable,
  skillUpgradeRequestsTable
} from '../packages/plugins/src/modules/skills/service/src/optimization/store.js';
import { openSqliteAkoStore } from '../apps/api/src/local-ako-store.js';
import { openLocalOwnerItems } from '../apps/api/src/local-owner-items.js';
import { ownerItemTables } from '../packages/execution-plane/src/owner-items.js';
import { openSqliteCreatorStore } from '../apps/api/src/local-creator-store.js';
import { openSqliteOptimizationStore } from '../apps/api/src/local-optimization-store.js';
import {
  automationCatchupInputsTable,
  automationChangeCursorsTable,
  automationRunsTable,
  automationTasksTable,
  automationWriteReceiptsTable,
  openSqliteAutomationStore
} from '@keeco/automation';
import {
  SqliteFileCatalog,
  fileCatalogTrashTable,
  fileCommandReceiptsTable,
  fileDirectoriesTable,
  filePlacementsTable
} from '@keeco/files';
import {
  boundedTestDatabase,
  dropTestSchema,
  migrateTestSchema
} from './helpers/bounded-test-database.js';
import { testDocumentContent } from './helpers/document-content.js';
import { ensureTestLocalOwner } from './helpers/local-owner.js';

import { openSqliteProjects } from '../packages/plugins/src/modules/sessions/service/src/projects-sqlite.js';
import {
  projectCommandsTable,
  projectSessionsTable,
  projectsTable
} from '../packages/plugins/src/modules/sessions/service/src/projects-store.js';
import {
  sessionAliasesTable,
  sessionControlsTable,
  sessionDelegationResourcesTable,
  sessionGoalsTable,
  sessionManagementCreationsTable,
  sessionMembershipsTable,
  sessionProjectionOffsetsTable,
  sessionSubmissionsTable
} from '../packages/plugins/src/modules/sessions/service/src/session-store.js';
import {
  modelVideoJobsTable,
  openSqliteVideoJobStore
} from '../packages/model-gateway/src/video/store.js';

const VIDEO_OWNERS = async () => [];

/** Every declared table with the opener that creates it on a SQLite host. */
export const declaredStores: readonly {
  tables: readonly TableDefinition[];
  open(db: SqliteDatabase): Promise<unknown>;
}[] = [
  {
    tables: [accountClaimPlansTable, accountClaimReceiptsTable],
    open: openSqliteAccountClaimStore
  },
  {
    tables: [accountMergePlansTable, accountMergeReceiptsTable, accountIdHistoryTable],
    open: (db) => openSqliteAccountMergeStore(db, async () => null)
  },
  {
    tables: [
      pairingInvitationsTable,
      trustClockTable,
      deviceConnectionsTable,
      deviceEndpointsTable,
      deviceAuthorizationCacheTable,
      outboundTargetCredentialsTable
    ],
    open: (db) => openSqliteDeviceTrustStore(db)
  },
  { tables: [agentRunToolApprovalsTable], open: (db) => SqliteRunStore.open(db) },
  {
    tables: [
      toolPermissionDecisionsTable,
      capabilityRunRefusalsTable,
      capabilityPermissionDecisionsTable,
      capabilityTaskDelegationsTable,
      accountCapabilitySettingsTable,
      accountCapabilitySettingEventsTable,
      capabilityAuthorizationRecordsTable
    ],
    open: async (db) => SqliteCapabilityPermissionStorage.open(db, await SqliteRunStore.open(db))
  },
  { tables: [agentSessionLogsTable, agentSessionEventsTable], open: migrateSessionLogs },
  { tables: [sessionDelegationCommandsTable], open: openSqliteDelegationCommands },
  { tables: [sessionMemoryTable], open: openSqliteSessionMemoryStore },
  {
    tables: [peerGrantsTable],
    open: (db) =>
      openSqlitePeerTrustStore(db, {
        activeKeyId: async () => 'unused',
        seal: async () => {
          throw new Error('unused');
        },
        unseal: async () => {
          throw new Error('unused');
        }
      })
  },
  {
    tables: [
      sessionsTable,
      sessionEventsTable,
      sessionInputsTable,
      sessionItemsTable,
      sessionDraftsTable,
      sessionDelegationsTable,
      sessionQuestionsTable
    ],
    open: async (db) => {
      await openSqliteSessionStore(db);
      await SqliteSessionDelegationStore.open(db);
      return new SqliteSessionPeerAccess(db).initialize();
    }
  },
  {
    tables: [syncHandoffLocalOwnersTable],
    // The owner rename runs on first use.
    open: async (db) => (await openSqliteHandoffStore(db)).localOwner('')
  },
  // The owner migration runs on first use.
  { tables: [accountConnectionsTable], open: (db) => openSqliteAccountConnections(db).list('') },
  {
    tables: [
      highlightsTable,
      highlightEvidenceItemsTable,
      highlightSuppressionsTable,
      highlightUserStateTable,
      highlightOpsTable,
      highlightProjectFeaturesTable
    ],
    open: async (db) => {
      // Withdrawal triggers sit on the session timeline.
      await openSqliteSessionStore(db);
      return openSqliteHighlights(db);
    }
  },
  {
    tables: [
      memoryRecordsTable,
      memoryVersionsTable,
      memoryCommandsTable,
      memoryHandoffStagingTable,
      memoryEntryVersionsTable
    ],
    open: (db) => openSqliteCoreMemory(db, async () => [])
  },
  {
    tables: [
      delegationInboxOrdersTable,
      delegationInboxWatermarksTable,
      delegationInboxRenewalsTable,
      delegationInboxCancellationsTable,
      delegationOutboxOrdersTable,
      delegationInitiatorSeqsTable,
      delegationUsageRecordsTable,
      delegationUnpricedCallsTable
    ],
    open: async (db) => {
      await openSqliteDelegationInboxStore(db, { captureUnknownCancellations: true });
      await openSqliteDelegationOutboxStore(db);
      return openSqliteDelegationUsageStore(db);
    }
  },
  {
    tables: [syncCursorsTable, syncTombstonesTable, syncPendingOpsTable, syncAuthorizationsTable],
    open: openSqliteSyncStateStore
  },
  { tables: [syncHandoffsTable], open: openSqliteHandoffStore },
  {
    tables: [sessionHandoffStagingTable],
    open: async (db) => {
      // The fences sit on the session tables and read the handoff ledger.
      await openSqliteSessionStore(db);
      await openSqliteHandoffStore(db);
      return migrateSqliteSessionHandoff(db);
    }
  },
  {
    tables: [
      sessionResourceLinksTable,
      artifactValidationsTable,
      artifactValidationDependenciesTable,
      sessionDeliveryClaimsTable,
      sessionDeliveryReceiptsTable,
      sessionDeliveryManifestsTable
    ],
    open: openSqliteSessionResourceStore
  },
  {
    tables: [akoSuitesTable, akoCandidatesTable, akoReportsTable, skillUpgradeRequestsTable],
    open: openSqliteAkoStore
  },
  { tables: [artifactsTable, artifactHandoffStagingTable], open: openSqliteArtifactMetaStore },
  { tables: [authorizationDecisionsTable], open: openSqliteAuthorizationAuditStore },
  { tables: [identityAuditLogTable], open: (db) => openSqliteIdentityStore(db) },
  {
    tables: [
      catalogItemsTable,
      catalogVersionsTable,
      catalogItemHeadsTable,
      catalogPublicationAdmissionsTable
    ],
    open: openSqliteAppStoreCatalog
  },
  {
    tables: [
      connectionProviderAppsTable,
      connectionExternalAccountsTable,
      connectionsTable,
      connectionAuthAttemptsTable,
      connectionPreferencesTable,
      connectionLegacyMigrationsTable
    ],
    open: openSqliteConnectionCoreStore
  },
  { tables: [connectionEgressAuditTable], open: openSqliteEgressAuditStore },
  {
    tables: [credentialRecordsTable],
    open: (db) => openSqliteCredentialStore(db, new SecretsBox({ masterKey: generateMasterKey() }))
  },
  { tables: [credentialReferencesTable], open: openSqliteAppStoreCredentialReferences },
  {
    tables: [asrSettingsTable, asrUserPreferencesTable],
    open: (db) =>
      openSqliteAsrStore(db, {
        seal: () => Promise.reject(new Error('unused')),
        unseal: () => Promise.reject(new Error('unused'))
      })
  },
  {
    tables: [
      skillsTable,
      skillRevisionsTable,
      skillRevisionRevocationsTable,
      skillDraftsTable,
      skillAssetsTable,
      skillOwnerStateTable
    ],
    open: openSqliteSkillStore
  },
  {
    tables: [
      dataGenerationsTable,
      dataHeadsTable,
      dataSessionSourcesTable,
      dataGenerationContentTable,
      dataGenerationRowsTable
    ],
    open: openSqliteDataRepository
  },
  { tables: [dataModelAdmissionsTable], open: (db) => openSqliteDataModelBudget(db) },
  {
    tables: [
      documentRevisionsTable,
      documentProposalsTable,
      documentReceiptsTable,
      documentIdentityBindingsTable,
      documentHandoffStagingTable
    ],
    open: (db) => new SqliteDocumentStore(db).initialize()
  },
  {
    tables: [
      fileDirectoriesTable,
      filePlacementsTable,
      fileCatalogTrashTable,
      fileCommandReceiptsTable
    ],
    open: (db) => SqliteFileCatalog.open(db, new SqliteDocumentStore(db, testDocumentContent(db)))
  },
  {
    tables: [documentCollaborationStatesTable],
    open: (db) =>
      openSqliteDocumentCollaboration(db, {
        readDocument: () => Promise.reject(new Error('unused'))
      })
  },
  { tables: [enterpriseAuthSettingsTable], open: openSqliteEnterpriseAuthStore },
  {
    tables: [sessionCreationsTable, sessionCreationTestsTable],
    open: openSqliteCreatorStore
  },
  {
    tables: [sessionOptimizationsTable, optimizationHoldoutUsesTable],
    open: openSqliteOptimizationStore
  },
  { tables: [feedbackRecordsTable], open: openSqliteReplyFeedbackStore },
  {
    tables: [sessionSurfacesTable, surfaceActionExecutionsTable, genuiSurfaceIdentitiesTable],
    open: openSqliteGenuiStore
  },
  { tables: [loginHostsTable, loginHostOauthSettingsTable], open: openSqliteLoginHostStore },
  {
    tables: [
      automationTasksTable,
      automationRunsTable,
      automationWriteReceiptsTable,
      automationChangeCursorsTable,
      automationCatchupInputsTable
    ],
    open: (db) => openSqliteAutomationStore(db)
  },
  { tables: [automationExecutionsTable], open: openSqliteAutomationExecutionRecords },
  { tables: ownerItemTables, open: (db) => openLocalOwnerItems(db) },
  {
    tables: [loginEventsTable, billingProviderBillsTable],
    open: async (db) => openSqliteAdminDirectory(db, await openSqliteMonthlyBudget(db))
  },
  {
    tables: [brandingProfilesTable, brandingAssetsTable, brandingAuditLogTable],
    open: openSqliteBranding
  },
  { tables: interactionStoreTables, open: openSqliteInteractionStore },
  { tables: [mcpInputDecisionsTable], open: openSqliteMcpInputDecisionStore },
  {
    tables: [
      mcpIntentsTable,
      mcpInstalledTenantsTable,
      mcpInstalledApprovalsTable,
      mcpInstalledBindingsTable
    ],
    open: openSqliteMcpIntentStore
  },
  {
    tables: [meetingAgendaSourcesTable, meetingAgendaEventsTable, meetingAgendaProjectsTable],
    open: openSqliteAgendaStore
  },
  { tables: [modelPublicationRevisionsTable], open: openSqliteModelPublicationRevisionStore },
  {
    tables: [
      modelProvidersTable,
      modelsTable,
      modelRoutesTable,
      gatewaySecurityPoliciesTable,
      modelListValuesTable,
      modelRouteComplianceTagsTable,
      modelGrantsTable,
      providerProtocolChecksTable,
      modelCatalogDefaultsTable,
      providerModelCapabilitiesTable,
      modelSourceEvidenceTable,
      modelSourceHeadsTable,
      modelDescriptorRevisionsTable
    ],
    open: (db) => openSqliteModelCatalogStore(db)
  },
  {
    tables: [
      compositionPublicationsTable,
      compositionArtifactPinsTable,
      compositionHeadsTable,
      compositionOwnersTable
    ],
    open: openSqliteCompositionPublicationStore
  },
  {
    tables: [
      sessionMeetingsTable,
      sessionMeetingCallsTable,
      sessionMeetingSourcesTable,
      sessionMeetingRevisionsTable
    ],
    open: createSqliteMeetingStore
  },
  {
    tables: [notificationsTable, notificationSystemDeliveryTable],
    open: openSqliteNotificationStore
  },
  { tables: [opsAuditTrailTable], open: openSqliteOpsStore },
  { tables: [globalTagsTable, tagsAuditLogTable], open: openSqliteTags },
  { tables: [pluginResourceDataRecordsTable], open: openSqliteExternalAppDataStorage },
  { tables: [resourceBudgetReservationsTable], open: openSqliteBudgetReservations },
  { tables: [skillHubContributionsTable], open: openSqliteHubContributionStore },
  { tables: [skillHubAcquisitionsTable, skillUseFactsTable], open: openSqliteSkillHubStore },
  { tables: [skillPublicationRevisionsTable], open: openSqliteSkillPublicationStore },
  {
    tables: [
      tenantQuotasTable,
      teamsTable,
      teamMembersTable,
      monthlyQuotasTable,
      monthlyQuotaReservationsTable,
      monthlyQuotaReservationSubjectsTable,
      billingCurrencyRatesTable,
      billingAccountSubjectsTable
    ],
    open: (db) => openSqliteMonthlyBudget(db)
  },
  {
    tables: [usageEventsTable, usageOutboxTable, usageRollupsTable],
    open: (db) => openSqliteUsageStore(db)
  },
  { tables: agentPlatformTables, open: openSqliteAgentPlatformTables },
  {
    tables: [standardSkillOwnersTable, ...standardPluginTables],
    open: async (db) => {
      // The run admission fence reads the plugin installations.
      await openSqliteStandardPluginStore(db, async (tenantId) => ({
        kind: 'enterprise',
        id: tenantId
      }));
      return openSqliteStandardSkillOwnerStore(db);
    }
  },
  { tables: [whiteboardsTable], open: openSqliteWhiteboardStore },
  { tables: [workflowExecutionsTable], open: openSqliteWorkflowExecutionStore },
  {
    tables: [
      workflowRuntimeWaitsTable,
      workflowEffectResolutionsTable,
      workflowEffectAttestationsTable
    ],
    open: openSqliteWorkflowInteractionStore
  },
  {
    tables: [
      projectsTable,
      projectCommandsTable,
      projectSessionsTable,
      sessionManagementCreationsTable,
      sessionAliasesTable,
      sessionControlsTable,
      sessionDelegationResourcesTable,
      sessionGoalsTable,
      sessionMembershipsTable,
      sessionProjectionOffsetsTable,
      sessionSubmissionsTable
    ],
    open: async (db) => {
      await openSqliteSessionStore(db);
      return openSqliteProjects(db);
    }
  },
  {
    tables: [modelVideoJobsTable],
    open: (db) => openSqliteVideoJobStore(db, VIDEO_OWNERS)
  }
];

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function mismatches(engine: StorageEngine): Promise<string[]> {
  const problems: string[] = [];
  for (const { tables } of declaredStores)
    for (const table of tables) problems.push(...(await schemaMismatches(engine, table)));
  return problems;
}

it('declares every table as the SQLite hosts store it, on a new host and a reopened one', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-schema-parity-'));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  for (const _open of ['new', 'reopened']) {
    const db = await SqliteDatabase.open(join(directory, 'keeco.sqlite3'));
    try {
      await ensureTestLocalOwner(db);
      for (const { open } of declaredStores) await open(db);
      expect(await mismatches(sqliteEngine(db))).toEqual([]);
    } finally {
      await db.close();
    }
  }
});

const databaseConfig = resolve('.local/test-database.yaml');

describe.skipIf(!existsSync(databaseConfig))('PostgreSQL', () => {
  it('declares every table as the Web host stores it', async () => {
    const fileConfig = await loadConfig(databaseConfig);
    if (!fileConfig.database) throw new Error('Integration database is not configured');
    const schema = `schema_parity_${newEntityId().replaceAll('-', '')}`;
    const pool = createPool(boundedTestDatabase(fileConfig.database, schema), () => {});
    cleanup.push(async () => {
      try {
        await dropTestSchema(pool, schema);
      } finally {
        await pool.end();
      }
    });
    await migrateTestSchema(pool, schema);
    expect(await mismatches(postgresEngine(pool))).toEqual([]);
  });
});
