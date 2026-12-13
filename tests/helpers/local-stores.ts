import {
  SqlCredentialStore,
  type CredentialCommitChecks,
  type CredentialSecretsSource
} from '@keeco/credentials';
import { SqlCreatorStore } from '@keeco/creator-runtime';
import { SqlCreatorTestLedger } from '@keeco/execution-plane';
import { SqlGenuiStore } from '@keeco/genui';
import {
  applyAkoSchema,
  applyCreatorSchema,
  applyCredentialsSchema,
  applyDataModelBudgetSchema,
  applyGenuiSchema,
  applyMeetingAgendaSchema,
  applyModelPublicationRevisionSchema,
  applyNotificationsSchema,
  applyOptimizationSchema,
  applySessionDelegationSchema,
  applySkillHubContributionSchema,
  applySkillHubSchema,
  applySkillPublicationSchema,
  applyWhiteboardSchema,
  applyCoreMemorySchema,
  applyMeetingSchema,
  applyDataSchema,
  applyDataDeliverySchema,
  applyOfficeTemplateSchema
} from '@keeco/local-schema';
import { SqlModelPublicationRevisionStore } from '@keeco/model-gateway';
import { SqlOptimizationStore } from '@keeco/optimization-runtime';
import {
  DataAnswerLedger,
  DataModelBudget,
  DataPublications,
  DataSemanticIndex,
  DataSettingsStore,
  SqlDataRepository,
  UnifiedDataStore
} from '@keeco/plugins/data';
import { SqlAkoStore } from '@keeco/plugins/skills';
import { SqlHubContributionStore, SqlSkillHubStore, SqlSkillPublicationStore } from '@keeco/skills';
import { createAgendaStore, type AgendaStore } from '@keeco/plugins/agenda';
import { SqlNotificationStore } from '@keeco/plugins/notifications';
import { createWhiteboardStore, type WhiteboardStore } from '@keeco/plugins/whiteboard';
import {
  LocalSessionAdmission,
  SqlAdmissionRunPort,
  SqlSessionDelegationStore,
  sqliteProjects,
  type ProjectsSqliteDatabase,
  type SessionAdmissionProjectPort,
  type SessionAdmissionRunPort
} from '@keeco/session';
import { sqliteEngine, type SqliteDriverPort } from '@keeco/storage/driver';
import { localOfficeTemplateCatalog } from '../../packages/plugins/src/modules/office/template-catalog.js';
import { createMeetingStore, interruptLocalMeetings } from '@keeco/plugins/meeting';
import { CallGate, localCoreMemory } from '@keeco/plugins/memory';

export async function openSqliteCredentialStore(
  db: SqliteDriverPort,
  source: CredentialSecretsSource,
  checks?: CredentialCommitChecks
): Promise<SqlCredentialStore> {
  await applyCredentialsSchema(db);
  return new SqlCredentialStore(sqliteEngine(db), source, checks);
}

export async function openSqliteNotificationStore(
  db: SqliteDriverPort
): Promise<SqlNotificationStore> {
  await applyNotificationsSchema(db);
  return new SqlNotificationStore(sqliteEngine(db));
}

export async function openSqliteAgendaStore(db: SqliteDriverPort): Promise<AgendaStore> {
  await applyMeetingAgendaSchema(db);
  return createAgendaStore(sqliteEngine(db), { personalCalendar: true });
}

export async function openSqliteWhiteboardStore(db: SqliteDriverPort): Promise<WhiteboardStore> {
  await applyWhiteboardSchema(db);
  return createWhiteboardStore(sqliteEngine(db));
}

export function localAdmissionRunPort(db: SqliteDriverPort): SqlAdmissionRunPort {
  return new SqlAdmissionRunPort(sqliteEngine(db));
}

export function localSessionAdmission(
  db: SqliteDriverPort,
  runs: SessionAdmissionRunPort,
  project?: SessionAdmissionProjectPort
): LocalSessionAdmission {
  return new LocalSessionAdmission(sqliteEngine(db), runs, project);
}

/** The store alone; apply `applySessionDelegationSchema` before using it. */
export function localSessionDelegations(db: ProjectsSqliteDatabase): SqlSessionDelegationStore {
  return new SqlSessionDelegationStore(sqliteEngine(db), sqliteProjects(db).sessionGate());
}

export async function openLocalSessionDelegations(
  db: ProjectsSqliteDatabase
): Promise<SqlSessionDelegationStore> {
  await applySessionDelegationSchema(db);
  return localSessionDelegations(db);
}

export async function openSqliteAkoStore(db: SqliteDriverPort): Promise<SqlAkoStore> {
  await applyAkoSchema(db);
  return new SqlAkoStore(sqliteEngine(db));
}

