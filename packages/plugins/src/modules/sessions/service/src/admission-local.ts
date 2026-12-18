import type { StorageEngine } from '@keeco/storage/driver';
import {
  SqlSessionAdmission,
  type SessionAdmissionProjectPort,
  type SessionAdmissionRunPort
} from './admission-store.js';
import { peerAccessGuard } from './peer-access.js';

/** The admission of a personal host (desktop or mobile), whose peers are fenced by its access guard. */
export class LocalSessionAdmission extends SqlSessionAdmission {
  constructor(
    engine: StorageEngine,
    runs: SessionAdmissionRunPort,
    project?: SessionAdmissionProjectPort,
    options: { ignoreAttachedNotes?: boolean } = {}
  ) {
    super(engine, {
      runs,
      ignoreAttachedNotes: options.ignoreAttachedNotes ?? false,
      ...(project ? { project } : {}),
      peerGuard: peerAccessGuard,
      discussionDialect: 'sqlite'
    });
  }
}
