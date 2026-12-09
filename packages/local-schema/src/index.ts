/**
 * The schema of the SQLite hosts (desktop and mobile), as `migrations/` is the
 * Web host's. A store package declares its tables and is written against
 * StorageEngine; the host applies the matching schema here before it builds
 * the store on `sqliteEngine`. An applied step is checksummed by domain and
 * version: never edit one, append the next version.
 */
export { applyCredentialsSchema } from './credentials.js';
export { applyMeetingAgendaSchema } from './meeting-agenda.js';
export { applyNotificationsSchema } from './notifications.js';
export { applyRunLedgerSchema } from './run-ledger.js';
export {
  DelegationStoreUnavailableError,
  applySessionDelegationSchema
} from './session-delegations.js';
export { applyWhiteboardSchema } from './whiteboard.js';
