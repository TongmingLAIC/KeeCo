import { isDeepStrictEqual } from 'node:util';
import { migrateAssetDocument } from '@keeco/contracts';
import { defineTable, type EngineStatement } from '@keeco/storage/driver';
import { fingerprintSpec, type AgentSpec } from './spec.js';
import { fingerprintWorkflowSpec, type WorkflowSpec } from './workflow-spec.js';

/** The pre-migration body of every draft whose text was rewritten, kept once per draft. */
export const assetAuthoringI18nBackupTable = defineTable({
  name: 'asset_authoring_i18n_backup',
  columns: {
    kind: { type: 'text' },
    id: { type: 'text' },
    original: { type: 'json' }
  },
  unique: [['kind', 'id']]
});

export type DraftKind = 'agent' | 'workflow';

/** The current form of a draft spec and its digest, or null when the spec is already current. */
export function migrateDraftText(
  kind: DraftKind,
  spec: unknown
): { spec: AgentSpec | WorkflowSpec; digest: string } | null {
  const migrated = migrateAssetDocument(spec);
  // Compared as stored JSON: key order and undefined members are not changes.
  if (isDeepStrictEqual(asJson(migrated), asJson(spec))) return null;
  return kind === 'agent'
    ? { spec: migrated as AgentSpec, digest: fingerprintSpec(migrated as AgentSpec).digest }
    : {
        spec: migrated as WorkflowSpec,
        digest: fingerprintWorkflowSpec(migrated as WorkflowSpec).digest
      };
}

const asJson = (value: unknown): unknown =>
  value === undefined ? undefined : JSON.parse(JSON.stringify(value));

/** Keeps the first original: a later migration of the same draft never replaces it. */
export const draftTextBackup = (
  kind: DraftKind,
  id: string,
  original: unknown
): EngineStatement => ({
  sql: 'INSERT INTO asset_authoring_i18n_backup (kind, id, original) VALUES (?,?,?) ON CONFLICT (kind, id) DO NOTHING',
  params: [kind, id, JSON.stringify(original)]
});
