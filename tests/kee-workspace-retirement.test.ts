import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { retireKeeWorkspace } from '../apps/api/src/kee-workspace-retirement.js';

const workspaceSteps: { script?: true; sql: string }[] = [
  {
    script: true,
    sql: `
      CREATE TABLE kee_inbox(
        owner_id TEXT NOT NULL REFERENCES host_owners(owner_id), session_id TEXT NOT NULL,
        decision_id TEXT NOT NULL, decision_input TEXT NOT NULL, input_id TEXT NOT NULL,
        prior_id TEXT, event_id TEXT NOT NULL, state TEXT NOT NULL, occurred_at INTEGER NOT NULL,
        report TEXT, attempt TEXT, PRIMARY KEY(owner_id,session_id,input_id), UNIQUE(owner_id,event_id));
      CREATE INDEX kee_inbox_pending ON kee_inbox(state,occurred_at);
      CREATE INDEX kee_inbox_session ON kee_inbox(owner_id,session_id,occurred_at);
      CREATE TRIGGER kee_receive_decision AFTER INSERT ON highlights
        WHEN NEW.facts->>'type'='decision' AND NEW.facts->>'$.scope.kind'='session'
        AND NEW.facts->>'$.source.kind'='session_item'
      BEGIN
        INSERT OR IGNORE INTO kee_inbox(owner_id,session_id,decision_id,decision_input,input_id,event_id,state,occurred_at)
        SELECT o.owner_id,e.session_id,NEW.id,i.id,i.id,NEW.id,'received',CAST(unixepoch('subsec')*1000 AS INTEGER)
        FROM host_owners o JOIN session_events e ON e.session_id=NEW.facts->>'$.scope.id'
        JOIN session_inputs i ON i.session_id=e.session_id AND i.id=e.payload->>'inputId'
        WHERE o.owner_user_id=NEW.actor_id AND o.tenant_id=NEW.tenant_id AND i.tenant_id=o.tenant_id
        AND e.item_id=NEW.facts->>'$.source.id' AND e.type='input.accepted' AND e.source_kind='session'
        AND e.source_id=e.session_id AND e.actor_type='human' AND e.actor_id=o.owner_user_id
        AND i.kind='context' AND i.status='attached' AND e.payload->'discussionAuthor'->>'id'=e.actor_id;
      END;
      CREATE TRIGGER kee_receive_correction AFTER INSERT ON session_events
        WHEN NEW.type='input.accepted' AND NEW.source_kind='session' AND NEW.source_id=NEW.session_id
        AND NEW.actor_type='human' AND NEW.payload->'discussionRelation'->>'kind'='correction'
      BEGIN
        INSERT OR IGNORE INTO kee_inbox(owner_id,session_id,decision_id,decision_input,input_id,prior_id,event_id,state,occurred_at)
        SELECT k.owner_id,k.session_id,k.decision_id,k.decision_input,NEW.payload->>'inputId',k.input_id,
          NEW.payload->>'inputId','pending',NEW.occurred_at FROM kee_inbox k
        JOIN host_owners o ON o.owner_id=k.owner_id AND o.owner_user_id=NEW.actor_id
        JOIN highlights h ON h.id=k.decision_id AND h.facts->>'status'='active'
        WHERE k.session_id=NEW.session_id AND k.input_id=NEW.payload->'discussionRelation'->>'inputId';
      END;
    `
  },
  {
    script: true,
    sql: `
        CREATE TRIGGER kee_receive_restored_decision AFTER INSERT ON highlight_ops WHEN NEW.op='restore'
        BEGIN
          INSERT OR IGNORE INTO kee_inbox(owner_id,session_id,decision_id,decision_input,input_id,event_id,state,occurred_at)
          SELECT o.owner_id,e.session_id,h.id,i.id,i.id,h.id,'received',NEW.created_at
          FROM highlights h JOIN host_owners o ON o.owner_user_id=h.actor_id AND o.tenant_id=h.tenant_id
          JOIN session_events e ON e.session_id=h.facts->>'$.scope.id' AND e.item_id=h.facts->>'$.source.id'
          JOIN session_inputs i ON i.session_id=e.session_id AND i.id=e.payload->>'inputId' AND i.tenant_id=o.tenant_id
          WHERE h.id=NEW.highlight_id AND h.actor_id=NEW.actor_id AND h.facts->>'type'='decision'
            AND h.facts->>'status'='active' AND h.facts->>'$.scope.kind'='session'
            AND h.facts->>'$.source.kind'='session_item' AND e.type='input.accepted' AND e.source_kind='session'
            AND e.source_id=e.session_id AND e.actor_type='human' AND e.actor_id=o.owner_user_id
            AND i.kind='context' AND i.status='attached' AND e.payload->'discussionAuthor'->>'id'=e.actor_id;
        END;
      `
  },
  {
    script: true,
    sql: `
        CREATE TABLE kee_processing_attempts(
          attempt TEXT PRIMARY KEY, owner_id TEXT NOT NULL, event_id TEXT NOT NULL, state TEXT NOT NULL,
          FOREIGN KEY(owner_id,event_id) REFERENCES kee_inbox(owner_id,event_id));
        INSERT INTO kee_processing_attempts SELECT attempt,owner_id,event_id,state FROM kee_inbox WHERE attempt IS NOT NULL;
        CREATE TRIGGER kee_record_attempt AFTER UPDATE OF state,attempt ON kee_inbox WHEN NEW.attempt IS NOT NULL
        BEGIN
          INSERT INTO kee_processing_attempts VALUES(NEW.attempt,NEW.owner_id,NEW.event_id,NEW.state)
          ON CONFLICT(attempt) DO UPDATE SET state=excluded.state;
        END;
      `
  },
  {
    script: true,
    sql: `
        ALTER TABLE kee_inbox RENAME COLUMN input_id TO delivery_key;
        ALTER TABLE kee_inbox ADD COLUMN observation_revision TEXT;
        CREATE TABLE kee_attention(
          owner_id TEXT NOT NULL,session_id TEXT NOT NULL,decision_id TEXT NOT NULL,
          revision TEXT NOT NULL,guidance TEXT NOT NULL,PRIMARY KEY(owner_id,session_id),
          FOREIGN KEY(owner_id,decision_id) REFERENCES kee_inbox(owner_id,event_id));
        CREATE INDEX kee_decision_chain ON kee_inbox(owner_id,session_id,decision_id) WHERE observation_revision IS NULL;
        CREATE TRIGGER kee_stop_dismissed_attention AFTER UPDATE OF facts ON highlights
          WHEN NEW.facts->>'status'!='active'
        BEGIN
          DELETE FROM kee_attention WHERE decision_id=NEW.id;
        END;
        CREATE TRIGGER kee_observe_note AFTER INSERT ON session_events
          WHEN NEW.type='input.accepted' AND NEW.source_kind='session' AND NEW.source_id=NEW.session_id
          AND NEW.audience='members' AND NEW.actor_type='human'
          AND NEW.payload->'discussionAuthor'->>'id'=NEW.actor_id
          AND NEW.payload->'discussionRelation'->>'kind' IS NULL
        BEGIN
          INSERT OR IGNORE INTO kee_inbox(owner_id,session_id,decision_id,decision_input,delivery_key,
              prior_id,event_id,state,occurred_at,observation_revision)
          SELECT a.owner_id,a.session_id,a.decision_id,k.decision_input,NEW.source_event_id,
                 k.delivery_key,i.id,'pending',NEW.occurred_at,a.revision
          FROM kee_attention a JOIN host_owners o ON o.owner_id=a.owner_id AND o.owner_user_id=NEW.actor_id
          JOIN sessions s ON s.id=a.session_id AND s.tenant_id=o.tenant_id AND s.lifecycle='open' AND NOT s.dispatch_paused
          JOIN session_inputs i ON i.id=NEW.payload->>'inputId' AND i.session_id=s.id AND i.tenant_id=s.tenant_id
             AND i.actor_id=NEW.actor_id AND i.actor_type='human' AND i.kind='context' AND i.status='attached'
          JOIN kee_inbox k ON k.owner_id=a.owner_id AND k.session_id=a.session_id AND k.decision_id=a.decision_id
             AND k.observation_revision IS NULL
          JOIN session_inputs prev ON prev.session_id=s.id AND prev.id=k.delivery_key
          WHERE a.session_id=NEW.session_id AND NEW.source_event_id='input:'||i.id||':accepted'
          ORDER BY prev.input_seq DESC LIMIT 1;
        END;
      `
  },
  {
    script: true,
    sql: `
        CREATE TABLE kee_stopped_attention (
          owner_id TEXT NOT NULL REFERENCES host_owners(owner_id), session_id TEXT NOT NULL,
          revision TEXT NOT NULL, PRIMARY KEY(owner_id,session_id));
        CREATE TRIGGER kee_close_attention_version AFTER DELETE ON kee_attention
        BEGIN
          INSERT INTO kee_stopped_attention(owner_id,session_id,revision) VALUES(OLD.owner_id,OLD.session_id,OLD.revision)
          ON CONFLICT(owner_id,session_id) DO UPDATE SET revision=excluded.revision;
        END;
      `
  },
  {
    script: true,
    sql: `
        ALTER TABLE kee_inbox ADD COLUMN review_of TEXT;
        ALTER TABLE kee_inbox ADD COLUMN review_input TEXT;
        CREATE UNIQUE INDEX kee_review_sources ON kee_inbox(owner_id,review_of,prior_id,review_input)
          WHERE review_of IS NOT NULL;
        CREATE TABLE kee_review_wake(owner_id TEXT NOT NULL,session_id TEXT NOT NULL,revision TEXT NOT NULL,
          signal_id TEXT NOT NULL,occurred_at INTEGER NOT NULL,PRIMARY KEY(owner_id,session_id));
        CREATE TRIGGER kee_reconsider_sources AFTER INSERT ON session_events
          WHEN NEW.type='input.accepted' AND NEW.source_kind='session' AND NEW.source_id=NEW.session_id
            AND NEW.audience='members' AND NEW.actor_type='human'
            AND NEW.payload->'discussionAuthor'->>'id'=NEW.actor_id
            AND NEW.payload->'discussionRelation'->>'kind'='correction'
            AND NEW.source_event_id='input:'|| (NEW.payload->>'inputId') || ':accepted'
        BEGIN
          INSERT INTO kee_review_wake(owner_id,session_id,revision,signal_id,occurred_at)
          SELECT a.owner_id,a.session_id,a.revision,NEW.event_id,NEW.occurred_at
          FROM kee_attention a JOIN host_owners o ON o.owner_id=a.owner_id AND o.owner_user_id=NEW.actor_id
          WHERE a.session_id=NEW.session_id
          ON CONFLICT(owner_id,session_id) DO UPDATE SET revision=excluded.revision,
            signal_id=excluded.signal_id,occurred_at=excluded.occurred_at;
        END;
      `
  },
  {
    sql: `CREATE TABLE kee_method_adoptions(
        revision TEXT PRIMARY KEY, owner_id TEXT NOT NULL,session_id TEXT NOT NULL,decision_id TEXT NOT NULL,
        review_id TEXT NOT NULL,actor_id TEXT NOT NULL,guidance TEXT NOT NULL,adopted_at INTEGER NOT NULL,
        FOREIGN KEY(owner_id,review_id) REFERENCES kee_inbox(owner_id,event_id));`
  },
  {
    script: true,
    sql: `CREATE TABLE kee_subjects(owner_id TEXT PRIMARY KEY REFERENCES host_owners(owner_id),id TEXT NOT NULL UNIQUE);
        CREATE TABLE kee_read_authorities(
          attempt TEXT PRIMARY KEY REFERENCES kee_processing_attempts(attempt),
          subject_id TEXT NOT NULL REFERENCES kee_subjects(id),represented_user TEXT NOT NULL,
          authority_kind TEXT NOT NULL CHECK(authority_kind IN ('attention','decision')),authority_id TEXT NOT NULL);`
  },
  {
    script: true,
    sql: `ALTER TABLE kee_attention ADD COLUMN read_mode TEXT NOT NULL DEFAULT 'represent-owner' CHECK(read_mode IN ('self','represent-owner'));
      ALTER TABLE kee_inbox ADD COLUMN read_mode TEXT NOT NULL DEFAULT 'represent-owner' CHECK(read_mode IN ('self','represent-owner'));
      ALTER TABLE kee_inbox ADD COLUMN focus_revision TEXT;
      CREATE TRIGGER kee_bind_event_identity AFTER INSERT ON kee_inbox WHEN NEW.prior_id IS NOT NULL
      BEGIN
        UPDATE kee_inbox SET (read_mode,focus_revision)=(
          SELECT a.read_mode,a.revision FROM kee_attention a WHERE a.owner_id=NEW.owner_id AND a.session_id=NEW.session_id AND a.decision_id=NEW.decision_id)
        WHERE owner_id=NEW.owner_id AND event_id=NEW.event_id AND EXISTS(
          SELECT 1 FROM kee_attention a WHERE a.owner_id=NEW.owner_id AND a.session_id=NEW.session_id AND a.decision_id=NEW.decision_id);
      END;
      ALTER TABLE kee_read_authorities RENAME TO kee_read_authorities_v8;
      CREATE TABLE kee_read_authorities(
        attempt TEXT PRIMARY KEY REFERENCES kee_processing_attempts(attempt),
        subject_id TEXT NOT NULL REFERENCES kee_subjects(id), represented_user TEXT,
        authority_kind TEXT NOT NULL,authority_id TEXT NOT NULL,membership_revision INTEGER,
        CHECK((authority_kind='membership' AND represented_user IS NULL AND membership_revision IS NOT NULL) OR
          (authority_kind IN ('attention','decision') AND represented_user IS NOT NULL AND membership_revision IS NULL)));
      INSERT INTO kee_read_authorities SELECT attempt,subject_id,represented_user,authority_kind,authority_id,NULL FROM kee_read_authorities_v8;
      DROP TABLE kee_read_authorities_v8;`
  },
  {
    script: true,
    sql: `ALTER TABLE kee_read_authorities ADD COLUMN observed_at INTEGER;
        CREATE TRIGGER kee_observation_time AFTER INSERT ON kee_read_authorities BEGIN
          UPDATE kee_read_authorities SET observed_at=CAST(unixepoch('subsec')*1000 AS INTEGER) WHERE attempt=NEW.attempt;
        END;`
  },
  {
    script: true,
    sql: `
      ALTER TABLE kee_attention ADD COLUMN instruction_grant TEXT;
      ALTER TABLE kee_read_authorities ADD COLUMN instruction_revision TEXT;
      CREATE TABLE kee_instruction_grants(revision TEXT PRIMARY KEY,binding TEXT NOT NULL);
      CREATE TRIGGER kee_instruction_grant_insert AFTER INSERT ON kee_attention WHEN NEW.instruction_grant IS NOT NULL BEGIN
        INSERT OR IGNORE INTO kee_instruction_grants VALUES(NEW.revision,NEW.instruction_grant); END;
      CREATE TRIGGER kee_instruction_grant_update AFTER UPDATE ON kee_attention WHEN NEW.instruction_grant IS NOT NULL BEGIN
        INSERT OR IGNORE INTO kee_instruction_grants VALUES(NEW.revision,NEW.instruction_grant); END;
    `
  },
  {
    script: true,
    sql: `CREATE TABLE kee_deliveries(
      attempt TEXT PRIMARY KEY REFERENCES kee_processing_attempts(attempt),delivery TEXT NOT NULL);
      INSERT INTO kee_deliveries SELECT attempt,json_extract(report,'$.delivery') FROM kee_inbox
        WHERE state='participated' AND attempt IS NOT NULL AND json_type(report,'$.delivery')='object';
      CREATE TRIGGER kee_record_delivery AFTER UPDATE OF report ON kee_inbox
        WHEN NEW.state='participated' AND NEW.attempt IS NOT NULL AND json_type(NEW.report,'$.delivery')='object'
        BEGIN INSERT OR IGNORE INTO kee_deliveries VALUES(NEW.attempt,json_extract(NEW.report,'$.delivery')); END;`
  }
];

