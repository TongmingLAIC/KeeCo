import type { PersonalDataOwner } from '@keeco/identity/portable';
import type { SessionSqlStatement } from '../sqlite.js';
import type { HandoffRecord, HandoffStore } from './handoff.js';
import type { SyncResourceKind } from './types.js';

/** Verified receiving-host identity; never copied from a source snapshot. */
export type HandoffLocalOwner = PersonalDataOwner & {
  transferId: string;
  tenantId: string;
  userId: string;
  pairingId: string;
  grantId: string;
  role: 'source' | 'target';
};

/** Statements belong to the resource owner's storage dialect and commit with the authority CAS. */
export interface HandoffResourceOwner {
  coordinate<T>(record: HandoffRecord, work: () => Promise<T>): Promise<T>;
  activation(record: HandoffRecord): Promise<SessionSqlStatement[]>;
}

export interface OwnedHandoffStore extends HandoffStore {
  bindResourceOwner(owner: HandoffResourceOwner, kind?: SyncResourceKind): void;
  bindLocalOwner(owner: HandoffLocalOwner): Promise<void>;
  localOwner(transferId: string): Promise<HandoffLocalOwner | null>;
  localResource(
    tenantId: string,
    userId: string,
    kind: SyncResourceKind,
    id: string
  ): Promise<
    {
      record: HandoffRecord;
      owner: HandoffLocalOwner;
    }[]
  >;
  /** The ids among `ids` that have any local handoff binding for this owner. */
  localResourceIds(
    tenantId: string,
    userId: string,
    kind: SyncResourceKind,
    ids: readonly string[]
  ): Promise<ReadonlySet<string>>;
  create(record: HandoffRecord, owner?: HandoffLocalOwner): Promise<'created' | 'exists'>;
}
