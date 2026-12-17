/** Empty accept lets the native picker enable every file, including .doc/.xls. */
export const AGENT_COMPOSER_FILE_ACCEPT = '';

/** Shared with the attachment API. Client checks only to fail closed before upload. */
export const AGENT_COMPOSER_MAX_ATTACHMENT_BYTES = 200 * 1024 * 1024;

export type ComposerAttachmentKind =
  'image' | 'pdf' | 'spreadsheet' | 'presentation' | 'document' | 'code' | 'data' | 'file';

const imageExtensions = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);
const spreadsheetExtensions = new Set(['.csv', '.tsv', '.xlsx', '.xls', '.xlsm', '.xlsb']);
const presentationExtensions = new Set(['.pptx', '.ppt', '.pptm']);
const documentExtensions = new Set([
  '.md',
  '.markdown',
  '.txt',
  '.log',
  '.pdf',
  '.doc',
  '.docx',
  '.docm',
  '.html',
  '.htm'
]);
const dataExtensions = new Set(['.json', '.jsonl', '.ndjson', '.yaml', '.yml', '.toml', '.xml']);
const codeExtensions = new Set([
  '.go',
  '.py',
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.tsx',
  '.jsx',
  '.java',
  '.kt',
  '.c',
  '.cpp',
  '.h',
  '.hpp',
  '.cs',
  '.rs',
  '.rb',
  '.php',
  '.swift',
  '.sql',
  '.sh',
  '.bash',
  '.zsh',
  '.ps1',
  '.ini',
  '.env'
]);

export const PASTED_TEXT_ATTACHMENT_THRESHOLD = 500;
export const PASTED_TEXT_ATTACHMENT_NAME = 'input.md';
export const ATTACHMENT_ONLY_MESSAGE = '请查看附件';

export function filesFromDataTransfer(
  data: Pick<DataTransfer, 'files' | 'items'> | null | undefined
): File[] {
  if (!data) return [];
  const seen = new Set<string>();
  const files: File[] = [];

  function push(file: File | null | undefined) {
    if (!file) return;
    const key = clipboardFileKey(file);
    if (seen.has(key)) return;
    seen.add(key);
    files.push(namedPastedFile(file, files.length));
  }

  const listed = Array.from(data.files ?? []);
  if (listed.length > 0) {
    listed.forEach(push);
    return files;
  }

  const items = data.items;
  if (items) {
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index];
      if (item.kind === 'file') push(item.getAsFile());
    }
  }
  return files;
}

function clipboardFileKey(file: File) {
  return `${file.name}:${file.size}:${file.type}`;
}

export function filesFromClipboard(
  data:
    | (Pick<DataTransfer, 'files' | 'items'> & Partial<Pick<DataTransfer, 'getData'>>)
    | null
    | undefined,
  existingNames: readonly string[] = []
): File[] {
  const files = filesFromDataTransfer(data);
  if (files.length) return files;
  const text = pastedPlainText(data);
  if (characterCount(text) <= PASTED_TEXT_ATTACHMENT_THRESHOLD) return [];
  return [markdownFileFromPastedText(text, existingNames)];
}

export function markdownFileFromPastedText(
  text: string,
  existingNames: readonly string[] = []
): File {
  return new File([text], uniquePastedMarkdownName(existingNames), {
    type: 'text/markdown'
  });
}

export function uniquePastedMarkdownName(existingNames: readonly string[] = []) {
  const used = new Set(existingNames.map((name) => name.trim().toLocaleLowerCase()));
  if (!used.has(PASTED_TEXT_ATTACHMENT_NAME)) return PASTED_TEXT_ATTACHMENT_NAME;
  for (let sequence = 2; sequence < 1000; sequence += 1) {
    const name = `input-${sequence}.md`;
    if (!used.has(name)) return name;
  }
  return `input-${Date.now()}.md`;
}

export function characterCount(value: string) {
  return Array.from(value).length;
}

export function visibleComposerMessage(message: string, attachmentCount = 0) {
  const normalized = message.trim();
  if (attachmentCount > 0 && normalized === ATTACHMENT_ONLY_MESSAGE) return '';
  return message;
}

function pastedPlainText(data: Partial<Pick<DataTransfer, 'getData'>> | null | undefined): string {
  if (!data || typeof data.getData !== 'function') return '';
  return data.getData('text/plain') || data.getData('text') || '';
}

export function namedPastedFile(file: File, index: number): File {
  const name = file.name?.trim();
  if (name && name !== 'blob') return file;
  const extension = extensionFromMediaType(file.type) || 'bin';
  return new File([file], `pasted-${index + 1}.${extension}`, {
    type: file.type || 'application/octet-stream',
    lastModified: file.lastModified
  });
}

