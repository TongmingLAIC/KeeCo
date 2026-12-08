import { sqliteEngine } from '@keeco/storage/driver';
import {
  SqlSessionAdmission,
  type SessionAdmissionProjectPort,
  type SessionAdmissionRunPort
} from './admission-store.js';
import { peerAccessGuard } from './peer-access.js';

export type { SessionAdmissionProjectPort, SessionAdmissionRunPort } from './admission-store.js';

/** The desktop and mobile hosts' admission over their SQLite database. */
export class SqliteSessionAdmission extends SqlSessionAdmission {
  constructor(
    database: Parameters<typeof sqliteEngine>[0],
    runs: SessionAdmissionRunPort,
    project?: SessionAdmissionProjectPort
  ) {
    super(sqliteEngine(database), {
      runs,
      ...(project ? { project } : {}),
      peerGuard: peerAccessGuard,
      discussionDialect: 'sqlite'
    });
  }
}
