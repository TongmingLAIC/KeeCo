import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { TemplateDocumentExcerpt } from './TemplateDocumentExcerpt';
import { TemplateDetailHeader } from './TemplateDetailHeader';
import { TemplatePageViewer } from './TemplatePageViewer';
import { TemplateDraftDialog } from './TemplateDraftDialog';
import type { FileEntry } from '@keeco/shared/api/types/files';
import { officeThemeLayoutNames as layoutNames } from './officeThemeLayoutNames';
import { useMemo, useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import {
  Button,
  ContentState,
  Disclosure,
  Dropdown,
  IconButton,
  Input,
  Modal,
  FilePicker,
  Radio,
  UnifiedSearchInput
} from '@keeco/components/basic';
import { ArrowLeft, ArrowRight, ChevronDown, LayoutGrid, Palette, Upload } from 'lucide-react';
import { FileTypeIcon } from '@keeco/components/advanced/fileExplorer/FileTypeIcon';
import { FileSystemCreateMenu } from '@keeco/components/advanced/fileExplorer/FileSystemExplorer';
import {
  DocumentBrowser,
  type DocumentBrowserPreview
} from '@keeco/components/advanced/fileExplorer/DocumentBrowser';
import { FileSystemToolbarSelect } from '@keeco/components/advanced/fileExplorer/FileSystemToolbarSelect';
import { MaterialDetailHeader } from '@keeco/components/advanced/resourceDocument/MaterialsCatalog';
import {
  directoryAddressParts,
  directoryAddressPath
} from '@keeco/components/advanced/fileExplorer/directoryAddress';
import { ListToolbar } from '@keeco/components/advanced/PageSkeletons';
import { useContentLoading } from '@keeco/components/basic/ContentLoadingBoundary';
import {
  TemplateGalleryCard,
  templatePrintPages,
  type TemplatePalette
} from './TemplateGalleryCard';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { uploadAgentAttachment } from '@keeco/shared/api/agentAttachments';
import { createClientCorrelationToken } from '@keeco/shared/api/idempotency';
import { personalFileHref } from '@keeco/shared/domain/personalFileHref';
import {
  compareFileOrder,
  formatFileSize,
  formatMaterialTime,
  type FileOrder
} from '@keeco/shared/domain/fileMetadata';
import { FILE_CATALOG_CHANGED } from '@keeco/shared/host/fileCatalogEvents';
import { LOCAL_TEMPLATES_CHANGED } from '@keeco/shared/host/localResourceEvents';
import { useFileReadOnlyPresentation } from '@keeco/shared/hooks/useFileReadOnlyPresentation';
import type { SurfaceProps } from '@keeco/shared/pluginUI';
import { invokeOffice as callOffice } from '@keeco/plugins/documents/client/api/office';
import { type OfficeDocument } from '@keeco/shared/api/types/office';
import { useOfficePreview } from './OfficePreview';
import './TemplatesSection.css';

interface TemplatePage {
  order: number;
  title?: string;
  purpose: string | null;
  layout: string | null;
}

interface FillArea {
  name: string;
  refersTo: string;
}

interface TemplateRow {
  manifest?: unknown;
  templateId: string;
  revisionId?: string;
  key?: string;
  name: string;
  localPath?: string;
  description?: string;
  digest?: string;
  format: 'pptx' | 'docx' | 'xlsx';
  kind: 'theme' | 'template';
  origin: 'personal' | 'enterprise' | 'builtin' | 'project';
  manifestStatus: 'pending' | 'confirmed';
  revisionNumber?: number;
  updatedAt?: string;
  sizeBytes?: number;
  pages: TemplatePage[];
  layouts: string[];
  palette?: TemplatePalette;
  variants: { id: string; name: string }[];
  scenes: string[];
  tags: string[];
  areas: FillArea[];
  tables: FillArea[];
  formulas: string[];
  numberFormats: string[];
  styles: string[];
  chrome: string[];
  cover: string[];
  numbering: string[];
  sections: string[];
}

const themeNames: Record<string, string> = {
  briefing: '商务汇报',
  launch: '科技发布',
  defense: '学术答辩',
  civic: '政务',
  studio: '创意',
  plain: '极简'
};

function shippedThemeId(key: string | undefined): string | undefined {
  return /^builtin\.office\.theme\.([a-z]+)\.[a-z]+$/.exec(key ?? '')?.[1];
}

function displayName(row: TemplateRow): string {
  const themeId = /^builtin\.office\.theme\.([a-z]+)\./.exec(row.key ?? '')?.[1];
  const label = themeId ? themeNames[themeId] : undefined;
  if (label && (row.name === themeId || row.name === label)) return label;
  return row.name;
}

const templateFormats = ['pptx', 'docx', 'xlsx'] as const;
const formats = new Set<string>(templateFormats);
const templateKinds = ['template', 'theme'] as const;
const templateKindLabels = { template: '内容模板', theme: '主题' } as const;

function originLabel(origin: TemplateRow['origin']): string {
  return interfaceCopy(
    { project: '本项目', builtin: '内置', enterprise: '企业', personal: '个人' }[origin]
  );
}

function formatLabel(format: TemplateRow['format']): string {
  if (format === 'pptx') return interfaceCopy('PPT');
  if (format === 'docx') return interfaceCopy('Word');
  return interfaceCopy('Excel');
}

function manifestOf(row: { manifest?: unknown }): Record<string, unknown> | null {
  const manifest = row.manifest;
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return null;
  return manifest as Record<string, unknown>;
}

function readPages(row: { manifest?: unknown }): TemplatePage[] {
  const pages = manifestOf(row)?.['pages'];
  if (!Array.isArray(pages)) return [];
  return pages.flatMap((item) => {
    if (!item || typeof item !== 'object') return [];
    const page = item as {
      order?: unknown;
      title?: unknown;
      purpose?: unknown;
      layout?: unknown;
    };
    if (typeof page.order !== 'number') return [];
    return [
      {
        order: page.order,
        title: typeof page.title === 'string' ? page.title : undefined,
        purpose: typeof page.purpose === 'string' && page.purpose !== '' ? page.purpose : null,
        layout: typeof page.layout === 'string' && layoutNames[page.layout] ? page.layout : null
      }
    ];
  });
}

function pageCaption(page: TemplatePage): string {
  return (
    page.purpose || page.title || (page.layout ? interfaceCopy(layoutNames[page.layout] ?? '') : '')
  );
}

function readAreas(row: { manifest?: unknown }): FillArea[] {
  const manifest = manifestOf(row);
  if (!manifest) return [];
  const names = Array.isArray(manifest['definedNames']) ? manifest['definedNames'] : [];
  const areas = names.flatMap((item) => {
    if (!item || typeof item !== 'object') return [];
    const area = item as { name?: unknown; refersTo?: unknown };
    if (typeof area.name !== 'string' || area.name === '' || typeof area.refersTo !== 'string')
      return [];
    return [{ name: area.name, refersTo: area.refersTo }];
  });
  return areas;
}

function readTables(row: { manifest?: unknown }): FillArea[] {
  const manifest = manifestOf(row);
  if (!manifest) return [];
  const areas: FillArea[] = [];
  const sheets = Array.isArray(manifest['sheets']) ? manifest['sheets'] : [];
  for (const sheet of sheets) {
    if (!sheet || typeof sheet !== 'object') continue;
    const tables = (sheet as { tables?: unknown }).tables;
    if (!Array.isArray(tables)) continue;
    for (const item of tables) {
      if (!item || typeof item !== 'object') continue;
      const table = item as { name?: unknown; ref?: unknown };
      if (typeof table.name !== 'string' || table.name === '' || typeof table.ref !== 'string')
        continue;
      if (areas.some((area) => area.name === table.name)) continue;
      areas.push({ name: table.name, refersTo: table.ref });
    }
  }
  return areas;
}

function readFormulas(row: { manifest?: unknown }): string[] {
  const sheets = manifestOf(row)?.['sheets'];
  if (!Array.isArray(sheets)) return [];
  return sheets.flatMap((sheet) => {
    if (!sheet || typeof sheet !== 'object') return [];
    const cells = (sheet as { formulaCells?: unknown }).formulaCells;
    if (!Array.isArray(cells)) return [];
    return cells.filter((cell): cell is string => typeof cell === 'string' && cell !== '');
  });
}

function readNumberFormats(row: { manifest?: unknown }): string[] {
  const sheets = manifestOf(row)?.['sheets'];
  if (!Array.isArray(sheets)) return [];
  const grouped = new Map<string, string[]>();
  for (const sheet of sheets) {
    if (!sheet || typeof sheet !== 'object') continue;
    const items = (sheet as { numberFormats?: unknown }).numberFormats;
    if (!Array.isArray(items)) continue;
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const record = item as { cell?: unknown; format?: unknown };
      if (typeof record.cell !== 'string' || record.cell === '') continue;
      if (typeof record.format !== 'string' || record.format === '') continue;
      const cells = grouped.get(record.format) ?? [];
      cells.push(record.cell);
      grouped.set(record.format, cells);
    }
  }
  return [...grouped.entries()].map(([format, cells]) => `${format} ${cells.join(' ')}`);
}

function readPalette(value: unknown): TemplatePalette | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as Record<string, unknown>;
  const color = (key: string) => (typeof raw[key] === 'string' ? accentColor(raw[key]) : undefined);
  const ink = color('ink');
  const paper = color('paper');
  const accent = color('accent');
  return ink && paper && accent ? { ink, paper, accent } : undefined;
}

