import { describe, expect, it } from 'vitest';
import {
  AGENT_COMPOSER_FILE_ACCEPT,
  AGENT_COMPOSER_MAX_ATTACHMENT_BYTES,
  composerAttachmentKind,
  filesFromClipboard,
  filesFromDataTransfer,
  formatAttachmentSize,
  attachmentTypeBadge,
  isImageComposerAttachment,
  markdownFileFromPastedText,
  namedPastedFile,
  uniquePastedMarkdownName,
  visibleComposerMessage
} from './composerAttachments';

function clipboardData(files: File[], extraItems: DataTransferItem[] = []) {
  const items = [
    ...files.map(
      (file) =>
        ({
          kind: 'file',
          type: file.type,
          getAsFile: () => file
        }) as DataTransferItem
    ),
    ...extraItems
  ];
  return {
    files: files as unknown as FileList,
    items: items as unknown as DataTransferItemList
  };
}

describe('composerAttachments', () => {
  it('collects copied files and unnamed clipboard images', () => {
    const notes = new File(['brief'], 'brief.md', { type: 'text/markdown' });
    const screenshot = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], '', {
      type: 'image/png'
    });
    const files = filesFromDataTransfer(clipboardData([notes, screenshot]));
    expect(files.map((file) => file.name)).toEqual(['brief.md', 'pasted-2.png']);
  });

  it('does not duplicate files that appear in both files and items', () => {
    const file = new File(['rows'], 'rows.csv', { type: 'text/csv' });
    expect(filesFromDataTransfer(clipboardData([file]))).toHaveLength(1);
  });

  it('keeps a single clipboard image when files and items disagree on lastModified', () => {
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const fromFiles = new File([bytes], 'image.png', {
      type: 'image/png',
      lastModified: 1
    });
    const fromItems = new File([bytes], 'image.png', {
      type: 'image/png',
      lastModified: 2
    });
    const files = filesFromDataTransfer({
      files: [fromFiles] as unknown as FileList,
      items: [
        {
          kind: 'file',
          type: fromItems.type,
          getAsFile: () => fromItems
        } as DataTransferItem
      ] as unknown as DataTransferItemList
    });
    expect(files).toHaveLength(1);
    expect(files[0].name).toBe('image.png');
  });

  it('still reads unnamed clipboard images from items when files is empty', () => {
    const screenshot = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], '', {
      type: 'image/png'
    });
    const files = filesFromDataTransfer({
      files: [] as unknown as FileList,
      items: [
        {
          kind: 'file',
          type: screenshot.type,
          getAsFile: () => screenshot
        } as DataTransferItem
      ] as unknown as DataTransferItemList
    });
    expect(files.map((file) => file.name)).toEqual(['pasted-1.png']);
  });

  it('keeps distinct OS selections even when the file names and sizes match', () => {
    const first = new File(['x'], 'blob');
    const second = new File(['y'], 'blob');
    const files = filesFromDataTransfer(clipboardData([first, first, second]));
    expect(files).toHaveLength(2);
    expect(files[0]).toBe(first);
    expect(files[1]).toBe(second);
    expect(namedPastedFile(first, 0)).toBe(first);
  });

  it('classifies images, office files and code by name or media type', () => {
    expect(isImageComposerAttachment('shot.png', '')).toBe(true);
    expect(composerAttachmentKind('deck.pptx', '')).toBe('presentation');
    expect(composerAttachmentKind('slides.ppt', 'application/vnd.ms-powerpoint')).toBe(
      'presentation'
    );
    expect(composerAttachmentKind('model.ts', 'text/plain')).toBe('code');
    expect(composerAttachmentKind('brief.md', 'text/markdown')).toBe('document');
    expect(composerAttachmentKind('论文升级版.doc', 'application/msword')).toBe('document');
    expect(composerAttachmentKind('销售台账.xls', 'application/vnd.ms-excel')).toBe('spreadsheet');
    expect(composerAttachmentKind('费用.xlsx', '')).toBe('spreadsheet');
    expect(formatAttachmentSize(2048)).toBe('2 KB');
    expect(visibleComposerMessage('请查看附件', 1)).toBe('');
    expect(visibleComposerMessage('请总结附件', 1)).toBe('请总结附件');
  });

  it('rolls a rounded 1024 KB attachment into megabytes', () => {
    expect(formatAttachmentSize(1_048_064)).toBe('1.0 MB');
  });

  it('does not restrict the native file picker by type or a 10 MB size cap', () => {
    expect(AGENT_COMPOSER_FILE_ACCEPT).toBe('');
    expect(AGENT_COMPOSER_MAX_ATTACHMENT_BYTES).toBeGreaterThan(10 * 1024 * 1024);
  });

  it('turns pasted text over 500 characters into input.md', async () => {
    const longText = '字'.repeat(501);
    const files = filesFromClipboard({
      files: [] as unknown as FileList,
      items: [] as unknown as DataTransferItemList,
      getData: (type: string) => (type === 'text/plain' || type === 'text' ? longText : '')
    });
    expect(files).toHaveLength(1);
    expect(files[0].name).toBe('input.md');
    expect(files[0].type).toBe('text/markdown');
    await expect(files[0].text()).resolves.toBe(longText);
  });

  it('leaves short pasted text in the clipboard for the input', () => {
    const files = filesFromClipboard({
      files: [] as unknown as FileList,
      items: [] as unknown as DataTransferItemList,
      getData: () => '字'.repeat(500)
    });
    expect(files).toEqual([]);
  });

  it('prefers copied files over long pasted text', () => {
    const notes = new File(['brief'], 'brief.md', { type: 'text/markdown' });
    const files = filesFromClipboard({
      ...clipboardData([notes]),
      getData: () => '字'.repeat(800)
    });
    expect(files.map((file) => file.name)).toEqual(['brief.md']);
  });

  it('avoids colliding with an existing input.md attachment', () => {
    expect(uniquePastedMarkdownName(['input.md', 'notes.md'])).toBe('input-2.md');
    expect(markdownFileFromPastedText('body', ['input.md', 'input-2.md']).name).toBe('input-3.md');
  });

  it('uses a circular letter badge for common file types', () => {
    expect(attachmentTypeBadge('通明湖.pptx', 'presentation')).toEqual({
      letter: 'P',
      tone: 'presentation'
    });
    expect(attachmentTypeBadge('deep-research-report (1).md')).toEqual({
      letter: 'M',
      tone: 'markdown'
    });
    expect(attachmentTypeBadge('notes.docx')).toEqual({ letter: 'W', tone: 'document' });
  });
});
