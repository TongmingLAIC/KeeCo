import { keeConversationActivity, openKeeConversationActivity } from './conversation-activity.js';
import { newEntityId } from '@keeco/ids';
import type { KeeActivity, KeeEvent, KeeObservationMode, KeeSharedSession } from '@keeco/contracts';
import type {
  SessionSqliteDatabase,
  SessionSqlStatement,
  SessionSqlValue
} from '@keeco/plugins/sessions';
import { visibleDiscussionNotesSql } from '@keeco/storage/session-discussion';
import type { SessionApplicationGuard } from '../session-application-policy.js';
import type { LocalActor } from '../app-core.js';

/** Kee wakes from committed inbox work; the Sessions adapter itself never
 * subscribes, so this capability belongs to the Kee composition boundary. */
export interface KeeSqliteDatabase extends SessionSqliteDatabase {
  onCommit(
    listener: (statements: readonly SessionSqlStatement[]) => void | Promise<void>
  ): () => void;
}

export type KeeReport = {
  title: string;
  summary: string;
  before: string;
  after: string;
  watch?: string | undefined;
  outcome?: KeeEvent['reviewOutcome'];
  delivery?: KeeEvent['delivery'];
};

// Input receipts have no copy of the source text. Both projections join live Session authority,
// including recovery ranges and the earliest readable input in a discussion.
// Start at the actual two cited inputs. A reply in the same discussion is not a correction.
const correctionHeads = `, lineage AS (
  SELECT n.session_id,n.actor_id,n.id AS origin,n.id,n.input_seq FROM notes n
  JOIN (SELECT session_id,input_id AS id FROM inbox UNION SELECT session_id,prior_id FROM inbox) seed
    ON seed.session_id=n.session_id AND seed.id=n.id
  UNION ALL
  SELECT c.session_id,c.actor_id,l.origin,c.id,c.input_seq FROM lineage l JOIN notes c
    ON c.session_id=l.session_id AND c.actor_id=l.actor_id AND c.parent_id=l.id
    AND c.relation_kind='correction' AND c.input_seq>l.input_seq
), heads AS (
  SELECT *,row_number() OVER (PARTITION BY session_id,origin ORDER BY input_seq DESC) AS position FROM lineage
)`;