function readVariants(row: { variants?: unknown }): { id: string; name: string }[] {
  if (!Array.isArray(row.variants)) return [];
  return row.variants.flatMap((item) => {
    if (!item || typeof item !== 'object') return [];
    const variant = item as { id?: unknown; name?: unknown };
    if (
      typeof variant.id !== 'string' ||
      variant.id === '' ||
      typeof variant.name !== 'string' ||
      variant.name === ''
    )
      return [];
    return [{ id: variant.id, name: variant.name }];
  });
}

function readLabels(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string' && item.trim() !== '');
}

function readLayouts(row: { manifest?: unknown }): string[] {
  const layouts = manifestOf(row)?.['layouts'];
  if (!Array.isArray(layouts)) return [];
  return layouts.flatMap((item) => {
    if (typeof item === 'string' && item !== '') return [layoutNames[item] ?? item];
    if (!item || typeof item !== 'object') return [];
    const name = (item as { name?: unknown }).name;
    if (typeof name !== 'string' || name === '') return [];
    const label = layoutNames[name] ?? name;
    const note = (item as { note?: unknown }).note;
    return [typeof note === 'string' && note !== '' ? `${label} ${note}` : label];
  });
}

const styleLabels: Record<string, string> = {
  Normal: '正文',
  Title: '标题',
  Subtitle: '副标题',
  Quote: '引用',
  Header: '表头',
  Total: '合计',
  ThemeTable: '表格',
  'heading 1': '一级标题',
  'heading 2': '二级标题',
  'heading 3': '三级标题',
  'List Number': '编号列表',
  Caption: '题注'
};

function styleName(item: unknown): string | undefined {
  if (!item || typeof item !== 'object') return undefined;
  const name = (item as { name?: unknown }).name;
  if (typeof name !== 'string' || name === '') return undefined;
  if (name === '图表') return undefined;
  const label = interfaceCopy(styleLabels[name] ?? name);
  const note = (item as { note?: unknown }).note;
  return typeof note === 'string' && note !== '' ? `${label} ${note}` : label;
}

function readStyles(row: { manifest?: unknown }): string[] {
  const manifest = manifestOf(row);
  const styles = Array.isArray(manifest?.['styles']) ? manifest['styles'] : [];
  const tables = Array.isArray(manifest?.['tableStyles']) ? manifest['tableStyles'] : [];
  const names = [...styles, ...tables].flatMap((item) => {
    const name = styleName(item);
    return name ? [name] : [];
  });
  return [...new Set(names)];
}

function chromeLabel(kind: string, type: string): string {
  const key = `${kind}:${type}`;
  if (key === 'header:even') return interfaceCopy('偶数页页眉');
  if (key === 'header:first') return interfaceCopy('首页页眉');
  if (key === 'footer:default') return interfaceCopy('页脚');
  if (key === 'footer:even') return interfaceCopy('偶数页页脚');
  if (key === 'footer:first') return interfaceCopy('首页页脚');
  return kind === 'footer' ? interfaceCopy('页脚') : interfaceCopy('页眉');
}

function readSections(row: { manifest?: unknown }): string[] {
  const sections = manifestOf(row)?.['sections'];
  if (!Array.isArray(sections)) return [];
  return sections.flatMap((item) => {
    if (!item || typeof item !== 'object') return [];
    const note = (item as { note?: unknown }).note;
    return typeof note === 'string' && note !== '' ? [note] : [];
  });
}

function readChrome(row: { manifest?: unknown }): string[] {
  const headers = manifestOf(row)?.['headers'];
  if (!Array.isArray(headers)) return [];
  return headers.flatMap((item) => {
    if (!item || typeof item !== 'object') return [];
    const record = item as {
      kind?: unknown;
      type?: unknown;
      text?: unknown;
      align?: unknown;
      rule?: unknown;
    };
    const kind = record.kind === 'footer' ? 'footer' : record.kind === 'header' ? 'header' : '';
    if (kind === '') return [];
    const type = typeof record.type === 'string' && record.type !== '' ? record.type : 'default';
    const text = typeof record.text === 'string' ? record.text.trim() : '';
    const align =
      record.align === 'left'
        ? interfaceCopy('左对齐')
        : record.align === 'right'
          ? interfaceCopy('右对齐')
          : record.align === 'center'
            ? interfaceCopy('居中')
            : '';
    const rule = record.rule === true ? interfaceCopy('下边线') : '';
    const detail = [text, align, rule].filter((part) => part !== '').join(' ');
    const label = chromeLabel(kind, type);
    return [detail === '' ? label : `${label} ${detail}`];
  });
}

function readCover(row: { manifest?: unknown }): string[] {
  const cover = manifestOf(row)?.['cover'];
  if (!Array.isArray(cover)) return [];
  return cover.flatMap((item) => {
    if (!item || typeof item !== 'object') return [];
    const record = item as { text?: unknown; style?: unknown };
    const text = typeof record.text === 'string' ? record.text.trim() : '';
    if (text !== '') return [text];
    const style = typeof record.style === 'string' ? record.style.trim() : '';
    return style === '' ? [] : [interfaceCopy(styleLabels[style] ?? style)];
  });
}

function numberingMark(format: string): string | undefined {
  if (format === 'chineseCounting' || format === 'chineseCountingThousand') return '一';
  if (format === 'decimalZero') return '01';
  if (format === 'decimal') return '1';
  if (format === 'lowerLetter') return 'a';
  if (format === 'upperLetter') return 'A';
  if (format === 'lowerRoman') return 'i';
  if (format === 'upperRoman') return 'I';
  return undefined;
}

function readNumbering(row: { manifest?: unknown }): string[] {
  const numbering = manifestOf(row)?.['numbering'];
  if (!Array.isArray(numbering)) return [];
  return numbering.flatMap((item) => {
    if (!item || typeof item !== 'object') return [];
    const levels = (item as { levels?: unknown }).levels;
    if (!Array.isArray(levels)) return [];
    const sample = levels
      .flatMap((level) => {
        if (!level || typeof level !== 'object') return [];
        const record = level as { format?: unknown; text?: unknown };
        const text = typeof record.text === 'string' ? record.text : '';
        if (text === '') return [];
        const mark = typeof record.format === 'string' ? numberingMark(record.format) : undefined;
        return [mark ? text.replace(/%\d/g, mark) : text];
      })
      .join(' ');
    return sample === '' ? [] : [sample];
  });
}

interface BrandRow {
  brandId: string;
  key: string;
  name: string;
  origin: 'personal' | 'enterprise';
  manifestStatus: 'pending' | 'confirmed';
  accent?: string;
  font?: string;
  logo?: boolean;
}

function brandKey(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, '')
    .replace(/^[^a-z]+/, '');
  if (/^[a-z][a-z0-9_.-]{0,127}$/.test(slug)) return slug.slice(0, 128);
  let hash = 2166136261;
  for (const char of name.trim()) hash = Math.imul(hash ^ (char.codePointAt(0) ?? 0), 16777619);
  return `brand-${(hash >>> 0).toString(16)}`;
}