export function isImageComposerAttachment(name: string, mediaType = ''): boolean {
  return composerAttachmentKind(name, mediaType) === 'image';
}

export function composerAttachmentKind(name: string, mediaType = ''): ComposerAttachmentKind {
  const extension = fileExtension(name);
  const type = mediaType.trim().toLowerCase();
  if (type.startsWith('image/') || imageExtensions.has(extension)) return 'image';
  if (type === 'application/pdf' || extension === '.pdf') return 'pdf';
  if (
    type.includes('spreadsheet') ||
    type === 'application/vnd.ms-excel' ||
    type === 'text/csv' ||
    type === 'text/tab-separated-values' ||
    spreadsheetExtensions.has(extension)
  ) {
    return 'spreadsheet';
  }
  if (
    type.includes('presentation') ||
    type === 'application/vnd.ms-powerpoint' ||
    presentationExtensions.has(extension)
  ) {
    return 'presentation';
  }
  if (
    type.includes('wordprocessingml') ||
    type === 'application/msword' ||
    type === 'text/markdown' ||
    type === 'text/html' ||
    documentExtensions.has(extension)
  ) {
    return 'document';
  }
  if (
    type === 'application/json' ||
    type === 'application/x-ndjson' ||
    type === 'application/xml' ||
    type === 'text/xml' ||
    type === 'application/yaml' ||
    dataExtensions.has(extension)
  ) {
    return 'data';
  }
  if (type.startsWith('text/') || codeExtensions.has(extension)) return 'code';
  return 'file';
}

export function composerAttachmentPreviewUrl(file: File): string | undefined {
  if (!isImageComposerAttachment(file.name, file.type)) return undefined;
  return URL.createObjectURL(file);
}

export function formatAttachmentSize(sizeBytes: number) {
  if (sizeBytes < 1024) return `${sizeBytes} B`;
  if (sizeBytes < 1024 * 1024) {
    const kilobytes = Math.round(sizeBytes / 1024);
    if (kilobytes < 1024) return `${kilobytes} KB`;
  }
  return `${(sizeBytes / (1024 * 1024)).toFixed(1)} MB`;
}

export type AttachmentBadgeTone =
  'presentation' | 'markdown' | 'document' | 'spreadsheet' | 'pdf' | 'image' | 'file';

export function attachmentTypeBadge(
  name: string,
  kind?: ComposerAttachmentKind
): { letter: string; tone: AttachmentBadgeTone } {
  const extension = fileExtension(name).replace(/^\./u, '');
  if (kind === 'presentation' || ['pptx', 'ppt', 'pptm'].includes(extension)) {
    return { letter: 'P', tone: 'presentation' };
  }
  if (extension === 'md' || extension === 'markdown') {
    return { letter: 'M', tone: 'markdown' };
  }
  if (kind === 'spreadsheet' || ['xlsx', 'xls', 'xlsm', 'xlsb', 'csv', 'tsv'].includes(extension)) {
    return { letter: 'X', tone: 'spreadsheet' };
  }
  if (kind === 'pdf' || extension === 'pdf') {
    return { letter: 'P', tone: 'pdf' };
  }
  if (['doc', 'docx', 'docm'].includes(extension)) {
    return { letter: 'W', tone: 'document' };
  }
  if (kind === 'image' || imageExtensions.has(`.${extension}`)) {
    return { letter: 'I', tone: 'image' };
  }
  if (extension) {
    return { letter: extension[0]!.toUpperCase(), tone: 'file' };
  }
  return { letter: 'F', tone: 'file' };
}

export function dataTransferHasFiles(data: DataTransfer | null | undefined) {
  return Boolean(data && Array.from(data.types ?? []).includes('Files'));
}

function fileExtension(name: string) {
  const trimmed = name.trim();
  const separator = trimmed.lastIndexOf('.');
  return separator >= 0 ? trimmed.slice(separator).toLowerCase() : '';
}

function extensionFromMediaType(mediaType: string) {
  switch (mediaType.trim().toLowerCase()) {
    case 'image/png':
      return 'png';
    case 'image/jpeg':
      return 'jpg';
    case 'image/gif':
      return 'gif';
    case 'image/webp':
      return 'webp';
    case 'application/pdf':
      return 'pdf';
    case 'text/plain':
      return 'txt';
    case 'text/markdown':
      return 'md';
    case 'application/json':
      return 'json';
    default:
      return '';
  }
}
