import { createHash } from 'node:crypto';
import type { DocumentActor, DocumentAttachments } from '@keeco/document';
import type { AttachmentTextExtraction } from '@keeco/plugins/documents';
import {
  dataSheetSnapshot,
  textDigest,
  type DataResourceOwner,
  type VersionRef
} from '@keeco/plugins/data';
import { decodeDataTextBytes } from './text-decoding.js';

/** Originals remain with the attachment owner. Parsed bytes have their own digest. */
export function localDataAttachments(options: {
  attachments: DocumentAttachments;
  actor(): Promise<DocumentActor>;
  extract(actor: DocumentActor, id: string): Promise<AttachmentTextExtraction>;
}) {
  const read = async (id: string) => {
    const actor = { ...(await options.actor()) };
    const file = await options.attachments.read(actor, id);
    const digest = `sha256:${createHash('sha256').update(file.content).digest('hex')}`;
    const source: VersionRef = {
      resource: { kind: 'keeco', owner: 'artifact', entityId: file.artifactId ?? file.id },
      revision: digest,
      digest,
      readMode: 'immutable'
    };
    let text: string;
    if (
      /^(text\/|application\/json(?:;|$))/.test(file.mediaType) ||
      /\.(txt|md|csv|json)$/i.test(file.name)
    ) {
      text = decodeDataTextBytes(file.content);
    } else {
      const parsed = await options.extract(actor, id);
      if (parsed.contentDigest !== digest || parsed.parseDigest !== textDigest(parsed.text))
        throw new Error('data_source_changed');
      if (parsed.truncated) throw new Error('data_attachment_partial_extraction');
      source.extraction = { digest: parsed.parseDigest, parserVersion: parsed.parserVersion };
      text =
        /\.xlsx$/i.test(file.name) && parsed.sheets
          ? dataSheetSnapshot(parsed.sheets)
          : parsed.text;
      if (/\.xlsx$/i.test(file.name)) {
        if (!parsed.sheets) throw new Error('data_sheet_structure_unavailable');
        source.extraction = { digest: textDigest(text), parserVersion: 'office-sheets-v1' };
      }
    }
    const current = await options.actor();
    if (current.tenantId !== actor.tenantId || current.userId !== actor.userId)
      throw new Error('data_authorization_changed');
    return { name: file.name, text, source };
  };
  const resources: DataResourceOwner = {
    async authorizeRead(inv, source) {
      // Retained model evidence requires the original bytes and extraction,
      // as well as current access to the attachment.
      await resources.read(inv, source);
    },
    async read(inv, source) {
      inv.signal.throwIfAborted();
      if (
        source.resource.kind !== 'keeco' ||
        source.resource.owner !== 'artifact' ||
        source.readMode !== 'immutable'
      )
        throw new Error('data_source_unsupported');
      const current = await read(source.resource.entityId);
      if (
        current.source.digest !== source.digest ||
        current.source.revision !== source.revision ||
        current.source.extraction?.digest !== source.extraction?.digest ||
        current.source.extraction?.parserVersion !== source.extraction?.parserVersion
      )
        throw new Error('data_source_changed');
      inv.signal.throwIfAborted();
      return current.text;
    }
  };
  return { read, resources };
}
