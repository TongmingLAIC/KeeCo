import {
  SqlCredentialStore,
  type CredentialCommitChecks,
  type CredentialSecretsSource
} from '@keeco/credentials';
import {
  applyCredentialsSchema,
  applySessionDelegationSchema,
  applyMeetingAgendaSchema,
  applyNotificationsSchema,
  applyWhiteboardSchema
} from '@keeco/local-schema';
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
