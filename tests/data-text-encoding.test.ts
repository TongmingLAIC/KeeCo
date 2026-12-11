import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { parseTable } from '@keeco/plugins/data';
import { localDataAttachments } from '@keeco/plugins/data/host/attachments';
import { localDataProjectFiles } from '@keeco/plugins/data/host/project-files';

// GBK bytes for "名称,值\r\n张三,1" (名=C3FB 称=B3C6 值=D6B5 张=D5C5 三=C8FD)
const GBK_CSV = Buffer.from([
  0xc3, 0xfb, 0xb3, 0xc6, 0x2c, 0xd6, 0xb5, 0x0d, 0x0a, 0xd5, 0xc5, 0xc8, 0xfd, 0x2c, 0x31
]);

const UTF16LE_CSV = Buffer.concat([
  Buffer.from([0xff, 0xfe]),
  Buffer.from('名称,值\r\n张三,1', 'utf16le')
]);

const UTF16BE_CSV = Buffer.concat([
  Buffer.from([0xfe, 0xff]),
  Buffer.from('名称,值\r\n张三,1', 'utf16le').swap16()
]);

const UTF8_BOM_CSV = Buffer.concat([
  Buffer.from([0xef, 0xbb, 0xbf]),
  Buffer.from('名称,值\r\n张三,1', 'utf8')
]);

const BINARY_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
const UNDECODABLE_TEXT_BYTES = Buffer.from([0xff, 0x80, 0xff]);
const INVALID_UTF8_BOM_BYTES = Buffer.from([0xef, 0xbb, 0xbf, 0xc3, 0xfb]);

function makeAttachmentOwner(content: Buffer, name = 'sample.csv', mediaType = 'text/csv') {
  const actor = { tenantId: newEntityId(), userId: newEntityId() };
  const file = { id: newEntityId(), name, mediaType, content };
  const owner = localDataAttachments({
    actor: async () => actor,
    attachments: {
      read: async (_actor, id) => {
        if (id !== file.id) throw new Error('not_found');
        return file;
      },
      publish: async () => {
        throw new Error('unexpected_write');
      }
    },
    extract: async () => {
      throw new Error('unexpected_extract');
    }
  });
  return { owner, file };
}

function makeProjectFileOwner(bytes: Buffer, path = 'reports/sample.csv') {
  const actor = { tenantId: newEntityId(), userId: newEntityId() };
  const projectId = newEntityId();
  const fileId = newEntityId();
  const digest = createHash('sha256').update(bytes).digest('hex');
  const owner = localDataProjectFiles({
    port: {
      files: {
        readBytes: async () => ({
          fileId,
          bytes,
          file: {
            path,
            version: 1,
            digest,
            sizeBytes: bytes.byteLength,
            updatedAt: new Date().toISOString(),
            lifecycle: 'alive' as const
          }
        }),
        sourcePath: async () => path,
        list: async () => ({ prefix: '', entries: [], truncated: false })
      },
      target: async () => ({ projectId }),
      extract: async () => {
        throw new Error('unexpected_extract');
      }
    },
    actor,
    sessionId: newEntityId(),
    subjectId: actor.userId,
    signal: new AbortController().signal,
    authorize: async () => {}
  });
  return { owner, path };
}

describe('data CSV text encoding detection (issue #1188)', () => {
  it.each([
    ['GBK', GBK_CSV],
    ['UTF-16LE with BOM', UTF16LE_CSV],
    ['UTF-16BE with BOM', UTF16BE_CSV],
    ['UTF-8 with BOM', UTF8_BOM_CSV]
  ])('decodes %s CSV in localDataAttachments and parses table rows', async (_label, bytes) => {
    const { owner, file } = makeAttachmentOwner(bytes);
    const result = await owner.read(file.id);
    expect(result.text).toBe('名称,值\r\n张三,1');
    expect(parseTable(result.text)).toEqual({
      columns: ['名称', '值'],
      rows: [{ 名称: '张三', 值: '1' }]
    });
  });

  it.each([
    ['GBK', GBK_CSV],
    ['UTF-16LE with BOM', UTF16LE_CSV],
    ['UTF-16BE with BOM', UTF16BE_CSV],
    ['UTF-8 with BOM', UTF8_BOM_CSV]
  ])('decodes %s CSV in localDataProjectFiles and parses table rows', async (_label, bytes) => {
    const { owner, path } = makeProjectFileOwner(bytes);
    const result = await owner.read(path);
    expect(result.text).toBe('名称,值\r\n张三,1');
    expect(parseTable(result.text)).toEqual({
      columns: ['名称', '值'],
      rows: [{ 名称: '张三', 值: '1' }]
    });
  });

  it('distinguishes binary files from unsupported text encodings in both attachment and project-file paths', async () => {
    const binAttachment = makeAttachmentOwner(BINARY_BYTES);
    await expect(binAttachment.owner.read(binAttachment.file.id)).rejects.toThrow(
      'data_source_format_unsupported'
    );

    const binProject = makeProjectFileOwner(BINARY_BYTES);
    await expect(binProject.owner.read(binProject.path)).rejects.toThrow(
      'data_source_format_unsupported'
    );

    const badEncAttachment = makeAttachmentOwner(UNDECODABLE_TEXT_BYTES);
    await expect(badEncAttachment.owner.read(badEncAttachment.file.id)).rejects.toThrow(
      'data_source_encoding_unsupported'
    );

    const badEncProject = makeProjectFileOwner(UNDECODABLE_TEXT_BYTES);
    await expect(badEncProject.owner.read(badEncProject.path)).rejects.toThrow(
      'data_source_encoding_unsupported'
    );

    const badUtf8BomProject = makeProjectFileOwner(INVALID_UTF8_BOM_BYTES);
    await expect(badUtf8BomProject.owner.read(badUtf8BomProject.path)).rejects.toThrow(
      'data_source_encoding_unsupported'
    );
  });
});
