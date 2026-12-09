import {
  SqlCredentialStore,
  type CredentialCommitChecks,
  type CredentialSecretsSource
} from '@keeco/credentials';
import {
  applyCredentialsSchema,
  applyMeetingAgendaSchema,
  applyNotificationsSchema,
  applyWhiteboardSchema
} from '@keeco/local-schema';
import { createAgendaStore, type AgendaStore } from '@keeco/plugins/agenda';
import { SqlNotificationStore } from '@keeco/plugins/notifications';
import { createWhiteboardStore, type WhiteboardStore } from '@keeco/plugins/whiteboard';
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