function evidenceQuery(
  actor: LocalActor,
  filter: string,
  params: SessionSqlValue[],
  includeHeads = false,
  home = false
) {
  const memberCanRead = (note: string) =>
    `(km.id IS NOT NULL AND (km.history_grant OR ${note}.visible_input_seq>=COALESCE(km.history_from_input_seq,s.next_input_seq)))`;
  const liveInstruction = (revision: string) => `NOT EXISTS (
    SELECT 1 FROM kee_instruction_grants i WHERE i.revision=${revision} AND NOT EXISTS(
    SELECT 1 FROM identity_peer_grants g JOIN identity_peer_pairings pair ON pair.id=g.pairing_id
    WHERE g.id=i.binding->>'grantId' AND g.pairing_id=i.binding->>'pairingId' AND g.revision=i.binding->>'revision'
      AND pair.peer_device_id=i.binding->>'deviceId' AND pair.state='paired' AND g.revoked_at IS NULL
      AND g.expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now') AND g.action='session.access'
      AND EXISTS(SELECT 1 FROM json_each(g.scope_json,'$.session.sessionIds') WHERE value=k.session_id)
      AND EXISTS(SELECT 1 FROM json_each(g.scope_json,'$.session.actions') WHERE value='kee.guide')))`;
  return {
    sql: `WITH RECURSIVE inbox AS (
      SELECT k.*, COALESCE(k.review_input, CASE WHEN k.observation_revision IS NULL THEN k.delivery_key ELSE k.event_id END) AS input_id
      FROM kee_inbox k JOIN host_owners o ON o.owner_id=k.owner_id
      JOIN highlights h ON h.id=k.decision_id AND h.actor_id=o.owner_user_id AND h.tenant_id=o.tenant_id
      WHERE o.owner_id=? AND o.owner_user_id=? AND o.tenant_id=? AND h.facts->>'status'='active'
        AND ${filter}
    ), discussion_roots AS (SELECT DISTINCT session_id FROM inbox),
    ${visibleDiscussionNotesSql('sqlite', 'roots')}${includeHeads ? correctionHeads : ''}
    SELECT k.*,s.title AS session_title,s.lifecycle,s.dispatch_paused,s.policy_revision,
      d.actor_id AS source_author,d.author_name AS source_name,
      ${
        home
          ? `(SELECT json_group_array(json_object('revision',h.revision,'guidance',h.guidance,'at',h.adopted_at,'active',a.revision IS h.revision) ORDER BY h.adopted_at DESC)
        FROM kee_method_adoptions h WHERE h.owner_id=k.owner_id AND h.review_id=k.event_id AND h.session_id=k.session_id AND h.decision_id=k.decision_id) AS methods,`
          : ''
      }
      n.full_text AS current_text,p.full_text AS prior_text,
      (d.full_text IS NOT NULL AND (k.review_of IS NULL OR
        (original_before.full_text IS NOT NULL AND original_after.full_text IS NOT NULL))) AS decision_visible,
      original.report->>'summary' AS previous_summary,
      km.id AS membership_id,km.policy_revision AS membership_revision,
      CASE WHEN km.id IS NULL AND EXISTS(SELECT 1 FROM session_memberships owner WHERE owner.session_id=s.id AND owner.tenant_id=s.tenant_id
        AND owner.principal_type='human' AND owner.principal_id=d.actor_id AND owner.role='owner' AND owner.status='active') THEN d.visible_input_seq END AS invite_from,
      ${memberCanRead('d')} AS self_available,
      (${liveInstruction('COALESCE(k.focus_revision,k.observation_revision)')} AND (k.read_mode!='self' OR (${memberCanRead('d')} AND ${memberCanRead('n')} AND ${memberCanRead('p')}
        AND (k.review_of IS NULL OR (${memberCanRead('original_before')} AND ${memberCanRead('original_after')}))))) AS actor_can_read,
      ${liveInstruction('a.revision')} AS attention_authorized,
      COALESCE(a.read_mode,'represent-owner') AS attention_mode,
      ${includeHeads ? 'hb.id AS before_head,ha.id AS after_head,bc.full_text AS before_correction,ac.full_text AS after_correction,m.guidance AS method_guidance,m.review_id AS method_review,adopted.guidance AS adopted_guidance,proof.subject_id AS reader_id,proof.represented_user AS represented_user,proof.authority_kind AS authority_kind,proof.authority_id AS authority_id,proof.membership_revision AS proof_revision,' : ''}
      a.decision_id AS attention_decision,COALESCE(a.revision,'stopped:'||stopped.revision) AS attention_revision,a.guidance,a.instruction_grant,
      CASE WHEN k.observation_revision IS NULL THEN (k.focus_revision IS NULL OR k.focus_revision=a.revision) ELSE
        a.revision=k.observation_revision AND a.decision_id=k.decision_id AND NOT EXISTS (
          SELECT 1 FROM notes c WHERE c.session_id=k.session_id AND c.relation_kind='correction'
          AND c.parent_id IN (k.prior_id,k.input_id)
        ) END AS current_observation
    FROM inbox k JOIN selected s ON s.id=k.session_id
    LEFT JOIN kee_subjects ks ON ks.owner_id=k.owner_id
    LEFT JOIN session_memberships km ON km.tenant_id=s.tenant_id AND km.session_id=s.id AND km.principal_type='agent'
      AND km.principal_id=ks.id AND km.status='active'
    LEFT JOIN kee_inbox original ON original.owner_id=k.owner_id AND original.session_id=k.session_id
      AND original.decision_id=k.decision_id AND original.event_id=k.review_of AND original.state='participated'
    LEFT JOIN notes original_before ON original_before.session_id=k.session_id AND original_before.id=original.prior_id AND original_before.actor_id=?
    LEFT JOIN notes original_after ON original_after.session_id=k.session_id AND original_after.id=original.event_id AND original_after.actor_id=original_before.actor_id
    ${
      includeHeads
        ? `LEFT JOIN heads hb ON hb.session_id=k.session_id AND hb.origin=k.prior_id AND hb.position=1
      LEFT JOIN heads ha ON ha.session_id=k.session_id AND ha.origin=k.input_id AND ha.position=1
      LEFT JOIN notes bc ON bc.session_id=k.session_id AND bc.id=hb.id AND bc.id!=k.prior_id
      LEFT JOIN notes ac ON ac.session_id=k.session_id AND ac.id=ha.id AND ac.id!=k.input_id
      LEFT JOIN kee_method_adoptions m ON m.revision=k.observation_revision AND m.owner_id=k.owner_id AND m.decision_id=k.decision_id`
        : ''
    }
    LEFT JOIN kee_attention a ON a.owner_id=k.owner_id AND a.session_id=k.session_id
    ${includeHeads ? 'LEFT JOIN kee_read_authorities proof ON proof.attempt=k.attempt LEFT JOIN kee_method_adoptions adopted ON adopted.owner_id=k.owner_id AND adopted.review_id=k.event_id AND adopted.revision=a.revision' : ''}
    LEFT JOIN kee_stopped_attention stopped ON stopped.owner_id=k.owner_id AND stopped.session_id=k.session_id
    LEFT JOIN notes d ON d.session_id=k.session_id AND d.id=k.decision_input AND d.actor_id=?
    LEFT JOIN notes n ON n.session_id=k.session_id AND n.id=k.input_id AND n.actor_id=d.actor_id
    LEFT JOIN notes p ON p.session_id=k.session_id AND p.id=k.prior_id AND p.actor_id=d.actor_id
      AND (p.id=n.parent_id OR (k.observation_revision IS NOT NULL AND (n.parent_id IS NULL OR k.review_of IS NOT NULL)))`,
    params: [
      actor.ownerId,
      actor.userId,
      actor.tenantId,
      ...params,
      actor.userId,
      actor.tenantId,
      actor.userId,
      actor.userId
    ]
  };
}

