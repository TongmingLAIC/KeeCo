/**
 * 统一 Session — artifact payload helpers shared by ArtifactPane and tests.
 */

export function resourceVersionLabel(versionRef?: string): string {
  const match = /^v([1-9]\d*)$/.exec(versionRef ?? '');
  return match ? `版本 ${match[1]}` : '所选版本';
}

/** Numeric document revisions keep their order even when mirrors arrive late. */
export function isOlderArtifactVersion(candidate: unknown, current: unknown): boolean {
  const next = /^v([1-9]\d*)$/.exec(String(candidate));
  const prior = /^v([1-9]\d*)$/.exec(String(current));
  return !!(next && prior && BigInt(next[1]!) < BigInt(prior[1]!));
}

export function resourceTypeLabel(mediaType?: string): string | undefined {
  const labels: Record<string, string> = {
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'Word 文档',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'Excel 表格',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation':
      'PowerPoint 演示文稿',
    'application/pdf': 'PDF',
    'text/markdown': 'Markdown',
    'text/plain': '文本',
    'text/html': '网页'
  };
  return mediaType ? (labels[mediaType] ?? '文件') : undefined;
}

/** How a file can be shown in the page. Decides the preview, never access. */
export type ArtifactKind =
  'html' | 'svg' | 'image' | 'markdown' | 'text' | 'pdf' | 'word' | 'sheet' | 'slides' | 'other';

const extensionKinds: Record<string, ArtifactKind> = {
  html: 'html',
  htm: 'html',
  svg: 'svg',
  png: 'image',
  jpg: 'image',
  jpeg: 'image',
  gif: 'image',
  webp: 'image',
  avif: 'image',
  bmp: 'image',
  md: 'markdown',
  markdown: 'markdown',
  pdf: 'pdf',
  doc: 'word',
  docx: 'word',
  xls: 'sheet',
  xlsx: 'sheet',
  csv: 'text',
  ppt: 'slides',
  pptx: 'slides'
};
const textExtensions = new Set([
  'txt',
  'log',
  'json',
  'jsonl',
  'tsv',
  'xml',
  'yaml',
  'yml',
  'toml',
  'ini',
  'js',
  'mjs',
  'cjs',
  'mjsx',
  'cjsx',
  'mts',
  'cts',
  'mtsx',
  'ctsx',
  'ts',
  'tsx',
  'jsx',
  'py',
  'css',
  'scss',
  'less',
  'sql',
  'sh',
  'go',
  'rs',
  'java',
  'kt',
  'c',
  'h',
  'cpp',
  'rb',
  'php',
  'swift'
]);

export function artifactKind(name?: string, mediaType?: string): ArtifactKind {
  const extension = /\.([a-z0-9]+)$/i.exec(name ?? '')?.[1]?.toLowerCase();
  if (extension && extensionKinds[extension]) return extensionKinds[extension];
  if (extension && textExtensions.has(extension)) return 'text';
  const type = (mediaType ?? '').split(';')[0]!.trim().toLowerCase();
  if (type === 'text/html') return 'html';
  if (type === 'image/svg+xml') return 'svg';
  if (type.startsWith('image/')) return 'image';
  if (type === 'text/markdown') return 'markdown';
  if (type === 'application/pdf') return 'pdf';
  if (type.includes('wordprocessingml')) return 'word';
  if (type.includes('spreadsheetml')) return 'sheet';
  if (type.includes('presentationml')) return 'slides';
  if (type.startsWith('text/') || type === 'application/json') return 'text';
  return 'other';
}

export function artifactTypeLabel(kind: ArtifactKind): string {
  return {
    html: '网页',
    svg: 'SVG 图像',
    image: '图片',
    markdown: 'Markdown',
    text: '文本',
    pdf: 'PDF',
    word: 'Word 文档',
    sheet: '表格',
    slides: '演示文稿',
    other: '文件'
  }[kind];
}

export function filePreviewKind(name: string, mediaType = '') {
  if (mediaType.startsWith('audio/') || /\.(mp3|wav|ogg|m4a|flac)$/i.test(name)) return 'audio';
  if (mediaType.startsWith('video/') || /\.(mp4|webm|mov|m4v)$/i.test(name)) return 'video';
  if (/\.(csv|tsv)$/i.test(name)) return 'table';
  return artifactKind(name, mediaType);
}

export function filePreviewByteLimit(kind: ReturnType<typeof filePreviewKind>): number {
  const text = ['html', 'markdown', 'text', 'table', 'svg'].includes(kind);
  return (text ? 4 : kind === 'video' || kind === 'audio' ? 100 : 30) * 1024 * 1024;
}

/** Media type used to display image bytes; never derived from the content. */
export function artifactImageType(name?: string, mediaType?: string): string {
  if (mediaType?.startsWith('image/')) return mediaType;
  const extension = /\.([a-z0-9]+)$/i.exec(name ?? '')?.[1]?.toLowerCase();
  return extension === 'svg'
    ? 'image/svg+xml'
    : extension === 'jpg'
      ? 'image/jpeg'
      : `image/${extension ?? 'png'}`;
}

export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) {
    const text = (bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0);
    if (Number(text) < 1024) return `${text} KB`;
  }
  const megabytes = (bytes / 1024 / 1024).toFixed(1);
  // Without this unit a multi-gigabyte volume (workspace free space) reads as
  // a raw megabyte count like "327680.0 MB".
  if (Number(megabytes) < 1024) return `${megabytes} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`;
}
