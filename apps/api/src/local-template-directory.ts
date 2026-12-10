import { basename, extname } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { SqliteDatabase } from '@keeco/storage';
import { sha256BytesHex, sha256Hex } from '@keeco/contracts/sha256';
import {
  builtinTemplateManifest,
  type OfficeTemplateFormat,
  type OfficeTemplateKind
} from '@keeco/office';
import type { sqliteOfficeTemplateCatalog, TemplateBlobPort } from '@keeco/plugins/documents';
import type { LocalActor } from './app-core.js';
import { mountResourceDirectory, resourceFileName } from './local-resource-directory.js';

export async function mountLocalTemplateDirectory(options: {
  app: FastifyInstance;
  db: SqliteDatabase;
  root: string;
  catalog: Awaited<ReturnType<typeof sqliteOfficeTemplateCatalog>>;
  blobs: TemplateBlobPort;
  owner(): Promise<LocalActor | null>;
}) {
  const { app, db, root, catalog, blobs, owner } = options;
  const select = `SELECT t.id,t.name,t.key,t.kind,t.format,r.id AS revision,r.artifact_id,r.digest
    FROM office_templates t JOIN office_template_revisions r ON r.id=t.latest_revision_id
    WHERE t.tenant_id=? AND t.created_by=? AND t.project_id IS NULL AND t.status='active' AND r.revoked=0`;
  const nameOf = (path: string) => basename(path, extname(path)).slice(0, 255);
  const rename = (actor: LocalActor, id: string, path: string) =>
    db.query(
      'UPDATE office_templates SET name=?,updated_at=? WHERE tenant_id=? AND created_by=? AND project_id IS NULL AND id=? AND name<>?',
      [nameOf(path), new Date().toISOString(), actor.tenantId, actor.userId, id, nameOf(path)]
    );
  const view = await mountResourceDirectory(
    app,
    db,
    {
      kind: 'templates',
      root,
      marker: (path) => !basename(path).startsWith('~$') && /\.(docx|xlsx|pptx)$/iu.test(path),
      sources: async (actor) =>
        (await db.query(select, [actor.tenantId, actor.userId])).rows.map((row) => {
          const path = `${resourceFileName(String(row.name), String(row.id))}.${row.format}`;
          return {
            id: String(row.id),
            version: String(row.revision),
            path,
            files: async () => [
              { path, content: await blobs.get(actor.tenantId, String(row.artifact_id)) }
            ]
          };
        }),
      async adopt(actor, path, files, prior) {
        const content = files[0]!.content;
        const format = extname(path).slice(1).toLowerCase() as OfficeTemplateFormat;
        const key = `disk.${sha256Hex(path)}`;
        const current = (
          await db.query(`${select} AND ${prior ? 't.id' : 't.key'}=?`, [
            actor.tenantId,
            actor.userId,
            prior?.id ?? key
          ])
        ).rows[0];
        if (prior && (!current || current.format !== format))
          throw new Error('local_template_identity_changed');
        const digest = `sha256:${sha256BytesHex(content)}`;
        if (current?.digest === digest) {
          await rename(actor, String(current.id), path);
          return { id: String(current.id), version: String(current.revision) };
        }
        const manifest = builtinTemplateManifest(format, content);
        const kind: OfficeTemplateKind =
          current?.kind === 'theme' ||
          (!current && format === 'pptx' && Array.isArray(JSON.parse(manifest).layouts))
            ? 'theme'
            : 'template';
        const result = (await catalog.mutate(
          {
            actor,
            key: `disk:${sha256Hex(JSON.stringify([path, current?.revision, digest]))}`,
            digest,
            assertCommit: async () => {
              const active = await owner();
              if (active?.ownerId !== actor.ownerId) throw new Error('local_owner_changed');
            }
          },
          (port) =>
            port.save({
              actor,
              key: String(current?.key ?? key),
              name: nameOf(path),
              format,
              kind,
              bytes: content,
              manifest
            })
        )) as { templateId: string; revisionId: string };
        await rename(actor, result.templateId, path);
        return { id: result.templateId, version: result.revisionId };
      },
      async moved(actor, id, path) {
        await rename(actor, id, path);
      }
    },
    owner
  );
  catalog.bindLocalLibrary(view);
  return view;
}