const failureDescriptions = {
  invalid_response: '模型没有返回可用的核对结果。',
  invalid_citation: '模型引用的段落无法在原文中定位。',
  source_too_large: '两份材料超出了单次核对的长度上限。',
  provider_rejected: '模型服务拒绝了本次请求。'
} as const;
type FailureReason = keyof typeof failureDescriptions;

type Row = Record<string, SessionSqlValue>;
const readable = (r: Row) =>
  !!r.decision_visible &&
  typeof r.current_text === 'string' &&
  (!r.prior_id || typeof r.prior_text === 'string');

export class KeeStore {
  constructor(
    private readonly db: KeeSqliteDatabase,
    private readonly application: SessionApplicationGuard,
    private readonly hasRunLedger: boolean
  ) {}
  withRead<T>(actor: LocalActor, work: () => Promise<T>) {
    return this.application.withPermissions(actor, ['sessions.read'], work);
  }

  onInboxChange(wake: () => void) {
    // `session_events` and `highlights` are covered because their triggers enqueue
    // inbox/review work in the same transaction; `kee_home_sources` resumes or
    // pauses that work (a local pending item otherwise waits for the fallback).
    return this.db.onCommit((statements) => {
      if (
        statements.some(({ sql }) =>
          /\b(?:kee_inbox|kee_review_wake|kee_home_sources|session_events|highlights|highlight_ops)\b/i.test(
            sql
          )
        )
      )
        wake();
    });
  }

