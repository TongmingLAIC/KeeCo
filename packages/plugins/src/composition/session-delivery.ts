import type { RunRecord, RunStore } from '@keeco/agent-runtime';
import type { StorageEngine } from '@keeco/storage/driver';
import contributions from './bindings/session.delivery.js';

export interface OpenDelivery {
  readonly subject: string;
  readonly revision: string;
  readonly text: string;
}
export type DeliveryCheck = (run: RunRecord) => Promise<readonly OpenDelivery[]>;
type Runs = Pick<RunStore, 'getRun' | 'listNativeToolResults'>;
export type DeliveryProvider = (runs: Runs, engine: StorageEngine) => DeliveryCheck;

const providers: readonly DeliveryProvider[] = contributions;
export function sessionDeliveryChecks(runs: () => Runs, engine: StorageEngine): DeliveryCheck[] {
  return providers.map((provider) => (run) => provider(runs(), engine)(run));
}
