import { describe, expect, it } from 'vitest';
import { callFile, callOutputText } from './callFilePresentation';
import { recordedTools } from '../plugins/recordedTools';
import { presentCall } from './callPresentation';
import type { SessionItemView } from './types';
const item = (payload: unknown): SessionItemView => ({
  itemId: 'call',
  sessionId: 'session',
  kind: 'call',
  parentItemId: null,
  revision: 1,
  throughCursor: 'cursor',
  audience: 'members',
  payload
});

describe('file targets from call receipts', () => {
  it('decodes historical envelopes and keeps full paths separate from visible basenames', () => {
    expect(
      callFile(
        item({
          tool: 'read_file',
          detail: JSON.stringify({
            parameters: { file_path: '/work/src/service.ts' },
            output: { content: 'source body' }
          })
        }),
        []
      )
    ).toMatchObject({ name: 'service.ts', path: '/work/src/service.ts', content: 'source body' });
  });
  it('preserves a resource locator and requested version for authorized preview', () => {
    expect(
      callFile(
        item({
          tool: 'session.resource.read',
          receipt: {
            parameters: { resourceId: 'attachment:file', versionRef: 'v3' },
            output: { name: 'notes.md', text: 'notes' }
          }
        }),
        []
      )
    ).toMatchObject({ name: 'notes.md', resourceId: 'attachment:file', versionRef: 'v3' });
  });
  it('does not invent a disk path for a hosted document', () => {
    expect(
      callFile(
        item({
          tool: 'office.use',
          receipt: {
            output: { documentId: 'doc-1', sourceName: '演示.pptx', version: 1 }
          }
        }),
        []
      )
    ).toMatchObject({ name: '演示.pptx', path: '演示.pptx', documentId: 'doc-1' });
  });
  it('presents native Office receipts as the same document and committed revision', () => {
    const saved = item({
      tool: 'office.create',
      status: 'succeeded',
      detail: JSON.stringify({
        parameters: JSON.stringify({ arguments: { title: '验收清单', format: 'docx' } }),
        output: JSON.stringify({
          isError: false,
          content: [],
          value: {
            documentId: 'saved-document',
            sourceName: '验收清单.docx',
            version: 1,
            digest: 'a'.repeat(64),
            metadata: { blocks: [{ text: '待验证' }] }
          }
        })
      })
    });
    expect(presentCall(saved.payload)).toMatchObject({ label: '创建文档', documentText: '待验证' });
    expect(callFile(saved, [saved])).toMatchObject({
      documentId: 'saved-document',
      name: '验收清单.docx'
    });
    expect(recordedTools.fileVersion(saved)).toEqual({
      resourceId: 'document:saved-document',
      versionRef: 'v1',
      digest: 'sha256:' + 'a'.repeat(64),
      localFile: { documentId: 'saved-document', name: '验收清单.docx' }
    });
    const edit = item({
      tool: 'office.transact',
      receipt: { parameters: { documentId: 'saved-document' } }
    });
    expect(callFile(edit, [saved])?.name).toBe('验收清单.docx');
    expect(callFile({ ...edit, sessionId: 'another-session' }, [saved])).toBeUndefined();
    const failed = item({
      tool: 'office.create',
      status: 'succeeded',
      receipt: {
        output: {
          isError: true,
          value: {
            documentId: 'invented',
            sourceName: '不存在.docx',
            version: 1,
            digest: 'a'.repeat(64)
          }
        }
      }
    });
    expect(recordedTools.fileVersion(failed)).toBeUndefined();
    expect(callFile(failed, [])).toBeUndefined();
  });
  it('does not turn paths in arbitrary tool output into file links', () => {
    expect(
      callFile(item({ tool: 'web.search', receipt: { output: { path: '/tmp/example.txt' } } }), [])
    ).toBeUndefined();
  });
  it('omits Office layout diagnostics even when no prose body was returned', () => {
    const view = presentCall({
      tool: 'office.use',
      receipt: {
        output: {
          sourceName: '演示.pptx',
          metadata: {
            theme: { fonts: 'Calibri' },
            kernelVersion: 'private',
            slides: [{ elements: [{ text: '标题' }] }]
          }
        }
      }
    });
    expect(view.documentText).toBe('标题');
    expect(view.output).toBeUndefined();
  });
  it('preserves false and zero results and empty terminal output', () => {
    expect(callOutputText(false)).toBe('false');
    expect(callOutputText(0)).toBe('0');
    expect(callOutputText({ stdout: '', stderr: '', exitCode: 0 })).toBe('');
  });
});