  async open() {
    const version = Number(
      (
        await this.db.query(
          "SELECT version FROM keeco_schema_versions WHERE domain='kee-workspace'"
        )
      ).rows[0]?.version ?? 0
    );
    if (version <= 1)
      await this.db.migrate('kee-workspace', 1, [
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
        }
      ]);
    // A deliberate re-mark after upgrade can deliver a pre-existing decision. Opening
    // a workspace never replays historical highlights or manufactures participation.
    if (version <= 2)
      await this.db.migrate('kee-workspace', 2, [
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
        }
      ]);
    // Keep every model request reference when an owner retries an interrupted comparison.
    if (version <= 3)
      await this.db.migrate('kee-workspace', 3, [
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
        }
      ]);
    if (version <= 4)
      await this.db.migrate('kee-workspace', 4, [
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
        }
      ]);
    // Keep the last closed generation so a form opened before the first grant cannot re-enable it.
    if (version <= 5)
      await this.db.migrate('kee-workspace', 5, [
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
        }
      ]);
    if (version <= 6)
      await this.db.migrate('kee-workspace', 6, [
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
        }
      ]);
    if (version <= 7)
      await this.db.migrate('kee-workspace', 7, [
        {
          script: true,
          sql: `CREATE TABLE kee_method_adoptions(
        revision TEXT PRIMARY KEY, owner_id TEXT NOT NULL,session_id TEXT NOT NULL,decision_id TEXT NOT NULL,
        review_id TEXT NOT NULL,actor_id TEXT NOT NULL,guidance TEXT NOT NULL,adopted_at INTEGER NOT NULL,
        FOREIGN KEY(owner_id,review_id) REFERENCES kee_inbox(owner_id,event_id));`
        }
      ]);
    if (version <= 8)
      await this.db.migrate('kee-workspace', 8, [
        {
          script: true,
          sql: `CREATE TABLE kee_subjects(owner_id TEXT PRIMARY KEY REFERENCES host_owners(owner_id),id TEXT NOT NULL UNIQUE);
        CREATE TABLE kee_read_authorities(
          attempt TEXT PRIMARY KEY REFERENCES kee_processing_attempts(attempt),
          subject_id TEXT NOT NULL REFERENCES kee_subjects(id),represented_user TEXT NOT NULL,
          authority_kind TEXT NOT NULL CHECK(authority_kind IN ('attention','decision')),authority_id TEXT NOT NULL);`
        }
      ]);
    if (version <= 9)
      await this.db.migrate('kee-workspace', 9, [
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
        }
      ]);
    if (version <= 10)
      await this.db.migrate('kee-workspace', 10, [
        {
          script: true,
          sql: `ALTER TABLE kee_read_authorities ADD COLUMN observed_at INTEGER;
        CREATE TRIGGER kee_observation_time AFTER INSERT ON kee_read_authorities BEGIN
          UPDATE kee_read_authorities SET observed_at=CAST(unixepoch('subsec')*1000 AS INTEGER) WHERE attempt=NEW.attempt;
        END;`
        }
      ]);

    if (version <= 11)
      await this.db.migrate('kee-workspace', 11, [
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
        }
      ]);
    if (version <= 12)
      await this.db.migrate('kee-workspace', 12, [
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
      ]);
    await this.db.migrate('kee-home-source', 1, [
      {
        sql: `CREATE TABLE kee_home_sources(
    owner_id TEXT PRIMARY KEY REFERENCES host_owners(owner_id),identity_card TEXT NOT NULL,target TEXT NOT NULL,label TEXT NOT NULL)`
      }
    ]);
    if (this.hasRunLedger) await openKeeConversationActivity(this.db);
  }

  conversationActivity(actor: LocalActor, sessionId?: string) {
    return this.hasRunLedger
      ? keeConversationActivity(this.db, actor, sessionId)
      : Promise.resolve([]);
  }

  async homeSource(ownerId: string) {
    const row = (
      await this.db.query(
        'SELECT identity_card,target,label FROM kee_home_sources WHERE owner_id=?',
        [ownerId]
      )
    ).rows[0];
    return row
      ? {
          identity: String(row.identity_card),
          target: JSON.parse(
            String(row.target)
          ) as import('@keeco/contracts').KeeContribution['target'],
          label: String(row.label)
        }
      : null;
  }

  async identity(actor: LocalActor) {
    const select =
      'SELECT k.id FROM kee_subjects k JOIN host_owners o ON o.owner_id=k.owner_id WHERE o.owner_id=? AND o.owner_user_id=? AND o.tenant_id=?';
    const params = [actor.ownerId, actor.userId, actor.tenantId];
    const existing = (await this.db.query(select, params)).rows[0];
    if (existing) return String(existing.id);
    await this.db.query(
      `INSERT OR IGNORE INTO kee_subjects(owner_id,id)
      SELECT owner_id,? FROM host_owners WHERE owner_id=? AND owner_user_id=? AND tenant_id=?`,
      [newEntityId(), ...params]
    );
    const row = (await this.db.query(select, params)).rows[0];
    if (!row) throw new Error('kee_owner_changed');
    return String(row.id);
  }

  async activity(
    actor: LocalActor,
    events: KeeEvent[],
    sessionId?: string
  ): Promise<KeeActivity[]> {
    const visible = new Map(events.map((e) => [e.id, e]));
    const { rows } = await this.db.query(
      `
      SELECT a.attempt,a.event_id,a.state,k.session_id,d.delivery,
        p.subject_id,p.represented_user,p.authority_kind,p.authority_id,p.membership_revision,p.observed_at,ig.binding AS instruction_grant
      FROM kee_processing_attempts a JOIN kee_inbox k ON k.owner_id=a.owner_id AND k.event_id=a.event_id
      JOIN host_owners o ON o.owner_id=a.owner_id
      LEFT JOIN kee_deliveries d ON d.attempt=a.attempt
      LEFT JOIN kee_read_authorities p ON p.attempt=a.attempt
      LEFT JOIN kee_instruction_grants ig ON ig.revision=p.instruction_revision
      WHERE o.owner_id=? AND o.owner_user_id=? AND o.tenant_id=? ${sessionId ? 'AND k.session_id=?' : ''}
      ORDER BY COALESCE(p.observed_at,k.occurred_at) DESC,a.attempt DESC`,
      [actor.ownerId, actor.userId, actor.tenantId, ...(sessionId ? [sessionId] : [])]
    );
    return rows.map((row) => {
      const event = visible.get(String(row.event_id));
      const delivery = row.delivery
        ? (JSON.parse(String(row.delivery)) as KeeActivity['delivery'])
        : undefined;
      return {
        attempt: String(row.attempt),
        eventId: String(row.event_id),
        sessionId: String(row.session_id),
        title: event?.title ?? '原材料当前不可见',
        state: String(row.state),
        ...(row.instruction_grant
          ? { instructionGrant: JSON.parse(String(row.instruction_grant)) }
          : {}),
        ...(row.subject_id
          ? {
              observation: {
                subjectId: String(row.subject_id),
                representedUserId:
                  row.represented_user == null ? null : String(row.represented_user),
                authorityKind: row.authority_kind as 'attention' | 'decision' | 'membership',
                authorityId: String(row.authority_id),
                membershipRevision:
                  row.membership_revision == null ? null : Number(row.membership_revision),
                observedAt:
                  row.observed_at == null ? null : new Date(Number(row.observed_at)).toISOString()
              }
            }
          : {}),
        ...(delivery ? { delivery } : {})
      };
    });
  }

  async sharedSession(actor: LocalActor, sessionId: string): Promise<KeeSharedSession> {
    const events = await this.list(actor, sessionId, true);
    const allowed = new Set(events.map((e) => e.id));
    return {
      subjectId: await this.identity(actor),
      sessionId,
      events,
      runtime: await this.conversationActivity(actor, sessionId),
      activity: (await this.activity(actor, events, sessionId)).filter((item) =>
        allowed.has(item.eventId)
      )
    };
  }

  async attestRead(actor: LocalActor, eventId: string, attempt: string) {
    const subject = await this.identity(actor);
    const q = evidenceQuery(actor, 'k.event_id=?', [eventId]);
    const result = await this.db.query(
      `INSERT INTO kee_read_authorities(attempt,subject_id,represented_user,authority_kind,authority_id,membership_revision,instruction_revision)
      SELECT attempt,?,CASE WHEN read_mode!='self' THEN ? END,
        CASE WHEN read_mode='self' THEN 'membership' WHEN focus_revision IS NULL AND observation_revision IS NULL THEN 'decision' ELSE 'attention' END,
        CASE WHEN read_mode='self' THEN membership_id ELSE COALESCE(focus_revision,observation_revision,decision_id) END,
        CASE WHEN read_mode='self' THEN membership_revision END,COALESCE(focus_revision,observation_revision) FROM (${q.sql})
      WHERE state='reading' AND attempt=? AND actor_can_read AND current_observation AND decision_visible AND current_text IS NOT NULL
        AND prior_text IS NOT NULL AND lifecycle='open' AND NOT dispatch_paused
      ON CONFLICT(attempt) DO UPDATE SET subject_id=excluded.subject_id
      WHERE kee_read_authorities.subject_id=excluded.subject_id AND kee_read_authorities.represented_user IS excluded.represented_user AND kee_read_authorities.membership_revision IS excluded.membership_revision
        AND kee_read_authorities.authority_kind=excluded.authority_kind AND kee_read_authorities.authority_id=excluded.authority_id`,
      [subject, actor.userId, ...q.params, attempt]
    );
    if (!result.changes) throw new Error('kee_source_changed');
  }

  async list(actor: LocalActor, sessionId?: string, home = false): Promise<KeeEvent[]> {
    const q = evidenceQuery(
      actor,
      sessionId ? 'k.session_id=?' : '1=1',
      sessionId ? [sessionId] : [],
      true,
      home
    );
    const rows = (
      await this.db.query(q.sql + ' ORDER BY k.occurred_at DESC,k.event_id DESC', q.params)
    ).rows;
    const seenDecisions = new Set<string>();
    const visible = rows.filter(
      (row) =>
        !row.observation_revision ||
        (home && row.state === 'quiet' && readable(row) && !!row.actor_can_read) ||
        (row.state !== 'quiet' && (row.state === 'participated' || !!row.current_observation))
    );
    const readableEvents = new Set(visible.filter(readable).map((row) => row.event_id));
    return visible.map((row) => {
      const latest = !seenDecisions.has(String(row.decision_id));
      if (row.state !== 'quiet') seenDecisions.add(String(row.decision_id));
      const common = {
        ...(row.observation_revision ? { kind: 'observation' as const } : {}),
        id: String(row.event_id),
        sessionId: String(row.session_id),
        sessionTitle: String(row.session_title),
        occurredAt: new Date(Number(row.occurred_at)).toISOString()
      };
      if (!readable(row))
        return { ...common, state: 'unknown', title: '原出处当前不可见', evidence: [] };
      if (row.read_mode === 'self' && !row.actor_can_read && row.state !== 'participated')
        return {
          ...common,
          state: 'unknown',
          title: 'Kee 的成员身份无法读取这次核对所需的材料',
          evidence: []
        };
      const author = { id: String(row.source_author), name: String(row.source_name || '本人') };
      const evidence = [
        { inputId: String(row.input_id), quote: String(row.current_text).slice(0, 240) }
      ];
      const canProcess = row.lifecycle === 'open' && !row.dispatch_paused;
      if (row.state === 'received' || row.state === 'quiet') {
        let attention: KeeEvent['attention'];
        const active = row.attention_decision === row.event_id;
        if (row.decision_id === row.event_id && (canProcess || active)) {
          attention = {
            mode: active ? 'active' : row.attention_decision ? 'replace' : 'available',
            observationMode: row.attention_mode === 'self' ? 'self' : 'represent-owner',
            selfAvailable: !!row.self_available,
            ...(active && (!canProcess || !row.attention_authorized) ? { paused: true } : {}),
            ...(row.invite_from != null && canProcess
              ? { inviteFromInputSeq: Number(row.invite_from) }
              : {}),
            revision: row.attention_revision ? String(row.attention_revision) : null,
            ...(active ? { guidance: String(row.guidance) } : {}),
            ...(row.after_correction
              ? {
                  currentDecision: {
                    inputId: String(row.after_head),
                    quote: String(row.after_correction).slice(0, 240)
                  }
                }
              : {})
          };
        }
        return {
          ...common,
          ...(home
            ? {
                sourceAuthor: author,
                decisionSource: row.event_id === row.decision_id,
                quiet: row.state === 'quiet'
              }
            : {}),
          state: 'received',
          title: evidence[0]!.quote,
          evidence,
          ...(attention ? { attention } : {})
        };
      }
      if (row.state === 'participated') {
        const report: KeeReport = JSON.parse(String(row.report));
        const corrections = [];
        // For a comparison of two explicit revisions, the second input already replaced the first.
        if (row.observation_revision && row.before_correction)
          corrections.push({
            inputId: String(row.before_head),
            quote: String(row.before_correction).slice(0, 240)
          });
        if (row.after_correction)
          corrections.push({
            inputId: String(row.after_head),
            quote: String(row.after_correction).slice(0, 240)
          });
        return {
          ...common,
          state: 'participated',
          ...(home
            ? {
                sourceAuthor: author,
                methods: (
                  JSON.parse(String(row.methods)) as {
                    revision: string;
                    guidance: string;
                    at: number;
                    active: number;
                  }[]
                ).map((m) => ({
                  revision: m.revision,
                  guidance: m.guidance,
                  adoptedAt: new Date(m.at).toISOString(),
                  active: !!m.active
                }))
              }
            : {}),
          title: report.title,
          summary: report.summary,
          ...(report.delivery ? { delivery: report.delivery } : {}),
          ...(row.reader_id
            ? {
                attribution: {
                  observerId: String(row.reader_id),
                  ...(row.authority_kind === 'membership'
                    ? {
                        observationMode: 'self' as const,
                        authority: {
                          kind: 'membership' as const,
                          id: String(row.authority_id),
                          revision: Number(row.proof_revision)
                        }
                      }
                    : {
                        observationMode: 'represent-owner' as const,
                        representedUserId: String(row.represented_user),
                        authority: {
                          kind:
                            row.authority_kind === 'attention'
                              ? ('attention' as const)
                              : ('decision' as const),
                          id: String(row.authority_id)
                        }
                      }),
                  judgmentAuthorId: String(row.reader_id)
                }
              }
            : {}),
          ...(corrections.length ? { corrections } : {}),
          ...(row.review_of &&
          row.actor_can_read &&
          row.current_observation &&
          canProcess &&
          !corrections.length
            ? { methodRevision: String(row.attention_revision) }
            : {}),
          ...(typeof row.adopted_guidance === 'string'
            ? { adoptedMethod: row.adopted_guidance }
            : {}),
          ...(typeof row.method_guidance === 'string'
            ? {
                appliedMethod: {
                  guidance: row.method_guidance,
                  ...(readableEvents.has(row.method_review)
                    ? { reviewId: String(row.method_review) }
                    : {})
                }
              }
            : {}),
          ...(row.review_of
            ? { reviewOf: String(row.review_of), reviewOutcome: report.outcome! }
            : {}),
          ...(!corrections.length &&
          latest &&
          report.watch &&
          (!row.observation_revision || (row.actor_can_read && row.current_observation))
            ? { watch: report.watch }
            : {}),
          evidence: [
            { inputId: String(row.prior_id), quote: report.before },
            { inputId: String(row.input_id), quote: report.after }
          ]
        };
      }
      const retryable = canProcess && !!row.current_observation;
      if (row.state === 'failed')
        return {
          ...common,
          state: 'failed',
          title: row.review_of
            ? '旧判断重审失败'
            : row.observation_revision
              ? '新留言核对失败'
              : '决定更正核对失败',
          ...(row.report
            ? {
                summary: failureDescriptions[JSON.parse(String(row.report)).reason as FailureReason]
              }
            : {}),
          evidence,
          retryable
        };
      if (row.state === 'unknown')
        return {
          ...common,
          state: 'unknown',
          title: '上一次核对的结果未知',
          evidence,
          retryable
        };
      return {
        ...common,
        state: 'pending',
        ...(home
          ? { progress: row.state === 'reading' ? ('reading' as const) : ('queued' as const) }
          : {}),
        title: row.review_of
          ? '正在根据更正重审旧判断'
          : row.observation_revision
            ? '正在对照决定和新留言'
            : '正在核对决定的更正',
        evidence
      };
    });
  }

  async setAttention(
    actor: LocalActor,
    id: string,
    expected: string | null,
    guidance: string | null,
    mode?: KeeObservationMode,
    binding?: import('@keeco/connections').PeerSessionBinding
  ) {
    if (guidance === null) {
      const changed = await this.db.query(
        'DELETE FROM kee_attention WHERE owner_id=? AND decision_id=? AND revision=?',
        [actor.ownerId, id, expected]
      );
      return changed.changes === 1;
    }
    const q = evidenceQuery(actor, 'k.event_id=?', [id]);
    // Bind permission, source visibility and the setting the browser actually saw to this write.
    const changed = await this.db.query(
      `
      INSERT INTO kee_attention(owner_id,session_id,decision_id,revision,guidance,read_mode,instruction_grant)
      SELECT owner_id,session_id,decision_id,?,?,COALESCE(?,attention_mode),? FROM (${q.sql})
      WHERE event_id=decision_id AND decision_visible AND current_text IS NOT NULL
        AND lifecycle='open' AND NOT dispatch_paused AND
        (COALESCE(?,attention_mode)!='self' OR self_available) AND
        (attention_revision IS ? OR (attention_decision=decision_id AND guidance=? AND attention_mode=COALESCE(?,attention_mode) AND instruction_grant IS ?))
      ON CONFLICT(owner_id,session_id) DO UPDATE SET decision_id=excluded.decision_id,
        revision=CASE WHEN kee_attention.decision_id=excluded.decision_id AND kee_attention.guidance=excluded.guidance AND kee_attention.read_mode=excluded.read_mode AND kee_attention.instruction_grant IS excluded.instruction_grant
          THEN kee_attention.revision ELSE excluded.revision END,guidance=excluded.guidance,read_mode=excluded.read_mode,instruction_grant=excluded.instruction_grant`,
      [
        newEntityId(),
        guidance,
        mode ?? null,
        binding ? JSON.stringify(binding) : null,
        ...q.params,
        mode ?? null,
        expected,
        guidance,
        mode ?? null,
        binding ? JSON.stringify(binding) : null
      ]
    );
    return changed.changes === 1;
  }

  async adoptMethod(actor: LocalActor, reviewId: string, expected: string, guidance: string) {
    const q = evidenceQuery(actor, 'k.event_id=?', [reviewId]);
    const revision = newEntityId();
    // Persist the owner's wording and its provenance together with the scoped attention change.
    const [updated] = await this.db.transaction([
      {
        sql: `UPDATE kee_attention SET revision=?,guidance=? WHERE owner_id=? AND revision=? AND EXISTS (
        SELECT 1 FROM (${q.sql}) e WHERE e.review_of IS NOT NULL AND e.state='participated'
          AND e.decision_id=kee_attention.decision_id AND e.session_id=kee_attention.session_id
          AND e.current_observation=1 AND e.actor_can_read AND e.decision_visible AND e.prior_text IS NOT NULL AND e.current_text IS NOT NULL
          AND e.lifecycle='open' AND NOT e.dispatch_paused)`,
        params: [revision, guidance, actor.ownerId, expected, ...q.params]
      },
      {
        sql: `INSERT INTO kee_method_adoptions(revision,owner_id,session_id,decision_id,review_id,actor_id,guidance,adopted_at)
        SELECT revision,owner_id,session_id,decision_id,?,?,guidance,? FROM kee_attention WHERE owner_id=? AND revision=?`,
        params: [reviewId, actor.userId, Date.now(), actor.ownerId, revision]
      }
    ]);
    if (updated?.changes === 1) return true;
    // A retry after a lost acknowledgment can confirm the same active adoption without overwriting a later edit.
    return (
      (
        await this.db.query(
          `SELECT 1 FROM kee_method_adoptions m JOIN kee_attention a ON a.revision=m.revision
      WHERE m.owner_id=? AND m.review_id=? AND m.guidance=? AND m.actor_id=? AND EXISTS (
        SELECT 1 FROM (${q.sql}) e WHERE e.decision_visible AND e.prior_text IS NOT NULL AND e.current_text IS NOT NULL)`,
          [actor.ownerId, reviewId, guidance, actor.userId, ...q.params]
        )
      ).rows.length === 1
    );
  }

  private async scheduleReviews(actor: LocalActor) {
    const signal = (
      await this.db.query(
        'SELECT * FROM kee_review_wake WHERE owner_id=? ORDER BY occurred_at LIMIT 1',
        [actor.ownerId]
      )
    ).rows[0];
    if (!signal) return;
    const q = evidenceQuery(
      actor,
      "k.session_id=? AND k.observation_revision=? AND k.review_of IS NULL AND k.state='participated'",
      [signal.session_id!, signal.revision!],
      true
    );
    const candidates = (
      await this.db.query(
        `SELECT * FROM (${q.sql}) e WHERE actor_can_read AND decision_visible AND current_text IS NOT NULL
      AND prior_text IS NOT NULL AND attention_decision=decision_id AND attention_revision=observation_revision
      AND lifecycle='open' AND NOT dispatch_paused AND (before_head!=prior_id OR after_head!=input_id)
      AND NOT EXISTS(SELECT 1 FROM kee_inbox r WHERE r.owner_id=e.owner_id AND r.review_of=e.event_id
        AND r.prior_id=e.before_head AND r.review_input=e.after_head)`,
        q.params
      )
    ).rows;
    const jobs = candidates.map((r) => {
      const id = newEntityId();
      return {
        sql: `INSERT OR IGNORE INTO kee_inbox(owner_id,session_id,decision_id,decision_input,delivery_key,
        prior_id,event_id,state,occurred_at,observation_revision,review_of,review_input)
        VALUES(?,?,?,?,?,?,?,'pending',?,?,?,?)`,
        params: [
          actor.ownerId,
          r.session_id!,
          r.decision_id!,
          r.decision_input!,
          id,
          r.before_head!,
          id,
          signal.occurred_at!,
          r.observation_revision!,
          r.event_id!,
          r.after_head!
        ]
      };
    });
    await this.db.transaction([
      ...jobs,
      {
        sql: 'DELETE FROM kee_review_wake WHERE owner_id=? AND session_id=? AND signal_id=?',
        params: [actor.ownerId, signal.session_id!, signal.signal_id!]
      }
    ]);
  }

  async next(actor: LocalActor) {
    if (await this.homeSource(actor.ownerId)) return undefined;
    await this.scheduleReviews(actor);
    const result = await this.db.query(
      "SELECT event_id FROM kee_inbox WHERE owner_id=? AND state='pending' ORDER BY occurred_at,event_id LIMIT 1",
      [actor.ownerId]
    );
    return result.rows[0] ? String(result.rows[0].event_id) : undefined;
  }

  async source(actor: LocalActor, id: string) {
    if (await this.homeSource(actor.ownerId)) return null;
    const q = evidenceQuery(actor, 'k.event_id=?', [id]);
    const row = (await this.db.query(q.sql, q.params)).rows[0];
    return row &&
      readable(row) &&
      row.actor_can_read &&
      row.current_observation &&
      row.lifecycle === 'open' &&
      !row.dispatch_paused &&
      row.prior_id
      ? {
          priorJudgment: row.review_of ? String(row.previous_summary) : null,
          observation: row.observation_revision
            ? { revision: String(row.observation_revision), guidance: String(row.guidance) }
            : null,
          before: String(row.prior_text),
          after: String(row.current_text),
          revision: Number(row.policy_revision)
        }
      : null;
  }

  async claim(actor: LocalActor, id: string, attempt: string) {
    return (
      (
        await this.db.query(
          "UPDATE kee_inbox SET state='reading',attempt=? WHERE owner_id=? AND event_id=? AND state='pending'",
          [attempt, actor.ownerId, id]
        )
      ).changes === 1
    );
  }
  async finish(
    actor: LocalActor,
    id: string,
    attempt: string,
    state: 'failed' | 'unknown' | 'quiet',
    reason?: FailureReason
  ) {
    await this.db.query(
      "UPDATE kee_inbox SET state=?,report=? WHERE owner_id=? AND event_id=? AND attempt=? AND state='reading'",
      [state, reason ? JSON.stringify({ reason }) : null, actor.ownerId, id, attempt]
    );
  }
  async publish(
    actor: LocalActor,
    id: string,
    attempt: string,
    revision: number,
    report: KeeReport
  ) {
    const q = evidenceQuery(actor, 'k.event_id=?', [id]);
    const written = await this.db.query(
      `UPDATE kee_inbox AS target SET state='participated',report=json_set(?,'$.delivery',json_object(
        'action','private-judgment','mode',e.read_mode,'executorId',proof.subject_id,
        'representedUserId',proof.represented_user,'authorityId',proof.authority_id,'deliveredAt',?))
      FROM (${q.sql}) e JOIN kee_read_authorities proof ON proof.attempt=e.attempt
      WHERE target.owner_id=e.owner_id AND target.event_id=e.event_id AND target.attempt=? AND target.state='reading'
        AND e.decision_visible AND e.prior_text IS NOT NULL AND e.current_text IS NOT NULL
        AND e.actor_can_read AND e.current_observation AND e.policy_revision=? AND e.lifecycle='open' AND NOT e.dispatch_paused
        AND ((e.read_mode='self' AND proof.authority_kind='membership' AND proof.authority_id=e.membership_id
              AND proof.membership_revision=e.membership_revision)
          OR (e.read_mode='represent-owner' AND proof.represented_user=?
              AND proof.authority_id=COALESCE(e.focus_revision,e.observation_revision,e.decision_id)))`,
      [
        JSON.stringify(report),
        new Date().toISOString(),
        ...q.params,
        attempt,
        revision,
        actor.userId
      ]
    );
    if (!written.changes) await this.finish(actor, id, attempt, 'unknown');
  }
  async retry(actor: LocalActor, id: string) {
    if (!(await this.source(actor, id))) return false;
    return (
      (
        await this.db.query(
          "UPDATE kee_inbox SET state='pending',attempt=NULL,report=NULL WHERE owner_id=? AND event_id=? AND state IN ('failed','unknown')",
          [actor.ownerId, id]
        )
      ).changes === 1
    );
  }
  async recover() {
    // A previous governed call may already have consumed budget. Never dispatch it again on boot.
    await this.db.query("UPDATE kee_inbox SET state='unknown' WHERE state='reading'");
  }
}