const conversationSteps = [
  {
    script: true as const,
    sql: `
    CREATE TABLE kee_conversation_authorities(run_id TEXT PRIMARY KEY,subject_id TEXT NOT NULL REFERENCES kee_subjects(id),
      owner_id TEXT NOT NULL,input_id TEXT NOT NULL,represented_user TEXT NOT NULL,binding TEXT NOT NULL,peer_grant TEXT);
    CREATE TRIGGER kee_bind_conversation_run AFTER INSERT ON agent_runs
      WHEN NEW.run_role='root' AND NEW.authority='personal-local' AND NEW.composition_publication_id IS NULL BEGIN
      INSERT INTO kee_conversation_authorities
      SELECT NEW.id,k.id,o.owner_id,i.id,o.owner_user_id,i.authority_ceiling->>'$.executionBinding.bindingId',i.authority_ceiling->>'$.peerAccess.grantId'
      FROM session_aliases a JOIN host_owners o ON o.owner_id=a.source_id AND o.tenant_id=a.tenant_id
      JOIN kee_subjects k ON k.owner_id=o.owner_id
      JOIN session_inputs i ON i.session_id=a.session_id AND i.tenant_id=o.tenant_id AND NEW.idempotency_key='session-input:'||i.id
      WHERE NEW.session_id=a.session_id AND a.source_kind='personal-companion' AND NEW.tenant_id=o.tenant_id
      AND NEW.input->>'$.principal.subject.kind'='user' AND NEW.input->>'$.principal.subject.id'=o.owner_user_id
      AND i.authority_ceiling->>'$.executionBinding.principal.subject.id'=o.owner_user_id
      AND i.authority_ceiling->>'$.executionBinding.agent' IS NULL AND i.authority_ceiling->>'$.executionBinding.bindingId' IS NOT NULL
      AND ((i.actor_type='human' AND i.actor_id=o.owner_user_id) OR (i.actor_type='service' AND i.actor_id=a.session_id
        AND i.authority_ceiling->>'$.trigger'='companion-greeting' AND i.authority_ceiling->>'$.onBehalfOf.userId'=o.owner_user_id))
      AND NOT EXISTS(SELECT 1 FROM kee_home_sources h WHERE h.owner_id=o.owner_id);
    END;`
  },
  {
    script: true as const,
    sql: `DELETE FROM kee_conversation_authorities WHERE input_id IN (
      SELECT i.id FROM session_inputs i WHERE i.actor_type='service'
      AND i.authority_ceiling->>'$.trigger'='companion-greeting');
    DROP TRIGGER kee_bind_conversation_run;
    CREATE TRIGGER kee_bind_conversation_run AFTER INSERT ON agent_runs
      WHEN NEW.run_role='root' AND NEW.authority='personal-local' AND NEW.composition_publication_id IS NULL BEGIN
      INSERT INTO kee_conversation_authorities
      SELECT NEW.id,k.id,o.owner_id,i.id,o.owner_user_id,i.authority_ceiling->>'$.executionBinding.bindingId',i.authority_ceiling->>'$.peerAccess.grantId'
      FROM session_aliases a JOIN host_owners o ON o.owner_id=a.source_id AND o.tenant_id=a.tenant_id
      JOIN kee_subjects k ON k.owner_id=o.owner_id
      JOIN session_inputs i ON i.session_id=a.session_id AND i.tenant_id=o.tenant_id AND NEW.idempotency_key='session-input:'||i.id
      WHERE NEW.session_id=a.session_id AND a.source_kind='personal-companion' AND NEW.tenant_id=o.tenant_id
      AND NEW.input->>'$.principal.subject.kind'='user' AND NEW.input->>'$.principal.subject.id'=o.owner_user_id
      AND i.authority_ceiling->>'$.executionBinding.principal.subject.id'=o.owner_user_id
      AND i.actor_type='human' AND i.actor_id=o.owner_user_id
      AND i.authority_ceiling->>'$.executionBinding.agent' IS NULL AND i.authority_ceiling->>'$.executionBinding.bindingId' IS NOT NULL
      AND NOT EXISTS(SELECT 1 FROM kee_home_sources h WHERE h.owner_id=o.owner_id);
    END;`
  }
];

