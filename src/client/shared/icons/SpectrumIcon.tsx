import { forwardRef } from 'react';
import {
  Activity,
  Database,
  File,
  FileArchive,
  FileAudio,
  FileBraces,
  FileCode,
  FileCog,
  FileImage,
  FilePen,
  FilePlay,
  FileSpreadsheet,
  FileTerminal,
  FileText,
  FileType,
  Folder,
  FolderOpen,
  FolderTree,
  LayoutGrid,
  Monitor,
  NotebookText,
  PanelTop,
  Subtitles,
  type LucideIcon,
  type LucideProps
} from 'lucide-react';
import { spectrumArtwork } from '../assets/spectrum';
import './SpectrumIcon.css';

const icons = {
  ...spectrumArtwork,
  chart: Activity,
  desktop: Monitor,
  directory: FolderTree,
  document: FileText,
  folder: Folder,
  'folder-open': FolderOpen,
  template: LayoutGrid,
  'file-archive': FileArchive,
  'file-audio': FileAudio,
  'file-code': FileCode,
  'file-config': FileCog,
  'file-csv': FileSpreadsheet,
  'file-design': FilePen,
  'file-font': FileType,
  'file-html': FileCode,
  'file-image': FileImage,
  'file-json': FileBraces,
  'file-markdown': FileText,
  'file-notebook': NotebookText,
  'file-pdf': FileText,
  'file-script': FileTerminal,
  'file-sheet': FileSpreadsheet,
  'file-slides': PanelTop,
  'file-sql': Database,
  'file-style': FileCode,
  'file-subtitle': Subtitles,
  'file-text': FileText,
  'file-unknown': File,
  'file-vector': FileImage,
  'file-video': FilePlay,
  'file-word': FileText
};
export type SpectrumIconName = keyof typeof icons;

/** Navigation glyphs use their optical inset. Standalone marks can fit the artwork to their slot. */
export const SpectrumIcon = forwardRef<
  SVGSVGElement,
  LucideProps & { name: SpectrumIconName; fitArtwork?: boolean }
>(function SpectrumIcon(
  { name, size = 24, fitArtwork = false, className, children, ...props },
  ref
) {
  const source = icons[name];
  const requested = Number(size) || 24;
  const classes = ['keeco-spectrum-icon', className].filter(Boolean).join(' ');
  if (!Array.isArray(source)) {
    const Icon = source;
    return (
      <Icon
        strokeWidth={requested > 24 ? 1.5 : 1.7}
        {...props}
        ref={ref}
        size={size}
        className={classes}
        fill="none"
        aria-hidden="true"
        focusable="false"
        data-spectrum-icon={name}
      >
        {children}
      </Icon>
    );
  }
  const variants = [...source].sort((a, b) => a.size - b.size);
  const artwork =
    variants.find((item) => item.size === requested) ??
    variants.find((item) => item.size >= requested) ??
    variants[variants.length - 1]!;
  return (
    <svg
      {...props}
      ref={ref}
      className={classes}
      width={size}
      height={size}
      viewBox={
        fitArtwork
          ? [artwork.x, artwork.y, artwork.width, artwork.height].join(' ')
          : `0 0 ${artwork.size} ${artwork.size}`
      }
      fill="none"
      aria-hidden="true"
      focusable="false"
      data-spectrum-icon={name}
    >
      <image
        href={artwork.src}
        x={artwork.x}
        y={artwork.y}
        width={artwork.width}
        height={artwork.height}
      />
      {children}
    </svg>
  );
});

/** Catalogs keep the same icon component contract as existing action glyphs. */
function glyph(name: SpectrumIconName): LucideIcon {
  const Icon = forwardRef<SVGSVGElement, LucideProps>((props, ref) => (
    <SpectrumIcon {...props} name={name} ref={ref} />
  ));
  Icon.displayName = `Spectrum(${name})`;
  return Icon;
}

export const spectrumIcons = {
  home: glyph('home'),
  chat: glyph('chat'),
  project: glyph('project'),
  task: glyph('task'),
  calendar: glyph('calendar'),
  favorite: glyph('favorite'),
  agent: glyph('agent'),
  model: glyph('model'),
  skill: glyph('skill'),
  workflow: glyph('workflow'),
  plugin: glyph('plugin'),
  memory: glyph('memory'),
  menu: glyph('menu'),
  folder: glyph('folder'),
  document: glyph('document'),
  knowledge: glyph('knowledge'),
  connection: glyph('connection'),
  desktop: glyph('desktop'),
  mobile: glyph('mobile'),
  cloud: glyph('cloud'),
  database: glyph('database'),
  profile: glyph('profile'),
  team: glyph('team'),
  workspace: glyph('workspace'),
  notification: glyph('notification'),
  billing: glyph('billing'),
  settings: glyph('settings'),
  key: glyph('key'),
  audit: glyph('audit'),
  browser: glyph('browser'),
  computer: glyph('computer-control'),
  whiteboard: glyph('whiteboard'),
  meeting: glyph('meeting'),
  office: glyph('office'),
  directory: glyph('directory'),
  mcp: glyph('mcp'),
  acp: glyph('acp'),
  application: glyph('agent-package'),
  webpage: glyph('webpage'),
  bookmark: glyph('bookmark'),
  dataset: glyph('dataset'),
  template: glyph('template'),
  collection: glyph('collection'),
  meetingNotes: glyph('meeting-notes'),
  chart: glyph('chart'),
  convert: glyph('convert'),
  shield: glyph('shield'),
  lock: glyph('lock'),
  search: glyph('search'),
  history: glyph('history'),
  run: glyph('run')
};