export async function openSqliteCreatorStore(
  db: SqliteDriverPort
): Promise<{ jobs: SqlCreatorStore; tests: SqlCreatorTestLedger }> {
  await applyCreatorSchema(db);
  const engine = sqliteEngine(db);
  return { jobs: new SqlCreatorStore(engine), tests: new SqlCreatorTestLedger(engine) };
}

export async function openSqliteOptimizationStore(
  db: SqliteDriverPort
): Promise<SqlOptimizationStore> {
  await applyOptimizationSchema(db);
  return new SqlOptimizationStore(sqliteEngine(db));
}

export async function openSqliteModelPublicationRevisionStore(
  db: SqliteDriverPort
): Promise<SqlModelPublicationRevisionStore> {
  await applyModelPublicationRevisionSchema(db);
  return new SqlModelPublicationRevisionStore(sqliteEngine(db));
}

export async function openSqliteDataModelBudget(
  db: SqliteDriverPort,
  limits?: ConstructorParameters<typeof DataModelBudget>[1]
): Promise<DataModelBudget> {
  await applyDataModelBudgetSchema(db);
  return new DataModelBudget(sqliteEngine(db), limits);
}

export async function openSqliteGenuiStore(db: SqliteDriverPort): Promise<SqlGenuiStore> {
  await applyGenuiSchema(db);
  return new SqlGenuiStore(sqliteEngine(db));
}

export async function openSqliteHubContributionStore(
  db: SqliteDriverPort
): Promise<SqlHubContributionStore> {
  await applySkillHubContributionSchema(db);
  return new SqlHubContributionStore(sqliteEngine(db));
}

export async function openSqliteSkillHubStore(db: SqliteDriverPort): Promise<SqlSkillHubStore> {
  await applySkillHubSchema(db);
  return new SqlSkillHubStore(sqliteEngine(db));
}

export async function openSqliteSkillPublicationStore(
  db: SqliteDriverPort
): Promise<SqlSkillPublicationStore> {
  await applySkillPublicationSchema(db);
  return new SqlSkillPublicationStore(sqliteEngine(db));
}

export async function createSqliteMeetingStore(
  db: SqliteDriverPort
): Promise<ReturnType<typeof createMeetingStore>> {
  await applyMeetingSchema(db);
  await interruptLocalMeetings(sqliteEngine(db));
  return createMeetingStore(sqliteEngine(db));
}

export async function openSqliteCoreMemory<Actor>(
  db: SqliteDriverPort,
  authority: Parameters<typeof localCoreMemory<Actor>>[1]
): Promise<ReturnType<typeof localCoreMemory<Actor>>> {
  await applyCoreMemorySchema(db);
  return localCoreMemory(sqliteEngine(db), authority, new CallGate());
}

export async function openSqliteDataRepository(db: SqliteDriverPort): Promise<SqlDataRepository> {
  await applyDataSchema(db);
  return new SqlDataRepository(sqliteEngine(db));
}

export async function openUnifiedDataStore(
  db: SqliteDriverPort,
  ...owners: [
    ConstructorParameters<typeof UnifiedDataStore>[1],
    ConstructorParameters<typeof UnifiedDataStore>[2],
    ConstructorParameters<typeof UnifiedDataStore>[3]
  ]
): Promise<UnifiedDataStore> {
  return new UnifiedDataStore(await openSqliteDataRepository(db), ...owners);
}

export async function openDataPublications(
  db: ConstructorParameters<typeof DataPublications>[0],
  data: UnifiedDataStore,
  archives?: ConstructorParameters<typeof DataPublications>[2]
): Promise<DataPublications> {
  await applyDataSchema(db);
  return new DataPublications(db, data, archives);
}

export async function openDataSemanticIndex(
  db: ConstructorParameters<typeof DataSemanticIndex>[0]
): Promise<DataSemanticIndex> {
  await applyDataSchema(db);
  return new DataSemanticIndex(db);
}

export async function openDataSettingsStore(
  db: ConstructorParameters<typeof DataSettingsStore>[0]
): Promise<DataSettingsStore> {
  await applyDataSchema(db);
  return new DataSettingsStore(db);
}

export async function openDataAnswerLedger(
  db: ConstructorParameters<typeof DataAnswerLedger>[0]
): Promise<DataAnswerLedger> {
  await applyDataDeliverySchema(db);
  return new DataAnswerLedger(db);
}

export async function sqliteOfficeTemplateCatalog(
  ...args: Parameters<typeof localOfficeTemplateCatalog>
): Promise<ReturnType<typeof localOfficeTemplateCatalog>> {
  await applyOfficeTemplateSchema(args[0]);
  return localOfficeTemplateCatalog(...args);
}
