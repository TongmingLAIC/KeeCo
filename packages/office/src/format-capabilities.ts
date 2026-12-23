export type OfficeFormat = 'pptx' | 'docx' | 'xlsx' | 'pdf' | 'markdown' | 'text' | 'code';

export interface FormatDescriptor {
  name: OfficeFormat;
  title: string;
  extension: string;
  mediaType: string;
  editable: boolean;
  composable: boolean;
  creatable: boolean;
  /** Persisted outline/page generation is a distinct engine capability. */
  generation?: boolean;
  /** false until the engine and original editor journey are both verified. */
  available: boolean;
}

export const FORMATS: Record<OfficeFormat, FormatDescriptor> = {
  pptx: {
    name: 'pptx',
    title: 'Presentation',
    extension: '.pptx',
    mediaType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    editable: true,
    composable: true,
    creatable: true,
    generation: true,
    available: true
  },
  docx: {
    name: 'docx',
    title: 'Word document',
    extension: '.docx',
    mediaType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    editable: true,
    composable: true,
    creatable: true,
    available: true
  },
  xlsx: {
    name: 'xlsx',
    title: 'Workbook',
    extension: '.xlsx',
    mediaType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    editable: true,
    composable: false,
    creatable: true,
    available: true
  },
  pdf: {
    name: 'pdf',
    title: 'PDF',
    extension: '.pdf',
    mediaType: 'application/pdf',
    editable: true,
    composable: false,
    creatable: false,
    available: true
  },
  markdown: {
    name: 'markdown',
    title: 'Markdown document',
    extension: '.md',
    mediaType: 'text/markdown',
    editable: true,
    composable: false,
    creatable: true,
    available: true
  },
  text: {
    name: 'text',
    title: 'Plain text document',
    extension: '.txt',
    mediaType: 'text/plain',
    editable: true,
    composable: false,
    creatable: true,
    available: true
  },
  code: {
    name: 'code',
    title: 'Source file',
    extension: '.txt',
    mediaType: 'text/plain',
    editable: true,
    composable: false,
    creatable: true,
    available: true
  }
};

export function isOfficeFormat(value: string): value is OfficeFormat {
  return Object.prototype.hasOwnProperty.call(FORMATS, value);
}

/** Filename hint only; the document owner validates names and actual bytes. */
const SOURCE_EXTENSIONS = new Map<string, OfficeFormat>([
  ['md', 'markdown'],
  ['markdown', 'markdown'],
  ['txt', 'text'],
  ...[
    'go',
    'ts',
    'tsx',
    'js',
    'jsx',
    'html',
    'htm',
    'css',
    'mjs',
    'cjs',
    'py',
    'java',
    'sql',
    'sh',
    'bash',
    'zsh',
    'fish',
    'ps1',
    'bat',
    'cmd',
    'rs',
    'c',
    'h',
    'cc',
    'cpp',
    'hpp',
    'cs',
    'rb',
    'php',
    'swift',
    'kt',
    'kts',
    'scala',
    'lua',
    'r'
  ].map((extension): [string, OfficeFormat] => [extension, 'code'])
]);

export function formatForDocumentName(name: string): OfficeFormat | null {
  const dot = name.lastIndexOf('.');
  if (dot < 1) return null;
  const extension = name.slice(dot + 1).toLowerCase();
  if (SOURCE_EXTENSIONS.has(extension)) return SOURCE_EXTENSIONS.get(extension)!;
  if (['pptx', 'ppt', 'pptm', 'ppsx', 'ppsm', 'potx', 'potm', 'pot'].includes(extension))
    return 'pptx';
  if (['docx', 'doc', 'docm', 'dotx', 'dotm', 'dot'].includes(extension)) return 'docx';
  if (['xlsx', 'xls', 'xlsm', 'xltx', 'xltm', 'xlt'].includes(extension)) return 'xlsx';
  return extension === 'pdf' ? 'pdf' : null;
}
