import type { Pool } from 'pg';
import type { Composition } from '../mount.js';

export interface WebResources {
  pool: Pool;
  composition: Pick<Composition, 'mount'>;
}
export type WebResource = (host: WebResources) => Promise<void>;