async function withDatabase(run: (db: SqliteDatabase, root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'keeco-kee-retirement-'));
  const db = await SqliteDatabase.open(join(root, 'owner.sqlite'));
  try {
    await run(db, root);
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
}

async function foreignTables(db: SqliteDatabase) {
  await db.query(`CREATE TABLE host_owners(
    owner_id TEXT PRIMARY KEY, owner_user_id TEXT NOT NULL, tenant_id TEXT NOT NULL)`);
  await db.query(`CREATE TABLE highlights(
    id TEXT PRIMARY KEY, facts TEXT NOT NULL, actor_id TEXT NOT NULL, tenant_id TEXT NOT NULL)`);
  await db.query(`CREATE TABLE session_events(
    session_id TEXT, item_id TEXT, type TEXT, source_kind TEXT, source_id TEXT, actor_type TEXT,
    actor_id TEXT, payload TEXT, audience TEXT, occurred_at INTEGER, source_event_id TEXT, event_id TEXT)`);
  await db.query(`CREATE TABLE session_inputs(
    id TEXT PRIMARY KEY, session_id TEXT, tenant_id TEXT, kind TEXT, status TEXT, actor_id TEXT,
    actor_type TEXT, input_seq INTEGER, authority_ceiling TEXT)`);
  await db.query(
    `CREATE TABLE highlight_ops(highlight_id TEXT, op TEXT, actor_id TEXT, created_at INTEGER)`
  );
  await db.query(
    `CREATE TABLE sessions(id TEXT PRIMARY KEY, tenant_id TEXT, lifecycle TEXT, dispatch_paused INTEGER)`
  );
  await db.query(
    `CREATE TABLE session_aliases(session_id TEXT, source_id TEXT, tenant_id TEXT, source_kind TEXT)`
  );
  await db.query(`CREATE TABLE agent_runs(
    id TEXT PRIMARY KEY, run_role TEXT, authority TEXT, composition_publication_id TEXT,
    session_id TEXT, tenant_id TEXT, idempotency_key TEXT, input TEXT)`);
}