function accentColor(value: string): string | undefined {
  const text = value.trim();
  if (!/^#?[0-9a-fA-F]{6}$/.test(text)) return undefined;
  return `#${text.replace(/^#/, '').toLowerCase()}`;
}

function brandFontName(value: string): string | undefined {
  const text = value.trim();
  if (text === '' || text.length > 64 || /["'<>\]]/.test(text)) return undefined;
  return text;
}

function logoFile(file: File | undefined): File | undefined {
  if (!file) return undefined;
  const name = file.name.toLowerCase();
  if (file.type === 'image/png' || file.type === 'image/jpeg' || /\.(png|jpe?g)$/.test(name))
    return file;
  return undefined;
}

function brandFace(fonts: unknown): string | undefined {
  if (!fonts || typeof fonts !== 'object') return undefined;
  const names = [
    ...new Set(
      ['majorLatin', 'majorEa', 'minorLatin', 'minorEa'].flatMap((slot) => {
        const value = (fonts as Record<string, unknown>)[slot];
        return typeof value === 'string' && value.trim() !== '' ? [value.trim()] : [];
      })
    )
  ];
  return names.length > 0 ? names.join(' ') : undefined;
}

function readBrands(view: OfficeDocument): BrandRow[] {
  const bag = view as OfficeDocument & { brands?: unknown; result?: { brands?: unknown } };
  const raw = Array.isArray(bag.brands)
    ? bag.brands
    : Array.isArray(bag.result?.brands)
      ? bag.result.brands
      : [];
  return raw.flatMap((item) => {
    if (!item || typeof item !== 'object') return [];
    const row = item as {
      brandId?: unknown;
      key?: unknown;
      name?: unknown;
      origin?: unknown;
      manifestStatus?: unknown;
      colors?: { accent?: unknown };
      fonts?: unknown;
      logoDigest?: unknown;
    };
    if (
      typeof row.brandId !== 'string' ||
      typeof row.key !== 'string' ||
      typeof row.name !== 'string'
    )
      return [];
    const accent = typeof row.colors?.accent === 'string' ? row.colors.accent : undefined;
    const font = brandFace(row.fonts);
    return [
      {
        brandId: row.brandId,
        key: row.key,
        name: row.name,
        origin: row.origin === 'enterprise' ? 'enterprise' : 'personal',
        manifestStatus: row.manifestStatus === 'pending' ? 'pending' : 'confirmed',
        ...(accent ? { accent } : {}),
        ...(font ? { font } : {}),
        ...(typeof row.logoDigest === 'string' && row.logoDigest !== '' ? { logo: true } : {})
      }
    ];
  });
}

function readDefaultBrand(view: OfficeDocument): string | null {
  const bag = view as OfficeDocument & { brandId?: unknown; result?: { brandId?: unknown } };
  const id = typeof bag.brandId === 'string' ? bag.brandId : bag.result?.brandId;
  return typeof id === 'string' && id !== '' ? id : null;
}

function failureText(error: unknown): string {
  return error instanceof Error && error.message ? error.message : interfaceCopy('无法读取模板');
}

function readRows(view: OfficeDocument): TemplateRow[] {
  const bag = view as OfficeDocument & {
    templates?: unknown;
    result?: { templates?: unknown };
  };
  const raw = Array.isArray(bag.templates)
    ? bag.templates
    : Array.isArray(bag.result?.templates)
      ? bag.result.templates
      : [];
  return raw.flatMap((item) => {
    if (!item || typeof item !== 'object') return [];
    const row = item as Partial<TemplateRow>;
    if (
      typeof row.templateId !== 'string' ||
      typeof row.name !== 'string' ||
      !formats.has(String(row.format)) ||
      (row.kind !== 'theme' && row.kind !== 'template')
    )
      return [];
    return [
      {
        templateId: row.templateId,
        ...(typeof row.revisionId === 'string' ? { revisionId: row.revisionId } : {}),
        ...(typeof row.key === 'string' ? { key: row.key } : {}),
        name: row.name,
        ...(typeof row.localPath === 'string' ? { localPath: row.localPath } : {}),
        description: typeof row.description === 'string' ? row.description.trim() : undefined,
        digest: typeof row.digest === 'string' ? row.digest : undefined,
        format: row.format as TemplateRow['format'],
        kind: row.kind,
        origin:
          row.origin === 'enterprise' || row.origin === 'builtin' || row.origin === 'project'
            ? row.origin
            : 'personal',
        manifestStatus: row.manifestStatus === 'pending' ? 'pending' : 'confirmed',
        ...(typeof row.revisionNumber === 'number' ? { revisionNumber: row.revisionNumber } : {}),
        ...(typeof row.updatedAt === 'string' && Number.isFinite(Date.parse(row.updatedAt))
          ? { updatedAt: row.updatedAt }
          : {}),
        ...(typeof row.sizeBytes === 'number' &&
        Number.isSafeInteger(row.sizeBytes) &&
        row.sizeBytes >= 0
          ? { sizeBytes: row.sizeBytes }
          : {}),
        pages: readPages(row),
        layouts: readLayouts(row),
        palette: readPalette(row.palette),
        variants: readVariants(row),
        scenes: readLabels(row.scenes),
        tags: readLabels(row.tags),
        areas: readAreas(row),
        tables: readTables(row),
        formulas: readFormulas(row),
        numberFormats: readNumberFormats(row),
        styles: readStyles(row),
        chrome: readChrome(row),
        sections: readSections(row),
        cover: readCover(row),
        numbering: readNumbering(row)
      }
    ];
  });
}

/** One visible content template per format, from the same authorized catalog as the library. */
export function OfficeTemplateLibraryPreview() {
  const location = useLocation();
  const [rows, setRows] = useState<TemplateRow[]>();
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const reload = () => setAttempt((value) => value + 1);
    window.addEventListener(LOCAL_TEMPLATES_CHANGED, reload);
    return () => window.removeEventListener(LOCAL_TEMPLATES_CHANGED, reload);
  }, []);
  useContentLoading(!rows && !error);
  useEffect(() => {
    const controller = new AbortController();
    setError('');
    void callOffice('listtemplates', { kind: 'template' }, undefined, controller.signal)
      .then((view) => {
        if (!controller.signal.aborted) setRows(readRows(view));
      })
      .catch((reason: unknown) => {
        if (!controller.signal.aborted) setError(failureText(reason));
      });
    return () => controller.abort();
  }, [attempt]);
  if (error)
    return (
      <StatusNotice
        tone="error"
        actions={
          <Button type="text" onClick={() => setAttempt((current) => current + 1)}>
            {interfaceCopy('重试')}
          </Button>
        }
      >
        {error}
      </StatusNotice>
    );
  if (!rows)
    return (
      <StatusNotice as="span" tone="loading" role="status">
        {interfaceCopy('正在读取')}
      </StatusNotice>
    );
  const examples = (['docx', 'xlsx', 'pptx'] as const).flatMap(
    (format) => rows.find((r) => r.format === format) ?? []
  );
  if (!examples.length)
    return (
      <p className="office-catalog-template-message" role="status">
        {interfaceCopy('没有模板')}
      </p>
    );
  return (
    <ul className="office-catalog-template-list" role="list">
      {examples.map((row) => {
        const name = displayName(row);
        const thumbnail =
          row.origin === 'builtin' ? templatePrintPages(row.key, row.digest)[0] : undefined;
        return (
          <li key={row.templateId}>
            <Link
              className="office-catalog-template-card"
              to={'/market/templates?' + new URLSearchParams({ id: row.templateId })}
              state={{ officePluginReturn: location.pathname + location.search }}
            >
              <span className="office-catalog-template-cover" data-format={row.format}>
                {thumbnail ? (
                  <img alt="" src={thumbnail} loading="lazy" decoding="async" />
                ) : (
                  <FileTypeIcon name={name} extension={row.format} size={48} />
                )}
              </span>
              <span className="office-catalog-template-caption">
                {thumbnail && <FileTypeIcon name={name} extension={row.format} size={24} />}
                <span className="office-catalog-template-label">
                  <strong>{name}</strong>
                  <span>{formatLabel(row.format)}</span>
                </span>
                <ArrowRight size={16} aria-hidden="true" focusable="false" />
              </span>
            </Link>
          </li>
        );
      })}
    </ul>
  );
}

export function TemplatesSection({ project }: Pick<SurfaceProps, 'project'> = {}) {
  const projectId = project?.id;
  const invokeOffice = useMemo<typeof callOffice>(
    () =>
      projectId
        ? (operation, input, key, signal) => callOffice(operation, input, key, signal, projectId)
        : callOffice,
    [projectId]
  );
  const location = useLocation();
  const filesView = !project && location.pathname.replace(/\/$/, '') === '/files';
  const readOnly = useFileReadOnlyPresentation() || project?.active === false;
  const createReceipt = useRef<{ selection: string; key: string } | undefined>(undefined);

  useInterfaceLanguage();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const { openOfficePreview } = useOfficePreview();
  const [rows, setRows] = useState<TemplateRow[] | null>(null);
  const [sort, setSort] = useState<FileOrder>('modified');
  const [error, setError] = useState('');
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [purposeDrafts, setPurposeDrafts] = useState<Record<string, Record<number, string>>>({});
  const [draftOpen, setDraftOpen] = useState(false);
  const [revokeOpen, setRevokeOpen] = useState(false);
  const [previewAttempt, setPreviewAttempt] = useState(0);
  const [failedPrintDigest, setFailedPrintDigest] = useState<string>();
  const [variantChoice, setVariantChoice] = useState<Record<string, string>>({});
  const [defaultThemeId, setDefaultThemeId] = useState<string | null>(null);
  const brandsOpen = !project && params.get('panel') === 'brands';
  const [brandLoadAttempt, setBrandLoadAttempt] = useState(0);
  const [brandFormOpen, setBrandFormOpen] = useState(false);
  const [brandToRevoke, setBrandToRevoke] = useState<BrandRow | null>(null);
  const [brandError, setBrandError] = useState('');
  const [brands, setBrands] = useState<BrandRow[] | null>(null);
  const [defaultBrandId, setDefaultBrandId] = useState<string | null>(null);
  const [brandName, setBrandName] = useState('');
  const [brandAccent, setBrandAccent] = useState('');
  const [brandFont, setBrandFont] = useState('');
  const [pendingLogo, setPendingLogo] = useState<File>();
  const [brandLogo, setBrandLogo] = useState<File | null>(null);
  const brandFileRef = useRef<HTMLInputElement>(null);
  const [preview, setPreview] = useState<{
    templateId: string;
    variant: string;
    pages: { order: number; svg: string; layout?: string }[];
    excerpt?: string[][];
    failed?: boolean;
  }>();
  const selectedId = params.get('id');
  const fileRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const lastSelectedId = useRef<string | null>(null);

  function selectTemplate(id: string | null, format?: TemplateRow['format']) {
    setNotice('');
    setRevokeOpen(false);
    setDraftOpen(false);
    setParams(
      (current) => {
        const next = new URLSearchParams(current);
        if (format) next.set('templateFormat', format);
        if (id) next.set('id', id);
        else next.delete('id');
        return next;
      },
      { state: location.state }
    );
  }

  useEffect(() => {
    if (filesView) return;
    if (selectedId) {
      lastSelectedId.current = selectedId;
    } else if (rows && lastSelectedId.current) {
      const row = Array.from(
        listRef.current?.querySelectorAll<HTMLElement>('[data-template-id]') ?? []
      ).find((entry) => entry.dataset.templateId === lastSelectedId.current);
      row?.focus();
      lastSelectedId.current = null;
    }
  }, [filesView, selectedId, rows]);

  async function uploadTemplate(file: File) {
    const match = /\.(pptx|docx|xlsx)$/i.exec(file.name);
    if (!match) {
      setNotice(interfaceCopy('只接受 PPT、Word 或 Excel 文件'));
      return;
    }
    const format = match[1]!.toLowerCase() as TemplateRow['format'];
    const name = file.name.slice(0, file.name.length - match[0].length).trim();
    if (name === '') {
      setNotice(interfaceCopy('模板需要名称'));
      return;
    }
    setBusy(true);
    setNotice('');
    try {
      const uploaded = await uploadAgentAttachment(file);
      const saved = await invokeOffice(
        'savetemplate',
        { name, format, kind: 'template', attachmentId: uploaded.id },
        createClientCorrelationToken()
      );
      const next = readRows(saved)[0];
      if (!next) throw new Error(interfaceCopy('没有返回模板'));
      setRows((current) => [
        next,
        ...(current ?? []).filter((row) => row.templateId !== next.templateId)
      ]);
      selectTemplate(next.templateId, next.format);
    } catch (reason) {
      setNotice(failureText(reason));
    } finally {
      setBusy(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  }

  const brandCommand = {
    key: 'template-brands',
    label: interfaceCopy('品牌'),
    icon: <Palette size={16} aria-hidden />,
    disabled: busy || !rows,
    onClick: openBrands
  };
  const uploadCommand = {
    key: 'upload-template',
    label: interfaceCopy('上传模板'),
    icon: <Upload size={16} aria-hidden />,
    disabled: busy || !rows,
    onClick: () => fileRef.current?.click()
  };
  const uploadPicker = !readOnly && (
    <FilePicker
      ref={fileRef}
      hidden
      accept=".pptx,.docx,.xlsx"
      onChange={(event) => {
        const file = event.target.files?.[0];
        if (file) void uploadTemplate(file);
      }}
    />
  );
  const catalogActions = (
    <>
      {!project && (
        <Button type="text" disabled={brandCommand.disabled} onClick={brandCommand.onClick}>
          {brandCommand.label}
        </Button>
      )}
      {uploadPicker}
      {!readOnly && (
        <Button
          type="primary"
          icon={uploadCommand.icon}
          disabled={uploadCommand.disabled}
          loading={busy}
          onClick={uploadCommand.onClick}
        >
          {uploadCommand.label}
        </Button>
      )}
    </>
  );

  useEffect(() => {
    const control = new AbortController();
    setRows(null);
    setError('');
    void invokeOffice('listtemplates', {}, undefined, control.signal)
      .then((view) => {
        if (!control.signal.aborted) setRows(readRows(view));
      })
      .catch((reason: unknown) => {
        if (!control.signal.aborted) setError(failureText(reason));
      });
    return () => control.abort();
  }, [loadAttempt, invokeOffice]);
  useEffect(() => {
    if (project) return;
    const refresh = () => setLoadAttempt((value) => value + 1);
    window.addEventListener(LOCAL_TEMPLATES_CHANGED, refresh);
    return () => window.removeEventListener(LOCAL_TEMPLATES_CHANGED, refresh);
  }, [project]);

  const selected = rows?.find((row) => row.templateId === selectedId) ?? null;
  const draftKey = selected?.revisionId ?? selected?.templateId ?? '';
  const purposes = purposeDrafts[draftKey] ?? {};
  function setPurpose(order: number, value: string) {
    setPurposeDrafts((current) => ({
      ...current,
      [draftKey]: { ...current[draftKey], [order]: value }
    }));
  }
  const selectedTheme = project ? undefined : shippedThemeId(selected?.key);
  const savedTheme = shippedThemeId(rows?.find((row) => row.templateId === defaultThemeId)?.key);
  const sameDefault = Boolean(
    selected &&
    defaultThemeId &&
    (defaultThemeId === selected.templateId || (selectedTheme && selectedTheme === savedTheme))
  );

  useEffect(() => {
    if (!selectedTheme) return;
    const control = new AbortController();
    void invokeOffice('getdefaults', {}, undefined, control.signal)
      .then((view) => {
        if (control.signal.aborted) return;
        const bag = view as OfficeDocument & { themeId?: unknown; result?: { themeId?: unknown } };
        const id = typeof bag.themeId === 'string' ? bag.themeId : bag.result?.themeId;
        setDefaultThemeId(typeof id === 'string' && id !== '' ? id : null);
      })
      .catch((reason: unknown) => {
        if (!control.signal.aborted) setNotice(failureText(reason));
      });
    return () => control.abort();
  }, [selectedTheme, invokeOffice]);

  async function saveDefault(row: TemplateRow, clear: boolean) {
    setBusy(true);
    setNotice('');
    try {
      const saved = await invokeOffice(
        'setdefaults',
        { themeId: clear ? '' : row.templateId },
        createClientCorrelationToken()
      );
      const bag = saved as OfficeDocument & { themeId?: unknown; result?: { themeId?: unknown } };
      const id = typeof bag.themeId === 'string' ? bag.themeId : bag.result?.themeId;
      const next = typeof id === 'string' && id !== '' ? id : null;
      if (next !== (clear ? null : row.templateId))
        throw new Error(interfaceCopy('未能确认默认主题，请重新读取模板'));
      setDefaultThemeId(next);
    } catch (reason) {
      setNotice(failureText(reason));
    } finally {
      setBusy(false);
    }
  }

  function openBrands() {
    setParams(
      (current) => {
        const next = new URLSearchParams(current);
        next.set('panel', 'brands');
        return next;
      },
      { state: location.state }
    );
    setBrandLoadAttempt((value) => value + 1);
  }

  useEffect(() => {
    if (!brandsOpen) return;
    const control = new AbortController();
    setBrands(null);
    setBrandError('');
    setNotice('');
    void Promise.all([
      invokeOffice('listbrands', {}, undefined, control.signal),
      invokeOffice('getdefaults', {}, undefined, control.signal)
    ])
      .then(([listed, defaults]) => {
        if (control.signal.aborted) return;
        setBrands(readBrands(listed));
        setDefaultBrandId(readDefaultBrand(defaults));
      })
      .catch((reason: unknown) => {
        if (!control.signal.aborted) setBrandError(failureText(reason));
      });
    return () => control.abort();
  }, [brandsOpen, brandLoadAttempt, invokeOffice]);

  async function saveBrandKit(event: { preventDefault(): void }) {
    event.preventDefault();
    const name = brandName.trim();
    const accent = brandAccent.trim() === '' ? undefined : accentColor(brandAccent);
    const font = brandFont.trim() === '' ? undefined : brandFontName(brandFont);
    if (name === '' || (brandAccent.trim() !== '' && !accent) || (brandFont.trim() !== '' && !font))
      return;
    if (!accent && !font && !brandLogo) return;
    const key = brandKey(name);
    if (
      !brands ||
      brands.some((item) => item.origin === 'personal' && (item.name === name || item.key === key))
    ) {
      setNotice(interfaceCopy('已有同名品牌，请使用其他名称'));
      return;
    }
    setBusy(true);
    setNotice('');
    try {
      const attachmentId = brandLogo ? (await uploadAgentAttachment(brandLogo)).id : undefined;
      const saved = await invokeOffice(
        'savebrand',
        {
          key,
          name,
          ...(accent ? { colors: { accent } } : {}),
          ...(font
            ? { fonts: { majorLatin: font, majorEa: font, minorLatin: font, minorEa: font } }
            : {}),
          ...(attachmentId ? { attachmentId } : {})
        },
        createClientCorrelationToken()
      );
      const next = readBrands(saved);
      if (next.length !== 1) throw new Error(interfaceCopy('未能确认保存结果，请重新读取品牌'));
      setBrands((current) => {
        const kept = (current ?? []).filter(
          (item) => !next.some((row) => row.brandId === item.brandId)
        );
        return [...next, ...kept];
      });
      setBrandFormOpen(false);
      setNotice(interfaceCopy('已保存'));
      setBrandName('');
      setBrandAccent('');
      setBrandFont('');
      setBrandLogo(null);
      if (brandFileRef.current) brandFileRef.current.value = '';
    } catch (reason) {
      setNotice(failureText(reason));
    } finally {
      setBusy(false);
    }
  }

  async function confirmBrandKit(row: BrandRow) {
    setBusy(true);
    setNotice('');
    try {
      const confirmed = await invokeOffice(
        'confirmbrand',
        { brandId: row.brandId },
        createClientCorrelationToken()
      );
      const next = readBrands(confirmed).find((item) => item.brandId === row.brandId);
      if (!next || next.manifestStatus !== 'confirmed')
        throw new Error(interfaceCopy('未能确认品牌，请重试'));
      setBrands(
        (current) => current?.map((item) => (item.brandId === row.brandId ? next : item)) ?? current
      );
      setNotice(interfaceCopy('已确认品牌，租户成员现在可以使用。'));
    } catch (reason) {
      setNotice(failureText(reason));
    } finally {
      setBusy(false);
    }
  }

  async function revokeBrandKit(row: BrandRow) {
    setBusy(true);
    setNotice('');
    try {
      const remaining = readBrands(
        await invokeOffice('revokebrand', { brandId: row.brandId }, createClientCorrelationToken())
      );
      setBrands(remaining);
      if (defaultBrandId === row.brandId) setDefaultBrandId(null);
      setBrandToRevoke(null);
      setNotice(interfaceCopy('已撤销品牌，不能再用于新文档。已建文档不受影响。'));
    } catch (reason) {
      setNotice(failureText(reason));
    } finally {
      setBusy(false);
    }
  }

  async function saveDefaultBrand(row: BrandRow, clear: boolean) {
    setBusy(true);
    setNotice('');
    try {
      const saved = await invokeOffice(
        'setdefaults',
        { brandId: clear ? '' : row.brandId },
        createClientCorrelationToken()
      );
      const next = readDefaultBrand(saved);
      if (next !== (clear ? null : row.brandId))
        throw new Error(interfaceCopy('未能确认默认品牌，请重新读取品牌'));
      setDefaultBrandId(next);
    } catch (reason) {
      setNotice(failureText(reason));
    } finally {
      setBusy(false);
    }
  }

  const selectedVariant =
    !selected || selected.variants.length === 0
      ? ''
      : (variantChoice[selected.templateId] ??
        selected.variants.find((item) => item.id === 'default')?.id ??
        '');

  const printedSlides = useMemo(() => {
    if (
      selected?.origin !== 'builtin' ||
      selected.kind !== 'template' ||
      selected.format !== 'pptx' ||
      selected.manifestStatus !== 'confirmed' ||
      selected.digest === failedPrintDigest ||
      (selectedVariant && selectedVariant !== 'default')
    )
      return;
    const pages = templatePrintPages(selected.key, selected.digest);
    if (
      pages.length > 0 &&
      pages.length === selected.pages.length &&
      selected.pages.every((page, index) => page.order === index + 1)
    )
      return pages;
  }, [selected, selectedVariant, failedPrintDigest]);

  useEffect(() => {
    if (!selected || printedSlides || (selected.format !== 'pptx' && selected.kind !== 'template'))
      return;
    const templateId = selected.templateId;
    const revisionId = selected.revisionId;
    const variant =
      selectedVariant !== '' && selectedVariant !== 'default' ? selectedVariant : undefined;
    const control = new AbortController();
    setPreview(undefined);
    void invokeOffice(
      'previewtemplate',
      {
        ...(variant ? { variant } : {}),
        template: {
          templateId,
          ...(revisionId ? { revisionId } : {})
        }
      },
      undefined,
      control.signal
    )
      .then((view) => {
        if (control.signal.aborted) return;
        const bag = view as OfficeDocument & {
          pages?: unknown;
          excerpt?: unknown;
          result?: { pages?: unknown; excerpt?: unknown };
        };
        const pages = Array.isArray(bag.result?.pages)
          ? bag.result.pages
          : Array.isArray(bag.pages)
            ? bag.pages
            : [];
        const excerpt = bag.result?.excerpt ?? bag.excerpt;
        setPreview({
          templateId,
          variant: variant ?? 'default',
          excerpt: Array.isArray(excerpt)
            ? excerpt.filter(
                (row): row is string[] =>
                  Array.isArray(row) && row.every((item) => typeof item === 'string')
              )
            : undefined,
          pages: pages.flatMap((item) => {
            if (!item || typeof item !== 'object') return [];
            const page = item as { order?: unknown; svg?: unknown; layout?: unknown };
            if (typeof page.order !== 'number' || typeof page.svg !== 'string' || page.svg === '')
              return [];
            return [
              {
                order: page.order,
                svg: page.svg,
                ...(typeof page.layout === 'string' && page.layout !== ''
                  ? { layout: page.layout }
                  : {})
              }
            ];
          })
        });
      })
      .catch(() => {
        if (!control.signal.aborted)
          setPreview({ templateId, variant: variant ?? 'default', pages: [], failed: true });
      });
    return () => control.abort();
  }, [selected, selectedVariant, printedSlides, previewAttempt, invokeOffice]);
  const pendingPages = selected?.manifestStatus === 'pending' ? selected.pages : [];
  const purposesReady =
    pendingPages.length === 0 ||
    pendingPages.every((page) => (purposes[page.order] ?? '').trim() !== '');

  async function revokeTemplate(row: TemplateRow) {
    if (!row.revisionId) {
      setNotice(interfaceCopy('找不到这份模板'));
      return;
    }
    setBusy(true);
    setNotice('');
    try {
      await invokeOffice(
        'revoketemplate',
        { revisionId: row.revisionId },
        createClientCorrelationToken()
      );
      setRows((current) => (current ?? []).filter((item) => item.templateId !== row.templateId));
      selectTemplate(null);
      setNotice(interfaceCopy('已撤销，不能再新建。已建文档仍在。'));
    } catch (reason) {
      setNotice(failureText(reason));
    } finally {
      setBusy(false);
    }
  }

  async function confirmPurposes(row: TemplateRow) {
    if (!row.revisionId) {
      setNotice(interfaceCopy('找不到这份模板'));
      return;
    }
    setBusy(true);
    setNotice('');
    try {
      const confirmed = await invokeOffice(
        'confirmtemplate',
        {
          revisionId: row.revisionId,
          purposes: row.pages.map((page) => ({
            order: page.order,
            purpose: (purposes[page.order] ?? '').trim()
          }))
        },
        createClientCorrelationToken()
      );
      const next = readRows(confirmed)[0];
      if (!next || next.templateId !== row.templateId || next.manifestStatus !== 'confirmed')
        throw new Error(interfaceCopy('未能确认模板，请重试'));
      setRows(
        (current) =>
          current?.map((item) =>
            item.templateId === row.templateId && next ? { ...item, ...next } : item
          ) ?? current
      );
      setNotice(interfaceCopy('已确认用途'));
    } catch (reason) {
      setNotice(failureText(reason));
    } finally {
      setBusy(false);
    }
  }

  async function createFrom(row: TemplateRow) {
    const chosen =
      variantChoice[row.templateId] ?? row.variants.find((item) => item.id === 'default')?.id;
    const variant = chosen && chosen !== 'default' ? chosen : undefined;
    setBusy(true);
    setNotice('');
    try {
      const selection = JSON.stringify([projectId, row.templateId, row.revisionId, variant]);
      if (createReceipt.current?.selection !== selection)
        createReceipt.current = { selection, key: createClientCorrelationToken() };
      const created = await invokeOffice(
        'create',
        {
          title: displayName(row),
          format: row.format,
          ...(variant ? { variant } : {}),
          template: {
            templateId: row.templateId,
            ...(row.revisionId ? { revisionId: row.revisionId } : {})
          }
        },
        createReceipt.current.key
      );
      if (!created.documentId) throw new Error(interfaceCopy('没有返回文档'));
      const file = { documentId: created.documentId, name: displayName(row) };
      window.dispatchEvent(new Event(FILE_CATALOG_CHANGED));
      if (project || filesView) {
        navigate(personalFileHref({ id: file.documentId, kind: 'document' }));
        createReceipt.current = undefined;
        return;
      }
      const opened = await openOfficePreview(file);
      createReceipt.current = undefined;
      if (opened === false) {
        navigate(`/session?documentId=${encodeURIComponent(file.documentId)}`);
        return;
      }
      setNotice(interfaceCopy('已打开'));
    } catch (reason) {
      setNotice(failureText(reason));
    } finally {
      setBusy(false);
    }
  }

  const entries = rows ?? [];
  const available = templateFormats.filter((format) =>
    entries.some((row) => row.format === format)
  );
  const activeFormat = available.find((format) => format === params.get('templateFormat')) ?? 'all';
  const filters = ['all', ...available] as const;
  const search = params.get('templateSearch') ?? '';
  const query = search.trim().toLocaleLowerCase();
  const visible = entries.filter(
    (row) =>
      (activeFormat === 'all' || row.format === activeFormat) &&
      (!query ||
        [displayName(row), row.description, ...row.scenes, ...row.tags].some((text) =>
          text?.toLocaleLowerCase().includes(query)
        ))
  );
  function setSearch(value: string) {
    const next = new URLSearchParams(params);
    if (value) next.set('templateSearch', value);
    else next.delete('templateSearch');
    setParams(next, { replace: true, state: location.state });
  }
  function setFormat(format: (typeof filters)[number]) {
    const next = new URLSearchParams(params);
    if (format === 'all') next.delete('templateFormat');
    else next.set('templateFormat', format);
    setParams(next, { replace: true, state: location.state });
  }
  if (!rows && filesView) return renderFileBrowser();
  if (error)
    return (
      <ContentState
        layout="section"
        tone="error"
        title={error}
        actions={
          <Button type="primary" onClick={() => setLoadAttempt((value) => value + 1)}>
            {interfaceCopy('重试')}
          </Button>
        }
      />
    );
  if (!rows) return <ContentState layout="section" busy title={interfaceCopy('正在读取')} />;

  if (brandsOpen) {
    const accent = brandAccent.trim() === '' ? undefined : accentColor(brandAccent);
    const font = brandFont.trim() === '' ? undefined : brandFontName(brandFont);
    const duplicateBrand = brands?.some(
      (item) =>
        item.origin === 'personal' &&
        (item.name === brandName.trim() || item.key === brandKey(brandName))
    );
    const canSave =
      brands !== null &&
      !brandError &&
      !duplicateBrand &&
      brandName.trim() !== '' &&
      Boolean(accent || font || brandLogo) &&
      (brandAccent.trim() === '' || Boolean(accent)) &&
      (brandFont.trim() === '' || Boolean(font));
    const closeBrands = () => {
      const next = new URLSearchParams(params);
      next.delete('panel');
      setParams(next, { state: location.state });
    };
    const createBrand = !brandFormOpen && (
      <Button
        type="primary"
        disabled={!brands || Boolean(brandError)}
        onClick={() => setBrandFormOpen(true)}
      >
        {interfaceCopy('新建品牌')}
      </Button>
    );
    const brandContent = (
      <div className="office-template-list">
        {!filesView && (
          <div className="office-template-actions">
            <Button
              type="text"
              icon={<ArrowLeft size={16} aria-hidden="true" />}
              onClick={closeBrands}
            >
              {interfaceCopy('返回模板')}
            </Button>
            {createBrand}
          </div>
        )}
        {brandFormOpen && (
          <form className="office-template-purposes" onSubmit={(event) => void saveBrandKit(event)}>
            <label className="office-template-purpose">
              {interfaceCopy('名称')}
              <Input
                maxLength={200}
                value={brandName}
                onChange={(event) => setBrandName(event.target.value)}
              />
            </label>
            <label className="office-template-purpose">
              {interfaceCopy('强调色')}
              <Input
                placeholder={interfaceCopy('六位色值')}
                aria-invalid={Boolean(brandAccent.trim() && !accent)}
                value={brandAccent}
                spellCheck={false}
                onChange={(event) => setBrandAccent(event.target.value)}
              />
            </label>
            <label className="office-template-purpose">
              {interfaceCopy('字体')}
              <Input
                maxLength={64}
                value={brandFont}
                suffix={
                  <Dropdown
                    trigger={['click']}
                    placement="bottomRight"
                    menu={{
                      selectable: true,
                      selectedKeys: [brandFont],
                      items: ['思源黑体', '微软雅黑', '黑体', '宋体'].map((font) => ({
                        key: font,
                        label: interfaceCopy(font)
                      })),
                      onClick: ({ key }) => setBrandFont(key)
                    }}
                  >
                    <IconButton
                      label={interfaceCopy('品牌字体')}
                      icon={<ChevronDown size={14} />}
                    />
                  </Dropdown>
                }
                onChange={(event) => setBrandFont(event.target.value)}
              />
            </label>
            <label className="office-template-purpose">
              {interfaceCopy('标志')}
              <FilePicker
                ref={brandFileRef}
                showSelection={false}
                accept=".png,.jpg,.jpeg,image/png,image/jpeg"
                onChange={(event) => {
                  const file = logoFile(event.target.files?.[0]);
                  if (event.target.files?.[0] && !file) {
                    setPendingLogo(undefined);
                    setNotice(interfaceCopy('标志只接受 PNG 或 JPEG'));
                    event.target.value = '';
                    return;
                  }
                  setNotice('');
                  setPendingLogo(file);
                }}
              />
              {brandLogo && <span aria-live="polite">{brandLogo.name}</span>}
            </label>
            <Modal
              title={interfaceCopy('选择品牌标志')}
              overlaySize="compact"
              open={!!pendingLogo}
              okText={interfaceCopy('使用此图片')}
              cancelText={interfaceCopy('取消')}
              onCancel={() => {
                setPendingLogo(undefined);
                if (brandFileRef.current) brandFileRef.current.value = '';
              }}
              onOk={() => {
                if (pendingLogo) setBrandLogo(pendingLogo);
                setPendingLogo(undefined);
              }}
            >
              <p>{interfaceCopy('品牌标志支持 PNG 和 JPEG 图片。')}</p>
              <dl className="office-document-metadata">
                <dt>{interfaceCopy('文件')}</dt>
                <dd>{pendingLogo?.name}</dd>
                <dt>{interfaceCopy('格式')}</dt>
                <dd>
                  {pendingLogo &&
                    (/png$/i.test(pendingLogo.type || pendingLogo.name) ? 'PNG' : 'JPEG')}
                </dd>
              </dl>
            </Modal>
            {duplicateBrand && (
              <StatusNotice as="p" tone="error" role="alert">
                {interfaceCopy('已有同名品牌，请使用其他名称')}
              </StatusNotice>
            )}
            {brandAccent.trim() && !accent ? (
              <StatusNotice as="p" tone="error" role="alert">
                {interfaceCopy('强调色需为六位十六进制色值')}
              </StatusNotice>
            ) : null}
            <div className="office-template-actions">
              <Button type="primary" htmlType="submit" loading={busy} disabled={busy || !canSave}>
                {interfaceCopy('保存')}
              </Button>
              <Button type="text" disabled={busy} onClick={() => setBrandFormOpen(false)}>
                {interfaceCopy('取消')}
              </Button>
            </div>
          </form>
        )}
        {brandError && (
          <StatusNotice as="div" tone="error" role="alert">
            <p>{brandError}</p>
            <Button onClick={() => void openBrands()}>{interfaceCopy('重试')}</Button>
          </StatusNotice>
        )}
        {brands?.length === 0 && !brandFormOpen ? (
          <StatusNotice as="p" tone="neutral">
            {interfaceCopy('暂无品牌')}
          </StatusNotice>
        ) : null}
        {brands === null && !brandError ? (
          <ContentState busy title={interfaceCopy('正在读取')} />
        ) : null}
        {brands && brands.length > 0 ? (
          <ul className="office-brand-list">
            {brands.map((row) => (
              <li key={row.brandId}>
                <span className="office-brand-name">
                  <Palette
                    size={18}
                    color={row.accent ? accentColor(row.accent) : undefined}
                    aria-hidden
                  />
                  {row.name}
                </span>
                {row.accent ? (
                  <span>
                    {interfaceCopy('强调色')} · <span>{accentColor(row.accent) ?? row.accent}</span>
                  </span>
                ) : null}
                {row.font ? (
                  <span>
                    {interfaceCopy('字体')} · {row.font}
                  </span>
                ) : null}
                {row.logo ? <span>{interfaceCopy('标志')}</span> : null}
                {row.origin === 'personal' && row.manifestStatus === 'pending' ? (
                  <Button type="text" disabled={busy} onClick={() => void confirmBrandKit(row)}>
                    {interfaceCopy('确认品牌')}
                  </Button>
                ) : null}
                {row.origin === 'personal' ? (
                  <Button type="text" disabled={busy} onClick={() => setBrandToRevoke(row)}>
                    {interfaceCopy('撤销品牌')}
                  </Button>
                ) : null}
                {defaultBrandId === row.brandId ? (
                  <>
                    <StatusNotice as="p" tone="info" role="status">
                      {interfaceCopy('当前默认')}
                    </StatusNotice>
                    <Button
                      type="text"
                      disabled={busy}
                      onClick={() => void saveDefaultBrand(row, true)}
                    >
                      {interfaceCopy('取消默认')}
                    </Button>
                  </>
                ) : (
                  <Button
                    type="text"
                    disabled={busy}
                    onClick={() => void saveDefaultBrand(row, false)}
                  >
                    {interfaceCopy('设为默认')}
                  </Button>
                )}
              </li>
            ))}
          </ul>
        ) : null}
        <Modal
          open={brandToRevoke !== null}
          overlaySize="compact"
          title={interfaceCopy('撤销品牌')}
          okText={interfaceCopy('撤销')}
          cancelText={interfaceCopy('取消')}
          okButtonProps={{ danger: true }}
          confirmLoading={busy}
          onCancel={() => {
            if (!busy) setBrandToRevoke(null);
          }}
          onOk={() => (brandToRevoke ? void revokeBrandKit(brandToRevoke) : undefined)}
        >
          <p>{interfaceCopy('撤销后不能再用于新文档，已建文档不受影响。')}</p>
        </Modal>
        {notice ? (
          <StatusNotice as="p" tone="info" role="status">
            {notice}
          </StatusNotice>
        ) : null}
      </div>
    );
    return filesView
      ? renderFileBrowser({
          key: 'brands',
          onReturn: closeBrands,
          content: (
            <>
              <MaterialDetailHeader
                title={interfaceCopy('品牌')}
                onBack={closeBrands}
                icon={<Palette size={24} aria-hidden />}
                actions={createBrand}
              />
              {brandContent}
            </>
          )
        })
      : brandContent;
  }

  if (selectedId) {
    const closeTemplate = () => {
      if (!busy) selectTemplate(null);
    };
    if (!selected) {
      const missing = (
        <StatusNotice as="p" tone="error" role="alert">
          {interfaceCopy('找不到这份模板')}
        </StatusNotice>
      );
      if (filesView)
        return renderFileBrowser({
          key: selectedId,
          onReturn: closeTemplate,
          content: (
            <>
              <MaterialDetailHeader title={interfaceCopy('模板')} onBack={closeTemplate} />
              {missing}
            </>
          )
        });
      return (
        <div className="office-template-detail">
          <Button type="text" onClick={() => selectTemplate(null)}>
            {interfaceCopy('返回')}
          </Button>
          {missing}
        </div>
      );
    }
    const currentPreview =
      !printedSlides &&
      preview?.templateId === selected.templateId &&
      preview.variant === (selectedVariant || 'default')
        ? preview
        : undefined;
    const previewByOrder = new Map(currentPreview?.pages.map((page) => [page.order, page]));
    const readerPages = selected.pages.length
      ? selected.pages.map((page, index) => ({
          order: page.order,
          caption: pageCaption(page),
          printUrl: printedSlides?.[index],
          svg: previewByOrder.get(page.order)?.svg
        }))
      : (currentPreview?.pages ?? []).map((page) => ({
          order: page.order,
          caption: page.layout ? interfaceCopy(layoutNames[page.layout] ?? page.layout) : '',
          svg: page.svg
        }));
    const specs: [string, string[]][] = [
      ['版式', selected.format !== 'pptx' && selected.kind === 'theme' ? selected.layouts : []],
      ['命名区域', selected.areas.map((area) => `${area.name} ${area.refersTo}`)],
      ['表格', selected.tables.map((area) => `${area.name} ${area.refersTo}`)],
      ['公式', selected.formulas.length ? [selected.formulas.join(' ')] : []],
      ['数字格式', selected.numberFormats],
      ['样式', selected.format !== 'pptx' ? selected.styles : []],
      ['页面', selected.sections],
      ['页眉页脚', selected.chrome],
      ['封面', selected.cover],
      ['编号', selected.numbering]
    ];
    const formatSections = specs.filter(([, entries]) => entries.length > 0);
    const header = (
      <TemplateDetailHeader
        fileBrowser={filesView}
        name={displayName(selected)}
        format={selected.format}
        formatLabel={formatLabel(selected.format)}
        kindLabel={interfaceCopy(selected.kind === 'theme' ? '主题' : '模板')}
        sourceLabel={originLabel(selected.origin)}
        busy={busy}
        onBack={closeTemplate}
        onCreate={
          !readOnly && selected.manifestStatus === 'confirmed'
            ? () => void createFrom(selected)
            : undefined
        }
        onDraft={
          !project && !readOnly && selected.revisionId && selected.manifestStatus === 'confirmed'
            ? () => setDraftOpen(true)
            : undefined
        }
        isDefault={Boolean(sameDefault)}
        onDefault={
          !readOnly && selected.kind === 'theme' && selectedTheme
            ? () => void saveDefault(selected, sameDefault)
            : undefined
        }
        onRevoke={
          !readOnly &&
          (selected.origin === 'personal' || selected.origin === 'project') &&
          selected.revisionId &&
          selected.key &&
          !selected.key.startsWith('builtin.office.')
            ? () => setRevokeOpen(true)
            : undefined
        }
      />
    );
    const detail = (
      <div className="office-template-detail template-record">
        {!filesView && header}
        {selected.description && (
          <p className="template-record-description">{selected.description}</p>
        )}
        {draftOpen && !project && !readOnly && selected.revisionId && (
          <TemplateDraftDialog
            key={`draft-${selected.revisionId}`}
            template={{
              templateId: selected.templateId,
              revisionId: selected.revisionId,
              name: displayName(selected),
              format: selected.format,
              variant:
                selectedVariant && selectedVariant !== 'default' ? selectedVariant : undefined
            }}
            initialOwner={location.state?.draftSourceOwner}
            initialFiles={
              Array.isArray(location.state?.draftSources)
                ? (location.state.draftSources as FileEntry[])
                : []
            }
            onClose={() => setDraftOpen(false)}
          />
        )}
        <Modal
          open={revokeOpen}
          overlaySize="compact"
          title={interfaceCopy('撤销模板')}
          okText={interfaceCopy('撤销')}
          cancelText={interfaceCopy('取消')}
          okButtonProps={{ danger: true }}
          confirmLoading={busy}
          onCancel={() => {
            if (!busy) setRevokeOpen(false);
          }}
          onOk={() => void revokeTemplate(selected)}
        >
          <p>{interfaceCopy('撤销后不能再用此模板新建文档，已建文档不受影响。')}</p>
          <strong>{displayName(selected)}</strong>
        </Modal>
        {notice ? (
          <StatusNotice as="p" tone="info" role="status">
            {notice}
          </StatusNotice>
        ) : null}
        {sameDefault ? (
          <StatusNotice as="p" tone="info" role="status">
            {interfaceCopy('当前默认')}
          </StatusNotice>
        ) : null}
        {selected.manifestStatus === 'pending' ? <p>{interfaceCopy('用途待确认')}</p> : null}
        {selected.variants.length > 1 ? (
          <section>
            <h2 id="office-template-variant-label">{interfaceCopy('配色')}</h2>
            <div
              className="office-template-variants"
              role="radiogroup"
              aria-labelledby="office-template-variant-label"
            >
              {selected.variants.map((item) => (
                <Radio
                  key={item.id}
                  name={`office-template-variant-${selected.templateId}`}
                  checked={
                    (variantChoice[selected.templateId] ??
                      selected.variants.find((variant) => variant.id === 'default')?.id ??
                      selected.variants[0]?.id) === item.id
                  }
                  onChange={() =>
                    setVariantChoice((current) => ({
                      ...current,
                      [selected.templateId]: item.id
                    }))
                  }
                >
                  {item.name}
                </Radio>
              ))}
            </div>
          </section>
        ) : null}
        {(selected.format === 'pptx' || selected.kind === 'template') && currentPreview?.failed ? (
          <StatusNotice as="div" tone="error" role="alert">
            <p>{interfaceCopy('此模板页暂不可预览')}</p>
            <Button onClick={() => setPreviewAttempt((value) => value + 1)}>
              {interfaceCopy('重试预览')}
            </Button>
          </StatusNotice>
        ) : null}
        {(selected.format === 'pptx' || selected.kind === 'template') &&
        !printedSlides &&
        !currentPreview ? (
          <ContentState busy title={interfaceCopy('正在读取预览')} />
        ) : null}
        {selected.format === 'pptx' &&
          selected.manifestStatus !== 'pending' &&
          (printedSlides || (currentPreview && !currentPreview.failed)) &&
          readerPages.length > 0 && (
            <TemplatePageViewer
              key={selected.revisionId ?? selected.templateId}
              pages={readerPages}
              onPrintError={() => setFailedPrintDigest(selected.digest)}
            />
          )}
        {selected.format === 'pptx' &&
        selected.manifestStatus === 'pending' &&
        (selected.pages.length > 0 ||
          (preview?.templateId === selected.templateId &&
            preview.pages.length > 0 &&
            !preview.failed)) ? (
          <div className="office-template-pages">
            {(selected.pages.length > 0
              ? selected.pages
              : (preview?.pages ?? []).map((page) => ({
                  order: page.order,
                  purpose: null,
                  layout: page.layout ?? null
                }))
            ).map((page) => {
              const image =
                preview?.templateId === selected.templateId
                  ? preview.pages.find((item) => item.order === page.order)
                  : undefined;
              const caption = pageCaption(page);
              const pending = selected.manifestStatus === 'pending';
              if (!image && caption === '' && !pending) return null;
              return (
                <figure key={page.order}>
                  {image ? (
                    <img
                      loading="lazy"
                      alt={interfaceCopy('第 {{v0}} 页', { v0: String(page.order) })}
                      src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(image.svg)}`}
                    />
                  ) : null}
                  {caption && !pending ? <figcaption>{caption}</figcaption> : null}
                  {pending ? (
                    <label className="office-template-purpose">
                      {interfaceCopy('第 {{v0}} 页用途', { v0: String(page.order) })}
                      <Input
                        value={purposes[page.order] ?? ''}
                        maxLength={40}
                        onChange={(event) => setPurpose(page.order, event.target.value)}
                      />
                    </label>
                  ) : null}
                </figure>
              );
            })}
          </div>
        ) : null}
        {pendingPages.length > 0 && selected.format !== 'pptx' ? (
          <div className="office-template-purposes">
            {pendingPages.map((page) => (
              <label key={page.order} className="office-template-purpose">
                {pageCaption(page) || interfaceCopy('第 {{v0}} 页', { v0: String(page.order) })}
                <Input
                  value={purposes[page.order] ?? ''}
                  maxLength={40}
                  onChange={(event) => setPurpose(page.order, event.target.value)}
                />
              </label>
            ))}
          </div>
        ) : null}
        {!readOnly && selected.manifestStatus === 'pending' ? (
          <div className="office-template-actions">
            <Button
              type="primary"
              loading={busy}
              disabled={busy || !purposesReady || !selected.revisionId}
              onClick={() => void confirmPurposes(selected)}
            >
              {interfaceCopy('确认用途')}
            </Button>
            <Button variant="outlined" disabled={busy} onClick={() => void createFrom(selected)}>
              {interfaceCopy('用此模板新建')}
            </Button>
          </div>
        ) : null}
        {selected.format !== 'pptx' && selected.kind === 'template' && (
          <TemplateDocumentExcerpt
            key={selected.revisionId ?? selected.templateId}
            format={selected.format}
            rows={currentPreview?.excerpt ?? []}
            printPages={
              selected.origin === 'builtin' ? templatePrintPages(selected.key, selected.digest) : []
            }
          />
        )}
        {selected.scenes.length > 0 ? (
          <section>
            <h2>{interfaceCopy('适用')}</h2>
            <ul>
              {selected.scenes.map((scene) => (
                <li key={scene}>{scene}</li>
              ))}
            </ul>
          </section>
        ) : null}
        {formatSections.length > 0 && (
          <Disclosure key={selected.templateId} className="template-record-formats">
            <Disclosure.Summary>{interfaceCopy('查看格式')}</Disclosure.Summary>
            <div className="template-record-specs">
              {formatSections.map(([label, entries]) => (
                <section key={label}>
                  <h2>{interfaceCopy(label)}</h2>
                  <ul>
                    {entries.map((entry, index) => (
                      <li key={index}>{entry}</li>
                    ))}
                  </ul>
                </section>
              ))}
            </div>
          </Disclosure>
        )}
      </div>
    );
    return filesView
      ? renderFileBrowser({
          key: selectedId,
          onReturn: closeTemplate,
          content: (
            <>
              {header}
              {detail}
            </>
          )
        })
      : detail;
  }

  if (filesView) return renderFileBrowser();
  if (!entries.length)
    return (
      <ContentState
        layout="section"
        title={interfaceCopy('模板')}
        description={
          <>
            {interfaceCopy('没有模板')}
            {notice && (
              <StatusNotice as="p" tone="info" role="status">
                {notice}
              </StatusNotice>
            )}
          </>
        }
        actions={catalogActions}
      />
    );

  function renderFileBrowser(preview?: DocumentBrowserPreview) {
    const diskFolders = new Map<
      string,
      { id: string; name: string; parent: string; folder: true; type: string }
    >();
    const directoryOf = (row: TemplateRow) => {
      const parent = row.localPath?.split('/').slice(0, -1).join('/');
      return row.localPath ? (parent ? `disk:${parent}` : '') : row.kind;
    };
    for (const row of entries) {
      let parent = '';
      let path = '';
      for (const name of row.localPath?.split('/').slice(0, -1) ?? []) {
        path = path ? `${path}/${name}` : name;
        const id = `disk:${path}`;
        diskFolders.set(id, { id, name, parent, type: interfaceCopy('文件夹'), folder: true });
        parent = id;
      }
    }
    const folders = [
      ...diskFolders.values(),
      ...templateKinds
        .filter((kind) => entries.some((row) => !row.localPath && row.kind === kind))
        .map((kind) => ({
          id: kind,
          name: interfaceCopy(templateKindLabels[kind]),
          parent: '',
          type: interfaceCopy('文件夹'),
          folder: true as const
        }))
    ];
    let current = folders.find((folder) => folder.id === params.get('templateFolder'));
    const directoryId = current?.id ?? '';
    const trail: typeof folders = [];
    while (current) {
      trail.unshift(current);
      current = folders.find((folder) => folder.id === current?.parent);
    }
    const directories = folders.filter((folder) => folder.parent === directoryId);
    const isDiskLibrary = entries.some((row) => row.localPath);
    const label = interfaceCopy('模板');
    const layout = params.get('layout') === 'grid' ? 'grid' : 'list';
    const availableOrders: FileOrder[] = ['name'];
    if (entries.some((row) => row.updatedAt)) availableOrders.push('modified');
    if (entries.some((row) => row.sizeBytes !== undefined)) availableOrders.push('size');
    const navigateFolder = (id: string) => {
      const next = new URLSearchParams(params);
      if (id) next.set('templateFolder', id);
      else next.delete('templateFolder');
      next.delete('templateSearch');
      setParams(next, { state: location.state });
    };
    const navigateAddress = async (value: string, signal: AbortSignal) => {
      const path = directoryAddressPath(value);
      if (!path) throw new Error(interfaceCopy('输入文件夹路径'));
      const location =
        path === label || path.startsWith(label + '/') ? '/' + path.slice(label.length + 1) : path;
      const parts = directoryAddressParts(
        location,
        trail.map((folder) => folder.name)
      );
      let destination = '';
      for (const name of parts) {
        const next = folders.find(
          (folder) =>
            folder.parent === destination &&
            folder.name.toLocaleLowerCase() === name.toLocaleLowerCase()
        );
        if (!next) throw new Error(interfaceCopy('目录不存在或不可访问'));
        destination = next.id;
      }
      signal.throwIfAborted();
      navigateFolder(destination);
    };
    const files = visible
      .filter((row) =>
        directoryId
          ? directoryOf(row) === directoryId
          : !isDiskLibrary || query || activeFormat !== 'all' || directoryOf(row) === ''
      )
      .map((row) => ({
        id: row.templateId,
        name: displayName(row),
        folder: false as const,
        modifiedAt: row.updatedAt,
        sizeBytes: row.sizeBytes,
        modified: row.updatedAt ? formatMaterialTime(row.updatedAt) : undefined,
        size: row.sizeBytes === undefined ? undefined : formatFileSize(row.sizeBytes),
        icon: (
          <FileTypeIcon
            name={row.name}
            extension={row.format}
            line={layout === 'list'}
            size={layout === 'grid' ? 48 : 24}
          />
        ),
        type: formatLabel(row.format),
        source: [
          originLabel(row.origin),
          row.manifestStatus === 'pending' && interfaceCopy('用途待确认')
        ]
          .filter(Boolean)
          .join(' · ')
      }));
    return (
      <>
        {uploadPicker}
        <DocumentBrowser<(typeof directories)[number] | (typeof files)[number]>
          presentation="workbench"
          label={label}
          root={{ name: label, icon: LayoutGrid }}
          columnLabels={{ modified: interfaceCopy('修改时间') }}
          preview={preview}
          items={(isDiskLibrary && !query && activeFormat === 'all'
            ? [...directories, ...files]
            : directoryId || query || activeFormat !== 'all'
              ? files
              : directories
          ).toSorted(compareFileOrder(sort))}
          path={trail}
          onNavigate={navigateFolder}
          onNavigateAddress={navigateAddress}
          onOpen={(item) => (item.folder ? navigateFolder(item.id) : selectTemplate(item.id))}
          onPreview={(item) => selectTemplate(item.id)}
          directorySearch={{ value: search, change: setSearch }}
          layout={layout}
          onLayoutChange={(value) => {
            const next = new URLSearchParams(params);
            next.set('layout', value);
            setParams(next, { replace: true, state: location.state });
          }}
          renderCreateMenu={
            readOnly
              ? undefined
              : () => (
                  <FileSystemCreateMenu items={[uploadCommand]} disabled={uploadCommand.disabled} />
                )
          }
          directoryMenu={[brandCommand]}
          sort={{ value: sort, onChange: setSort, available: availableOrders }}
          typeFilter={
            <FileSystemToolbarSelect
              label={interfaceCopy('模板格式')}
              value={activeFormat}
              disabled={available.length === 0}
              options={filters.map((format) => ({
                value: format,
                label: format === 'all' ? interfaceCopy('全部类型') : formatLabel(format)
              }))}
              onChange={setFormat}
            />
          }
          loading={!rows && !error}
          error={error}
          onRefresh={() => setLoadAttempt((value) => value + 1)}
          notice={
            notice && (
              <StatusNotice tone="info" role="status">
                {notice}
              </StatusNotice>
            )
          }
          emptyText={interfaceCopy(
            query || activeFormat !== 'all'
              ? '没有匹配的文件'
              : current
                ? '此文件夹为空'
                : '没有模板'
          )}
          emptyActions={
            query || activeFormat !== 'all' ? (
              <Button
                onClick={() => {
                  const next = new URLSearchParams(params);
                  next.delete('templateSearch');
                  next.delete('templateFormat');
                  setParams(next, { replace: true, state: location.state });
                }}
              >
                {interfaceCopy('清除筛选')}
              </Button>
            ) : undefined
          }
        />
      </>
    );
  }
  return (
    <div className="office-template-gallery" ref={listRef}>
      <ListToolbar divided filters={false} actions={catalogActions}>
        {available.length > 0 && (
          <div className="tm-option-pills" role="group" aria-label={interfaceCopy('模板格式')}>
            {filters.map((format) => (
              <Button
                key={format}
                htmlType="button"
                aria-pressed={activeFormat === format}
                onClick={() => setFormat(format)}
              >
                {format === 'all' ? interfaceCopy('全部') : formatLabel(format)}
              </Button>
            ))}
          </div>
        )}
        {available.length > 0 && (
          <UnifiedSearchInput
            className="template-gallery-search"
            placeholder={interfaceCopy('搜索模板名称或用途')}
            value={search}
            maxLength={200}
            onChange={setSearch}
          />
        )}
      </ListToolbar>
      {notice && (
        <StatusNotice as="p" tone="info" role="status">
          {notice}
        </StatusNotice>
      )}
      {!visible.length && (
        <ContentState
          layout="section"
          title={interfaceCopy('模板')}
          description={
            <StatusNotice as="span" tone="neutral" role="status">
              {interfaceCopy('没有匹配的结果')}
            </StatusNotice>
          }
          actions={<Button onClick={() => setSearch('')}>{interfaceCopy('清除搜索')}</Button>}
        />
      )}
      {templateKinds.map((kind) => {
        const group = visible.filter((row) => row.kind === kind);
        if (!group.length) return null;
        return (
          <section key={kind} className="template-gallery-group">
            <h2>{interfaceCopy(templateKindLabels[kind])}</h2>
            <div className="template-gallery-grid" data-format={activeFormat} data-kind={kind}>
              {group.map((row) => {
                const name = displayName(row);
                const detail =
                  kind === 'theme' && row.variants.length
                    ? interfaceCopy('{{v0}} 种配色', { v0: row.variants.length })
                    : row.format === 'pptx' && row.pages.length
                      ? interfaceCopy('{{v0}} 页', { v0: row.pages.length })
                      : undefined;
                return (
                  <TemplateGalleryCard
                    key={row.templateId}
                    id={row.templateId}
                    name={name}
                    format={row.format}
                    thumbnail={
                      row.origin === 'builtin' && kind === 'template'
                        ? templatePrintPages(row.key, row.digest)[0]
                        : undefined
                    }
                    description={
                      row.description || (kind === 'theme' ? row.scenes.join(' · ') : undefined)
                    }
                    palette={kind === 'theme' ? row.palette : undefined}
                    label={interfaceCopy('查看{{v0}}', {
                      v0: `${name} ${formatLabel(row.format)}`
                    })}
                    source={[
                      activeFormat === 'all' && formatLabel(row.format),
                      originLabel(row.origin)
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                    enterprise={row.origin === 'enterprise'}
                    detail={detail}
                    status={
                      row.manifestStatus === 'pending' ? interfaceCopy('用途待确认') : undefined
                    }
                    onOpen={() => selectTemplate(row.templateId)}
                  />
                );
              })}
            </div>
          </section>
        );
      })}
    </div>
  );
}
