import { FileImage, FileSpreadsheet, FileText, Folder, PanelTop } from 'lucide-react';
import { SpectrumIcon } from '@keeco/shared/icons/SpectrumIcon';
type FileFormat =
  | 'archive'
  | 'audio'
  | 'code'
  | 'config'
  | 'csv'
  | 'design'
  | 'folder-open'
  | 'folder'
  | 'font'
  | 'html'
  | 'image'
  | 'json'
  | 'markdown'
  | 'notebook'
  | 'pdf'
  | 'script'
  | 'sheet'
  | 'slides'
  | 'sql'
  | 'style'
  | 'subtitle'
  | 'text'
  | 'unknown'
  | 'vector'
  | 'video'
  | 'word';
const formats: readonly [RegExp, FileFormat, string][] = [
  [/^pdf$/, 'pdf', 'document'],
  [/^(docx?|odt|rtf)$/, 'word', 'document'],
  [/^(xlsx?|ods)$/, 'sheet', 'sheet'],
  [/^(csv|tsv)$/, 'csv', 'sheet'],
  [/^(pptx?|odp)$/, 'slides', 'slides'],
  [/^(md|mdx|markdown)$/, 'markdown', 'document'],
  [/^(txt|text|log)$/, 'text', 'document'],
  [/^(png|jpe?g|gif|webp|ico|avif|bmp|tiff?|heic)$/, 'image', 'image'],
  [/^svg$/, 'vector', 'image'],
  [/^(mp3|wav|ogg|m4a|flac|aac)$/, 'audio', 'audio'],
  [/^(mp4|mov|webm|mkv|avi)$/, 'video', 'video'],
  [/^(zip|tar|gz|tgz|bz2|xz|7z|rar)$/, 'archive', 'archive'],
  [/^(woff2?|ttf|otf)$/, 'font', 'file'],
  [/^(fig|sketch|psd|ai|xd)$/, 'design', 'file'],
  [/^(srt|vtt|ass|ssa)$/, 'subtitle', 'document'],
  [/^jsonc?$/, 'json', 'config'],
  [/^(ya?ml|toml|xml|ini|conf|env)$/, 'config', 'config'],
  [/^html?$/, 'html', 'code'],
  [/^(css|scss|sass|less)$/, 'style', 'code'],
  [/^(sh|bash|zsh|fish|ps1|bat|cmd)$/, 'script', 'code'],
  [/^sql$/, 'sql', 'code'],
  [/^ipynb$/, 'notebook', 'code'],
  [/^(code|tsx?|jsx?|mjs|cjs|py|rs|go|java|kt|swift|c|cpp|h|cs|vue|svelte|rb|php)$/, 'code', 'code']
];

const mediaExtensions: Readonly<Record<string, string>> = {
  'application/pdf': 'pdf',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.oasis.opendocument.text': 'odt',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.oasis.opendocument.spreadsheet': 'ods',
  'application/vnd.ms-powerpoint': 'ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'application/vnd.oasis.opendocument.presentation': 'odp',
  'text/markdown': 'md',
  'text/plain': 'txt',
  'text/csv': 'csv',
  'text/html': 'html',
  'text/css': 'css',
  'application/json': 'json',
  'application/yaml': 'yaml',
  'text/yaml': 'yaml',
  'application/zip': 'zip',
  'application/gzip': 'gz',
  'image/svg+xml': 'svg'
};
function mediaTypeExtension(mediaType?: string): string | undefined {
  const type = mediaType?.split(';')[0]?.trim().toLowerCase();
  if (!type) return undefined;
  return (
    mediaExtensions[type] ??
    (type.startsWith('image/')
      ? 'png'
      : type.startsWith('audio/')
        ? 'mp3'
        : type.startsWith('video/')
          ? 'mp4'
          : undefined)
  );
}

/** File names describe their presentation, never their storage identity. */
export function FileTypeIcon({
  name,
  size = 16,
  extension: declaredExtension,
  mediaType,
  folder = false,
  line = false,
  expanded = false
}: {
  name: string;
  size?: 16 | 24 | 48;
  /** Authoritative format for resources whose display title has no extension. */
  extension?: string;
  /** Trusted resource metadata takes precedence over an editable filename. */
  mediaType?: string;
  folder?: boolean;
  expanded?: boolean;
  line?: boolean;
}) {
  const basename = name.split(/[\\/]/).at(-1) ?? '';
  const extension = (
    declaredExtension ??
    mediaTypeExtension(mediaType) ??
    (basename.includes('.') ? basename.split('.').at(-1) : '') ??
    ''
  ).toLowerCase();
  const match = formats.find(([pattern]) => pattern.test(extension));
  const format: FileFormat = folder
    ? expanded
      ? 'folder-open'
      : 'folder'
    : (match?.[1] ?? 'unknown');
  const type = folder ? 'folder' : (match?.[2] ?? 'file');
  if (line) {
    const Icon = folder
      ? Folder
      : type === 'sheet'
        ? FileSpreadsheet
        : type === 'slides'
          ? PanelTop
          : type === 'image'
            ? FileImage
            : FileText;
    return (
      <Icon
        size={size}
        strokeWidth={1.6}
        data-file-type={type}
        data-file-format={format}
        aria-hidden
      />
    );
  }
  return (
    <SpectrumIcon
      name={format === 'folder' || format === 'folder-open' ? format : `file-${format}`}
      size={size}
      className="file-type-icon"
      data-file-type={type}
      data-file-format={format}
    />
  );
}