async function installWorkspace(db: SqliteDatabase, through: number) {
  await foreignTables(db);
  for (let version = 1; version <= through; version += 1) {
    const step = workspaceSteps[version - 1]!;
    await db.migrate('kee-workspace', version, [
      step.script ? { script: true, sql: step.sql } : { sql: step.sql }
    ]);
  }
  await db.migrate('kee-home-source', 1, [
    {
      sql: `CREATE TABLE kee_home_sources(
    owner_id TEXT PRIMARY KEY REFERENCES host_owners(owner_id),identity_card TEXT NOT NULL,target TEXT NOT NULL,label TEXT NOT NULL)`
    }
  ]);
}

async function installConversation(db: SqliteDatabase) {
  for (let version = 1; version <= conversationSteps.length; version += 1)
    await db.migrate('kee-conversation-authority', version, [conversationSteps[version - 1]!]);
}

async function triggerNames(db: SqliteDatabase) {
  const rows = await db.query(
    "SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'kee_%' ORDER BY name"
  );
  return rows.rows.map((row) => String(row.name));
}

async function tableNames(db: SqliteDatabase) {
  const rows = await db.query(
    "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'kee_%' ORDER BY name"
  );
  return rows.rows.map((row) => String(row.name));
}

async function versionOf(db: SqliteDatabase, domain: string) {
  const rows = await db.query('SELECT version FROM keeco_schema_versions WHERE domain=?', [domain]);
  return rows.rows[0] ? Number(rows.rows[0].version) : 0;
}

