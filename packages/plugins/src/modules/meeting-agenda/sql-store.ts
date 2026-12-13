import { StorageEngineError, defineTable, type StorageEngine } from '@keeco/storage/driver';
import type { AgendaEvent, AgendaSource } from '@keeco/contracts';
import type { AgendaRow } from './recurrence.js';
import {
  agendaWriteConflict,
  assertAgendaWriteIdentity,
  type AgendaSeriesWrite,
  type AgendaStore
} from './store.js';

export const meetingAgendaSourcesTable = defineTable({
  name: 'meeting_agenda_sources',
  columns: {
    id: { type: 'text', primaryKey: true },
    owner_id: { type: 'text' },
    body: { type: 'json' }
  },
  unique: [['owner_id', 'id']]
});

export const meetingAgendaEventsTable = defineTable({
  name: 'meeting_agenda_events',
  columns: {
    id: { type: 'text', primaryKey: true },
    owner_id: { type: 'text' },
    source_id: { type: 'text' },
    external_id: { type: 'text' },
    body: { type: 'json' }
  },
  unique: [['owner_id', 'source_id', 'external_id']]
});

export const meetingAgendaProjectsTable = defineTable({
  name: 'meeting_agenda_projects',
  columns: {
    owner_id: { type: 'text', primaryKey: true },
    project_id: { type: 'text' }
  },
  unique: [['project_id']]
});

const TABLES = ['meeting_agenda_sources', 'meeting_agenda_events', 'meeting_agenda_projects'];

/**
 * The agenda store of every host; the host supplies the engine. A host that
 * keeps the owner's own calendar asks for `personalCalendar`.
 */
export function createAgendaStore(
  engine: StorageEngine,
  options: { personalCalendar?: boolean } = {}
): AgendaStore {
  async function writeObserved(ownerId: string, source: AgendaSource, writes: AgendaSeriesWrite[]) {
    for (const { event, previous } of writes)
      assertAgendaWriteIdentity(event, { source, event: previous });
    try {
      await engine.transaction([
        {
          // Writing the unchanged source holds its row until the events commit,
          // so a concurrent change to the source is a conflict, never a lost fence.
          sql: 'UPDATE meeting_agenda_sources SET body=body WHERE owner_id=? AND id=? AND body=?',
          params: [ownerId, source.id, JSON.stringify(source)],
          expectRows: 1
        },
        ...writes.map(({ event, previous }) =>
          previous
            ? {
                sql: 'UPDATE meeting_agenda_events SET body=? WHERE owner_id=? AND id=? AND source_id=? AND external_id=? AND body=? RETURNING id',
                params: [
                  JSON.stringify(event),
                  ownerId,
                  event.id,
                  event.sourceId,
                  event.externalId,
                  JSON.stringify(previous)
                ],
                expectRows: 1
              }
            : {
                sql: 'INSERT INTO meeting_agenda_events(id,owner_id,source_id,external_id,body) VALUES(?,?,?,?,?) ON CONFLICT DO NOTHING RETURNING id',
                params: [
                  event.id,
                  ownerId,
                  event.sourceId,
                  event.externalId,
                  JSON.stringify(event)
                ],
                expectRows: 1
              }
        )
      ]);
    } catch (error) {
      if (error instanceof StorageEngineError && error.code === 'engine_expectation_failed')
        throw agendaWriteConflict();
      throw error;
    }
  }
  return {
    async health() {
      for (const table of TABLES) await engine.query(`SELECT 1 FROM ${table} LIMIT 0`);
    },
    coordinate: (ownerId, action) => engine.coordinate(`meeting-agenda:${ownerId}`, action),
    async projectId(ownerId) {
      const row = (
        await engine.query('SELECT project_id FROM meeting_agenda_projects WHERE owner_id=?', [
          ownerId
        ])
      ).rows[0];
      return row ? String(row['project_id']) : null;
    },
    async saveProjectId(ownerId, projectId) {
      await engine.query(
        'INSERT INTO meeting_agenda_projects(owner_id,project_id) VALUES(?,?) ON CONFLICT(owner_id) DO NOTHING',
        [ownerId, projectId]
      );
    },
    async sources(ownerId) {
      return (
        await engine.query('SELECT body FROM meeting_agenda_sources WHERE owner_id=? ORDER BY id', [
          ownerId
        ])
      ).rows.map((row) => JSON.parse(String(row['body'])) as AgendaSource);
    },
    async saveSource(ownerId, source) {
      const saved = await engine.query(
        `INSERT INTO meeting_agenda_sources(id,owner_id,body) VALUES(?,?,?)
        ON CONFLICT(id) DO UPDATE SET body=excluded.body
        WHERE meeting_agenda_sources.owner_id=excluded.owner_id RETURNING id`,
        [source.id, ownerId, JSON.stringify(source)]
      );
      if (saved.rows.length !== 1) throw agendaWriteConflict();
    },
    async events(ownerId) {
      return (
        await engine.query('SELECT body FROM meeting_agenda_events WHERE owner_id=? ORDER BY id', [
          ownerId
        ])
      ).rows.map((row) => JSON.parse(String(row['body'])) as AgendaRow);
    },
    ...(options.personalCalendar
      ? {
          async personalEventPair(ownerId: string, ids: readonly [string, string]) {
            const { rows } = await engine.query(
              `SELECT e.body AS event,s.body AS source FROM meeting_agenda_events e JOIN meeting_agenda_sources s
                 ON s.owner_id=e.owner_id AND s.id=e.source_id WHERE e.owner_id=? AND e.id IN (?,?)`,
              [ownerId, ...ids]
            );
            const sources = new Map<string, AgendaSource>();
            const events: AgendaEvent[] = [];
            for (const row of rows) {
              const source = JSON.parse(String(row['source'])) as AgendaSource;
              if (source.provider !== 'keeco') continue;
              sources.set(source.id, source);
              events.push(JSON.parse(String(row['event'])) as AgendaEvent);
            }
            return { events, sources: [...sources.values()] };
          },
          saveSeriesEvents: writeObserved
        }
      : {}),
    async saveEvent(ownerId, event, observed) {
      if (observed) {
        await writeObserved(ownerId, observed.source, [{ event, previous: observed.event }]);
        return;
      }
      const saved = await engine.query(
        `INSERT INTO meeting_agenda_events(id,owner_id,source_id,external_id,body) VALUES(?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET body=excluded.body
        WHERE meeting_agenda_events.owner_id=excluded.owner_id AND meeting_agenda_events.source_id=excluded.source_id
          AND meeting_agenda_events.external_id=excluded.external_id RETURNING id`,
        [event.id, ownerId, event.sourceId, event.externalId, JSON.stringify(event)]
      );
      if (saved.rows.length !== 1) throw agendaWriteConflict();
    }
  };
}
