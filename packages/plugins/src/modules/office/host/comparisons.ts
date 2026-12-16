import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  sessionDocumentReferencesSchema,
  sessionDocumentSelectionSchema,
  type OfficeComparisonWatch,
  type SessionDocumentReference
} from '@keeco/contracts';
import { DocumentError, type DocumentActor, type DocumentStore } from '@keeco/document';
import { newEntityId } from '@keeco/ids';
import { reviewScopeValid } from '@keeco/office/portable';
import { defineTable, type StorageEngine } from '@keeco/storage/driver';
import { documentReviewScope } from '../document-reference.js';

export const officeComparisonWatchesTable = defineTable({
  name: 'office_comparison_watches',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    owner_kind: { type: 'text' },
    owner_id: { type: 'text' },
    group_digest: { type: 'text' },
    revision: { type: 'integer' },
    selections: { type: 'json' }
  },
  unique: [['tenant_id', 'owner_kind', 'owner_id', 'group_digest']]
});

export class ComparisonConflict extends Error {}

// Membership identifies the backing document rows. Watches belong to the authenticated owner.
type ComparisonActor = DocumentActor & {
  watchOwner: { kind: 'account' | 'local-owner'; id: string };
};
const within = 'tenant_id=? AND owner_kind=? AND owner_id=?';
const ownership = ({ tenantId, watchOwner }: ComparisonActor) => [
  tenantId,
  watchOwner.kind,
  watchOwner.id
];
const comparison = sessionDocumentReferencesSchema.refine(
  (entries) =>
    entries.some((entry) => entry.comparisonRole === 'source') &&
    entries.every((entry) => reviewScopeValid(documentReviewScope(entry.selection)))
);
const create = z.strictObject({ references: comparison });
const expected = z.strictObject({ expectedRevision: z.number().int().positive() });
const update = expected.extend(create.shape);

// Display labels can contain excerpts. Neither user text nor a write grant belongs in a watch.
const positions = z
  .array(
    z.strictObject({
      comparisonRole: z.enum(['source', 'target']),
      selection: sessionDocumentSelectionSchema.omit({
        label: true,
        name: true,
        attachmentId: true
      })
    })
  )
  .min(2)
  .max(16);
type Positions = z.infer<typeof positions>;
function coordinates(references: SessionDocumentReference[]): Positions {
  return references.map(({ comparisonRole, selection }) => {
    const { label: _label, name: _name, attachmentId: _attachment, ...position } = selection;
    return { comparisonRole: comparisonRole!, selection: position };
  });
}

type Admission = <T>(action: () => Promise<T>) => Promise<T>;

export class OfficeComparisonWatches {
  constructor(
    private readonly engine: StorageEngine,
    private readonly documents: Pick<DocumentStore, 'readCurrentMetadataMany'>
  ) {}

  private inspect<T>(
    actor: DocumentActor,
    selected: Positions,
    admit: Admission,
    action: (watch: Pick<OfficeComparisonWatch, 'references' | 'heads'>) => Promise<T>
  ) {
    const ids = [...new Set(selected.map(({ selection }) => selection.documentId))];
    const read = async () => {
      if (!this.documents.readCurrentMetadataMany) throw new Error('document_metadata_unavailable');
      const metadata = await this.documents.readCurrentMetadataMany(actor, ids);
      const heads = ids.map((documentId, index) => {
        const head = metadata[index];
        if (
          !head ||
          head.documentId !== documentId ||
          head.actor.tenantId !== actor.tenantId ||
          head.actor.userId !== actor.userId ||
          !head.format
        )
          throw new DocumentError('document_not_found', 'document: not found');
        const { version, digest, format } = head;
        return { documentId, version, digest, format };
      });
      const references = comparison.parse(
        selected.map(({ selection, comparisonRole }) => ({
          selection: {
            ...selection,
            name:
              metadata[ids.indexOf(selection.documentId)]!.sourceName ||
              selection.format.toUpperCase(),
            label: selection.range || selection.cell || ''
          },
          comparisonRole,
          intent: 'analyze',
          annotations: []
        }))
      );
      return action({ references, heads });
    };
    return admit(read);
  }

  async list(actor: ComparisonActor, admit: Admission) {
    const { rows } = await this.engine.query(
      `SELECT id,revision,selections FROM office_comparison_watches WHERE ${within} ORDER BY id`,
      ownership(actor)
    );
    const items: OfficeComparisonWatch[] = [];
    for (const row of rows) {
      const identity = { id: String(row.id), revision: Number(row.revision) };
      try {
        const selected = positions.parse(JSON.parse(String(row.selections)));
        const watch = await this.inspect(actor, selected, admit, async (value) => value);
        items.push({ ...identity, ...watch });
      } catch {
        // A revoked or missing member hides the whole group, but its owner may still stop it.
        items.push({ ...identity, unavailable: true, references: [], heads: [] });
      }
    }
    return { items };
  }

  async save(actor: ComparisonActor, raw: unknown, admit: Admission, id?: string) {
    const input =
      id === undefined ? { ...create.parse(raw), expectedRevision: undefined } : update.parse(raw);
    const selected = coordinates(input.references);
    const group = new Set(
      selected.map(({ comparisonRole, selection }) =>
        JSON.stringify([comparisonRole, selection.documentId])
      )
    );
    const digest = createHash('sha256')
      .update(JSON.stringify([...group].sort()))
      .digest('hex');
    return this.inspect(actor, selected, admit, async ({ heads }) => {
      for (const { selection } of selected) {
        const head = heads.find((entry) => entry.documentId === selection.documentId)!;
        if (
          head.version !== selection.version ||
          head.digest !== selection.digest ||
          head.format !== selection.format
        )
          throw new ComparisonConflict('文档已更新，请重新核对后再保存跟踪。');
      }
      const owner = ownership(actor);
      const body = JSON.stringify(selected);
      const result =
        input.expectedRevision !== undefined
          ? await this.engine.query(
              `UPDATE office_comparison_watches SET revision=revision+1,selections=?
           WHERE ${within} AND id=? AND revision=? AND group_digest=? RETURNING id`,
              [body, ...owner, id!, input.expectedRevision, digest]
            )
          : await this.engine.query(
              `INSERT INTO office_comparison_watches (id,tenant_id,owner_kind,owner_id,group_digest,revision,selections)
           VALUES (?,?,?,?,?,1,?) ON CONFLICT DO NOTHING RETURNING id`,
              [newEntityId(), ...owner, digest, body]
            );
      if (!result.rows.length)
        throw new ComparisonConflict(
          id ? '跟踪已变化，或基准和目标文档不匹配。请刷新后重试。' : '这组文档已在跟踪中。'
        );
      return { id: String(result.rows[0]!.id) };
    });
  }

  async stop(actor: ComparisonActor, id: string, raw: unknown) {
    const { expectedRevision } = expected.parse(raw);
    const { rows } = await this.engine.query(
      `DELETE FROM office_comparison_watches WHERE ${within} AND id=? AND revision=? RETURNING id`,
      [...ownership(actor), id, expectedRevision]
    );
    if (!rows.length) throw new ComparisonConflict('跟踪已变化，请刷新后重试。');
    return { id };
  }
}
