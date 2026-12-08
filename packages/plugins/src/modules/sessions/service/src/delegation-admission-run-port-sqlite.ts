import { sqliteEngine } from '@keeco/storage/driver';
import { SqlAdmissionRunPort } from './delegation-admission-run-port.js';

/** The desktop and mobile hosts' admission run port. */
export class SqliteAdmissionRunPort extends SqlAdmissionRunPort {
  constructor(database: Parameters<typeof sqliteEngine>[0]) {
    super(sqliteEngine(database));
  }
}
