import {
  isCollaborativeOfficeFormat,
  officeCollaboration,
  summarizeOfficeHumanEdits
} from './collaboration.js';
import { inspectTemplateSlots } from './slots.js';
import { templateExcerpt } from './template-excerpt.js';
import {
  modelWriteReceipt,
  pptxInspectionWindow,
  READING_WINDOW_BYTES,
  withIssues,
  wordInspectionWindow
} from './model-view.js';
import type { ApplicationInvocation } from '@keeco/contracts';
import { utf8ByteLength } from '@keeco/contracts/utf8';
import { officeBytes, concatOfficeBytes, equalOfficeBytes } from './platform.js';
import { hasPptxTextRange, selectedPptxMetadata, pptxTextBatchCoverage } from './pptx-selection.js';
import {
  documentDigest,
  assertDocumentResources,
  resolveOfficeDocumentId,
  DocumentError,
  type DocumentActor,
  type DocumentProposal,
  type DocumentRevision,
  type DocumentStore,
  validDocumentSourceName
} from '@keeco/document/portable';
import { officePlatform } from './platform.js';
import { OoxmlPackage } from './ooxml-package.js';
import {
  assertWordTemplateStructure,
  wordTemplateStructureFingerprint
} from './template-structure.js';
import {
  isBriefingCover,
  paintBrandDocxChrome,
  paintBrandDocxStyles,
  paintBrandFontNames,
  paintBrandThemeXml,
  paintBrandXlsxStyles
} from '@keeco/office-kernel';
import { newEntityId } from '@keeco/ids';
import {
  FORMATS,
  docxEngine,
  xlsxEngine,
  getPdfEngine,
  formatForFilename,
  isOfficeFormat,
  isSourceFormat,
  resolveFormat,
  resolveImportFormat,
  type OfficeFormat
} from './formats-core.js';
import {
  invalidRequest,
  notFound,
  conflict,
  OFFICE_WRITE_CONFLICT,
  reviewScope,
  OfficeArgumentError,
  OfficeServiceError,
  mapDomainError
} from './errors.js';
import type { ReviewScope } from './review-scope.js';
import type { ComputeJob } from './worker-host.js';
import {
  coveredScopes,
  parsePdfInspectTarget,
  reviewScopeValid,
  resolvePdfReviewTarget,
  scopeCanListProposal,
  scopeMatchesRevision,
  hasDocxTextRange,
  selectedDocxMetadata,
  scopesAuthorize,
  type ScopedCommand
} from './review-scope.js';
import {
  parseInvocation,
  requestDigest,
  type ParsedInvocation,
  type Operation,
  type OfficeArguments
} from './arguments.js';
import {
  COMMAND_REGISTRY,
  commandArgumentNames,
  DECK_THEMES,
  inspectDocument,
  listThemeLayouts,
  openDocument,
  parseZip,
  SLIDE_LAYOUTS,
  deckFromTheme,
  themeOverviewDeck,
  isOfficeThemeId,
  isThemeVariant,
  legacyThemeTarget,
  OFFICE_THEMES,
  paintThemeXml,
  recolorDocxChrome,
  recolorDocxStyles,
  recolorOfficeTheme,
  recolorStoredPart,
  recolorXlsxStyles,
  themeVariantColors,
  OFFICE_THEME_SCENES,
  OFFICE_THEME_VARIANTS,
  THEME_LAYOUTS,
  zipFromParts,
  parseXml,
  attr,
  directChildren
} from '@keeco/office-kernel';
import {
  GenerationError,
  initialReplacement,
  newGenerationState,
  planTemplateLayout,
  readGeneration,
  type GenerationSlide,
  stripGeneration,
  validateOutline,
  writeGeneration as writeGenerationPart,
  type GenerationCopy,
  type GenerationOutline,
  type GenerationPage,
  type GenerationState
} from './generation.js';

export { OPERATIONS } from './arguments.js';
export type { Operation } from './arguments.js';
export const HANDLER_ID = 'keeco.office.v1';

function toAssetRecord(assets: Map<string, Uint8Array>): Record<string, Uint8Array> {
  return Object.fromEntries(assets);
}

function cloneOf(revision: DocumentRevision): DocumentRevision {
  return { ...revision, content: officeBytes(revision.content) };
}

export function isMutation(operation: Operation): boolean {
  return ![
    'capabilities',
    'inspect',
    'render',
    'listproposals',
    'listtemplates',
    'listthemes',
    'listbrands',
    'getdefaults',
    'previewtemplate'
  ].includes(operation);
}

type MutableRevision = { -readonly [K in keyof DocumentRevision]: DocumentRevision[K] };

// Optional kernel fields must be absent on the wire, including in native
// tool calls that do not pass through Fastify's JSON serializer.
function omitUndefinedFields(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(omitUndefinedFields);
  if (value && Object.getPrototypeOf(value) === Object.prototype)
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, item]) => item !== undefined)
        .map(([key, item]) => [key, omitUndefinedFields(item)])
    );
  return value;
}

function response(
  document: DocumentRevision,
  format: OfficeFormat,
  metadata: unknown,
  extra: Record<string, unknown>
): Record<string, unknown> {
  return {
    documentId: document.id,
    version: document.version,
    digest: document.digest,
    format,
    sourceName: document.sourceName,
    ...(metadata !== null && metadata !== undefined
      ? { metadata: omitUndefinedFields(metadata) }
      : {}),
    ...extra
  };
}

function sourceNameFromTitle(title: string, format: OfficeFormat): string {
  if (format === 'code') {
    const detected = formatForFilename(title);
    if (detected === 'text' || detected === 'markdown')
      throw invalidRequest(
        `This filename requires format '${detected}', not 'code'. Retry create with the same title and format '${detected}'; no document was created.`
      );
    if (utf8ByteLength(title) > 255 || !validDocumentSourceName(title) || detected !== 'code')
      throw invalidRequest('code creation requires a portable source filename');
    return title;
  }
  const extension = FORMATS[format].extension;
  const cleaned = [
    ...Array.from(title, (symbol) => {
      const code = symbol.codePointAt(0)!;
      return code < 32 || code === 127 || '\\/:*?"<>|'.includes(symbol) ? ' ' : symbol;
    })
      .join('')
      .trim()
      .replace(/\s+/g, ' ')
      .replace(/^[. ]+|[. ]+$/g, '')
  ].join('');
  let stem = cleaned.toLowerCase().endsWith(extension)
    ? cleaned.slice(0, -extension.length)
    : cleaned;
  while (utf8ByteLength(stem) + utf8ByteLength(extension) > 255)
    stem = [...stem].slice(0, -1).join('');
  const name = `${stem || FORMATS[format].title}${extension}`;
  if (!validDocumentSourceName(name)) throw invalidRequest();
  return name;
}

function commandsArray(args: OfficeArguments): unknown[] {
  const value = args['commands'];
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') {
    const parsed = JSON.parse(value) as unknown;
    if (Array.isArray(parsed)) return parsed;
  }
  return [];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Legacy RawMessage dual form: a native JSON object and a JSON string
 *  carrying an object are both accepted; the string is decoded once. */
function decodeRawObject(value: unknown): Record<string, unknown> {
  if (isPlainObject(value)) return value;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      if (isPlainObject(parsed)) return parsed;
    } catch {
      throw invalidRequest();
    }
  }
  throw invalidRequest();
}

function collectAssetIds(args: OfficeArguments): string[] {
  const ids = new Set<string>();
  const push = (value: unknown): void => {
    if (typeof value === 'string' && value !== '') ids.add(value);
  };
  for (const command of commandsArray(args)) {
    if (command && typeof command === 'object') {
      const record = command as Record<string, unknown>;
      if (typeof record['assetId'] === 'string') push(record['assetId']);
    }
  }
  const plan = args['plan'];
  if (isPlainObject(plan) || typeof plan === 'string') {
    const decoded =
      typeof plan === 'string'
        ? (() => {
            try {
              return JSON.parse(plan);
            } catch {
              return null;
            }
          })()
        : plan;
    if (isPlainObject(decoded)) {
      const stack: unknown[] = [decoded];
      while (stack.length > 0) {
        const node = stack.pop();
        if (Array.isArray(node)) {
          for (const item of node) stack.push(item);
        } else if (isPlainObject(node)) {
          for (const [key, item] of Object.entries(node)) {
            if (key === 'assetId') push(item);
            else stack.push(item);
          }
        }
      }
    }
  }
  return [...ids];
}

function proposalDigestOf(metadata: Record<string, unknown>, document: Uint8Array): string {
  return documentDigest(
    concatOfficeBytes([officeBytes(JSON.stringify(sortStable(metadata))), officeBytes(document)])
  );
}

function sortStable(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(sortStable);
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => [k, sortStable(v)])
  );
}

function bytesEqual(a: Uint8Array | undefined, b: Uint8Array | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return equalOfficeBytes(a, b);
}

function isPlainObjectWithPages(value: unknown): value is {
  pages?: Array<{ title?: unknown; purpose?: unknown; layout?: string; templateSlideId?: string }>;
  title?: unknown;
  designMode?: string;
  theme?: string;
  replaceExisting?: boolean;
} {
  return isPlainObject(value);
}

function normalizeOutline(value: unknown): unknown {
  if (typeof value === 'string') {
    try {
      return JSON.parse(value);
    } catch {
      throw invalidRequest();
    }
  }
  return value;
}

function stateOrNull(document: DocumentRevision): GenerationState | null {
  return readGeneration(document.content);
}

/** A model does not deliver a deck whose outline is half written; a person may. */
function assertGenerationDeliverable(
  generation: GenerationState | null,
  source: OfficeInvocationContext['source']
): void {
  if (!generation || source !== 'model' || generation.status === 'completed') return;
  const back =
    generation.baseVersion === undefined
      ? ''
      : `；放弃时用 office.undo 回到第 ${generation.baseVersion} 版`;
  throw new GenerationError(
    'commandInvalid',
    `生成尚未完成（已完成 ${generation.completedPages}/${generation.pages.length} 页），不能导出。用 office.generatepage 生成剩余页面${back}。`
  );
}

/**
 * Trusted invocation context: supplied by the authenticated host,
 * never decoded from tool arguments. The human/model distinction preserves
 * the legacy approval differences (models cannot self-approve proposals).
 */
export interface OfficeInvocationContext {
  /** Project library authorized by the host for this invocation only. */
  projectTemplates?: { id: string; assertAccess(): Promise<void> };
  assertTemplateAccess?: () => Promise<void>;
  /** Original authenticated host/native dispatch evidence; never decoded from arguments. */
  application?: ApplicationInvocation;
  /** Exact native dispatch arguments, retained separately from scope-normalized Office arguments. */
  applicationArguments?: Record<string, unknown>;
  actor: DocumentActor;
  installationId: string;
  callId: string;
  turnId: string;
  /** 'human' invocations may directly save; 'model' invocations must propose. */
  source: 'human' | 'model';
  /** Sealed human review scopes from the host payload, never tool input. */
  reviews?: readonly ReviewScope[];
  /** Cancellation and deadline propagation for the whole call. */
  signal?: AbortSignal;
  deadlineMs?: number;
}

/**
 * The facts an installation authorization decision is pinned to:
 * installation identity, capability, and the authenticated actor — every one
 * sealed by the caller's trusted context, never decoded from tool input.
 */
export interface InstallationAuthorizationRequest {
  readonly installationId: string;
  readonly operation: string;
  readonly actor: DocumentActor;
  /** 'human' invocations may directly save; 'model' invocations must propose. */
  readonly source: 'human' | 'model';
}

/**
 * Installation/operation authorization port: must be supplied by the
 * composition root. Missing authorization is an explicit refusal —
 * the service never defaults to allowed. Called on EVERY invocation before
 * the store or any cached receipt is touched, so a revocation takes effect
 * at the next dispatch.
 */
export interface InstallationAuthorizer {
  authorize(request: InstallationAuthorizationRequest): Promise<boolean>;
}

export type OfficeTemplateFormat = 'pptx' | 'docx' | 'xlsx';
export type OfficeTemplateKind = 'theme' | 'template';

export interface OfficeTemplateSource {
  templateId: string;
  revisionId: string;
  digest: string;
  format: OfficeTemplateFormat;
  kind: OfficeTemplateKind;
  /** Host-owned document-use metadata; never supplied as source authority. */
  editingContract?: {
    preserveStructure: true;
    structureFingerprint: string;
    fields: { blockId: string; labels: string[] }[];
  };
}

export interface OfficeTemplateSummary extends OfficeTemplateSource {
  key: string;
  name: string;
  origin: 'personal' | 'enterprise' | 'builtin' | 'project';
  manifestStatus: 'pending' | 'confirmed';
  tenantId: string;
  revisionNumber: number;
  updatedAt?: string;
  sizeBytes?: number;
  description?: string;
  localPath?: string;
  tags?: string[];
  /** Inspected structure and any confirmed or shipped page purposes. */
  manifest?: unknown;
  palette?: { ink: string; paper: string; accent: string };
  variants?: { id: string; name: string; legacy?: string }[];
  scenes?: string[];
  layouts?: string[];
}

export interface OfficeBrandColors {
  ink?: string;
  accent?: string;
  paper?: string;
  soft?: string;
  muted?: string;
  accent3?: string;
  accent4?: string;
  accent5?: string;
  accent6?: string;
}

export interface OfficeBrandFonts {
  majorLatin?: string;
  majorEa?: string;
  minorLatin?: string;
  minorEa?: string;
}

export interface OfficeBrandKit {
  brandId: string;
  key: string;
  name: string;
  origin: 'personal' | 'enterprise';
  tenantId: string;
  manifestStatus: 'pending' | 'confirmed';
  colors: OfficeBrandColors;
  fonts: OfficeBrandFonts;
  logoDigest?: string;
}

export interface OfficeTemplateMutation {
  actor: DocumentActor;
  key: string;
  digest: string;
  assertCommit(): Promise<void>;
}

export interface OfficeTemplatePort {
  forProject(projectId: string): OfficeTemplatePort;
  mutate(
    request: OfficeTemplateMutation,
    action: (catalog: OfficeTemplatePort) => Promise<unknown>
  ): Promise<unknown>;
  list(
    actor: DocumentActor,
    filter: { format?: string; kind?: string; tag?: string; source?: string }
  ): Promise<OfficeTemplateSummary[]>;
  resolve(
    actor: DocumentActor,
    ref: { templateId: string; revisionId?: string }
  ): Promise<{
    bytes: Uint8Array;
    source: OfficeTemplateSource;
    revisionNumber: number;
    key: string;
    /** Present when a shipped template declares whether new documents keep its structure. */
    preserveStructure?: boolean;
  }>;
  recordUse(actor: DocumentActor, documentId: string, source: OfficeTemplateSource): Promise<void>;
  readUse?(actor: DocumentActor, documentId: string): Promise<OfficeTemplateSource | null>;
  save(input: {
    actor: DocumentActor;
    key: string;
    name: string;
    format: OfficeTemplateFormat;
    kind: OfficeTemplateKind;
    bytes: Uint8Array;
    tags?: string[];
    manifest?: string;
    manifestStatus?: 'pending' | 'confirmed';
    createdBy?: string;
  }): Promise<OfficeTemplateSummary>;
  readDefaults(actor: DocumentActor): Promise<{ themeId: string | null; brandId: string | null }>;
  saveDefaults(
    actor: DocumentActor,
    input: { themeId?: string | null; brandId?: string | null }
  ): Promise<{ themeId: string | null; brandId: string | null }>;
  saveBrand(input: {
    actor: DocumentActor;
    key: string;
    name: string;
    colors?: OfficeBrandColors;
    fonts?: OfficeBrandFonts;
    logo?: Uint8Array;
    manifestStatus?: 'pending' | 'confirmed';
    createdBy?: string;
  }): Promise<OfficeBrandKit>;
  listBrands(actor: DocumentActor): Promise<OfficeBrandKit[]>;
  resolveBrand(
    actor: DocumentActor,
    brandId: string
  ): Promise<{ kit: OfficeBrandKit; logo?: Uint8Array }>;
  revokeBrand(actor: DocumentActor, brandId: string): Promise<void>;
  confirmBrand(actor: DocumentActor, brandId: string): Promise<void>;
  confirmTemplate(
    actor: DocumentActor,
    revisionId: string,
    purposes: readonly { order: number; purpose: string }[]
  ): Promise<OfficeTemplateSummary>;
  revoke(actor: DocumentActor, revisionId: string): Promise<void>;
}

export interface OfficeCollaborationVersion {
  first: number;
  last: number;
  author: 'agent' | 'human';
  replaySafeAfter: number;
}

export interface OfficeServiceOptions {
  writeActivity?: {
    before(
      context: OfficeInvocationContext,
      operation: Operation,
      current: DocumentRevision
    ): Promise<
      | ((
          next: DocumentRevision,
          receipt: { key: string; digest: string; publish: boolean; replaySafe: boolean }
        ) => Promise<void>)
      | undefined
    >;
    collaborationVersions(
      actor: DocumentActor,
      documentId: string,
      throughVersion: number,
      afterVersion?: number,
      runId?: string
    ): Promise<OfficeCollaborationVersion[]>;
  };
  /** Host-owned publication review. Sources and reviewer cannot be supplied by tool arguments. */
  reviewPublication?(
    context: OfficeInvocationContext,
    document: {
      id: string;
      version: number;
      digest: string;
      format: string;
      metadata: unknown;
      templateFields?: { blockId: string; labels: string[] }[];
      resumeReview?: boolean;
    },
    signal: AbortSignal
  ): Promise<void | { reviewId: string; sourceDigest: string; documentDigest: string }>;
  /** Local production composition supplies current application admission around the entire original operation. */
  invocationGuard?<T>(
    context: OfficeInvocationContext,
    operation: Operation,
    args: OfficeArguments,
    action: () => Promise<T>
  ): Promise<T>;
  store: DocumentStore;
  attachments: AttachmentsPort;
  compute: (
    job: ComputeJob,
    signal?: AbortSignal
  ) => Promise<{ document: Uint8Array; metadata: unknown }>;
  installationAuthorizer: InstallationAuthorizer;
  now?: () => Date;
  /**
   * Fired after a human edit, undo, composition, or confirmation commits a document
   * version. The composition root propagates the commit as a session
   * content relation (supersedes the base version → old validations go
   * stale) and lets the related-artifact drains advance. The document
   * commit precedes this call, so a propagation failure never rolls the
   * version back — adapters that need durability must provide it
   * themselves (outbox/queue), matching how document revision jobs work.
   */
  templates?: OfficeTemplatePort;
  onHumanVersionCommitted?: (commit: {
    documentId: string;
    previousVersion: number;
    version: number;
    digest: string;
    actor: DocumentActor;
    receiptRef: string;
    partial: boolean;
  }) => Promise<void>;
}

export interface AttachmentsPort {
  /** Optional records return null without failing the surrounding read guard. */
  find?(
    actor: DocumentActor,
    id: string
  ): Promise<{ name: string; content: Uint8Array; importKey?: string; artifactId?: string } | null>;
  read(
    actor: DocumentActor,
    id: string
  ): Promise<{ name: string; content: Uint8Array; importKey?: string; artifactId?: string }>;
  /** Publish once under an owner-scoped key; return the attachment owner's entity ID. */
  publish(
    actor: DocumentActor,
    publicationKey: string,
    name: string,
    content: Uint8Array
  ): Promise<{ id: string; name: string }>;
}