const owner = { id: 'owner-1', userId: 'user-1', tenantId: 'tenant-1' };
const sessionId = 'session-1';
const inputId = 'input-1';

function decisionFacts(id = sessionId) {
  return JSON.stringify({
    type: 'decision',
    status: 'active',
    scope: { kind: 'session', id },
    source: { kind: 'session_item', id: 'item-1' }
  });
}

async function seedDecisionInputs(db: SqliteDatabase) {
  await db.query('INSERT INTO host_owners(owner_id,owner_user_id,tenant_id) VALUES(?,?,?)', [
    owner.id,
    owner.userId,
    owner.tenantId
  ]);
  await db.query(
    `INSERT INTO session_inputs(id,session_id,tenant_id,kind,status,actor_id,actor_type,input_seq,authority_ceiling)
     VALUES(?,?,?,?,?,?,?,?,?)`,
    [inputId, sessionId, owner.tenantId, 'context', 'attached', owner.userId, 'human', 1, '{}']
  );
  await db.query(
    `INSERT INTO session_events(session_id,item_id,type,source_kind,source_id,actor_type,actor_id,payload,audience,occurred_at,source_event_id,event_id)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
    [
      sessionId,
      'item-1',
      'input.accepted',
      'session',
      sessionId,
      'human',
      owner.userId,
      JSON.stringify({ inputId, discussionAuthor: { id: owner.userId } }),
      'members',
      '2026-01-01T00:00:00.001Z',
      `input:${inputId}:accepted`,
      'event-1'
    ]
  );
}

async function insertDecision(db: SqliteDatabase, id: string) {
  await db.query('INSERT INTO highlights(id,facts,actor_id,tenant_id) VALUES(?,?,?,?)', [
    id,
    decisionFacts(),
    owner.userId,
    owner.tenantId
  ]);
}

async function inboxCount(db: SqliteDatabase) {
  const rows = await db.query('SELECT COUNT(*) AS n FROM kee_inbox');
  return Number(rows.rows[0]?.n);
}

it('drops installed Kee triggers and leaves their tables and rows', async () => {
  await withDatabase(async (db) => {
    await installWorkspace(db, 12);
    await installConversation(db);
    expect(await triggerNames(db)).toEqual([
      'kee_bind_conversation_run',
      'kee_bind_event_identity',
      'kee_close_attention_version',
      'kee_instruction_grant_insert',
      'kee_instruction_grant_update',
      'kee_observation_time',
      'kee_observe_note',
      'kee_receive_correction',
      'kee_receive_decision',
      'kee_receive_restored_decision',
      'kee_reconsider_sources',
      'kee_record_attempt',
      'kee_record_delivery',
      'kee_stop_dismissed_attention'
    ]);
    await seedDecisionInputs(db);
    await db.query('INSERT INTO kee_subjects(owner_id,id) VALUES(?,?)', [owner.id, 'subject-1']);
    await insertDecision(db, 'decision-1');
    expect(await inboxCount(db)).toBe(1);
    const before = await tableNames(db);

    await retireKeeWorkspace(db);
    await retireKeeWorkspace(db);

    expect(await triggerNames(db)).toEqual([]);
    expect(await tableNames(db)).toEqual(before);
    expect(await versionOf(db, 'kee-workspace')).toBe(13);
    const kept = await db.query('SELECT decision_id FROM kee_inbox WHERE owner_id=?', [owner.id]);
    expect(kept.rows.map((row) => String(row.decision_id))).toEqual(['decision-1']);
    expect(
      (await db.query('SELECT id FROM kee_subjects WHERE owner_id=?', [owner.id])).rows
    ).toHaveLength(1);
    await insertDecision(db, 'decision-2');
    expect(await inboxCount(db)).toBe(1);
  });
});

it('retires a workspace that stopped before the last Kee version', async () => {
  await withDatabase(async (db) => {
    await installWorkspace(db, 4);
    await seedDecisionInputs(db);
    await insertDecision(db, 'decision-1');
    expect(await inboxCount(db)).toBe(1);
    const tables = await tableNames(db);
    await retireKeeWorkspace(db);
    expect(await triggerNames(db)).toEqual([]);
    expect(await tableNames(db)).toEqual(tables);
    expect(await versionOf(db, 'kee-workspace')).toBe(13);
    expect(await versionOf(db, 'kee-conversation-authority')).toBe(0);
    await insertDecision(db, 'decision-2');
    expect(await inboxCount(db)).toBe(1);
  });
});

it('drops the conversation trigger when the workspace domain was never opened', async () => {
  await withDatabase(async (db) => {
    await db.query(
      'CREATE TABLE host_owners(owner_id TEXT PRIMARY KEY, owner_user_id TEXT NOT NULL, tenant_id TEXT NOT NULL)'
    );
    await db.query('CREATE TABLE kee_subjects(owner_id TEXT PRIMARY KEY, id TEXT NOT NULL UNIQUE)');
    await db.query(
      'CREATE TABLE kee_home_sources(owner_id TEXT PRIMARY KEY, identity_card TEXT, target TEXT, label TEXT)'
    );
    await db.query(
      'CREATE TABLE session_aliases(session_id TEXT, source_id TEXT, tenant_id TEXT, source_kind TEXT)'
    );
    await db.query(
      `CREATE TABLE session_inputs(id TEXT PRIMARY KEY, session_id TEXT, tenant_id TEXT, actor_type TEXT, actor_id TEXT, authority_ceiling TEXT)`
    );
    await db.query(
      `CREATE TABLE agent_runs(id TEXT PRIMARY KEY, run_role TEXT, authority TEXT, composition_publication_id TEXT, session_id TEXT, tenant_id TEXT, idempotency_key TEXT, input TEXT)`
    );
    await installConversation(db);
    await db.query('INSERT INTO kee_subjects(owner_id,id) VALUES(?,?)', ['owner-1', 'subject-1']);
    await db.query(
      `INSERT INTO kee_conversation_authorities(run_id,subject_id,owner_id,input_id,represented_user,binding,peer_grant)
       VALUES(?,?,?,?,?,?,NULL)`,
      ['run-1', 'subject-1', 'owner-1', 'input-1', 'user-1', 'binding-1']
    );
    expect(await triggerNames(db)).toEqual(['kee_bind_conversation_run']);
    await retireKeeWorkspace(db);
    expect(await triggerNames(db)).toEqual([]);
    expect(await versionOf(db, 'kee-workspace')).toBe(0);
    expect(await versionOf(db, 'kee-conversation-authority')).toBe(3);
    expect(
      (await db.query('SELECT run_id FROM kee_conversation_authorities')).rows.map((row) =>
        String(row.run_id)
      )
    ).toEqual(['run-1']);
  });
});

it('does nothing to a database that never had the Kee workspace', async () => {
  await withDatabase(async (db, root) => {
    const catalog = async () =>
      (
        await db.query(
          "SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name"
        )
      ).rows;
    const versions = async () =>
      (await db.query('SELECT domain, version FROM keeco_schema_versions ORDER BY domain')).rows;
    const beforeCatalog = await catalog();
    const beforeVersions = await versions();
    await retireKeeWorkspace(db);
    expect(await catalog()).toEqual(beforeCatalog);
    expect(await versions()).toEqual(beforeVersions);
    expect(await triggerNames(db)).toEqual([]);
    expect((await readdir(root)).some((name) => name.includes('.migration-'))).toBe(false);
  });
});
