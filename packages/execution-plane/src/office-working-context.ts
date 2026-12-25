import type { AgentContextContributor } from '@keeco/agent-context';
import {
  officeWorkingContext,
  officeWorkingResources,
  WORKING_DOCUMENTS
} from '@keeco/plugins/composition/libraries/documents/host/working-context';
import { authorizeOfficeUse } from '@keeco/plugins/composition/libraries/documents/session-authority';
import { readOfficeCollaborationVersions } from '@keeco/plugins/composition/libraries/documents/writing';
import { postgresEngine, type StorageEngine } from '@keeco/storage';
import type { Pool } from 'pg';
import { workingResourceSource, type WorkingResourcePorts } from './working-resources.js';

export interface OfficeWorkingPorts extends Omit<WorkingResourcePorts, 'authorize'> {
  readonly authorize: (
    invocation: Parameters<typeof authorizeOfficeUse>[1]
  ) => ReturnType<typeof authorizeOfficeUse>;
}

type Context = Parameters<typeof officeWorkingContext>[0];

export const officeWorkingResourceSource = (engine: StorageEngine, ports: OfficeWorkingPorts) =>
  officeWorkingResources(workingResourceSource(engine, WORKING_DOCUMENTS, ports));

/** The Office working resources of a Run, on the host's engine. */
export function createOfficeWorkingResourceContributor(
  engine: StorageEngine,
  runs: Context['runs'],
  documents: Context['documents'],
  ports: OfficeWorkingPorts,
  history?: Context['history']
): AgentContextContributor {
  return officeWorkingContext({
    runs,
    documents,
    history,
    current: officeWorkingResourceSource(engine, ports),
    versions: (...query) => readOfficeCollaborationVersions(engine, ...query),
    ...ports
  });
}

const pgOffice = (pool: Pool): OfficeWorkingPorts => ({
  authorize: (invocation) =>
    authorizeOfficeUse(postgresEngine(pool, { detached: true }), invocation)
});

export const pgOfficeWorkingResourceSource = (pool: Pool) =>
  officeWorkingResourceSource(postgresEngine(pool), pgOffice(pool));

export const createPgOfficeWorkingResourceContributor = (
  pool: Pool,
  runs: Context['runs'],
  documents: Context['documents'],
  history?: Context['history']
): AgentContextContributor =>
  createOfficeWorkingResourceContributor(
    postgresEngine(pool),
    runs,
    documents,
    pgOffice(pool),
    history
  );