const MAX_CONTROL_BYTES = 1_000_000;
const MAX_PART_BYTES = 64 * 1024 * 1024;
const MAX_MERGE_PART_BYTES = 128 * 1024 * 1024;
const SERVICE_WINDOW_MS = 75_000;
export const OFFICE_PUBLICATION_WINDOW_MS = 300_000;
const MAX_REVIEW_SCOPES = 16;

const RESPONSE_PREFIX = 'sha256:';

/** Transaction boundary handed to runOperation (Document authority). */
interface OfficeTransaction {
  current(): DocumentRevision;
  revision(version: number): Promise<DocumentRevision>;
  commit(document: DocumentRevision): Promise<void>;
  proposal(id: string): Promise<DocumentProposal>;
  saveProposal(proposal: DocumentProposal): Promise<void>;
  proposals(): Promise<DocumentProposal[]>;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** Inspect draft. Purpose labels stay empty; a person confirms them later. */
export function draftTemplateManifest(format: string, metadata: unknown): string {
  const root = asRecord(metadata);
  if (format === 'pptx') {
    const slides = Array.isArray(root['slides']) ? root['slides'] : [];
    const tableStyles = (Array.isArray(root['tableStyles']) ? root['tableStyles'] : [])
      .map(asRecord)
      .slice(0, 8);
    const chartStyle = root['chartStyle'];
    return JSON.stringify({
      format,
      ...(typeof chartStyle === 'number'
        ? { styles: [{ name: '图表', note: `样式 ${chartStyle}` }] }
        : {}),
      ...(tableStyles.length > 0 ? { tableStyles } : {}),
      pages: slides.map((slide, index) => {
        const page = asRecord(slide);
        const elements = (Array.isArray(page['elements']) ? page['elements'] : []).map(asRecord);
        const title = elements.find((element) =>
          /^title\b|标题/i.test(String(element['name'] ?? ''))
        );
        const bodies = elements.filter(
          (element) => element !== title && /^body\b|正文/i.test(String(element['name'] ?? ''))
        );
        return {
          order: index + 1,
          ...(typeof title?.['text'] === 'string' ? { title: title['text'] } : {}),
          slideId: page['slideId'],
          ...(Array.isArray(page['slots']) ? { slots: page['slots'] } : {}),
          ...(typeof page['layout'] === 'string' && page['layout'] !== ''
            ? { layout: page['layout'] }
            : {}),
          purpose: null,
          titleElementId: title?.['elementId'] ?? null,
          bodyElementIds: bodies
            .map((element) => element['elementId'])
            .filter((id) => id !== undefined),
          capacity: elements
            .filter(
              (element) =>
                typeof element['estimatedMaxLines'] === 'number' && element['estimatedMaxLines'] > 0
            )
            .map((element) => ({
              elementId: element['elementId'],
              maxLines: element['estimatedMaxLines'],
              cjkPerLine: element['approximateCJKPerLine']
            }))
        };
      })
    });
  }
  if (format === 'docx') {
    const styles = (Array.isArray(root['styles']) ? root['styles'] : []).map(asRecord);
    const profile = asRecord(root['templateProfile']);
    return JSON.stringify({
      format,
      styles: styles.slice(0, 40).map((style) => ({
        styleId: style['id'],
        name: style['name'],
        ...(typeof style['note'] === 'string' && style['note'] !== ''
          ? { note: style['note'] }
          : {})
      })),
      tableStyles: (Array.isArray(profile['tableStyles']) ? profile['tableStyles'] : [])
        .map(asRecord)
        .slice(0, 8),
      headers: (Array.isArray(profile['headers']) ? profile['headers'] : [])
        .map(asRecord)
        .slice(0, 8),
      numbering: (Array.isArray(profile['numbering']) ? profile['numbering'] : [])
        .map(asRecord)
        .slice(0, 8),
      ...(Array.isArray(profile['cover'])
        ? { cover: profile['cover'].map(asRecord).slice(0, 12) }
        : {}),
      sections: (Array.isArray(profile['sections']) ? profile['sections'] : [])
        .map(asRecord)
        .slice(0, 4)
    });
  }
  const sheets = (Array.isArray(root['sheets']) ? root['sheets'] : []).map(asRecord);
  const cellStyles = (Array.isArray(root['cellStyles']) ? root['cellStyles'] : [])
    .slice(0, 40)
    .flatMap((item) => {
      if (typeof item === 'string' && item !== '') return [{ name: item }];
      const record = asRecord(item);
      const name = record['name'];
      if (typeof name !== 'string' || name === '') return [];
      const note = record['note'];
      return [typeof note === 'string' && note !== '' ? { name, note } : { name }];
    });
  if (typeof root['chartStyle'] === 'number')
    cellStyles.push({ name: '图表', note: `样式 ${root['chartStyle']}` });
  return JSON.stringify({
    format,
    ...(cellStyles.length > 0 ? { styles: cellStyles } : {}),
    definedNames: (Array.isArray(root['definedNames']) ? root['definedNames'] : [])
      .map(asRecord)
      .slice(0, 40)
      .map((item) => ({ name: item['name'], refersTo: item['refersTo'] })),
    sheets: sheets.map((sheet) => {
      const cells = (Array.isArray(sheet['cells']) ? sheet['cells'] : []).map(asRecord);
      return {
        sheetId: sheet['sheetId'],
        name: sheet['name'],
        formulaCells: cells
          .filter((cell) => typeof cell['formula'] === 'string' && cell['formula'] !== '')
          .slice(0, 40)
          .map((cell) => cell['cell']),
        inputCells: Array.isArray(sheet['inputCells'])
          ? sheet['inputCells'].slice(0, 40)
          : cells
              .filter((cell) => !cell['formula'])
              .slice(0, 40)
              .map((cell) => cell['cell']),
        numberFormats: cells
          .flatMap((cell) => {
            const format = cellNumberFormat(cell);
            return format ? [{ cell: cell['cell'], format }] : [];
          })
          .slice(0, 40),
        ...(Array.isArray(sheet['tables']) && sheet['tables'].length > 0
          ? {
              tables: sheet['tables'].slice(0, 8).map((item) => {
                const table = asRecord(item);
                return { name: table['name'], ref: table['ref'], style: table['style'] };
              })
            }
          : {})
      };
    })
  });
}

const BUILTIN_NUMBER_FORMATS: Record<number, string> = {
  1: '0',
  2: '0.00',
  3: '#,##0',
  4: '#,##0.00',
  9: '0%',
  10: '0.00%',
  11: '0.00E+00',
  14: 'm/d/yyyy',
  49: '@'
};

function previewSlideIds(metadata: unknown): string[] {
  const root = isPlainObject(metadata) ? metadata : {};
  const slides = Array.isArray(root['slides']) ? root['slides'] : [];
  return slides.flatMap((item) => {
    if (!isPlainObject(item)) return [];
    const slideId = item['slideId'];
    return typeof slideId === 'string' && slideId !== '' ? [slideId] : [];
  });
}

function cellNumberFormat(cell: Record<string, unknown>): string | undefined {
  const format = asRecord(cell['format']);
  if (typeof format['numberFormat'] === 'string' && format['numberFormat'] !== '')
    return format['numberFormat'];
  const id = format['numberFormatId'];
  if (typeof id !== 'number' || id === 0) return undefined;
  return BUILTIN_NUMBER_FORMATS[id];
}

function manifestLayoutNames(manifest: unknown): string[] {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return [];
  const layouts = (manifest as { layouts?: unknown }).layouts;
  if (!Array.isArray(layouts)) return [];
  return layouts.flatMap((item) => {
    if (!item || typeof item !== 'object') return [];
    const name = (item as { name?: unknown }).name;
    return typeof name === 'string' && name !== '' ? [name] : [];
  });
}

export function withThemeVariants(row: OfficeTemplateSummary): OfficeTemplateSummary {
  const match = /^builtin\.office\.theme\.([a-z]+)\.(pptx|docx|xlsx)$/.exec(row.key);
  const themeId = match?.[1];
  const builtin = themeId && isOfficeThemeId(themeId) ? themeId : undefined;
  const uploaded =
    !builtin && row.kind === 'theme' && row.format === 'pptx'
      ? manifestLayoutNames(row.manifest)
      : [];
  if (!builtin && uploaded.length === 0) return row;
  return {
    ...row,
    ...(builtin
      ? {
          palette: {
            ink: OFFICE_THEMES[builtin].ink,
            paper: OFFICE_THEMES[builtin].paper,
            accent: OFFICE_THEMES[builtin].accent
          },
          scenes: [...OFFICE_THEME_SCENES[builtin]],
          variants: OFFICE_THEME_VARIANTS[builtin].map((item) => ({
            id: item.id,
            name: item.name,
            ...(item.legacy ? { legacy: item.legacy } : {})
          }))
        }
      : {}),
    ...(builtin && match?.[2] === 'pptx' ? { layouts: [...THEME_LAYOUTS] } : {}),
    ...(uploaded.length > 0 ? { layouts: uploaded } : {})
  };
}

function attachPagePlaceholders(
  parsed: Record<string, unknown>,
  layouts: Array<{
    name: string;
    placeholders: Array<{ type: string; maxLines?: number; cjkPerLine?: number }>;
  }>
): void {
  const byName = new Map(layouts.map((item) => [item.name, item.placeholders]));
  const pages = Array.isArray(parsed['pages']) ? parsed['pages'] : [];
  for (const page of pages) {
    if (!page || typeof page !== 'object') continue;
    const record = page as Record<string, unknown>;
    const marks = typeof record['layout'] === 'string' ? byName.get(record['layout']) : undefined;
    if (!marks || marks.length === 0) continue;
    record['placeholders'] = marks.map((mark) => mark.type);
    const existing = Array.isArray(record['capacity']) ? record['capacity'] : [];
    if (existing.length > 0) continue;
    const capacity = marks.flatMap((mark) =>
      typeof mark.maxLines === 'number' && mark.maxLines > 0
        ? [{ type: mark.type, maxLines: mark.maxLines, cjkPerLine: mark.cjkPerLine }]
        : []
    );
    if (capacity.length > 0) record['capacity'] = capacity;
  }
}

/** Inspect draft for a file shipped with the plugin. Purposes stay empty. */
export function builtinTemplateManifest(format: OfficeTemplateFormat, bytes: Uint8Array): string {
  if (format === 'pptx') {
    const host = officePlatform().host;
    const opened = openDocument(bytes, host);
    const parsed = JSON.parse(
      draftTemplateManifest(format, inspectTemplateSlots(inspectDocument(opened)))
    ) as Record<string, unknown>;
    const layouts = listThemeLayouts(bytes, host);
    if (opened.model.slides.length === 0 && layouts.length > 0) parsed['layouts'] = layouts;
    else attachPagePlaceholders(parsed, layouts);
    return JSON.stringify(parsed);
  }
  if (format === 'docx') return draftTemplateManifest(format, docxEngine.inspect(bytes).metadata);
  return draftTemplateManifest(format, xlsxEngine.inspect(bytes).metadata);
}

async function overlayBrandContent(
  content: Uint8Array,
  resolved: { kit: OfficeBrandKit; logo?: Uint8Array },
  compute: (job: Parameters<OfficeServiceOptions['compute']>[0]) => Promise<{
    document: Uint8Array;
    metadata: unknown;
  }>,
  format: 'pptx' | 'docx' | 'xlsx'
): Promise<{ document: Uint8Array; metadata: unknown }> {
  if (format !== 'pptx')
    return Promise.resolve(applyStoredBrand(content, format, resolved.kit, resolved.logo));
  const commands: unknown[] = [];
  const assets: Record<string, Uint8Array> = {};
  if (Object.keys(resolved.kit.colors).length > 0)
    commands.push({ type: 'setThemeColors', colors: resolved.kit.colors });
  if (Object.keys(resolved.kit.fonts).length > 0)
    commands.push({ type: 'setThemeFonts', ...resolved.kit.fonts });
  if (resolved.logo) {
    await compute({ operation: 'validate-image', content: resolved.logo });
    assets['brand-logo'] = resolved.logo;
    commands.push({ type: 'setBrandMark', assetId: 'brand-logo' });
  }
  if (commands.length === 0)
    throw new OfficeArgumentError('这个品牌套件没有可叠加的颜色、字体或标志。');
  return compute({
    operation: 'apply',
    format: 'pptx',
    content,
    commands: JSON.stringify(commands),
    assets
  });
}

const THEME_PREVIEW_TITLES: Record<string, string> = {
  cover: '封面',
  agenda: '目录',
  section: '章节',
  bullets: '正文',
  columns: '两栏',
  comparison: '对比',
  picture: '图片',
  data: '数据',
  quote: '引用',
  end: '结束',
  steps: '处理流程',
  exhibit: '图文证据',
  architecture: '分层架构',
  pipeline: '输入到交付',
  cycle: '反馈循环',
  swimlane: '跨角色泳道',
  canvas: '自由画布',
  figure: '单个数字',
  branch: '条件分支',
  'case-study': '案例对照',
  decision: '决策与下一步'
};

function themePreviewTitle(layout: string): string {
  return THEME_PREVIEW_TITLES[layout] ?? (layout.length <= 8 ? layout : '版式');
}

function themePreviewContent(layout: string, key: string): { bodies?: string[] } {
  if (!key.startsWith('builtin.office.theme.')) return {};
  switch (layout) {
    case 'architecture':
      return {
        bodies: [
          '交互层\n接收请求，展示交付物。',
          '编排层\n组织步骤并处理反馈。',
          '执行层\n调用已授权的工具。'
        ]
      };
    case 'swimlane':
      return {
        bodies: [
          '客户\n提交工单',
          '助手\n核对凭证',
          '客服\n请求补件',
          '客户\n补交照片',
          '客服\n确认退款'
        ]
      };
    case 'pipeline':
      return {
        bodies: ['输入\n提取订单与凭证。', '处理\n核对材料并草拟回复。', '交付\n经办人审核后发送。']
      };
    case 'cycle':
      return {
        bodies: [
          '记录结果\n保留经办人修改。',
          '识别差异\n比较草稿和最终回复。',
          '调整规则\n用下一批工单验证。'
        ]
      };
    case 'branch':
      return {
        bodies: [
          '凭证是否齐全\n核对工单材料。',
          '凭证不全\n起草补件通知。',
          '凭证齐全\n交人工审核。'
        ]
      };
    case 'steps':
      return {
        bodies: [
          '收到工单\n提取订单与问题。',
          '核对凭证\n列出已有和待补材料。',
          '人工确认\n核对草稿后回复。'
        ]
      };
    case 'case-study':
      return {
        bodies: [
          '工单输入\n客户反馈商品破损，已提供订单号。',
          '回复草稿\n请补充破损照片，便于经办人审核。'
        ]
      };
    case 'decision':
      return {
        bodies: [
          '试点范围\n先从破损类工单开始。',
          '判断依据\n记录草稿的人工修改。',
          '下一步\n复核试点记录。'
        ]
      };
    default:
      return {};
  }
}

const DOCX_VARIANT_CHROME = [
  'word/header1.xml',
  'word/header2.xml',
  'word/header3.xml',
  'word/footer1.xml',
  'word/footer2.xml',
  'word/footer3.xml'
] as const;

/** Recolor a shipped theme file before it becomes a document. `default` keeps the file. */
function paintTemplateVariant(
  source: { kind: string; format: string },
  bytes: Uint8Array,
  key: string,
  variant: unknown
): Uint8Array {
  if (variant === undefined || variant === '' || variant === 'default') return bytes;
  if (typeof variant !== 'string') throw invalidRequest();
  if (source.kind !== 'theme') throw new OfficeArgumentError('配色只用于主题。');
  const themeId = /^builtin\.office\.theme\.([a-z]+)\./.exec(key)?.[1];
  if (!themeId || !isOfficeThemeId(themeId) || !isThemeVariant(themeId, variant))
    throw new OfficeArgumentError('这份主题没有这个配色。');
  const colors = themeVariantColors(themeId, variant);
  if (!colors) return bytes;
  const base = OFFICE_THEMES[themeId];
  if (source.format === 'pptx') return recolorOfficeTheme(bytes, colors);
  if (source.format === 'docx') {
    let styled = bytes;
    if (new OoxmlPackage(styled).has('word/styles.xml'))
      styled = recolorStoredPart(styled, 'word/styles.xml', (xml) =>
        recolorDocxStyles(xml, colors)
      );
    if (new OoxmlPackage(styled).has('word/theme/theme1.xml'))
      styled = recolorStoredPart(styled, 'word/theme/theme1.xml', (xml) =>
        paintThemeXml(xml, colors)
      );
    for (const part of DOCX_VARIANT_CHROME) {
      if (new OoxmlPackage(styled).has(part))
        styled = recolorStoredPart(styled, part, (xml) => recolorDocxChrome(xml, base, colors));
    }
    return styled;
  }
  if (source.format === 'xlsx') {
    let styled = bytes;
    if (new OoxmlPackage(styled).has('xl/styles.xml'))
      styled = recolorStoredPart(styled, 'xl/styles.xml', (xml) => recolorXlsxStyles(xml, colors));
    if (new OoxmlPackage(styled).has('xl/theme/theme1.xml'))
      styled = recolorStoredPart(styled, 'xl/theme/theme1.xml', (xml) =>
        paintThemeXml(xml, colors)
      );
    return styled;
  }
  return bytes;
}

function themedDocument(
  source: { kind: string; format: string },
  bytes: Uint8Array,
  title: string
): Uint8Array {
  if (source.kind !== 'theme') return bytes;
  if (source.format === 'pptx') return deckFromTheme(bytes, title || '未命名');
  if (source.format === 'docx')
    return docxEngine.createFromThemeBytes(title || '未命名文档', bytes).document;
  if (source.format === 'xlsx')
    return xlsxEngine.createFromThemeBytes(title || '未命名工作簿', bytes).document;
  return bytes;
}

function brandHex(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const hex = value.replace(/^#/, '').toUpperCase();
  if (!/^[0-9A-F]{6}$/.test(hex)) throw new OfficeArgumentError('品牌颜色无效。');
  return hex;
}

function imageKind(bytes: Uint8Array): { extension: 'png' | 'jpeg'; mime: string } | undefined {
  const png =
    bytes.length >= 24 &&
    [137, 80, 78, 71, 13, 10, 26, 10].every((byte, index) => bytes[index] === byte);
  if (png) return { extension: 'png', mime: 'image/png' };
  const jpeg =
    bytes.length >= 4 &&
    bytes[0] === 255 &&
    bytes[1] === 216 &&
    bytes.at(-2) === 255 &&
    bytes.at(-1) === 217;
  if (jpeg) return { extension: 'jpeg', mime: 'image/jpeg' };
  return undefined;
}

function headerImageRels(existing: string | undefined, target: string): string {
  const relationship = `<Relationship Id="rIdBrand" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="${target}"/>`;
  if (!existing)
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${relationship}</Relationships>`;
  if (existing.includes('Id="rIdBrand"'))
    return existing.replace(/<Relationship Id="rIdBrand"[^/]*\/>/, relationship);
  return existing.replace('</Relationships>', `${relationship}</Relationships>`);
}

function headerWithBrandMark(header: string): string {
  if (header.includes('name="BrandMark"')) return header;
  const mark =
    '<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing">' +
    '<wp:extent cx="548640" cy="548640"/><wp:effectExtent l="0" t="0" r="0" b="0"/>' +
    '<wp:docPr id="9001" name="BrandMark"/><wp:cNvGraphicFramePr><a:graphicFrameLocks xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" noChangeAspect="1"/></wp:cNvGraphicFramePr>' +
    '<a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">' +
    '<pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr id="9001" name="BrandMark"/><pic:cNvPicPr/></pic:nvPicPr>' +
    '<pic:blipFill><a:blip xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:embed="rIdBrand"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>' +
    '<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="548640" cy="548640"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>' +
    '</pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>';
  if (!header.includes('</w:p>')) throw new OfficeArgumentError('这份 Word 没有可放置标志的页眉。');
  return header.replace('</w:p>', `${mark}</w:p>`);
}

const SHEET_NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const PACKAGE_REL_NS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const OFFICE_REL_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

function firstWorksheetPart(pack: OoxmlPackage): string | undefined {
  if (!pack.has('xl/workbook.xml') || !pack.has('xl/_rels/workbook.xml.rels')) return undefined;
  const workbook = parseXml(pack.part('xl/workbook.xml'));
  const sheets = directChildren(workbook, SHEET_NS, 'sheets')[0];
  const sheet = sheets && directChildren(sheets, SHEET_NS, 'sheet')[0];
  const relId = sheet ? attr(sheet, 'id', OFFICE_REL_NS) : undefined;
  if (!relId) return undefined;
  const rels = parseXml(pack.part('xl/_rels/workbook.xml.rels'));
  const rel = directChildren(rels, PACKAGE_REL_NS, 'Relationship').find(
    (item) => attr(item, 'Id') === relId
  );
  const target = rel ? attr(rel, 'Target') : undefined;
  if (!target || target.includes('\\') || target.includes('..')) return undefined;
  const part = target.startsWith('/') ? target.slice(1) : `xl/${target.replace(/^\.\//, '')}`;
  return pack.has(part) ? part : undefined;
}

function zipJoin(baseFile: string, target: string): string {
  const base = baseFile.slice(0, baseFile.lastIndexOf('/'));
  const parts = `${base}/${target}`.split('/');
  const stack: string[] = [];
  for (const piece of parts) {
    if (piece === '..') stack.pop();
    else if (piece !== '.' && piece !== '') stack.push(piece);
  }
  return stack.join('/');
}

function upsertRelationship(
  existing: string | undefined,
  id: string,
  type: string,
  target: string
): string {
  const relationship = `<Relationship Id="${id}" Type="${type}" Target="${target}"/>`;
  if (!existing)
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${PACKAGE_REL_NS}">${relationship}</Relationships>`;
  if (existing.includes(`Id="${id}"`))
    return existing.replace(new RegExp(`<Relationship Id="${id}"[^/]*/>`), relationship);
  return existing.replace('</Relationships>', `${relationship}</Relationships>`);
}

const EXCEL_BRAND_ANCHOR =
  '<xdr:oneCellAnchor><xdr:from><xdr:col>6</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>0</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>' +
  '<xdr:ext cx="548640" cy="548640"/>' +
  '<xdr:pic><xdr:nvPicPr><xdr:cNvPr id="9001" name="BrandMark"/><xdr:cNvPicPr><a:picLocks noChangeAspect="1"/></xdr:cNvPicPr></xdr:nvPicPr>' +
  '<xdr:blipFill><a:blip r:embed="rIdBrand"/><a:stretch><a:fillRect/></a:stretch></xdr:blipFill>' +
  '<xdr:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="548640" cy="548640"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></xdr:spPr></xdr:pic>' +
  '<xdr:clientData/></xdr:oneCellAnchor>';

function excelBrandDrawing(): string {
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    EXCEL_BRAND_ANCHOR +
    '</xdr:wsDr>'
  );
}

function applyStoredBrand(
  content: Uint8Array,
  format: 'docx' | 'xlsx',
  kit: OfficeBrandKit,
  logo?: Uint8Array
): { document: Uint8Array; metadata: Record<string, unknown> } {
  const colors: { ink?: string; accent?: string; paper?: string } = {};
  const ink = brandHex(kit.colors.ink);
  const accent = brandHex(kit.colors.accent);
  const paper = brandHex(kit.colors.paper);
  if (ink) colors.ink = ink;
  if (accent) colors.accent = accent;
  if (paper) colors.paper = paper;
  const latin = kit.fonts.majorLatin ?? kit.fonts.minorLatin;
  const eastAsia = kit.fonts.majorEa ?? kit.fonts.minorEa;
  const placeLogo = logo !== undefined && logo.byteLength > 0;
  if (!colors.ink && !colors.accent && !colors.paper && !latin && !eastAsia && !placeLogo) {
    if (kit.logoDigest) throw new OfficeArgumentError('标志文件缺失。');
    throw new OfficeArgumentError('这个品牌套件没有可叠加的颜色、字体或标志。');
  }
  const pack = new OoxmlPackage(content);
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const replacements: Record<string, Uint8Array> = {};
  const write = (part: string, xml: string) => {
    replacements[part] = encoder.encode(xml);
  };
  const fonts = { latin, eastAsia };
  if (format === 'docx') {
    if (pack.has('word/styles.xml')) {
      write(
        'word/styles.xml',
        paintBrandFontNames(
          paintBrandDocxStyles(decoder.decode(pack.part('word/styles.xml')), colors),
          {
            latin: kit.fonts.minorLatin ?? latin,
            eastAsia: kit.fonts.minorEa ?? eastAsia
          }
        ).replace(
          /<w:style\b[^>]*w:styleId="(?:Title|Heading[1-9])"[\s\S]*?<\/w:style>/g,
          (style) => paintBrandFontNames(style, fonts)
        )
      );
    }
    for (const part of ['word/header1.xml', 'word/header3.xml']) {
      if (colors.accent && pack.has(part))
        write(part, paintBrandDocxChrome(decoder.decode(pack.part(part)), colors.accent));
    }
    for (const part of ['word/footer1.xml', 'word/footer3.xml']) {
      if (colors.ink && pack.has(part))
        write(part, paintBrandDocxChrome(decoder.decode(pack.part(part)), colors.ink));
    }
    if (logo) {
      const kind = imageKind(logo);
      if (!kind) throw new OfficeArgumentError('标志只接受 PNG 或 JPEG。');
      const media = `word/media/brand-mark.${kind.extension}`;
      const headers = ['word/header1.xml', 'word/header3.xml'].filter(
        (part) => replacements[part] !== undefined || pack.has(part)
      );
      if (headers.length === 0) throw new OfficeArgumentError('这份 Word 没有可放置标志的页眉。');
      replacements[media] = logo;
      const types = decoder.decode(
        replacements['[Content_Types].xml'] ?? pack.part('[Content_Types].xml')
      );
      if (!types.includes(`Extension="${kind.extension}"`))
        write(
          '[Content_Types].xml',
          types.replace(
            '</Types>',
            `<Default Extension="${kind.extension}" ContentType="${kind.mime}"/></Types>`
          )
        );
      for (const part of headers) {
        const xml = replacements[part]
          ? decoder.decode(replacements[part])
          : decoder.decode(pack.part(part));
        write(part, headerWithBrandMark(xml));
        const rels = `word/_rels/${part.slice('word/'.length)}.rels`;
        const current = pack.has(rels) ? decoder.decode(pack.part(rels)) : undefined;
        write(rels, headerImageRels(current, `media/brand-mark.${kind.extension}`));
      }
    }
  }
  if (format === 'xlsx') {
    if (pack.has('xl/styles.xml')) {
      write(
        'xl/styles.xml',
        paintBrandFontNames(
          paintBrandXlsxStyles(decoder.decode(pack.part('xl/styles.xml')), colors),
          fonts
        )
      );
    }
    if (logo) {
      const kind = imageKind(logo);
      if (!kind) throw new OfficeArgumentError('标志只接受 PNG 或 JPEG。');
      const sheetPart = firstWorksheetPart(pack);
      if (!sheetPart) throw new OfficeArgumentError('这份工作簿没有可放置标志的工作表。');
      const media = `xl/media/brand-mark.${kind.extension}`;
      replacements[media] = logo;
      const types = decoder.decode(
        replacements['[Content_Types].xml'] ?? pack.part('[Content_Types].xml')
      );
      let nextTypes = types;
      if (!nextTypes.includes(`Extension="${kind.extension}"`))
        nextTypes = nextTypes.replace(
          '</Types>',
          `<Default Extension="${kind.extension}" ContentType="${kind.mime}"/></Types>`
        );
      const sheetRels = `xl/worksheets/_rels/${sheetPart.slice(sheetPart.lastIndexOf('/') + 1)}.rels`;
      const sheetRelXml = pack.has(sheetRels) ? decoder.decode(pack.part(sheetRels)) : undefined;
      const drawingRel = sheetRelXml?.match(/Type="[^"]*\/drawing" Target="([^"]+)"/);
      const drawingPart = drawingRel ? zipJoin(sheetPart, drawingRel[1] ?? '') : undefined;
      const drawingXml =
        drawingPart && (replacements[drawingPart] || pack.has(drawingPart))
          ? decoder.decode(replacements[drawingPart] ?? pack.part(drawingPart))
          : undefined;
      if (drawingXml?.includes('name="BrandMark"')) {
        write('[Content_Types].xml', nextTypes);
      } else if (drawingPart && drawingXml?.includes('</xdr:wsDr>')) {
        write(drawingPart, drawingXml.replace('</xdr:wsDr>', `${EXCEL_BRAND_ANCHOR}</xdr:wsDr>`));
        const drawingRels = `xl/drawings/_rels/${drawingPart.slice(drawingPart.lastIndexOf('/') + 1)}.rels`;
        const current = pack.has(drawingRels) ? decoder.decode(pack.part(drawingRels)) : undefined;
        write(
          drawingRels,
          upsertRelationship(
            current,
            'rIdBrand',
            `${OFFICE_REL_NS}/image`,
            `../media/brand-mark.${kind.extension}`
          )
        );
        write('[Content_Types].xml', nextTypes);
      } else {
        let index = 1;
        while (pack.has(`xl/drawings/drawing${index}.xml`)) index += 1;
        const created = `xl/drawings/drawing${index}.xml`;
        write(created, excelBrandDrawing());
        write(
          `xl/drawings/_rels/drawing${index}.xml.rels`,
          upsertRelationship(
            undefined,
            'rIdBrand',
            `${OFFICE_REL_NS}/image`,
            `../media/brand-mark.${kind.extension}`
          )
        );
        write(
          sheetRels,
          upsertRelationship(
            sheetRelXml,
            'rIdBrandDrawing',
            `${OFFICE_REL_NS}/drawing`,
            `../drawings/drawing${index}.xml`
          )
        );
        const sheetXml = decoder.decode(replacements[sheetPart] ?? pack.part(sheetPart));
        const anchor = `<drawing xmlns:r="${OFFICE_REL_NS}" r:id="rIdBrandDrawing"/>`;
        write(
          sheetPart,
          sheetXml.includes('</sheetData>')
            ? sheetXml.replace('</sheetData>', `</sheetData>${anchor}`)
            : sheetXml.replace('</worksheet>', `${anchor}</worksheet>`)
        );
        if (!nextTypes.includes(`PartName="/${created}"`))
          nextTypes = nextTypes.replace(
            '</Types>',
            `<Override PartName="/${created}" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/></Types>`
          );
        write('[Content_Types].xml', nextTypes);
      }
    }
  }
  for (const part of ['word/theme/theme1.xml', 'xl/theme/theme1.xml', 'ppt/theme/theme1.xml']) {
    if (!pack.has(part)) continue;
    write(
      part,
      paintBrandFontNames(paintBrandThemeXml(decoder.decode(pack.part(part)), colors), fonts)
    );
  }
  return {
    document: pack.replaceParts(replacements),
    metadata: {}
  };
}

export class OfficeService {
  private readonly now: () => Date;
  private closed = false;
  private readonly invocations = new Set<AbortController>();

  constructor(private readonly options: OfficeServiceOptions) {
    if (
      !options.store ||
      !options.attachments ||
      typeof options.compute !== 'function' ||
      !options.installationAuthorizer
    )
      throw invalidRequest(
        'office: service requires store, attachments, compute and installation authorizer'
      );
    this.now = options.now ?? (() => new Date());
  }

  /** Structured dispose: the compute host is owned; store is borrowed. */
  async close(): Promise<void> {
    this.closed = true;
    for (const controller of this.invocations)
      controller.abort(new OfficeServiceError('unavailable', 'office: service is closed'));
    const compute = this.options.compute as unknown as { dispose?: () => Promise<void> };
    if (typeof compute?.dispose === 'function') await compute.dispose();
  }

  private assertActive(): void {
    if (this.closed) throw new OfficeServiceError('unavailable', 'office: service is closed');
  }

  private templateCatalog(context: OfficeInvocationContext) {
    const catalog = this.options.templates;
    return context.projectTemplates ? catalog?.forProject(context.projectTemplates.id) : catalog;
  }

  private async templateOperation(
    context: OfficeInvocationContext,
    operation: Operation,
    invocation: ParsedInvocation,
    catalog: OfficeTemplatePort | undefined = this.templateCatalog(context)
  ): Promise<unknown> {
    const { actor } = context;
    if (operation === 'confirmtemplate' && context.source !== 'human')
      throw new OfficeServiceError('permission_denied', '模板用途须由本人确认。');
    if (operation === 'confirmbrand' && context.source !== 'human')
      throw new OfficeServiceError('permission_denied', '品牌套件须由本人确认。');
    if (!catalog) throw new OfficeServiceError('unavailable', 'Office 插件未启用');
    if (operation === 'savebrand') {
      if (!invocation.args.key || !invocation.args.name) throw invalidRequest();
      const attachmentId = String(invocation.args.attachmentId ?? '');
      const logo = attachmentId
        ? (await this.options.attachments.read(actor, attachmentId)).content
        : undefined;
      const saved = await catalog.saveBrand({
        actor,
        key: invocation.args.key,
        name: invocation.args.name,
        ...(invocation.args.colors ? { colors: invocation.args.colors as OfficeBrandColors } : {}),
        ...(invocation.args.fonts ? { fonts: invocation.args.fonts as OfficeBrandFonts } : {}),
        ...(logo ? { logo } : {})
      });
      return { brands: [saved] };
    }
    if (operation === 'listbrands') return { brands: await catalog.listBrands(actor) };
    if (operation === 'confirmbrand' || operation === 'revokebrand') {
      const brandId = String(invocation.args.brandId ?? '');
      if (!brandId) throw invalidRequest();
      if (operation === 'confirmbrand') await catalog.confirmBrand(actor, brandId);
      else await catalog.revokeBrand(actor, brandId);
      return { brands: await catalog.listBrands(actor) };
    }
    if (operation === 'getdefaults') return await catalog.readDefaults(actor);
    if (operation === 'setdefaults') {
      let themeId = invocation.args.themeId;
      const brandId = invocation.args.brandId;
      if (themeId === undefined && brandId === undefined) throw invalidRequest();
      if (typeof themeId === 'string' && themeId !== '' && isOfficeThemeId(themeId)) {
        const format = invocation.args.format;
        if (format !== 'docx' && format !== 'xlsx' && format !== 'pptx')
          throw new OfficeArgumentError(
            'office: setdefaults with a theme name requires format (docx, xlsx or pptx), or use an exact templateId.'
          );
        const listed = await catalog.list(actor, { format, kind: 'theme' });
        const match = listed.find(
          (item) => item.key === `builtin.office.theme.${themeId}.${format}`
        );
        if (!match) throw new OfficeServiceError('not_found', '没有这个主题。');
        themeId = match.templateId;
      }
      return await catalog.saveDefaults(actor, {
        ...(themeId !== undefined ? { themeId: themeId === '' ? null : themeId } : {}),
        ...(brandId !== undefined ? { brandId: brandId === '' ? null : brandId } : {})
      });
    }
    if (operation === 'confirmtemplate') {
      const revisionId = String(invocation.args.revisionId ?? '');
      const raw = invocation.args.purposes;
      if (revisionId === '' || !Array.isArray(raw)) throw invalidRequest();
      const purposes = raw.map((item) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) throw invalidRequest();
        const row = item as { order?: unknown; purpose?: unknown };
        if (typeof row.order !== 'number' || typeof row.purpose !== 'string')
          throw invalidRequest();
        return { order: row.order, purpose: row.purpose };
      });
      return { templates: [await catalog.confirmTemplate(actor, revisionId, purposes)] };
    }
    if (operation === 'revoketemplate') {
      const revisionId = String(invocation.args.revisionId ?? '');
      if (revisionId === '') throw invalidRequest();
      await catalog.revoke(actor, revisionId);
      return { templates: [] };
    }
    if (operation === 'savetemplate') {
      if (invocation.args.key?.startsWith('builtin.office.')) throw invalidRequest();
      const format = String(invocation.args.format ?? '');
      let kind = String(invocation.args.kind ?? 'template');
      const attachmentId = String(invocation.args.attachmentId ?? '');
      const documentId = String(invocation.args.documentId ?? '');
      if (
        !['pptx', 'docx', 'xlsx'].includes(format) ||
        !['theme', 'template'].includes(kind) ||
        (attachmentId === '') === (documentId === '') ||
        !invocation.args.name
      )
        throw invalidRequest();
      let bytes: Uint8Array;
      if (documentId !== '') {
        try {
          const revision = await this.options.store.readDocument(actor, documentId, 0);
          if (revision.format !== format || revision.version < 1) throw invalidRequest();
          bytes = officeBytes(revision.content);
        } catch (error) {
          if (error instanceof DocumentError && error.code === 'document_not_found')
            throw notFound();
          throw error;
        }
      } else {
        bytes = (await this.options.attachments.read(actor, attachmentId)).content;
      }
      const inspected = await this.options.compute({
        operation: 'inspect',
        format: format as OfficeFormat,
        content: bytes
      });
      let manifest = draftTemplateManifest(format, inspected.metadata);
      if (format === 'pptx') {
        const parsed = JSON.parse(manifest) as Record<string, unknown>;
        const layouts = listThemeLayouts(bytes, officePlatform().host);
        const slides = previewSlideIds(inspected.metadata);
        if (kind === 'theme' && slides.length > 0)
          throw new OfficeArgumentError('主题不能包含内容页。');
        if (slides.length === 0 && layouts.length > 0) kind = 'theme';
        if (kind === 'theme') parsed['layouts'] = layouts;
        else attachPagePlaceholders(parsed, layouts);
        manifest = JSON.stringify(parsed);
      }
      const saved = await catalog.save({
        actor,
        key: invocation.args.key || `saved.${newEntityId()}`,
        name: invocation.args.name,
        format: format as OfficeTemplateFormat,
        kind: kind as OfficeTemplateKind,
        bytes,
        manifest
      });
      return { templates: [saved] };
    }
    if (operation === 'previewtemplate') {
      const template = invocation.args.template;
      if (!template || typeof template !== 'object' || Array.isArray(template))
        throw invalidRequest();
      const templateId = String(template.templateId ?? '');
      const revisionId = template.revisionId;
      if (templateId === '') throw invalidRequest();
      const resolved = await catalog.resolve(actor, {
        templateId,
        ...(typeof revisionId === 'string' && revisionId !== '' ? { revisionId } : {})
      });
      let bytes = resolved.bytes;
      if (invocation.args.variant !== undefined)
        bytes = paintTemplateVariant(resolved.source, bytes, resolved.key, invocation.args.variant);
      if (resolved.source.format !== 'pptx') {
        const format = resolved.source.format;
        const document = await this.options.compute({
          operation: 'inspect',
          format,
          content: bytes
        });
        return {
          revisionNumber: resolved.revisionNumber,
          pages: [],
          excerpt: templateExcerpt(format, document.metadata)
        };
      }
      const inspected = await this.options.compute({
        operation: 'inspect',
        format: 'pptx',
        content: bytes
      });
      let content = bytes;
      let slides = previewSlideIds(inspected.metadata);
      let layouts: string[] = [];
      if (slides.length === 0 && resolved.source.kind === 'theme') {
        layouts = listThemeLayouts(bytes)
          .map((item) => item.name)
          .filter((name) => name !== '')
          .slice(0, Math.max(12, THEME_LAYOUTS.length));
        if (layouts.length > 0) {
          content = themeOverviewDeck(
            bytes,
            layouts.map((layout) => ({
              layout,
              title: themePreviewTitle(layout),
              ...themePreviewContent(layout, resolved.key)
            }))
          );
          const filled = await this.options.compute({
            operation: 'inspect',
            format: 'pptx',
            content
          });
          slides = previewSlideIds(filled.metadata);
        }
      }
      const pages: { order: number; svg: string; layout?: string }[] = [];
      for (const [index, slideId] of slides.slice(0, layouts.length || 12).entries()) {
        const rendered = await this.options.compute({
          operation: 'render',
          format: 'pptx',
          content,
          target: slideId
        });
        const svg = isPlainObject(rendered.metadata) ? rendered.metadata['svg'] : undefined;
        if (typeof svg !== 'string' || svg === '') continue;
        const layout = layouts[index];
        pages.push({ order: index + 1, svg, ...(layout ? { layout } : {}) });
      }
      return { revisionNumber: resolved.revisionNumber, pages };
    }
    const templates = await catalog.list(actor, {
      ...(invocation.args.format ? { format: String(invocation.args.format) } : {}),
      ...(operation === 'listthemes'
        ? { kind: 'theme' }
        : invocation.args.kind
          ? { kind: String(invocation.args.kind) }
          : {}),
      ...(invocation.args.tag ? { tag: String(invocation.args.tag) } : {}),
      ...(invocation.args.source ? { source: String(invocation.args.source) } : {})
    });
    return {
      templates: templates.map(withThemeVariants)
    };
  }

  async invoke(
    actor: DocumentActor,
    operation: string,
    body: string,
    key: string
  ): Promise<unknown> {
    return this.invokeWithContext(
      {
        actor,
        installationId: 'local',
        callId: `call-${key}`,
        turnId: `turn-${key}`,
        source: 'human'
      },
      operation,
      body,
      key
    );
  }

  /** Sealed human review scopes entry (legacy InvokeReviews). */
  async invokeWithReviews(
    context: OfficeInvocationContext,
    reviews: readonly ReviewScope[],
    operation: string,
    body: string,
    key: string
  ): Promise<unknown> {
    return this.invokeWithContext({ ...context, reviews }, operation, body, key);
  }

  /** Full trusted-context entry for the host adapter. */
  async invokeWithContext(
    context: OfficeInvocationContext,
    operation: string,
    body: string,
    key: string
  ): Promise<unknown> {
    try {
      this.assertActive();
      const result = await this.invokeInner(context, operation, body, key);
      this.assertActive();
      return context.source === 'model' && isPlainObject(result)
        ? modelWriteReceipt(
            operation,
            result,
            context.reviews?.some(
              (scope) =>
                scope.documentId === result.documentId &&
                (!!scope.blockId || !!scope.slideId || !!scope.elementId)
            )
          )
        : result;
    } catch (error) {
      mapDomainError(error);
    }
  }

  private async invokeInner(
    context: OfficeInvocationContext,
    operation: string,
    body: string,
    key: string
  ): Promise<unknown> {
    if (!context.actor || !context.installationId || !context.callId) throw invalidRequest();
    if (body.length === 0) throw invalidRequest();
    if (utf8ByteLength(body) > MAX_CONTROL_BYTES)
      throw new OfficeArgumentError(
        `office: 本次提交超过 ${MAX_CONTROL_BYTES} 字节处理预算，请分批提交；这不是文档页数或工作表数量上限。`
      );
    // Authorization happens BEFORE touching the store or a cached receipt,
    // and is re-evaluated per dispatch — a revocation lands on the NEXT
    // invocation, never only on process start.
    const allowed = await this.options.installationAuthorizer.authorize({
      installationId: context.installationId,
      operation,
      actor: context.actor,
      source: context.source
    });
    this.assertActive();
    if (!allowed)
      throw new OfficeServiceError(
        'permission_denied',
        `installation ${context.installationId} is not authorized for ${operation}`
      );
    // Read old idempotency receipts without changing their request digest.
    // A new creation still requires a format below, before any document write.
    const invocation = parseInvocation(operation, body, {
      allowLegacyCreateReceipt: true
    }) as ParsedInvocation;
    const execute = async () => {
      this.assertActive();
      await context.projectTemplates?.assertAccess();
      const result = await this.invokeAuthorized(context, invocation, key);
      await context.projectTemplates?.assertAccess();
      this.assertActive();
      return result;
    };
    return this.options.invocationGuard
      ? this.options.invocationGuard(context, invocation.operation, invocation.args, execute)
      : execute();
  }

  private async invokeAuthorized(
    context: OfficeInvocationContext,
    invocation: ParsedInvocation,
    key: string
  ): Promise<unknown> {
    const operation = invocation.operation;
    const reviews = this.validatedReviews(context.reviews, invocation);
    if (reviews.length > 0) {
      // Legacy reviews.authorize(operation, args) — BEFORE any store access,
      // so cached receipts cannot bypass the sealed selection either.
      const scopeDocumentId = String(invocation.args['documentId'] ?? '');
      if (
        !scopesAuthorize(
          reviews,
          scopeDocumentId,
          operation,
          scopedCommandsOf(operation, invocation.args),
          invocation.args['target'] as Record<string, unknown> | undefined,
          invocation.args['slideId']
        )
      )
        throw reviewScope();
    }
    const mutation = isMutation(operation as Operation);
    if (mutation && key === '') throw invalidRequest();

    // Deadline ownership: the service owns one controller that combines the
    // caller's signal and its own window timer; the caller's signal is never
    // mutated. Cancellation means no later store commit can happen.
    if (context.signal?.aborted)
      throw new OfficeServiceError('compute_unavailable', 'office: invocation aborted');
    const deadlineMs =
      context.deadlineMs ??
      (operation === 'export' && context.source === 'model' && this.options.reviewPublication
        ? OFFICE_PUBLICATION_WINDOW_MS
        : SERVICE_WINDOW_MS);
    const controller = new AbortController();
    this.invocations.add(controller);
    const windowTimer = setTimeout(() => {
      controller.abort(new Error('office: service window exceeded'));
    }, deadlineMs);
    windowTimer.unref?.();
    const onCallerAbort = (): void => {
      controller.abort(new Error('office: invocation aborted'));
    };
    if (context.signal) {
      context.signal.addEventListener('abort', onCallerAbort, { once: true });
    }
    const signal = controller.signal;
    const assertCurrent = async (): Promise<void> => {
      await context.projectTemplates?.assertAccess();
      await context.assertTemplateAccess?.();
      signal.throwIfAborted();
      if (
        !(await this.options.installationAuthorizer.authorize({
          installationId: context.installationId,
          operation,
          actor: context.actor,
          source: context.source
        }))
      )
        throw new OfficeServiceError('permission_denied', '文档访问已停止。');
      signal.throwIfAborted();
    };
    const guardedCompute = async (
      job: Parameters<OfficeServiceOptions['compute']>[0]
    ): ReturnType<OfficeServiceOptions['compute']> => {
      const result = await this.options.compute(job, signal);
      await assertCurrent();
      return result;
    };

    try {
      // Capabilities is a pure format/engine query: no document, no store.
      if (
        operation === 'listtemplates' ||
        operation === 'listthemes' ||
        operation === 'savetemplate' ||
        operation === 'confirmtemplate' ||
        operation === 'revoketemplate' ||
        operation === 'listbrands' ||
        operation === 'savebrand' ||
        operation === 'revokebrand' ||
        operation === 'confirmbrand' ||
        operation === 'getdefaults' ||
        operation === 'setdefaults' ||
        operation === 'previewtemplate'
      ) {
        if (!mutation) return await this.templateOperation(context, operation, invocation);
        if (operation === 'confirmtemplate' && context.source !== 'human')
          throw new OfficeServiceError('permission_denied', '模板用途须由本人确认。');
        if (operation === 'confirmbrand' && context.source !== 'human')
          throw new OfficeServiceError('permission_denied', '品牌套件须由本人确认。');
        const catalog = this.templateCatalog(context);
        if (!catalog) throw new OfficeServiceError('unavailable', 'Office 插件未启用');
        return await catalog.mutate(
          {
            actor: context.actor,
            key,
            digest: documentDigest(
              officeBytes(
                JSON.stringify({
                  source: context.source,
                  projectId: context.projectTemplates?.id,
                  request: requestDigest(operation, invocation.args)
                })
              )
            ),
            assertCommit: assertCurrent
          },
          (transaction) => this.templateOperation(context, operation, invocation, transaction)
        );
      }
      if (operation === 'capabilities') {
        if (invocation.args.format) return capabilitiesView(invocation.args.format as OfficeFormat);
        if (reviews.length > 0 && reviews.every((scope) => scope.format === 'docx')) {
          const docx = docxEngine.capabilities();
          return {
            ...docx,
            formatCapabilities: [docx],
            note: 'Capabilities for the selected Word document. Use the exact commandSchemas fields. Text ranges count Unicode scalars across paragraph text; images do not contribute characters. The sealed selection still controls read and write authority.'
          };
        }
        return capabilitiesView();
      }
      let requestDigestValue = requestDigest(operation, invocation.args);
      if (context.projectTemplates)
        requestDigestValue = documentDigest(
          officeBytes(JSON.stringify([requestDigestValue, context.projectTemplates.id]))
        );
      if (reviews.length > 0) {
        // The sealed review policy is part of the request identity: the same
        // key under a different scope set never replays another scope's receipt.
        requestDigestValue = documentDigest(
          officeBytes(
            `${requestDigestValue}\u0000review\u0000${JSON.stringify(reviews.map(sortStable))}`,
            'utf8'
          )
        );
      }
      let documentId = String(invocation.args['documentId'] ?? '');
      if (operation === 'render' && documentId === '' && invocation.args.theme) {
        return await this.previewThemeChoice(context.actor, invocation.args, guardedCompute);
      }
      let imported: Awaited<ReturnType<AttachmentsPort['read']>> | undefined;
      if (operation === 'create' || operation === 'open') {
        if (documentId !== '') throw invalidRequest();
        let identity = key;
        const identityAliases: string[] = [];
        if (operation === 'open') {
          const attachmentId = String(invocation.args['attachmentId'] ?? '');
          if (attachmentId === '') throw invalidRequest();
          // Recheck attachment access before a binding or receipt can be reused.
          imported = await this.options.attachments.read(context.actor, attachmentId);
          identityAliases.push(`attachment:${attachmentId}`);
          if (imported.artifactId) identityAliases.push(`attachment:${imported.artifactId}`);
          identity = `attachment:${imported.importKey ?? attachmentId}`;
        } else if (
          invocation.args['template'] === undefined &&
          invocation.args['format'] !== undefined
        ) {
          const requested = String(invocation.args['format']);
          if (!isOfficeFormat(requested)) throw invalidRequest();
          if (!FORMATS[requested].available || requested === 'pdf')
            throw new OfficeServiceError(
              'unsupported_feature',
              `format "${requested}" creation is pending P14-5c`,
              { format: requested }
            );
        } else if (
          invocation.args['format'] !== undefined &&
          !isOfficeFormat(String(invocation.args['format']))
        ) {
          throw invalidRequest();
        }
        // The old hash is only a historical lookup candidate. New persistent
        // IDs are allocated by the Document authority, shared across remounts.
        documentId = await resolveOfficeDocumentId(
          this.options.store,
          context.actor,
          operation,
          identity,
          identityAliases
        );
      }
      // Export publishes a whole file. Recheck its pinned head before receipt replay,
      // then again under the document transaction before creating an attachment.
      const validateExportReview = async () => {
        if (operation !== 'export' || reviews.length === 0) return;
        const current = await this.options.store.readDocument(context.actor, documentId, 0);
        if (
          !reviews
            .filter((scope) => scope.documentId === documentId)
            .every(
              (scope) => scope.format === current.format && scopeMatchesRevision(scope, current)
            )
        )
          throw reviewScope('office: selected revision is stale');
      };
      await validateExportReview();
      // Review a saved snapshot without holding the document's write lock while
      // the reviewer runs. The same snapshot is checked under the lock below.
      let reviewedDigest: string | undefined;
      let publicationReview: Awaited<
        ReturnType<NonNullable<OfficeServiceOptions['reviewPublication']>>
      > = undefined;
      if (operation === 'export' && context.source === 'model' && this.options.reviewPublication) {
        const candidate = await this.options.store.readDocument(context.actor, documentId, 0);
        if (candidate.format === 'docx' || candidate.format === 'pptx') {
          // Before a reviewer is asked to approve a file that cannot be delivered.
          assertGenerationDeliverable(
            candidate.format === 'pptx' ? stateOrNull(candidate) : null,
            context.source
          );
          const inspected = await guardedCompute({
            operation: 'inspect',
            format: candidate.format,
            content: candidate.content
          });
          const templateContract = (
            await this.options.templates?.readUse?.(context.actor, documentId)
          )?.editingContract;
          const templateFields =
            templateContract &&
            candidate.format === 'docx' &&
            templateContract.structureFingerprint ===
              wordTemplateStructureFingerprint(candidate.content)
              ? templateContract.fields
              : undefined;
          publicationReview = await this.options.reviewPublication(
            context,
            {
              id: candidate.id,
              version: candidate.version,
              digest: candidate.digest,
              format: candidate.format,
              metadata: inspected.metadata,
              ...(invocation.args.resumeReview ? { resumeReview: true } : {}),
              ...(templateFields ? { templateFields } : {})
            },
            signal
          );
          await assertCurrent();
          reviewedDigest = candidate.digest;
        }
      }
      const result = await this.options.store.transact(
        context.actor,
        documentId,
        mutation ? key : '',
        requestDigestValue,
        async (tx) => {
          signal.throwIfAborted();
          const before = tx.current();
          const stageWrite = await this.options.writeActivity?.before(context, operation, before);
          const editingContract =
            context.source === 'model' && before.format === 'docx' && mutation
              ? (await this.options.templates?.readUse?.(context.actor, documentId))
                  ?.editingContract
              : undefined;
          if (reviewedDigest && tx.current().digest !== reviewedDigest)
            throw conflict('office: 文档在内容核验期间已改变，请检查最新内容后重新导出。');
          const value = await this.runOperation(
            tx as OfficeTransaction,
            context,
            reviews,
            operation as Operation,
            invocation,
            documentId,
            guardedCompute,
            imported
          );
          if (editingContract && tx.current().digest !== before.digest)
            assertWordTemplateStructure(before.content, tx.current().content);
          await assertCurrent();
          if (stageWrite) {
            const next = tx.current();
            if (next.version > before.version && isCollaborativeOfficeFormat(next.format)) {
              const generation = operation === 'generatepage' ? stateOrNull(before) : null;
              const appendPage =
                generation?.designMode === 'newTheme' &&
                !initialReplacement(generation, generation.completedPages) &&
                (invocation.args.pageIndex ?? generation.completedPages + 1) ===
                  generation.completedPages + 1;
              await stageWrite(next, {
                key,
                digest: requestDigestValue,
                publish:
                  operation !== 'startgeneration' &&
                  operation !== 'updateoutline' &&
                  (operation !== 'create' || invocation.args.plan !== undefined),
                replaySafe:
                  appendPage ||
                  officeCollaboration[next.format].replaySafe(
                    operation === 'transact' ? commandsArray(invocation.args) : []
                  )
              });
            }
          }
          return value;
        },
        signal
      );
      // Receipt replay skips runOperation. A concurrent edit between the initial
      // read and replay must not make a stale reviewed export appear current.
      await validateExportReview();
      if (
        reviewedDigest &&
        ((await this.options.store.readDocument(context.actor, documentId, 0)).digest !==
          reviewedDigest ||
          !isPlainObject(result) ||
          String(result['digest']).replace(/^sha256:/, '') !==
            reviewedDigest.replace(/^sha256:/, ''))
      )
        throw conflict('office: 内容核验对应的文档已改变，请重新导出。');
      if (
        ['confirm', 'transact', 'undo', 'redo', 'compose'].includes(operation) &&
        context.source !== 'model' &&
        this.options.onHumanVersionCommitted &&
        result &&
        typeof result === 'object'
      ) {
        const committed = result as Record<string, unknown>;
        if (
          typeof committed['version'] === 'number' &&
          typeof committed['digest'] === 'string' &&
          (operation !== 'confirm' ||
            (typeof committed['proposalId'] === 'string' &&
              ['committed', 'partially_committed'].includes(String(committed['status']))))
        ) {
          await this.options
            .onHumanVersionCommitted({
              documentId,
              previousVersion: committed['version'] - 1,
              version: committed['version'],
              digest: committed['digest'],
              actor: context.actor,
              receiptRef:
                operation === 'confirm'
                  ? `proposal:${String(committed['proposalId'])}`
                  : `document-revision:${documentId}@v${committed['version']}:${committed['digest'].replace(/^sha256:/, '')}`,
              partial: committed['status'] === 'partially_committed'
            })
            .catch(() => undefined); // Durable revision reconciliation repairs callback delivery.
        }
      }
      if (
        context.source === 'human' &&
        !reviews.length &&
        this.options.writeActivity &&
        isPlainObject(result) &&
        isCollaborativeOfficeFormat(result['format']) &&
        typeof result['version'] === 'number'
      ) {
        // A missing history projection must not turn a committed edit into a failed save.
        const turns = await this.options.writeActivity
          .collaborationVersions(context.actor, documentId, result['version'])
          .catch(() => []);
        if (turns.length) {
          const latest = turns.at(-1)!;
          return {
            ...result,
            collaborationVersions: turns.map(({ first, last, author }) => ({
              first,
              last,
              author
            })),
            ...(latest.last === result['version']
              ? { replaySafeAfter: latest.replaySafeAfter }
              : {})
          };
        }
      }
      return publicationReview && isPlainObject(result)
        ? { ...result, contentReview: publicationReview }
        : result;
    } finally {
      this.invocations.delete(controller);
      clearTimeout(windowTimer);
      context.signal?.removeEventListener('abort', onCallerAbort);
    }
  }

  /** Legacy InvokeReviews validation: 1–16 valid, deduplicated scopes. */
  private validatedReviews(
    reviews: readonly ReviewScope[] | undefined,
    invocation: ParsedInvocation
  ): ReviewScope[] {
    const list = reviews ?? [];
    if (list.length === 0) return [];
    if (list.length > MAX_REVIEW_SCOPES) throw invalidRequest();
    const seen = new Set<string>();
    for (const scope of list) {
      if (!reviewScopeValid(scope)) throw invalidRequest();
      const canonical = JSON.stringify(sortStable(scope));
      if (seen.has(canonical)) throw invalidRequest();
      seen.add(canonical);
    }
    // Legacy arg-level interplay: partial confirm and source search never run
    // under a sealed scope; preview commands are equally out of scope.
    if (invocation.partialConfirm) throw invalidRequest();
    if (
      invocation.operation === 'render' &&
      invocation.previewRender &&
      invocation.fields.has('commands')
    )
      throw reviewScope();
    if (invocation.operation === 'inspect' && invocation.fields.has('sourceSearch'))
      throw reviewScope();
    return [...list];
  }

  private async runOperation(
    tx: OfficeTransaction,
    context: OfficeInvocationContext,
    reviews: ReviewScope[],
    operation: Operation,
    parsed: ParsedInvocation,
    documentId: string,
    compute: (job: Parameters<OfficeServiceOptions['compute']>[0]) => Promise<{
      document: Uint8Array;
      metadata: unknown;
    }>,
    imported?: Awaited<ReturnType<AttachmentsPort['read']>>
  ): Promise<unknown> {
    let args = parsed.args;
    const creating = operation === 'create' || operation === 'open';
    const current = tx.current();
    // Imported copies and selected-range edits must not opt in to whole-sheet layout.
    const sheetDraft = () =>
      context.source === 'model' && !reviews.length
        ? {
            sheetDraft: documentDigest(officeBytes(`${context.installationId}\u0000${current.id}`))
          }
        : {};
    if (creating) {
      if (operation === 'open' && current.version !== 0) {
        // Access was checked before identity/receipt lookup. Reopen the saved
        // document head, preserving edits instead of re-importing source bytes.
        const format = resolveFormat(
          current.content,
          current.format === '' ? '' : (current.format as OfficeFormat)
        );
        if (!format) throw invalidRequest();
        const result = await compute({ operation: 'inspect', format, content: current.content });
        const generation = format === 'pptx' ? stateOrNull(current) : null;
        return response(current, format, result.metadata, {
          attachmentCopy: 'existing',
          ...(generation ? { generation } : {})
        });
      }
      if (current.version !== 0) throw conflict();
      let content: Uint8Array;
      let sourceName: string;
      let format: OfficeFormat;
      let createdMetadata: unknown;
      let templateSource: OfficeTemplateSource | undefined;
      let appliedBrandId: string | undefined;
      // The caller's choice wins; otherwise a shipped template's own declaration, then a lock.
      let keepStructure = false;
      if (operation === 'create') {
        const requested = args['format'] as OfficeFormat;
        const template = args['template'];
        if (template === undefined && !isOfficeFormat(requested))
          throw new OfficeArgumentError(
            'office: create requires an explicit format or a selected template.'
          );
        if (template !== undefined) {
          if (!template || typeof template !== 'object' || Array.isArray(template))
            throw invalidRequest();
          const templateId = String(template['templateId'] ?? '');
          const revisionId = template['revisionId'];
          if (templateId === '') throw invalidRequest();
          const catalog = this.templateCatalog(context);
          if (!catalog) throw new OfficeServiceError('unavailable', 'Office 插件未启用');
          const resolved = await catalog.resolve(context.actor, {
            templateId,
            ...(typeof revisionId === 'string' && revisionId !== '' ? { revisionId } : {})
          });
          const choice = template['preserveStructure'];
          keepStructure =
            typeof choice === 'boolean' ? choice : (resolved.preserveStructure ?? true);
          if (args['format'] !== undefined && requested !== resolved.source.format)
            throw new OfficeArgumentError('office: create.format does not match the template.');
          format = resolved.source.format;
          sourceName = sourceNameFromTitle(String(args['title'] ?? ''), format);
          const inspected = await compute({
            operation: 'inspect',
            format,
            content: themedDocument(
              resolved.source,
              paintTemplateVariant(resolved.source, resolved.bytes, resolved.key, args['variant']),
              String(args['title'] ?? '')
            )
          });
          content = inspected.document;
          createdMetadata = inspected.metadata;
          templateSource = resolved.source;
        } else {
          const catalog = this.options.templates;
          const defaults =
            catalog && args['theme'] === undefined
              ? await catalog.readDefaults(context.actor)
              : undefined;
          let seeded:
            | { content: Uint8Array; format: OfficeFormat; sourceName: string; metadata: unknown }
            | undefined;
          if (defaults?.themeId && catalog) {
            try {
              let resolved = await catalog.resolve(context.actor, {
                templateId: defaults.themeId
              });
              if (resolved.source.format !== requested) {
                const themeId = /^builtin\.office\.theme\.([a-z]+)\.[a-z]+$/.exec(
                  resolved.key
                )?.[1];
                const sibling = themeId
                  ? (await catalog.list(context.actor, { format: requested, kind: 'theme' })).find(
                      (item) => item.key === `builtin.office.theme.${themeId}.${requested}`
                    )
                  : undefined;
                if (sibling)
                  resolved = await catalog.resolve(context.actor, {
                    templateId: sibling.templateId
                  });
              }
              if (args['format'] === undefined || requested === resolved.source.format) {
                const themeFormat = resolved.source.format;
                const title = String(args['title'] ?? '');
                const bytes = themedDocument(resolved.source, resolved.bytes, title);
                const inspected = await compute({
                  operation: 'inspect',
                  format: themeFormat,
                  content: bytes
                });
                seeded = {
                  content: inspected.document,
                  format: themeFormat,
                  sourceName: sourceNameFromTitle(title, themeFormat),
                  metadata: inspected.metadata
                };
                templateSource = resolved.source;
              }
            } catch (error) {
              if (
                !(error instanceof OfficeServiceError) ||
                !['not_found', 'permission_denied'].includes(error.code)
              )
                throw error;
            }
          }
          // A fresh Word document inherits the editorial asset's styles and
          // page geometry, but never its instructional sample body. Explicit
          // themes and saved defaults retain precedence.
          if (!seeded && catalog && requested === 'docx' && args['theme'] === undefined) {
            const article = (
              await catalog.list(context.actor, { format: 'docx', kind: 'template' })
            ).find((item) => item.key === 'builtin.office.template.article.docx');
            if (article) {
              const resolved = await catalog.resolve(context.actor, {
                templateId: article.templateId
              });
              const title = String(args['title'] ?? '').trim() || '未命名文档';
              const composed = await compute({
                operation: 'compose',
                format: 'docx',
                content: docxEngine.prepareEditorialDraft(resolved.bytes),
                plan: JSON.stringify({
                  kind: 'docx',
                  title,
                  replaceExisting: true,
                  blocks: [{ type: 'paragraph', text: '', style: 'Normal' }]
                })
              });
              seeded = {
                content: composed.document,
                format: 'docx',
                sourceName: sourceNameFromTitle(title, 'docx'),
                metadata: composed.metadata
              };
              templateSource = resolved.source;
            }
          }
          if (seeded) {
            content = seeded.content;
            format = seeded.format;
            sourceName = seeded.sourceName;
            createdMetadata = seeded.metadata;
          } else {
            sourceName = sourceNameFromTitle(String(args['title'] ?? ''), requested);
            const created = await compute({
              operation: 'create',
              format: requested,
              title: String(args['title'] ?? ''),
              theme: String(args['theme'] ?? ''),
              ...(requested === 'xlsx' && !args['theme'] && !defaults?.brandId ? sheetDraft() : {}),
              ...(args['variant'] ? { variant: String(args['variant']) } : {})
            });
            content = created.document;
            format = requested;
            createdMetadata = created.metadata;
          }
          if (
            defaults?.brandId &&
            catalog &&
            (format === 'pptx' || format === 'docx' || format === 'xlsx')
          ) {
            try {
              const brand = await catalog.resolveBrand(context.actor, defaults.brandId);
              const overlaid = await overlayBrandContent(content, brand, compute, format);
              content = overlaid.document;
              createdMetadata = overlaid.metadata;
              appliedBrandId = brand.kit.brandId;
            } catch (error) {
              if (
                !(error instanceof OfficeServiceError) ||
                !['not_found', 'permission_denied'].includes(error.code)
              )
                throw error;
            }
          }
        }
        // Build the complete Word document before committing revision 1. A
        // failed plan must not leave a title-only artifact behind.
        if (args['plan'] !== undefined) {
          if (templateSource?.kind === 'template' && keepStructure)
            throw new OfficeArgumentError(
              '保留结构的内容模板不能用 create.plan 重建正文。请先从模板创建，再使用现有 blockId 填写。'
            );
          if (format !== 'docx')
            throw new OfficeArgumentError('office: create.plan currently requires format docx.');
          const composed = await compute({
            operation: 'compose',
            format,
            content,
            plan: JSON.stringify({ ...decodeRawObject(args['plan']), replaceExisting: true })
          });
          content = composed.document;
          createdMetadata = composed.metadata;
        }
      } else {
        if (!imported) throw invalidRequest();
        const attachment = imported;
        sourceName = attachment.name;
        const detected = resolveImportFormat(attachment.content, attachment.name);
        if (!detected || !FORMATS[detected].available) throw invalidRequest();
        format = detected;
        const inspected = await compute({
          operation: 'inspect',
          format,
          content: attachment.content
        });
        content = inspected.document;
      }
      // Attachments and saved templates start a new document history.
      if (format === 'pptx' && (imported || templateSource)) {
        const clean = stripGeneration(content, officePlatform().host);
        if (clean !== content) {
          content = clean;
          createdMetadata = undefined;
        }
      }
      assertDocumentResources(content.length, 'Office 文件读取');
      if (content.length === 0) throw invalidRequest();
      const document: MutableRevision = {
        id: current.id,
        version: 1,
        content: officeBytes(content),
        digest: documentDigest(officeBytes(content)),
        format,
        sourceName
      };
      await tx.commit(document);
      if (
        templateSource &&
        format === 'docx' &&
        templateSource.kind === 'template' &&
        keepStructure
      ) {
        const blocks =
          isPlainObject(createdMetadata) && Array.isArray(createdMetadata['blocks'])
            ? createdMetadata['blocks']
            : [];
        templateSource = {
          ...templateSource,
          editingContract: {
            preserveStructure: true,
            structureFingerprint: wordTemplateStructureFingerprint(document.content),
            fields: blocks.flatMap((block: unknown) => {
              if (
                !isPlainObject(block) ||
                typeof block['blockId'] !== 'string' ||
                typeof block['text'] !== 'string'
              )
                return [];
              const labels = block['text'].match(/\[[^\]\n]+\]|【[^】\n]+】/g) ?? [];
              return labels.length ? [{ blockId: block['blockId'], labels }] : [];
            })
          }
        };
      }
      if (templateSource)
        await this.options.templates?.recordUse(context.actor, document.id, templateSource);
      const metadata =
        createdMetadata ??
        (await compute({ operation: 'inspect', format, content: document.content })).metadata;
      return response(document, format, metadata, {
        ...(imported ? { attachmentCopy: 'new' } : {}),
        ...(templateSource ? { template: templateSource } : {}),
        ...(appliedBrandId ? { brand: { brandId: appliedBrandId } } : {})
      });
    }
    if (current.version === 0) throw notFound();
    const document: MutableRevision = { ...current };
    const format = resolveFormat(
      document.content,
      document.format === '' ? '' : (document.format as OfficeFormat)
    );
    if (!format) throw invalidRequest();
    const computeForFormat = (
      job: Parameters<OfficeServiceOptions['compute']>[0]
    ): ReturnType<OfficeServiceOptions['compute']> => compute({ ...job, format });
    if (reviews.length > 0 && ['inspect', 'render', 'export'].includes(operation)) {
      // Sealed scopes pin the exact reviewed revision (task contract): a
      // stale scope never reads a newer document. listproposals filters per
      // proposal instead; propose/transact pin their covered scopes below.
      const primary = reviews.find((scope) => scope.documentId === documentId);
      if (!primary || primary.format !== format) throw reviewScope();
      if (!scopeMatchesRevision(primary, document))
        throw reviewScope('office: selected revision is stale');
    }
    // Explicit source baselines and required native Office baselines are checked
    // inside the store transaction, including patches whose text still matches.
    // The document lock covers validation, transformation and commit together.
    const providedBase = parsed.fields.has('baseVersion') || parsed.fields.has('baseDigest');
    const nativeWrite =
      ['docx', 'xlsx', 'pptx', 'pdf'].includes(format) &&
      ['transact', 'propose', 'compose', 'undo', 'redo', 'applybrand'].includes(operation);
    const explicitWrite =
      providedBase &&
      ['transact', 'propose', 'compose', 'undo', 'redo', 'applybrand', 'updateoutline'].includes(
        operation
      );
    let mergedHumanEdits: ReturnType<typeof summarizeOfficeHumanEdits> | undefined;
    const baseVersion = args.baseVersion;
    if (
      isCollaborativeOfficeFormat(format) &&
      operation === 'transact' &&
      !reviews.length &&
      context.source === 'model' &&
      context.application?.kind === 'agent' &&
      this.options.writeActivity &&
      baseVersion &&
      baseVersion > 0 &&
      baseVersion < document.version
    ) {
      const turns = await this.options.writeActivity.collaborationVersions(
        context.actor,
        documentId,
        document.version,
        baseVersion - 1,
        context.application.principal.runId
      );
      const last = turns.at(-1);
      if (
        turns[0]?.first === baseVersion &&
        last?.author === 'human' &&
        last.first <= baseVersion + 1 &&
        last.last === document.version &&
        baseVersion >= last.replaySafeAfter
      ) {
        const base = await tx.revision(baseVersion);
        if (base.format === format && base.digest === args.baseDigest) {
          const commands = officeCollaboration[format].rebase(
            base.content,
            document.content,
            commandsArray(args)
          );
          if (commands) {
            mergedHumanEdits = summarizeOfficeHumanEdits(format, base.content, document.content);
            if (!commands.length)
              return response(document, format, null, { mergedHumanEdits, alreadyApplied: true });
            args = {
              ...args,
              baseVersion: document.version,
              baseDigest: document.digest,
              commands: JSON.stringify(commands)
            };
          }
        }
      }
    }
    if (
      (nativeWrite ||
        (explicitWrite && reviews.length === 0) ||
        (providedBase && (parsed.hasThemeCommand || parsed.hasReplaceAllCommand))) &&
      operation !== 'inspect' &&
      (Number(args['baseVersion'] ?? 0) !== document.version ||
        String(args['baseDigest'] ?? '') !== document.digest)
    ) {
      if (
        isCollaborativeOfficeFormat(format) &&
        context.source === 'model' &&
        (operation === 'transact' || operation === 'compose')
      ) {
        if (!reviews.length) throw conflict(OFFICE_WRITE_CONFLICT);
        if (
          reviews.some(
            (scope) => scope.documentId === documentId && !scopeMatchesRevision(scope, document)
          )
        )
          throw reviewScope('office: selected revision is stale');
      }
      throw conflict(`base version/digest does not match document version ${document.version}`);
    }

    if (operation === 'inspect') {
      const targetVersion = args['targetVersion'];
      let source = document;
      if (targetVersion !== undefined) {
        // A sealed review grant never expands into historical content access.
        if (reviews.length > 0 && Number(targetVersion) !== document.version) throw reviewScope();
        if (Number(targetVersion) < 1 || Number(targetVersion) > document.version)
          throw invalidRequest();
        if (Number(targetVersion) !== document.version)
          source = cloneOf(await tx.revision(Number(targetVersion)));
      }
      if (isSourceFormat(format)) {
        if (
          parsed.fields.has('target') ||
          parsed.fields.has('offset') ||
          parsed.fields.has('contentOffset') ||
          parsed.fields.has('textSearch') ||
          parsed.fields.has('formulaDependencies')
        )
          throw invalidRequest();
        const search = args['sourceSearch'];
        const offset = args['sourceOffset'] ?? 0;
        if (
          search !== undefined &&
          (typeof search !== 'string' ||
            search === '' ||
            [...search].length > 256 ||
            parsed.fields.has('sourceOffset'))
        )
          throw invalidRequest();
        if (!Number.isInteger(offset) || offset < 0 || !Number.isSafeInteger(offset))
          throw invalidRequest();
        const result = await computeForFormat({
          operation: 'inspect',
          content: source.content,
          ...(search !== undefined ? { sourceSearch: search } : { sourceOffset: offset })
        });
        const metadata = result.metadata as Record<string, unknown>;
        const next =
          metadata['partial'] === true
            ? {
                operation: 'inspect',
                input: {
                  documentId: source.id,
                  targetVersion: source.version,
                  sourceOffset: metadata['nextCharacter']
                }
              }
            : undefined;
        return response(source, format, metadata, next ? { next } : {});
      }
      if (format === 'pdf') {
        if (
          parsed.fields.has('sourceOffset') ||
          parsed.fields.has('sourceSearch') ||
          parsed.fields.has('offset') ||
          parsed.fields.has('contentOffset') ||
          parsed.fields.has('textSearch') ||
          parsed.fields.has('formulaDependencies')
        )
          throw invalidRequest();
        const target =
          reviews.length > 0
            ? resolvePdfReviewTarget(reviews, documentId, args['target'])
            : parsePdfInspectTarget(args['target']);
        if (target === undefined) throw reviews.length > 0 ? reviewScope() : invalidRequest();
        const result = await computeForFormat({
          operation: 'inspect',
          content: source.content,
          ...(target ? { pdfTarget: JSON.stringify(target) } : {})
        });
        return response(source, format, result.metadata, {});
      }
      const unscopedModel = context.source === 'model' && reviews.length === 0;
      if (format === 'xlsx') {
        if (
          parsed.fields.has('sourceOffset') ||
          parsed.fields.has('sourceSearch') ||
          parsed.fields.has('offset') ||
          parsed.fields.has('contentOffset') ||
          parsed.fields.has('formulaDependencies')
        )
          throw invalidRequest();
        const target = args['target'];
        if (target !== undefined && !isPlainObject(target)) throw invalidRequest();
        const search = args['textSearch'];
        if (search !== undefined && typeof search !== 'string') throw invalidRequest();
        const result = await computeForFormat({
          operation: 'inspect',
          content: source.content,
          ...(target ? { sheetTarget: JSON.stringify(target) } : {}),
          ...(search !== undefined ? { sheetSearch: search } : {})
        });
        return response(
          source,
          format,
          unscopedModel && search === undefined ? withIssues(result.metadata) : result.metadata,
          {}
        );
      }
      const textResponse = (
        {
          metadata,
          next
        }: { metadata: unknown; next?: { offset: number; contentOffset?: number } | undefined },
        target?: unknown
      ) =>
        response(
          source,
          format,
          metadata,
          next
            ? {
                next: {
                  operation: 'inspect',
                  input: {
                    documentId: source.id,
                    targetVersion: source.version,
                    ...(target ? { target } : {}),
                    ...next
                  }
                }
              }
            : {}
        );
      if (format === 'docx') {
        if (
          parsed.fields.has('sourceOffset') ||
          parsed.fields.has('sourceSearch') ||
          (args.offset !== undefined && !unscopedModel) ||
          (args.contentOffset !== undefined && args.offset === undefined) ||
          parsed.fields.has('formulaDependencies')
        )
          throw invalidRequest();
        const target = args['target'];
        if (
          target !== undefined &&
          (!isPlainObject(target) ||
            Object.keys(target).some((field) => field !== 'blockId') ||
            typeof target['blockId'] !== 'string' ||
            target['blockId'] === '' ||
            (args['textSearch'] === undefined && reviews.length === 0 && !unscopedModel))
        )
          throw invalidRequest();
        if (reviews.some((scope) => scope.blockId) && args['textSearch'] !== undefined)
          throw reviewScope();
        const result = await computeForFormat({
          operation: 'inspect',
          content: source.content,
          ...(args['textSearch'] === undefined
            ? {}
            : {
                wordSearch: args['textSearch'],
                wordTarget: target ? String(target['blockId']) : ''
              })
        });
        if (
          unscopedModel &&
          args.textSearch === undefined &&
          (target || args.offset !== undefined)
        ) {
          return textResponse(
            wordInspectionWindow(
              result.metadata,
              target ? String(target.blockId) : undefined,
              args.offset,
              args.contentOffset,
              READING_WINDOW_BYTES
            ),
            target
          );
        }
        const selected = reviews.length
          ? selectedDocxMetadata(
              result.metadata,
              reviews.filter(
                (scope) => !target || scope.blockId === target['blockId'] || !scope.blockId
              )
            )
          : result.metadata;
        if (selected === undefined) throw reviewScope();
        return response(source, format, selected, {});
      }
      if (parsed.fields.has('sourceOffset') || parsed.fields.has('sourceSearch'))
        throw invalidRequest();
      if (
        format === 'pptx' &&
        context.source === 'model' &&
        (args.offset !== undefined || args.contentOffset !== undefined) &&
        (!unscopedModel || args.offset === undefined || args.target !== undefined)
      )
        throw invalidRequest();
      const result = await computeForFormat({ operation: 'inspect', content: source.content });
      const inspected =
        format === 'pptx' && unscopedModel ? withIssues(result.metadata) : result.metadata;
      if (format === 'pptx' && unscopedModel && args.offset !== undefined)
        return textResponse(
          pptxInspectionWindow(
            inspected,
            args.offset,
            args.contentOffset,
            true,
            READING_WINDOW_BYTES
          )
        );
      const selected =
        format === 'pptx' && reviews.length
          ? selectedPptxMetadata(result.metadata, reviews)
          : inspected;
      if (selected === undefined) throw reviewScope();
      const generation = format === 'pptx' && !reviews.length ? stateOrNull(source) : null;
      return response(source, format, selected, generation ? { generation } : {});
    }
    if (
      format === 'pdf' &&
      (operation === 'undo' || operation === 'redo' || operation === 'confirm')
    ) {
      const state = await computeForFormat({ operation: 'inspect', content: document.content });
      if (!isPlainObject(state.metadata) || state.metadata['editable'] !== true)
        throw new OfficeServiceError(
          'unsupported_feature',
          'This PDF is read-only; undo, redo and proposal confirmation are unavailable.'
        );
    }
    if (operation === 'render') {
      let source = document;
      if (args.targetVersion !== undefined) {
        if (reviews.length > 0 && args.targetVersion !== document.version) throw reviewScope();
        if (args.targetVersion < 1 || args.targetVersion > document.version) throw invalidRequest();
        if (args.targetVersion !== document.version)
          source = cloneOf(await tx.revision(args.targetVersion));
      }
      if (
        providedBase &&
        (args.baseVersion !== source.version || args.baseDigest !== source.digest)
      )
        throw conflict('预览对应的保存修订已变化；请 inspect 后使用最新版本与摘要重新预览。');
      const preview = parsed.previewRender;
      if (format === 'xlsx') {
        if (preview || parsed.fields.has('slideId')) throw invalidRequest();
        // Selection-bound reads use inspect's cropped view; a structural render
        // cannot turn that grant into a whole-workbook disclosure.
        if (
          reviews.some(
            (scope) => scope.format !== 'xlsx' || scope.sheetId || scope.cell || scope.range
          )
        )
          throw reviewScope();
        const target = args['target'];
        if (target !== undefined && !isPlainObject(target)) throw invalidRequest();
        const rendered = await computeForFormat({
          operation: 'inspect',
          content: source.content,
          ...(target ? { sheetTarget: JSON.stringify(target) } : {})
        });
        return response(
          source,
          format,
          {
            ...(rendered.metadata as Record<string, unknown>),
            previewKind: 'structure',
            paginationVerified: false
          },
          {}
        );
      }
      if (format === 'docx' && (preview || parsed.fields.has('slideId'))) throw invalidRequest();
      const wordImageTarget = format === 'docx' ? args['target'] : undefined;
      if (
        parsed.fields.has('target') &&
        (!wordImageTarget ||
          !isPlainObject(wordImageTarget) ||
          Object.keys(wordImageTarget).some((key) => !['blockId', 'imageId'].includes(key)) ||
          typeof wordImageTarget['blockId'] !== 'string' ||
          typeof wordImageTarget['imageId'] !== 'string' ||
          !/^p[1-9]\d{0,9}$/.test(wordImageTarget['blockId']) ||
          wordImageTarget['imageId'].length < 1 ||
          wordImageTarget['imageId'].length > 256)
      )
        throw invalidRequest('Choose a Word image blockId and imageId returned by inspect.');
      if (
        wordImageTarget &&
        reviews.length &&
        !reviews.some(
          (scope) =>
            scope.format === 'docx' &&
            scope.documentId === documentId &&
            !scope.blockId &&
            scope.startCharacter === undefined &&
            scope.endCharacter === undefined
        )
      )
        throw reviewScope();
      if (isSourceFormat(format) && (preview || parsed.fields.has('slideId')))
        throw invalidRequest();
      let slideId = String(args['slideId'] ?? '');
      if (reviews.length > 0 && slideId === '') {
        // Legacy scoped render: the primary scope selects the slide.
        const primary = reviews.find((scope) => scope.documentId === documentId);
        slideId = primary?.slideId ?? '';
      }
      let renderContent = source.content;
      let themePreview: Record<string, unknown> | undefined;
      let previewAllocated: Record<string, unknown> | undefined;
      const previewCommands = (value: unknown): unknown[] => {
        if (Array.isArray(value)) return value;
        return JSON.parse(String(value)) as unknown[];
      };
      if (preview) {
        // Preview base must match exactly (legacy render CAS).
        if (
          Number(args['baseVersion'] ?? 0) !== document.version ||
          String(args['baseDigest'] ?? '') !== document.digest
        )
          throw conflict();
        const candidateCommands = parsed.fields.has('commands')
          ? previewCommands(args['commands'])
          : [{ type: 'applyTheme', theme: String(args['theme']) }];
        const candidate = await computeForFormat({
          operation: 'apply',
          content: document.content,
          commands: JSON.stringify(candidateCommands),
          assets: {}
        });
        renderContent = officeBytes(candidate.document);
        const candidateMeta = isPlainObject(candidate.metadata) ? candidate.metadata : undefined;
        if (isPlainObject(candidateMeta?.['allocatedIds']))
          previewAllocated = candidateMeta['allocatedIds'];
        themePreview = { sourceVersion: document.version };
        if (parsed.fields.has('commands'))
          themePreview['commands'] = previewCommands(args['commands']);
        else themePreview['theme'] = String(args['theme']);
      }
      if (parsed.fields.has('preflight') && args['preflight'] === true) {
        const original = await computeForFormat({
          operation: 'render',
          content: document.content,
          target: slideId
        });
        const candidate = await computeForFormat({
          operation: 'render',
          content: renderContent,
          target: slideId
        });
        const checked = {
          theme: args['theme'] ?? null,
          commands: parsed.fields.has('commands') ? previewCommands(args['commands']) : null,
          sourceVersion: document.version,
          sourceDigest: document.digest,
          changed: original.metadata !== candidate.metadata
        };
        return response(document, format, { themePreflight: checked }, {});
      }
      const rendered = await computeForFormat({
        operation: 'render',
        content: renderContent,
        target: wordImageTarget ? JSON.stringify(wordImageTarget) : slideId
      });
      const metadata = { ...(rendered.metadata as Record<string, unknown>) };
      if (themePreview) metadata['themePreview'] = themePreview;
      if (previewAllocated) metadata['allocatedIds'] = previewAllocated;
      if (isSourceFormat(format) || (format === 'docx' && !wordImageTarget))
        return response(
          source,
          format,
          { ...metadata, previewKind: 'structure', paginationVerified: false },
          {}
        );
      const previewAttachment = await this.publishRenderPreview(context.actor, source, metadata);
      delete metadata['imageBytes'];
      return response(source, format, metadata, { preview: previewAttachment });
    }
    if (operation === 'listproposals') {
      const proposals = await tx.proposals();
      const view: Array<Record<string, unknown>> = [];
      for (const proposal of proposals) {
        const candidate = isPlainObject(proposal.metadata)
          ? (proposal.metadata as Record<string, unknown>)
          : {};
        const proposalScopes = Array.isArray(candidate['reviewScopes'])
          ? (candidate['reviewScopes'] as ReviewScope[])
          : [];
        // Scoped listings show only what the sealed selection may see.
        if (reviews.length > 0 && !scopeCanListProposal(reviews, documentId, proposalScopes))
          continue;
        const entry: Record<string, unknown> = {
          proposalId: proposal.id,
          baseVersion: proposal.baseVersion,
          proposalDigest: proposal.digest,
          status: proposal.status
        };
        if (reviews.length === 0) entry['candidate'] = proposal.metadata;
        if (proposalScopes.length > 0) entry['reviewScopes'] = proposalScopes;
        view.push(entry);
      }
      return response(document, format, null, { proposals: view });
    }
    if (operation === 'export') {
      const targetVersion = args['targetVersion'];
      if (targetVersion !== undefined && Number(targetVersion) !== document.version)
        throw conflict();
      const generation = format === 'pptx' ? stateOrNull(document) : null;
      assertGenerationDeliverable(generation, context.source);
      const exported = await computeForFormat({
        operation: 'export',
        content: document.content
      });
      // Progress bookkeeping belongs to the document, not to the file that leaves it.
      const bytes = generation
        ? stripGeneration(exported.document, officePlatform().host)
        : exported.document;
      assertDocumentResources(bytes.length, 'Office 文件处理');
      const publicationId = `office-export-${documentDigest(officeBytes(`${document.id}\u0000${document.digest}`)).slice(0, 40)}`;
      const name =
        document.sourceName !== ''
          ? document.sourceName
          : generation && generation.title !== ''
            ? `${generation.title}${FORMATS[format].extension}`
            : `${FORMATS[format].title}${FORMATS[format].extension}`;
      // Failure here propagates: the store transaction rolls the receipt back,
      // so a retry re-exports instead of trusting a fake success.
      const attachment = await this.options.attachments.publish(
        context.actor,
        publicationId,
        name,
        bytes
      );
      return response(document, format, null, {
        attachmentId: attachment.id,
        name: attachment.name,
        mediaType: FORMATS[format].mediaType,
        sizeBytes: bytes.length,
        contentDigest: RESPONSE_PREFIX + documentDigest(officeBytes(bytes))
      });
    }
    if (operation === 'confirm' || operation === 'reject') {
      return this.runConfirmReject(
        tx,
        context,
        reviews,
        operation,
        parsed,
        document,
        format,
        computeForFormat
      );
    }
    if (operation === 'undo' || operation === 'redo') {
      if (document.version < 2) throw conflict();
      let restore = document.version - 1;
      if (args['targetVersion'] !== undefined) restore = Number(args['targetVersion']);
      else if (
        operation === 'undo' &&
        isCollaborativeOfficeFormat(format) &&
        context.source === 'human' &&
        this.options.writeActivity
      ) {
        const versions = await this.options.writeActivity.collaborationVersions(
          context.actor,
          document.id,
          document.version
        );
        const current = versions.at(-1);
        if (current?.last === document.version) {
          if (current.first === 1) throw conflict();
          restore = current.first - 1;
        }
      }
      if (operation === 'redo' && args['targetVersion'] === undefined) throw invalidRequest();
      if (!Number.isSafeInteger(restore) || restore < 1 || restore >= document.version)
        throw invalidRequest();
      const previous = await tx.revision(restore);
      const restored = resolveFormat(previous.content, previous.format as OfficeFormat);
      if (!restored) throw invalidRequest();
      const inspected = await compute({
        operation: 'inspect',
        format: restored,
        content: previous.content
      });
      document.version += 1;
      document.content = officeBytes(previous.content);
      document.digest = previous.digest;
      document.format = restored;
      await tx.commit(document);
      return response(document, restored, inspected.metadata, {
        restoredVersion: previous.version
      });
    }
    if (operation === 'applybrand') {
      const catalog = this.options.templates;
      const brandId = String(args['brandId'] ?? '');
      if (!catalog) throw new OfficeServiceError('unavailable', 'Office 插件未启用');
      if (brandId === '') throw invalidRequest();
      if (format !== 'pptx' && format !== 'docx' && format !== 'xlsx')
        throw new OfficeArgumentError('品牌套件目前叠加到演示文稿、Word 和 Excel。');
      const resolved = await catalog.resolveBrand(context.actor, brandId);
      const result = await overlayBrandContent(
        document.content,
        resolved,
        (job) => computeForFormat(job),
        format
      );
      assertDocumentResources(result.document.length, 'Office 文件处理');
      document.version += 1;
      document.content = officeBytes(result.document);
      document.digest = documentDigest(document.content);
      await tx.commit(document);
      return response(document, format, result.metadata, {
        brand: {
          brandId: resolved.kit.brandId,
          ...(resolved.kit.logoDigest ? { logoDigest: resolved.kit.logoDigest } : {})
        }
      });
    }
    const assets = await this.commandAssets(context, args, compute);
    if (
      operation === 'startgeneration' ||
      operation === 'updateoutline' ||
      operation === 'generatepage'
    ) {
      return this.runGeneration(tx, operation, args, format, document, assets, computeForFormat);
    }
    if (operation === 'compose') {
      // Scoped calls never compose (pre-transact authorize already refused);
      // this branch runs only with an empty scope set.
      const plan = decodeRawObject(args['plan']);
      const result = await computeForFormat({
        operation: 'compose',
        content: document.content,
        plan: JSON.stringify(plan),
        assets: toAssetRecord(assets)
      });
      assertDocumentResources(result.document.length, 'Office 文件处理');
      document.version += 1;
      document.content = officeBytes(result.document);
      document.digest = documentDigest(document.content);
      await tx.commit(document);
      return response(document, format, result.metadata, {});
    }
    // transact / propose
    const commands: ScopedCommand[] = commandsArray(args).filter(
      (command): command is ScopedCommand => isPlainObject(command)
    );
    const covered = await this.authorizeCommandCoverage(
      reviews,
      documentId,
      commands,
      document,
      format,
      computeForFormat
    );
    // Selected edits must first prove their original review scope. Preserve
    // that refusal before reporting a caller's stale explicit content baseline.
    if (
      explicitWrite &&
      reviews.length > 0 &&
      (Number(args['baseVersion'] ?? 0) !== document.version ||
        String(args['baseDigest'] ?? '') !== document.digest)
    )
      throw conflict(`base version/digest does not match document version ${document.version}`);
    const result = await computeForFormat({
      operation: 'apply',
      content: document.content,
      commands: JSON.stringify(commandsArray(args)),
      ...(format === 'xlsx' ? sheetDraft() : {}),
      assets: toAssetRecord(assets)
    });
    assertDocumentResources(result.document.length, 'Office 文件处理');
    if (operation === 'propose') {
      // propose never changes the current version.
      const requestedCommands = commandsArray(args);
      const resolved =
        isSourceFormat(format) && isPlainObject(result.metadata)
          ? result.metadata['resolvedCommands']
          : undefined;
      const candidateMetadata: Record<string, unknown> = {
        ...(result.metadata as Record<string, unknown>),
        commands: Array.isArray(resolved) ? resolved : requestedCommands,
        ...(Array.isArray(resolved) ? { requestedCommands } : {})
      };
      if (covered.length > 0) candidateMetadata['reviewScopes'] = covered;
      const proposal: DocumentProposal = {
        id: newEntityId(),
        baseVersion: document.version,
        content: officeBytes(result.document),
        metadata: candidateMetadata,
        digest: proposalDigestOf(candidateMetadata, result.document),
        status: 'pending'
      };
      await tx.saveProposal(proposal);
      // Legacy propose receipt: candidate + sealed covered review scopes.
      return response(document, format, null, {
        proposalId: proposal.id,
        proposalDigest: proposal.digest,
        ...(!reviews.some(hasDocxTextRange) ? { candidate: candidateMetadata } : {}),
        status: 'pending',
        reviewScopes: covered
      });
    }
    document.version += 1;
    document.content = officeBytes(result.document);
    document.digest = documentDigest(document.content);
    await tx.commit(document);
    return response(
      document,
      format,
      reviews.some(hasDocxTextRange) ? null : result.metadata,
      mergedHumanEdits ? { mergedHumanEdits } : {}
    );
  }

  /** Legacy confirm/reject: digest/status validation, human-only confirm,
   *  3-way package merge of the sealed candidate, partial selection. */
  private async runConfirmReject(
    tx: OfficeTransaction,
    context: OfficeInvocationContext,
    reviews: ReviewScope[],
    operation: 'confirm' | 'reject',
    parsed: ParsedInvocation,
    document: MutableRevision,
    format: OfficeFormat,
    compute: (job: Parameters<OfficeServiceOptions['compute']>[0]) => Promise<{
      document: Uint8Array;
      metadata: unknown;
    }>
  ): Promise<unknown> {
    void reviews;
    const args = parsed.args;
    const proposalId = String(args['proposalId'] ?? '');
    const proposal = await tx.proposal(proposalId).catch((error: unknown) => {
      if (error instanceof DocumentError && error.code === 'document_not_found') throw notFound();
      throw error;
    });
    if (proposal.status !== 'pending') throw conflict();
    if (
      typeof args['proposalDigest'] === 'string' &&
      args['proposalDigest'] !== '' &&
      args['proposalDigest'] !== proposal.digest
    )
      throw conflict();
    if (operation === 'reject') {
      await tx.saveProposal({ ...proposal, status: 'rejected' });
      const currentView = await compute({ operation: 'inspect', content: document.content });
      return response(document, format, currentView.metadata, {
        proposalId: proposal.id,
        status: 'rejected'
      });
    }
    // Model invocations cannot self-approve (legacy human/model split).
    if (context.source === 'model')
      throw invalidRequest('model invocations cannot confirm proposals');
    const metadata = (proposal.metadata ?? {}) as { commands?: unknown; reviewScopes?: unknown };
    const commands = Array.isArray(metadata.commands) ? metadata.commands : [];
    const sourcePartial = parsed.sourcePartialConfirm && isSourceFormat(format);
    if (parsed.sourcePartialConfirm && !sourcePartial) throw invalidRequest();
    const partial =
      (parsed.commandPartialConfirm || sourcePartial) &&
      Array.isArray(commands) &&
      ((sourcePartial ? args['acceptedPatchIndexes'] : args['acceptedCommandIndexes']) ?? [])
        .length > 0;
    if (
      partial &&
      (Number(args['baseVersion'] ?? 0) !== document.version ||
        String(args['baseDigest'] ?? '') !== document.digest)
    )
      throw conflict();
    let merged: Uint8Array;
    let resultMetadata: unknown;
    let remainingCommands: unknown[] = [];
    let continuationContent: Uint8Array | null = null;
    if (partial) {
      const indexes = (
        sourcePartial ? args['acceptedPatchIndexes'] : args['acceptedCommandIndexes']
      ) as number[];
      if (
        new Set(indexes).size !== indexes.length ||
        indexes.some((index) => index >= commands.length)
      )
        throw invalidRequest();
      if (sourcePartial) {
        if (proposal.baseVersion !== document.version || !sourcePatchCommands(commands))
          throw conflict();
        const full = await compute({
          operation: 'apply',
          content: document.content,
          commands: JSON.stringify(commands),
          assets: {}
        });
        if (!bytesEqual(full.document, proposal.content)) throw conflict();
      }
      const appliedCommands = commands.filter((_, index) => indexes.includes(index));
      if (
        format === 'docx' &&
        commands.some(
          (command) =>
            isPlainObject(command) &&
            (command['type'] === 'replaceTextRange' ||
              command['type'] === 'setHyperlink' ||
              command['type'] === 'setBookmark' ||
              command['type'] === 'splitParagraph' ||
              (command['type'] === 'setRunStyle' && command['start'] !== undefined))
        )
      ) {
        if (
          commands.some(
            (command) =>
              isPlainObject(command) &&
              (command['type'] === 'replaceTextRange' ||
                command['type'] === 'setHyperlink' ||
                command['type'] === 'setBookmark' ||
                command['type'] === 'splitParagraph' ||
                (command['type'] === 'setRunStyle' && command['start'] !== undefined))
          ) &&
          proposal.baseVersion !== document.version
        )
          throw conflict();
        // Native Word offsets are sequential. Accept each paragraph's changes
        // together, never apply a later range edit without its predecessor.
        const selectedBlocks = new Set(
          appliedCommands.flatMap((command) =>
            isPlainObject(command) && typeof command['blockId'] === 'string'
              ? [command['blockId']]
              : []
          )
        );
        if (
          commands.some(
            (command, index) =>
              !indexes.includes(index) &&
              isPlainObject(command) &&
              selectedBlocks.has(command['blockId'] as string)
          )
        )
          throw invalidRequest('Word changes to the same paragraph must be accepted together.');
      }
      const result = await compute({
        operation: 'apply',
        content: document.content,
        commands: JSON.stringify(appliedCommands),
        assets: {}
      });
      merged = result.document;
      resultMetadata = result.metadata;
      remainingCommands = commands.filter((_, index) => !indexes.includes(index));
      if (sourcePartial && remainingCommands.length > 0) {
        const selected = appliedCommands as SourcePatchCommand[];
        remainingCommands = (remainingCommands as SourcePatchCommand[]).map((command) => {
          const delta = selected.reduce(
            (sum, edit) =>
              sum +
              (edit.startCharacter < command.startCharacter
                ? [...edit.replacement].length - (edit.endCharacter - edit.startCharacter)
                : 0),
            0
          );
          return {
            ...command,
            startCharacter: command.startCharacter + delta,
            endCharacter: command.endCharacter + delta
          };
        });
        const continuation = await compute({
          operation: 'apply',
          content: merged,
          commands: JSON.stringify(remainingCommands),
          assets: {}
        });
        if (!bytesEqual(continuation.document, proposal.content)) throw conflict();
        continuationContent = continuation.document;
      }
      if (!sourcePartial && remainingCommands.length > 0) {
        const continuation = await compute({
          operation: 'apply',
          content: merged,
          commands: JSON.stringify(remainingCommands),
          assets: {}
        });
        continuationContent = continuation.document;
      }
    } else {
      const mergedResult = await this.mergeProposalCandidate(tx, proposal, document, compute);
      merged = mergedResult.content;
      resultMetadata = mergedResult.metadata;
    }
    document.version += 1;
    document.content = officeBytes(merged);
    document.digest = documentDigest(document.content);
    document.format = format;
    await tx.commit(document);
    if (partial) {
      await tx.saveProposal({
        ...proposal,
        status: remainingCommands.length > 0 ? 'partially_committed' : 'committed'
      });
      if (remainingCommands.length > 0) {
        const continuationMetadata = {
          ...metadata,
          commands: remainingCommands,
          ...(sourcePartial
            ? {
                comparisonBase: (await compute({ operation: 'inspect', content: merged })).metadata
              }
            : {})
        };
        const candidate = continuationContent ?? merged;
        const continuation: DocumentProposal = {
          id: newEntityId(),
          baseVersion: document.version,
          content: officeBytes(candidate),
          metadata: continuationMetadata,
          digest: proposalDigestOf(continuationMetadata, candidate),
          status: 'pending'
        };
        await tx.saveProposal(continuation);
        return response(document, format, resultMetadata, {
          proposalId: proposal.id,
          status: 'partially_committed',
          continuationProposalId: continuation.id,
          ...(sourcePartial
            ? { acceptedPatchIndexes: args['acceptedPatchIndexes'] }
            : { acceptedCommandIndexes: args['acceptedCommandIndexes'] })
        });
      }
      return response(document, format, resultMetadata, {
        proposalId: proposal.id,
        status: 'committed'
      });
    }
    await tx.saveProposal({ ...proposal, status: 'committed' });
    // Confirm must actually change the document: notes/elements move to the
    // candidate content (asserted by behavioral tests on real bytes).
    return response(document, format, resultMetadata, {
      proposalId: proposal.id,
      status: 'committed'
    });
  }

  /** Legacy applyProposal + mergeOfficePackage: merge the sealed candidate
   *  (relative to its base) into the current revision at the ZIP-part level.
   *  Parts touched by all three revisions replay the recorded commands onto
   *  the current document instead (our proposals always carry them); a part
   *  that cannot merge is a conflict, never a silent overwrite. */
  private async mergeProposalCandidate(
    tx: OfficeTransaction,
    proposal: DocumentProposal,
    document: MutableRevision,
    compute: (job: Parameters<OfficeServiceOptions['compute']>[0]) => Promise<{
      document: Uint8Array;
      metadata: unknown;
    }>
  ): Promise<{ content: Uint8Array; metadata: unknown }> {
    const base = await tx.revision(proposal.baseVersion);
    if (isSourceFormat(document.format as OfficeFormat)) {
      // Source ranges are indexed against the sealed base. Replaying them
      // after any intervening revision could target different characters.
      if (
        base.format !== document.format ||
        base.digest !== document.digest ||
        resolveFormat(proposal.content, document.format as OfficeFormat) !== document.format
      )
        throw conflict();
      const inspect = await compute({ operation: 'inspect', content: proposal.content });
      return { content: proposal.content, metadata: inspect.metadata };
    }
    if (bytesEqual(base.content, document.content)) {
      // Document unchanged since the proposal: the candidate IS the result.
      const inspect = await compute({ operation: 'inspect', content: proposal.content });
      return { content: proposal.content, metadata: inspect.metadata };
    }
    if (
      bytesEqual(base.content, proposal.content) ||
      bytesEqual(proposal.content, document.content)
    ) {
      const inspect = await compute({ operation: 'inspect', content: document.content });
      return { content: document.content, metadata: inspect.metadata };
    }
    try {
      const baseParts = partMap(base.content);
      const candidateParts = partMap(proposal.content);
      const currentParts = partMap(document.content);
      const names = new Set([...Object.keys(baseParts), ...Object.keys(candidateParts)]);
      for (const name of names) {
        const b = baseParts[name];
        const p = candidateParts[name];
        if (bytesEqual(b, p)) continue;
        const c = currentParts[name];
        if (bytesEqual(b, c)) {
          if (p) currentParts[name] = p;
          else delete currentParts[name];
          continue;
        }
        if (bytesEqual(p, c)) continue;
        // True three-way divergence on one part: fall back to command replay.
        throw new Error('office: proposal merge needs command replay');
      }
      const mergedBytes = zipFromParts(currentParts);
      const inspect = await compute({ operation: 'inspect', content: mergedBytes });
      return { content: mergedBytes, metadata: inspect.metadata };
    } catch {
      // Part-level merge unavailable (budget or three-way divergence): our
      // proposals always carry their command batch, so replay onto current.
      const commands = (proposal.metadata as { commands?: unknown })?.commands;
      if (!Array.isArray(commands) || commands.length === 0) throw conflict();
      const result = await compute({
        operation: 'apply',
        content: document.content,
        commands: JSON.stringify(commands),
        assets: {}
      });
      return { content: result.document, metadata: result.metadata };
    }
  }

  /**
   * Legacy authorizeDocumentCoverage for propose/transact: inside the
   * transaction, verify every command still sits inside a sealed scope
   * against the REAL document — the scoped slide must exist and element
   * commands must address members of that slide (membership resolved from
   * the document, never model claims). Returns the covered scopes for the
   * proposal receipt.
   */
  private async authorizeCommandCoverage(
    reviews: ReviewScope[],
    documentId: string,
    commands: ScopedCommand[],
    document: DocumentRevision,
    format: OfficeFormat,
    compute: (job: Parameters<OfficeServiceOptions['compute']>[0]) => Promise<{
      document: Uint8Array;
      metadata: unknown;
    }>
  ): Promise<ReviewScope[]> {
    if (reviews.length === 0) return [];
    const matching = reviews.filter((scope) => scope.documentId === documentId);
    if (matching.length === 0) throw reviewScope();
    if (commands.length === 0) throw invalidRequest();
    const covered = coveredScopes(reviews, documentId, commands);
    if (covered.length === 0) throw reviewScope();
    if (format === 'docx') {
      const inspected = await compute({ operation: 'inspect', content: document.content });
      const blocks = isPlainObject(inspected.metadata) ? inspected.metadata['blocks'] : undefined;
      if (!Array.isArray(blocks)) throw reviewScope();
      const ids = new Set(
        blocks
          .filter((block): block is Record<string, unknown> => isPlainObject(block))
          .map((block) => block['blockId'])
          .filter((id): id is string => typeof id === 'string')
      );
      for (const scope of covered) {
        if (scope.format !== format) throw reviewScope();
        if (!scopeMatchesRevision(scope, document))
          throw reviewScope('office: selected revision is stale');
        if (scope.blockId && !ids.has(scope.blockId)) throw reviewScope();
        if (hasDocxTextRange(scope)) {
          const block = blocks.find(
            (value) => isPlainObject(value) && value['blockId'] === scope.blockId
          );
          if (
            !isPlainObject(block) ||
            typeof block['text'] !== 'string' ||
            block['truncated'] === true ||
            scope.endCharacter! > [...block['text']].length
          )
            throw reviewScope();
        }
      }
      return covered;
    }
    if (format === 'code' || format === 'markdown' || format === 'text') {
      const inspected = await compute({ operation: 'inspect', content: document.content });
      const characters = isPlainObject(inspected.metadata)
        ? inspected.metadata['characterCount']
        : undefined;
      if (typeof characters !== 'number' || !Number.isInteger(characters)) throw reviewScope();
      for (const scope of covered) {
        if (
          scope.format !== format ||
          !scopeMatchesRevision(scope, document) ||
          !Number.isInteger(scope.startCharacter) ||
          !Number.isInteger(scope.endCharacter) ||
          scope.endCharacter! > characters
        )
          throw reviewScope();
      }
      return covered;
    }
    if (format === 'xlsx') {
      const inspected = await compute({ operation: 'inspect', content: document.content });
      const sheets = isPlainObject(inspected.metadata) ? inspected.metadata['sheets'] : undefined;
      if (!Array.isArray(sheets)) throw reviewScope();
      const ids = new Set(
        sheets
          .filter((sheet): sheet is Record<string, unknown> => isPlainObject(sheet))
          .map((sheet) => sheet['sheetId'])
          .filter((id): id is string => typeof id === 'string')
      );
      for (const scope of covered) {
        if (
          scope.format !== format ||
          !scopeMatchesRevision(scope, document) ||
          (scope.sheetId && !ids.has(scope.sheetId))
        )
          throw reviewScope();
      }
      return covered;
    }
    if (format === 'pdf') {
      const inspected = await compute({ operation: 'inspect', content: document.content });
      const pages = isPlainObject(inspected.metadata) ? inspected.metadata['pages'] : undefined;
      if (!Array.isArray(pages)) throw reviewScope();
      for (const scope of covered) {
        if (
          scope.format !== 'pdf' ||
          !scopeMatchesRevision(scope, document) ||
          scope.region ||
          (scope.endCharacter ?? 0) > 0
        )
          throw reviewScope();
        if (scope.page) {
          const page = pages.find((page) => isPlainObject(page) && page['page'] === scope.page);
          if (!isPlainObject(page)) throw reviewScope();
          if (
            scope.annotationId &&
            (!Array.isArray(page['annotations']) ||
              !page['annotations'].some(
                (note) => isPlainObject(note) && note['annotationId'] === scope.annotationId
              ))
          )
            throw reviewScope();
        }
      }
      return covered;
    }
    // Slide membership: the scoped slide must exist, and elementIds must
    // belong to the scoped slide in the actual revision.
    const inspected = await compute({ operation: 'inspect', content: document.content });
    const inspect = isPlainObject(inspected.metadata)
      ? isPlainObject(inspected.metadata['inspect'])
        ? inspected.metadata['inspect']
        : inspected.metadata
      : undefined;
    if (!inspect || !Array.isArray(inspect['slides'])) throw reviewScope();
    if (covered.some(hasPptxTextRange)) {
      if (matching.some((scope) => !scopeMatchesRevision(scope, document))) throw reviewScope();
      const exact = pptxTextBatchCoverage(inspected.metadata, matching, commands);
      if (!exact?.length) throw reviewScope();
      return exact;
    }
    const slideElements = new Map<string, Set<string>>();
    for (const slide of inspect['slides']) {
      if (
        !isPlainObject(slide) ||
        typeof slide['slideId'] !== 'string' ||
        !Array.isArray(slide['elements'])
      )
        throw reviewScope();
      const members = new Set<string>();
      for (const element of slide['elements']) {
        if (!isPlainObject(element) || typeof element['elementId'] !== 'string')
          throw reviewScope();
        members.add(element['elementId']);
      }
      slideElements.set(slide['slideId'], members);
    }
    for (const scope of covered) {
      if (scope.format !== format || !scopeMatchesRevision(scope, document)) throw reviewScope();
      const scopedSlideId = scope.slideId ?? '';
      if (scopedSlideId !== '') {
        const members = slideElements.get(scopedSlideId);
        if (!members) throw reviewScope();
        for (const command of commands) {
          if (command.elementId && command.elementId !== '' && !members.has(command.elementId))
            throw reviewScope();
        }
      }
    }
    return covered;
  }

  private async runGeneration(
    tx: OfficeTransaction,
    operation: 'startgeneration' | 'updateoutline' | 'generatepage',
    args: OfficeArguments,
    format: OfficeFormat,
    document: MutableRevision,
    assets: Map<string, Uint8Array>,
    compute: (job: Parameters<OfficeServiceOptions['compute']>[0]) => Promise<{
      document: Uint8Array;
      metadata: unknown;
    }>
  ): Promise<unknown> {
    if (format !== 'pptx') throw invalidRequest();
    const snapshots = async (content: Uint8Array) => {
      const result = await compute({ operation: 'inspect', content, generationSlides: true });
      return result.metadata as GenerationSlide[];
    };
    if (operation === 'startgeneration' || operation === 'updateoutline') {
      const outlineValue = normalizeOutline(args['outline']);
      let outline = outlineValue as GenerationOutline;
      if (!isPlainObjectWithPages(outline)) throw invalidRequest();
      if (operation === 'startgeneration') {
        const existing = stateOrNull(document);
        if (
          existing &&
          existing.status !== 'completed' &&
          existing.outlineDigest === requestDigest('startgeneration', args)
        )
          return response(document, format, { generation: existing }, {});
        // A finished generation is history, and a new outline may start over it. One with
        // pages still to write is continued through updateoutline, not replaced unseen.
        if (existing && existing.status !== 'completed')
          throw conflict(
            `生成已启动（generationId=${existing.id}，已完成 ${existing.completedPages}/${existing.pages.length} 页）。请使用 office.updateoutline 修改大纲；未生成页面时可纠正 designMode/theme，或使用 office.generatepage 继续生成。`
          );
        const slides = await snapshots(document.content);
        const ids = slides.map((slide) => slide.slideId);
        validateOutline(outline, ids);
        const state = newGenerationState(outline, ids, document.version);
        state.outlineDigest = requestDigest('startgeneration', args);
        const laidOut = await this.layOutTemplatePages(
          document.content,
          state,
          state.pages,
          slides,
          compute
        );
        const updated = writeGenerationPart(laidOut, state);
        document.version += 1;
        document.content = officeBytes(updated);
        document.digest = documentDigest(document.content);
        await tx.commit(document);
        return response(document, format, { generation: state }, {});
      }
      // updateoutline
      const state = stateOrNull(document);
      if (!state)
        throw notFound(
          '此文档尚未启动逐页生成。请先对同一 documentId 调用 office.startgeneration 保存 outline，再修改大纲或生成页面；无需重新创建文档。'
        );
      const previousState = JSON.stringify(state);
      const previousMode = state.designMode ?? 'preserveTemplate';
      const mode = outline.designMode ?? previousMode;
      outline = {
        ...outline,
        designMode: mode,
        ...(mode === 'newTheme' ? { theme: outline.theme ?? state.theme ?? 'briefing' } : {}),
        replaceExisting: outline.replaceExisting ?? state.replaceExisting
      };
      // Prototype pages are slides of the document as it is now, including the copies an
      // earlier outline change made.
      const slides = await snapshots(document.content);
      validateOutline(
        outline,
        slides.map((slide) => slide.slideId)
      );
      if (
        (state.started || state.completedPages > 0) &&
        (mode !== previousMode ||
          outline.theme !== state.theme ||
          outline.replaceExisting !== state.replaceExisting)
      )
        throw new GenerationError(
          'commandInvalid',
          '已有生成页面，不能更改 designMode、theme 或 replaceExisting；请保留现有设计继续生成，或创建新文档。'
        );
      if (outline.pages.length < state.completedPages)
        throw new GenerationError('commandInvalid', '已完成页面不可从大纲删除。');
      for (const [index, page] of (outline.pages ?? []).entries()) {
        if (index < state.completedPages) {
          const saved = state.pages[index]!;
          if (
            page.title !== saved.title ||
            page.purpose !== saved.purpose ||
            page.layout !== saved.layout ||
            page.templateSlideId !== saved.templateSlideId
          )
            throw new GenerationError('commandInvalid', '已完成页面的大纲不可改写。');
        }
      }
      state.outlineDigest = requestDigest('startgeneration', {
        documentId: args.documentId!,
        outline: args.outline
      });
      state.title = outline.title;
      state.designMode = mode as 'preserveTemplate' | 'newTheme';
      if (mode === 'newTheme') state.theme = outline.theme ?? 'briefing';
      else delete state.theme;
      state.replaceExisting = outline.replaceExisting === true;
      const previous = state.pages;
      state.pages = (outline.pages ?? []).map((page, index) =>
        index < state.completedPages
          ? state.pages[index]!
          : {
              title: page.title,
              purpose: page.purpose,
              ...(page.layout !== undefined ? { layout: page.layout } : {}),
              ...(page.templateSlideId !== undefined
                ? { templateSlideId: page.templateSlideId }
                : {}),
              status: 'pending'
            }
      );
      state.status =
        state.completedPages === state.pages.length
          ? 'completed'
          : state.started
            ? 'generating'
            : 'planned';
      const laidOut = await this.layOutTemplatePages(
        document.content,
        state,
        previous,
        slides,
        compute
      );
      if (laidOut === document.content && JSON.stringify(state) === previousState)
        return response(document, format, { generation: state }, {});
      const updated = writeGenerationPart(laidOut, state);
      document.version += 1;
      document.content = officeBytes(updated);
      document.digest = documentDigest(document.content);
      await tx.commit(document);
      return response(document, format, { generation: state }, {});
    }
    // generatepage
    const state = stateOrNull(document);
    if (!state)
      throw notFound(
        '此文档尚未启动逐页生成。请先对同一 documentId 调用 office.startgeneration 保存 outline，再生成页面；无需重新创建文档。'
      );
    const generationId = String(args['generationId'] ?? '');
    if (generationId !== '' && generationId !== state.id)
      throw new GenerationError('commandInvalid', 'generationId 与当前文档大纲不一致。');
    let pageIndex = state.completedPages + 1;
    if (args['pageIndex'] !== undefined) pageIndex = Number(args['pageIndex']);
    if (pageIndex < 1 || pageIndex > state.pages.length || pageIndex > state.completedPages + 1)
      throw new GenerationError(
        'commandInvalid',
        '请按大纲顺序生成下一页；已经生成的页面可以单独重新生成。'
      );
    const index = pageIndex - 1;
    const replacing = index < state.completedPages;
    const page = state.pages[index]!;
    const input = decodeRawObject(args['plan']);
    const plan: Record<string, unknown> = Object.hasOwn(input, 'slides')
      ? input
      : { slides: [input] };
    const pageRequestDigest = requestDigest(
      'generatepage',
      plan === input ? args : { ...args, plan: JSON.stringify(plan) }
    );
    const replay =
      replacing && args.pageIndex !== undefined && page.requestDigest === pageRequestDigest;
    const designMode = state.designMode ?? 'preserveTemplate';
    if (
      (plan['designMode'] !== undefined && plan['designMode'] !== designMode) ||
      (plan['theme'] !== undefined && plan['theme'] !== state.theme)
    )
      throw new GenerationError(
        'commandInvalid',
        `页面设计与已保存大纲不一致（designMode=${designMode}）。请先使用 office.updateoutline 修改 outline.designMode/theme；仅未生成页面时可更改。`
      );
    const slides = Array.isArray(plan['slides'])
      ? (plan['slides'] as Array<Record<string, unknown>>)
      : [];
    if (slides.length !== 1)
      throw new GenerationError('commandInvalid', 'generatepage 每次只接受一张幻灯片。');
    const slide = slides[0]!;
    if (slide['layout'] === undefined && page.layout !== undefined) slide['layout'] = page.layout;
    if (
      designMode === 'newTheme' &&
      slide['layout'] === 'canvas' &&
      slide['drawing'] &&
      slide['autoPlaceLabels'] === undefined
    )
      slide['autoPlaceLabels'] = true;
    if (slide['templateSlideId'] === undefined && page.templateSlideId !== undefined)
      slide['templateSlideId'] = page.templateSlideId;
    slide['title'] = page.title;
    if (
      designMode === 'newTheme' &&
      (state.theme === 'briefing' ||
        (state.theme && legacyThemeTarget(state.theme)?.themeId === 'briefing')) &&
      state.pages.length > 1 &&
      state.replaceExisting &&
      index === 0 &&
      isBriefingCover(slide, state.title)
    )
      slide['layout'] = 'cover';
    slide['clientRef'] = `page-${index + 1}`;
    plan['title'] = page.title;
    plan['designMode'] = state.designMode ?? 'preserveTemplate';
    if (state.designMode === 'newTheme' && state.theme) plan['theme'] = state.theme;
    plan['replaceExisting'] = initialReplacement(state, index);
    const reuseTemplate = designMode === 'preserveTemplate';
    const before = await snapshots(document.content);
    if (reuseTemplate) {
      slide['templateSlideId'] = page.slideId ?? page.templateSlideId;
      plan['reuseTemplateSlides'] = true;
    }
    const boundId = reuseTemplate ? slide['templateSlideId'] : replacing ? page.slideId : undefined;
    const position = before.findIndex((item) => item.slideId === boundId);
    let edited = false;
    if (reuseTemplate || replacing) {
      const bound = before[position];
      if (!bound)
        throw new GenerationError(
          'commandInvalid',
          `第 ${pageIndex} 页已被移除，请检查当前文档及大纲。`
        );
      // Older decks may only have the version of the last completed page.
      const baseline =
        page.fingerprint ??
        (page.version && page.version <= document.version
          ? (await snapshots((await tx.revision(page.version)).content)).find(
              (item) => item.slideId === boundId
            )?.fingerprint
          : undefined);
      edited = !baseline || bound.fingerprint !== baseline;
    } else if (plan['replaceExisting']) {
      const source = state.baseVersion;
      const original =
        source && source < document.version
          ? await snapshots((await tx.revision(source)).content)
          : undefined;
      edited = !original || JSON.stringify(original) !== JSON.stringify(before);
    }
    if (edited && args.overwrite !== true)
      throw new GenerationError(
        'commandInvalid',
        `第 ${pageIndex} 页在生成期间被手动修改，没有覆盖，文档未保存。请保留手动修改，只有用户明确要求重写时才使用 overwrite: true。`
      );
    if (replay && !edited)
      return response(document, format, { generation: state, generatedPage: index + 1 }, {});
    const composeResult = await compute({
      operation: 'compose',
      singleSlide: true,
      content: document.content,
      plan: JSON.stringify(plan),
      assets: toAssetRecord(assets)
    });
    const after = await snapshots(composeResult.document);
    const newSlides = after.filter(
      (item) => !before.some((existing) => existing.slideId === item.slideId)
    );
    if (newSlides.length !== (reuseTemplate ? 0 : 1))
      throw new GenerationError(
        'commandInvalid',
        `第 ${pageIndex} 页生成结果异常：应为 1 张，实际为 ${newSlides.length} 张，文档未保存。请先检查文档与大纲状态。`
      );
    const newSlideId = reuseTemplate ? String(slide['templateSlideId']) : newSlides[0]!.slideId;
    const commands: Array<Record<string, unknown>> = [];
    if (!reuseTemplate && replacing && page.slideId)
      commands.push({ type: 'deleteSlide', slideId: page.slideId });
    if (!reuseTemplate) {
      const predecessor = replacing
        ? before[position - 1]?.slideId
        : state.pages[index - 1]?.slideId;
      if (predecessor && !after.some((item) => item.slideId === predecessor))
        throw new GenerationError('commandInvalid', '上一页已被移除，请检查当前文档及大纲。');
      if (predecessor || after.length > 1)
        commands.push({
          type: 'moveSlide',
          slideId: newSlideId,
          ...(predecessor ? { afterSlideId: predecessor } : {})
        });
    }
    let current = composeResult.document;
    if (commands.length > 0) {
      current = (
        await compute({ operation: 'apply', content: current, commands: JSON.stringify(commands) })
      ).document;
    }
    page.slideId = newSlideId;
    page.fingerprint = after.find((item) => item.slideId === newSlideId)!.fingerprint;
    page.status = 'completed';
    page.requestDigest = pageRequestDigest;
    page.version = document.version + 1;
    state.started = true;
    if (!replacing) state.completedPages += 1;
    state.status = state.completedPages === state.pages.length ? 'completed' : 'generating';
    const updated = writeGenerationPart(current, state);
    document.version += 1;
    document.content = officeBytes(updated);
    document.digest = documentDigest(document.content);
    await tx.commit(document);
    return response(document, format, { generation: state, generatedPage: index + 1 }, {});
  }

  /**
   * Binds every pending page of a preserved template to a slide (see planTemplateLayout):
   * the page it names while that page is free, otherwise a copy of it. Runs before an
   * outline is saved, in the same transaction, so no page is written before it exists.
   * `previous` is the page list before an outline change: a page that keeps its slide also
   * keeps its fingerprint, so an edit made meanwhile is still recognised. A copy is
   * machine-made, so any change to it counts as someone's edit from then on.
   */
  private async layOutTemplatePages(
    content: Uint8Array,
    state: GenerationState,
    previous: ReadonlyArray<GenerationPage>,
    slides: readonly GenerationSlide[],
    compute: (job: Parameters<OfficeServiceOptions['compute']>[0]) => Promise<{
      document: Uint8Array;
      metadata: unknown;
    }>
  ): Promise<Uint8Array> {
    const preserve = (state.designMode ?? 'preserveTemplate') === 'preserveTemplate';
    if (!preserve && !state.copies?.length) return content;
    const fingerprints = new Map(slides.map((slide) => [slide.slideId, slide.fingerprint]));
    const plan = planTemplateLayout(preserve ? state.pages : [], state, slides, fingerprints);
    let laidOut = content;
    let after = fingerprints;
    let allocated: Record<string, string> = {};
    if (plan.commands.length > 0) {
      const applied = await compute({
        operation: 'apply',
        format: 'pptx',
        content,
        commands: JSON.stringify(plan.commands)
      });
      laidOut = applied.document;
      const result = await compute({
        operation: 'inspect',
        content: laidOut,
        generationSlides: true
      });
      after = new Map(
        (result.metadata as GenerationSlide[]).map((slide) => [slide.slideId, slide.fingerprint])
      );
      allocated =
        (applied.metadata as { allocatedIds?: Record<string, string> } | undefined)?.allocatedIds ??
        {};
    }
    const made = plan.copies.flatMap((copy): GenerationCopy[] => {
      const slideId = allocated[copy.clientRef];
      const fingerprint = slideId ? after.get(slideId) : undefined;
      if (!slideId || !fingerprint)
        throw new GenerationError(
          'commandInvalid',
          `第 ${copy.page + 1} 页的版式页复制失败，大纲未保存。`
        );
      plan.bindings[copy.page] = slideId;
      return [{ slideId, of: copy.of, fingerprint }];
    });
    state.pages.forEach((page, index) => {
      const slideId = index >= state.completedPages ? plan.bindings[index] : undefined;
      if (!slideId) return;
      page.slideId = slideId;
      const earlier = previous.find((entry) => entry.slideId === slideId);
      const fingerprint = earlier?.fingerprint
        ? earlier.fingerprint
        : (state.copies?.find((copy) => copy.slideId === slideId)?.fingerprint ??
          after.get(slideId));
      if (fingerprint) page.fingerprint = fingerprint;
    });
    const unused = new Set(plan.unused);
    state.copies = [
      ...(state.copies ?? []).filter((copy) => after.has(copy.slideId) && !unused.has(copy)),
      ...made
    ];
    return laidOut;
  }

  /**
   * Go published render SVG/PDF as a preview attachment; the frontend then
   * downloads `/api/self/v1/agent-attachments/download` and SHA-256 checks
   * the bytes. The content-derived publication key deduplicates retries;
   * the attachment owner returns the persistent identity. Inline
   * `metadata.svg` stays for non-HTTP callers.
   */
  /** One cover drawing for a theme the user has not chosen yet. Nothing is stored as a document. */
  private async previewThemeChoice(
    actor: DocumentActor,
    args: OfficeArguments,
    compute: (job: Parameters<OfficeServiceOptions['compute']>[0]) => Promise<{
      document: Uint8Array;
      metadata: unknown;
    }>
  ): Promise<Record<string, unknown>> {
    const requested = String(args.theme ?? '');
    const legacy = isOfficeThemeId(requested) ? undefined : legacyThemeTarget(requested);
    const themeId = legacy?.themeId ?? (isOfficeThemeId(requested) ? requested : undefined);
    if (!themeId) throw invalidRequest('没有这个主题。');
    const variant = legacy?.variantId ?? args.variant;
    const title = String(args.title ?? '').trim();
    const colors = themeVariantColors(themeId, variant);
    const packaged = officePlatform().theme(themeId);
    const deck = deckFromTheme(colors ? recolorOfficeTheme(packaged, colors) : packaged, title);
    const rendered = await compute({ operation: 'render', content: deck, target: '' });
    const metadata = { ...(rendered.metadata as Record<string, unknown>) };
    const svg = metadata['svg'];
    if (typeof svg !== 'string' || svg.length === 0)
      throw invalidRequest('office: render produced no preview bytes');
    const content = officeBytes(svg);
    assertDocumentResources(content.length, 'Office 文件处理');
    const digest = documentDigest(content);
    const published = await this.options.attachments.publish(
      actor,
      `theme-preview-${digest.slice(0, 40)}`,
      'preview.svg',
      content
    );
    return {
      format: 'pptx',
      theme: themeId,
      ...(variant ? { variant } : {}),
      title,
      metadata: { svg, slideId: metadata['slideId'] },
      preview: {
        attachmentId: published.id,
        mediaType: 'image/svg+xml' as const,
        sizeBytes: content.length,
        digest
      }
    };
  }

  private async publishRenderPreview(
    actor: DocumentActor,
    document: DocumentRevision,
    metadata: Record<string, unknown>
  ): Promise<{
    attachmentId: string;
    mediaType: 'image/svg+xml' | 'application/pdf' | 'image/png' | 'image/jpeg';
    sizeBytes: number;
    digest: string;
  }> {
    const svg = metadata['svg'];
    let name = 'preview.svg';
    let mediaType: 'image/svg+xml' | 'application/pdf' | 'image/png' | 'image/jpeg' =
      'image/svg+xml';
    let content: Uint8Array;
    if (typeof svg === 'string' && svg.length > 0) {
      content = officeBytes(svg);
    } else if (metadata['pdfBytes'] instanceof Uint8Array && metadata['pdfBytes'].byteLength > 0) {
      content = officeBytes(metadata['pdfBytes']);
      name = 'preview.pdf';
      mediaType = 'application/pdf';
    } else if (
      metadata['imageBytes'] instanceof Uint8Array &&
      ['image/png', 'image/jpeg'].includes(String(metadata['imageMediaType']))
    ) {
      content = officeBytes(metadata['imageBytes']);
      mediaType = metadata['imageMediaType'] as 'image/png' | 'image/jpeg';
      name = mediaType === 'image/png' ? 'word-image.png' : 'word-image.jpg';
    } else {
      throw invalidRequest('office: render produced no preview bytes');
    }
    assertDocumentResources(content.length, 'Office 文件处理');
    const digest = documentDigest(content);
    const publicationId = `document-preview-${documentDigest(
      concatOfficeBytes([officeBytes(`${document.id}\u0000${document.digest}\u0000`), content])
    ).slice(0, 40)}`;
    const published = await this.options.attachments.publish(actor, publicationId, name, content);
    return {
      attachmentId: published.id,
      mediaType,
      sizeBytes: content.length,
      digest
    };
  }

  /** Insert-image commands resolve bytes only from invocation-authorized
   *  attachments, with full decode validation inside the compute worker. */
  private async commandAssets(
    context: OfficeInvocationContext,
    args: OfficeArguments,
    compute: (job: Parameters<OfficeServiceOptions['compute']>[0]) => Promise<{
      document: Uint8Array;
      metadata: unknown;
    }>
  ): Promise<Map<string, Uint8Array>> {
    const assets = new Map<string, Uint8Array>();
    let totalBytes = 0;
    for (const id of collectAssetIds(args)) {
      const attachment = await this.options.attachments.read(context.actor, id);
      assertDocumentResources(attachment.content.length, 'Office 文件处理');
      // Full decode validation runs inside the compute worker (bounded).
      await compute({ operation: 'validate-image', content: attachment.content });
      totalBytes += attachment.content.length;
      assertDocumentResources(totalBytes, 'Office 素材加载');
      assets.set(id, attachment.content);
    }
    return assets;
  }
}

/** Decompressed part payloads of a package (bounded). Throws on budget or
 *  corruption so the merge can fall back to command replay. */
function partMap(content: Uint8Array): Record<string, Uint8Array> {
  const parts: Record<string, Uint8Array> = {};
  let total = 0;
  for (const entry of parseZip(content).entries) {
    const raw =
      entry.compressionMethod === 0
        ? entry.compressedData
        : new Uint8Array(
            officePlatform().inflate(entry.compressedData, MAX_PART_BYTES, entry.uncompressedSize)
          );
    total += raw.length;
    if (total > MAX_MERGE_PART_BYTES) throw new Error('office: merge budget exceeded');
    parts[entry.name] = officeBytes(raw);
  }
  return parts;
}

function capabilitiesView(format?: OfficeFormat): Record<string, unknown> {
  const view = {
    handler: HANDLER_ID,
    formats: Object.fromEntries(
      Object.entries(FORMATS)
        .filter(([name]) => name !== 'pdf' || officePlatform().pdf)
        .map(([name, descriptor]) => [
          name,
          {
            available: descriptor.available,
            editable: descriptor.editable,
            composable: descriptor.composable,
            creatable: descriptor.creatable
          }
        ])
    ),
    formatCapabilities: Object.values(FORMATS)
      .filter((descriptor) => descriptor.name !== 'pdf' || officePlatform().pdf)
      .map((descriptor) => ({
        format: descriptor.name,
        mediaType: descriptor.mediaType,
        editable: descriptor.editable,
        composable: descriptor.composable,
        creatable: descriptor.creatable,
        ...(descriptor.name === 'pptx'
          ? {
              commands: Object.keys(COMMAND_REGISTRY),
              commandSchemas: Object.fromEntries(
                (Object.keys(COMMAND_REGISTRY) as Array<keyof typeof COMMAND_REGISTRY>).map(
                  (key) => [key, { ...COMMAND_REGISTRY[key], fields: commandArgumentNames(key) }]
                )
              ),
              themes: DECK_THEMES,
              // Structural themes the rearrangeTheme command swaps in; each
              // carries its color variants so the client needs no local table.
              rearrangeThemes: Object.fromEntries(
                (Object.keys(OFFICE_THEMES) as Array<keyof typeof OFFICE_THEMES>).map((id) => {
                  const spec = OFFICE_THEMES[id];
                  return [
                    id,
                    {
                      name: spec.name,
                      ink: spec.ink,
                      paper: spec.paper,
                      accent: spec.accent,
                      variants: OFFICE_THEME_VARIANTS[id].map((item) => ({
                        id: item.id,
                        name: item.name,
                        ink: item.ink,
                        paper: item.paper,
                        accent: item.accent
                      }))
                    }
                  ];
                })
              ),
              layouts: SLIDE_LAYOUTS
            }
          : {}),
        ...(descriptor.name === 'docx'
          ? {
              commands: docxEngine.capabilities()['commands'],
              commandSchemas: docxEngine.capabilities()['commandSchemas'],
              tableWorkflow: docxEngine.capabilities()['tableWorkflow'],
              pictureTextWorkflow: docxEngine.capabilities()['pictureTextWorkflow']
            }
          : {}),
        ...(descriptor.name === 'xlsx'
          ? {
              commands: xlsxEngine.capabilities()['commands'],
              commandSchemas: xlsxEngine.capabilities()['commandSchemas']
            }
          : {}),
        ...(descriptor.name === 'pdf'
          ? {
              commands: getPdfEngine().capabilities()['commands'],
              commandSchemas: getPdfEngine().capabilities()['commandSchemas'],
              note: getPdfEngine().capabilities()['note']
            }
          : {}),
        ...(isSourceFormat(descriptor.name) && descriptor.available
          ? { commands: ['patchSourceRange', 'replaceSourceText'] }
          : {})
      })),
    note: 'Choose create.format explicitly (docx for Word, xlsx for spreadsheets, pptx for presentations). create.title sets the filename stem. For Word, supply create.plan {kind:"docx",title,blocks:[{type:"paragraph",text}]} to save the full document atomically in revision 1. For other formats or existing documents, write the body with compose or transact using the returned documentId, version and digest. Inspect to verify. Only use formats reported by this host. PDF creation is not supported. Excel cells, named styles, tables and charts are writable through the xlsx commandSchemas. Sorting is not mounted.'
  };
  if (!format) return view;
  const selected = view.formatCapabilities.find((entry) => entry.format === format);
  if (!selected) throw new OfficeServiceError('unsupported_feature', '此主机未提供所选文档格式。');
  return { handler: HANDLER_ID, ...selected, formatCapabilities: [selected], note: view.note };
}

interface SourcePatchCommand {
  type: 'patchSourceRange';
  startCharacter: number;
  endCharacter: number;
  expectedText: string;
  replacement: string;
}

function sourcePatchCommands(commands: unknown[]): commands is SourcePatchCommand[] {
  return (
    commands.length > 0 &&
    commands.every(
      (command) =>
        isPlainObject(command) &&
        command['type'] === 'patchSourceRange' &&
        Number.isInteger(command['startCharacter']) &&
        Number.isInteger(command['endCharacter']) &&
        typeof command['expectedText'] === 'string' &&
        typeof command['replacement'] === 'string'
    )
  );
}

/** The command batch a scoped call wants to run (for pre-transact checks). */
function scopedCommandsOf(operation: string, args: OfficeArguments): ScopedCommand[] {
  if (operation !== 'transact' && operation !== 'propose') return [];
  return commandsArray(args).filter((command): command is ScopedCommand => isPlainObject(command));
}
