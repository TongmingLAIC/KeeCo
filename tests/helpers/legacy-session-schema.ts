import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Pool } from 'pg';

/**
 * The session store selects every declared column, so a rehearsal pinned to a
 * schema below 1117 cannot drive it until the later additive migrations have
 * run. A file already in the rehearsal's ledger is left alone; the others are
 * applied by hand, and `dropCurrentSessionColumns` undoes exactly those before
 * a rehearsal runs the real chain, whose ledger does not know them.
 */
interface AdditiveStep {
  readonly file: string;
  /** Only the statements the store needs, when the file also touches tables a pinned schema lacks. */
  readonly apply?: string;
  /** A rehearsal below this file lacks the tables the step touches. */
  readonly requires?: string;
  readonly undo: readonly string[];
}

const STEPS: readonly AdditiveStep[] = [
  {
    file: '0168_session_dispatch_control.sql',
    apply:
      'ALTER TABLE sessions ADD COLUMN IF NOT EXISTS dispatch_paused boolean NOT NULL DEFAULT false',
    undo: ['ALTER TABLE sessions DROP COLUMN IF EXISTS dispatch_paused']
  },
  {
    file: '0175_session_fork_origin.sql',
    undo: ['ALTER TABLE sessions DROP COLUMN IF EXISTS fork_origin']
  },
  {
    file: '0198_session_title_source.sql',
    undo: ['ALTER TABLE sessions DROP COLUMN IF EXISTS title_source']
  },
  {
    file: '0262_session_question_sources.sql',
    requires: '0165_session_delegations.sql',
    undo: [
      `ALTER TABLE session_questions DROP COLUMN IF EXISTS source_key,
        DROP COLUMN IF EXISTS response_mode`
    ]
  },
  {
    file: '0293_session_goal_attention.sql',
    undo: ['ALTER TABLE session_goals DROP COLUMN IF EXISTS attention']
  },
  {
    file: '0294_session_goal_completion.sql',
    undo: ['ALTER TABLE session_goals DROP COLUMN IF EXISTS completion']
  },
  {
    file: '0314_session_import_origin.sql',
    undo: ['ALTER TABLE sessions DROP COLUMN IF EXISTS import_origin']
  },
  {
    // 0319 also creates peer grant tables that need later identity tables.
    file: '0319_peer_session_grants.sql',
    apply: 'ALTER TABLE session_drafts ADD COLUMN IF NOT EXISTS peer_binding jsonb',
    undo: ['ALTER TABLE session_drafts DROP COLUMN IF EXISTS peer_binding']
  },
  {
    file: '0389_session_agent_draft_targets.sql',
    undo: [
      'ALTER TABLE sessions DROP CONSTRAINT IF EXISTS sessions_agent_draft_target_complete',
      `ALTER TABLE sessions DROP COLUMN IF EXISTS authoring_agent_id,
        DROP COLUMN IF EXISTS authoring_draft_version`
    ]
  },
  {
    file: '0422_session_queue_position.sql',
    undo: ['ALTER TABLE session_inputs DROP COLUMN IF EXISTS queue_position']
  },
  {
    file: '0800_session_core_columns.sql',
    undo: [
      `ALTER TABLE sessions DROP COLUMN IF EXISTS external_history,
        DROP COLUMN IF EXISTS fork_source_session_id`,
      'DROP INDEX IF EXISTS sessions_fork_source_idx',
      `ALTER TABLE session_inputs DROP COLUMN IF EXISTS debug_agent_id,
        DROP COLUMN IF EXISTS debug_user_id, DROP COLUMN IF EXISTS claimed_by_run,
        DROP COLUMN IF EXISTS adopted_by_run, DROP COLUMN IF EXISTS continuation_run_id,
        DROP COLUMN IF EXISTS discussion_review_input_id`,
      `ALTER TABLE session_events DROP COLUMN IF EXISTS process_sourced,
        DROP COLUMN IF EXISTS process_generation, DROP COLUMN IF EXISTS process_revision,
        DROP COLUMN IF EXISTS has_decision`,
      `ALTER TABLE session_items DROP COLUMN IF EXISTS first_seq,
        DROP COLUMN IF EXISTS input_seq, DROP COLUMN IF EXISTS answering_input_seq,
        DROP COLUMN IF EXISTS source_input_seq, DROP COLUMN IF EXISTS compacted,
        DROP COLUMN IF EXISTS item_status, DROP COLUMN IF EXISTS approval_status,
        DROP COLUMN IF EXISTS plugin_state, DROP COLUMN IF EXISTS needs_attention`,
      'DROP FUNCTION IF EXISTS keeco_session_json_integer(jsonb)',
      'DROP FUNCTION IF EXISTS keeco_session_json_text(jsonb)'
    ]
  },
  {
    file: '0822_run_principal_columns.sql',
    undo: [
      `ALTER TABLE agent_runs
        DROP COLUMN IF EXISTS principal_subject_id, DROP COLUMN IF EXISTS principal_subject_kind`
    ]
  },
  {
    file: '1010_session_admission_columns.sql',
    undo: [
      'DROP TRIGGER IF EXISTS session_input_content_bytes ON session_inputs',
      'DROP FUNCTION IF EXISTS session_input_content_bytes()',
      `ALTER TABLE session_inputs DROP COLUMN IF EXISTS quota_owner,
        DROP COLUMN IF EXISTS answer_question_id, DROP COLUMN IF EXISTS content_bytes`,
      'ALTER TABLE session_events DROP COLUMN IF EXISTS delegation_id'
    ]
  },
  {
    // 1111 also retires 0993's list columns; a rehearsal below 0993 has none to retire.
    file: '1111_session_delegation_list_contract.sql',
    requires: '0165_session_delegations.sql',
    apply: `ALTER TABLE session_delegations
      ALTER COLUMN resource_keys DROP DEFAULT,
      ALTER COLUMN resource_keys TYPE jsonb USING to_jsonb(resource_keys),
      ALTER COLUMN resource_keys SET DEFAULT '[]'::jsonb,
      ALTER COLUMN wait_for DROP DEFAULT,
      ALTER COLUMN wait_for TYPE jsonb USING to_jsonb(wait_for),
      ALTER COLUMN wait_for SET DEFAULT '[]'::jsonb;
    ALTER TABLE session_questions
      ALTER COLUMN waiting_delegation_ids DROP DEFAULT,
      ALTER COLUMN waiting_delegation_ids TYPE jsonb USING to_jsonb(waiting_delegation_ids),
      ALTER COLUMN waiting_delegation_ids SET DEFAULT '[]'::jsonb`,
    undo: [
      `CREATE FUNCTION keeco_shim_session_text_list(list jsonb) RETURNS text[] LANGUAGE sql IMMUTABLE AS $$
         SELECT COALESCE(array_agg(value ORDER BY position), '{}')
         FROM jsonb_array_elements_text(list) WITH ORDINALITY AS item(value, position)$$`,
      `ALTER TABLE session_delegations
        ALTER COLUMN resource_keys DROP DEFAULT,
        ALTER COLUMN resource_keys TYPE text[] USING keeco_shim_session_text_list(resource_keys),
        ALTER COLUMN resource_keys SET DEFAULT '{}',
        ALTER COLUMN wait_for DROP DEFAULT,
        ALTER COLUMN wait_for TYPE text[] USING keeco_shim_session_text_list(wait_for),
        ALTER COLUMN wait_for SET DEFAULT '{}'`,
      `ALTER TABLE session_questions
        ALTER COLUMN waiting_delegation_ids DROP DEFAULT,
        ALTER COLUMN waiting_delegation_ids TYPE text[] USING keeco_shim_session_text_list(waiting_delegation_ids),
        ALTER COLUMN waiting_delegation_ids SET DEFAULT '{}'`,
      'DROP FUNCTION keeco_shim_session_text_list(jsonb)'
    ]
  },
  {
    file: '1116_session_project_file_receipts.sql',
    undo: [
      'ALTER TABLE session_items DROP COLUMN IF EXISTS project_file_receipt',
      'DROP INDEX IF EXISTS session_project_file_receipt_idx'
    ]
  },
  {
    file: '1117_workspace_file_receipts.sql',
    undo: [
      'ALTER TABLE session_items DROP COLUMN IF EXISTS workspace_file_receipt',
      'DROP INDEX IF EXISTS session_workspace_file_receipt_idx'
    ]
  }
];

async function ledger(pool: Pick<Pool, 'query'>): Promise<Set<string>> {
  const { rows } = await pool.query<{ name: string }>('SELECT name FROM keeco_schema_migrations');
  return new Set(rows.map((row) => row.name));
}

function pending(step: AdditiveStep, applied: ReadonlySet<string>): boolean {
  return !applied.has(step.file) && (!step.requires || applied.has(step.requires));
}

export async function applyCurrentSessionColumns(pool: Pick<Pool, 'query'>): Promise<void> {
  const applied = await ledger(pool);
  for (const step of STEPS)
    if (pending(step, applied))
      await pool.query(step.apply ?? (await readFile(resolve('migrations', step.file), 'utf8')));
}

export async function dropCurrentSessionColumns(pool: Pick<Pool, 'query'>): Promise<void> {
  const applied = await ledger(pool);
  for (const step of [...STEPS].reverse())
    if (pending(step, applied)) for (const sql of step.undo) await pool.query(sql);
}
