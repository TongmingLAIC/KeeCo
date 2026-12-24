import { utf8ByteLength } from '@keeco/contracts/utf8';
import { DECK_PLAN_SCHEMA, WORD_PLAN_SCHEMA } from './compose-schema.js';
import {
  DECK_THEMES,
  OFFICE_THEME_IDS,
  THEME_LAYOUTS,
  MAX_OFFICE_CONTROL_BYTES
} from '@keeco/office-kernel';
import { sha256Hex } from '@keeco/contracts/sha256';
import { invalidRequest, OfficeArgumentError } from './errors.js';
import { isOfficeFormat } from './format-capabilities.js';
import { validateOutline, type GenerationOutline } from './generation.js';

/**
 * Office tool arguments, ported from runtime/service.go Arguments.
 * The body contains document controls only: no tenantId, actorId, URL,
 * filesystem path, credentials or base64 file fields — authority comes from
 * the authenticated invocation context, never from tool input.
 */

export const OPERATIONS = [
  'capabilities',
  'compose',
  'confirm',
  'create',
  'export',
  'generatepage',
  'inspect',
  'listproposals',
  'open',
  'propose',
  'reject',
  'render',
  'startgeneration',
  'transact',
  'undo',
  'redo',
  'updateoutline',
  'listtemplates',
  'listthemes',
  'savetemplate',
  'confirmtemplate',
  'revoketemplate',
  'listbrands',
  'savebrand',
  'confirmbrand',
  'revokebrand',
  'applybrand',
  'getdefaults',
  'setdefaults',
  'previewtemplate'
] as const;

export type Operation = (typeof OPERATIONS)[number];

/** Legacy IsMutation: read-only operations run without an idempotency key. */
export function isMutation(operation: Operation): boolean {
  return (
    operation !== 'capabilities' &&
    operation !== 'inspect' &&
    operation !== 'render' &&
    operation !== 'listproposals' &&
    operation !== 'listtemplates' &&
    operation !== 'listthemes' &&
    operation !== 'listbrands' &&
    operation !== 'getdefaults' &&
    operation !== 'previewtemplate'
  );
}

/** Legacy per-operation allowed field set; unknown or authority-like fields are hard errors. */
const ALLOWED_FIELDS: Record<Operation, string> = {
  capabilities: 'format',
  create: 'title theme format plan template variant',
  open: 'attachmentId',
  inspect:
    'documentId target baseVersion baseDigest targetVersion offset contentOffset sourceOffset sourceSearch textSearch formulaDependencies',
  render:
    'documentId slideId target targetVersion theme commands preflight baseVersion baseDigest title format variant',
  listproposals: 'documentId',
  transact: 'documentId baseVersion baseDigest commands',
  propose: 'documentId baseVersion baseDigest commands',
  compose: 'documentId baseVersion baseDigest plan',
  export: 'documentId baseVersion baseDigest targetVersion resumeReview',
  undo: 'documentId baseVersion baseDigest targetVersion',
  redo: 'documentId baseVersion baseDigest targetVersion',
  startgeneration: 'documentId outline',
  generatepage: 'documentId generationId pageIndex plan overwrite',
  updateoutline: 'documentId outline baseVersion baseDigest',
  confirm:
    'documentId baseVersion baseDigest proposalId proposalDigest acceptedPatchIndexes acceptedCommandIndexes',
  reject: 'documentId baseVersion baseDigest proposalId proposalDigest',
  listtemplates: 'format kind tag source',
  listthemes: 'format',
  savetemplate: 'key name format kind attachmentId documentId',
  confirmtemplate: 'revisionId purposes',
  revoketemplate: 'revisionId',
  listbrands: '',
  savebrand: 'key name colors fonts attachmentId',
  confirmbrand: 'brandId',
  revokebrand: 'brandId',
  applybrand: 'documentId baseVersion baseDigest brandId',
  getdefaults: '',
  setdefaults: 'themeId brandId format',
  previewtemplate: 'template variant'
};

export const WORD_INSPECT_PARAMETERS = {
  offset: {
    type: 'integer',
    minimum: 0,
    description:
      'Unscoped DOCX block or PPTX slide index, starting at 0. Use 0 to verify text. Continue with next.input only for missing text. Omit for edit details.'
  },
  contentOffset: {
    type: 'integer',
    minimum: 0,
    description: 'Use only with offset as returned by next.input for a long paragraph or slide.'
  },
  target: {
    type: 'object',
    description: 'Unscoped Word inspect: {blockId} reads one paragraph or the cells of one table.'
  }
};

/** Native tool schemas are projections of the parser's operation field authority.
 * Shared plugin callers retain the operation envelope; no operation may acquire
 * another operation's controls just because both use OfficeArguments. */
export function officeOperationArgumentSchema(
  operation: Operation,
  commonProperties: Record<string, unknown>
): Record<string, unknown> {
  const fields = ALLOWED_FIELDS[operation].split(' ').filter(Boolean);
  const nonempty = { type: 'string', minLength: 1 };
  const properties: Record<string, unknown> = {
    resumeReview: {
      type: 'boolean',
      description:
        'Continue an interrupted export of the same saved draft using its original sources. Omit when the user supplies revised material.'
    },
    attachmentId: nonempty,
    theme: {
      type: 'string',
      description:
        'Use the exact catalog name: 商务汇报=briefing, 科技发布=launch, 学术答辩=defense, 政务=civic, 创意=studio, 极简=plain. business denotes the separate 简约商务 color variant.',
      enum: [...OFFICE_THEME_IDS, ...Object.keys(DECK_THEMES), 'blank', '']
    },
    outline: {
      type: 'object',
      properties: {
        title: { type: 'string', minLength: 1 },
        designMode: {
          type: 'string',
          enum: ['preserveTemplate', 'newTheme'],
          description:
            'New layouts/themes require explicit newTheme. Start defaults to preserveTemplate and requires a real templateSlideId for every page. Update inherits the saved mode; explicit changes are allowed only before any page is generated. A template page may serve several outline pages: each use after the first is written into a copy of it.'
        },
        theme: {
          type: 'string',
          enum: [...new Set([...Object.keys(DECK_THEMES), ...OFFICE_THEME_IDS])],
          description: 'Only for newTheme. Saved with the outline; generatepage inherits it.'
        },
        replaceExisting: { type: 'boolean' },
        pages: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            properties: {
              title: {
                type: 'string',
                minLength: 1,
                description:
                  'Final printed title on this page. For figure put the literal value and unit alone here (e.g. 18 h); in purpose give the measure and status. For quote use the supplied words verbatim. Respect a title the user explicitly specified.'
              },
              purpose: { type: 'string', minLength: 1, maxLength: 2000 },
              layout: {
                type: 'string',
                enum: [...THEME_LAYOUTS],
                description:
                  'Native layouts in managed Office themes. For an imported template use templateSlideId with preserveTemplate.'
              },
              templateSlideId: {
                ...nonempty,
                description:
                  'The template page this outline page is laid out from. The first page to name it takes the page itself; each later one a copy that is made for it.'
              }
            },
            required: ['title', 'purpose'],
            additionalProperties: false
          }
        }
      },
      required: ['title', 'pages'],
      additionalProperties: false
    },
    generationId: nonempty,
    pageIndex: { type: 'integer', minimum: 1 },
    proposalId: nonempty,
    proposalDigest: { type: 'string', minLength: 64, maxLength: 64 },
    acceptedPatchIndexes: {
      type: 'array',
      minItems: 1,

      items: { type: 'integer', minimum: 0 }
    },
    acceptedCommandIndexes: {
      type: 'array',
      minItems: 1,

      items: { type: 'integer', minimum: 0 }
    },
    slideId: nonempty,
    target: { type: 'object' },
    preflight: { type: 'boolean', const: true },
    sourceOffset: { type: 'integer', minimum: 0 },
    sourceSearch: { type: 'string', minLength: 1, maxLength: 256 },
    textSearch: { type: 'string', minLength: 1, maxLength: 256 },
    formulaDependencies: { type: 'boolean', const: true },
    template: {
      type: 'object',
      properties: {
        templateId: nonempty,
        revisionId: nonempty,
        preserveStructure: {
          type: 'boolean',
          default: true,
          description:
            'Word content templates: a saved or uploaded template preserves paragraphs, tables, layout and styles unless this is false; a built-in template allows adding paragraphs and table rows unless this is true. This policy is persisted with the created document.'
        }
      },
      required: ['templateId'],
      additionalProperties: false
    },
    kind: { type: 'string', enum: ['theme', 'template'] },
    tag: nonempty,
    source: { type: 'string', enum: ['personal', 'enterprise', 'builtin'] },
    key: { type: 'string', minLength: 1, maxLength: 128 },
    name: nonempty,
    revisionId: nonempty,
    purposes: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          order: { type: 'integer', minimum: 1 },
          purpose: { type: 'string', minLength: 1, maxLength: 40 }
        },
        required: ['order', 'purpose'],
        additionalProperties: false
      }
    },
    colors: { type: 'object' },
    fonts: { type: 'object' },
    brandId: { type: 'string', maxLength: 80 },
    themeId: { type: 'string', maxLength: 80 },
    variant: { type: 'string', minLength: 1, maxLength: 40 },
    ...commonProperties,
    ...(operation === 'inspect' ? WORD_INSPECT_PARAMETERS : {}),
    documentId: { ...(commonProperties.documentId as object), ...nonempty },
    baseDigest: {
      type: 'string',
      minLength: 64,
      maxLength: 64,
      pattern: '^[a-f0-9]{64}$',
      description:
        'Exact 64-character lowercase SHA-256 from the saved receipt. Copy unchanged; a malformed digest is an input error, not a new document version.'
    }
  };
  if (operation === 'compose') properties.plan = { anyOf: [DECK_PLAN_SCHEMA, WORD_PLAN_SCHEMA] };
  if (operation === 'generatepage') {
    const slide = {
      ...DECK_PLAN_SCHEMA.properties.slides.items,
      properties: {
        ...DECK_PLAN_SCHEMA.properties.slides.items.properties,
        slots: {
          type: 'object',
          description:
            'For preserveTemplate generation, use the current page slots[].key. Text takes a string or paragraphs. A list takes card texts or paragraph arrays. A table takes body rows only. A chart takes categories, series and optional chartType/title. Null removes a slot.'
        },
        layout: { type: 'string', enum: [...THEME_LAYOUTS] }
      },
      required: []
    };
    properties.plan = {
      anyOf: [
        {
          ...DECK_PLAN_SCHEMA,
          required: ['slides'],
          properties: {
            ...DECK_PLAN_SCHEMA.properties,
            slides: { type: 'array', minItems: 1, maxItems: 1, items: slide }
          }
        },
        { ...slide, minProperties: 1 }
      ]
    };
    properties.overwrite = {
      type: 'boolean',
      description:
        'Write over a page someone edited by hand since it was bound to this outline page or last generated. Leave it out to keep such edits: the call then fails and names the page.'
    };
  }
  if (operation === 'create') properties.plan = WORD_PLAN_SCHEMA;
  if (fields.includes('commands')) {
    // Every Office format uses the same discriminator. Publishing an untyped
    // object here let MCP callers send {command: ...}, which only failed after
    // authorization and could never produce a usable preview.
    properties.commands = {
      type: 'array',
      minItems: 1,
      ...(operation === 'render' ? { maxItems: 16 } : {}),
      items: {
        type: 'object',
        properties: {
          type: {
            type: 'string',
            minLength: 1,
            ...(operation === 'render' ? { enum: [...THEME_COMMANDS] } : {})
          },
          ...(operation === 'render'
            ? {
                theme: {
                  type: 'string',
                  enum: [...new Set([...OFFICE_THEME_IDS, ...Object.keys(DECK_THEMES)])]
                },
                variant: { type: 'string' },
                slideId: nonempty,
                layout: { type: 'string', enum: [...THEME_LAYOUTS] },
                colors: { type: 'object' },
                color: { type: 'string' },
                majorLatin: { type: 'string' },
                majorEa: { type: 'string' },
                minorLatin: { type: 'string' },
                minorEa: { type: 'string' }
              }
            : {})
        },
        required: ['type'],
        additionalProperties: operation !== 'render'
      },
      description:
        'Native command array. Every command requires type, never command or operation. To preview a theme switch use [{"type":"rearrangeTheme","theme":"civic","variant":"government"}]. After confirmation, pass the identical commands and previewed baseVersion/baseDigest to transact; re-preview if the saved document changes.'
    };
  }
  // These are unconditional requirements of parseInvocation/the operation handler.
  // Revision controls remain optional at schema level: they depend on format or
  // preview mode and are checked by the same parser and document authority.
  const required =
    fields.includes('documentId') && operation !== 'savetemplate' && operation !== 'render'
      ? ['documentId']
      : [];
  if (operation === 'savetemplate') required.push('name', 'format', 'kind');
  // Model calls state their intended format even when selecting a template.
  // Direct host callers may still derive it from an authoritative template.
  if (operation === 'create') required.push('format');
  if (operation === 'open') required.push('attachmentId');
  if (operation === 'startgeneration' || operation === 'updateoutline') required.push('outline');
  if (operation === 'compose' || operation === 'generatepage') required.push('plan');
  if (['compose', 'transact', 'propose', 'undo', 'redo', 'applybrand'].includes(operation))
    required.push('baseVersion', 'baseDigest');
  if (operation === 'redo') required.push('targetVersion');
  // Model calls must address a stable page so a lost reply cannot advance
  // an implicit next-page cursor. The service retains legacy human callers.
  if (operation === 'generatepage') required.push('generationId', 'pageIndex');
  if (operation === 'transact' || operation === 'propose') required.push('commands');
  if (operation === 'confirm' || operation === 'reject') required.push('proposalId');
  if (operation === 'confirmtemplate') required.push('revisionId', 'purposes');
  if (operation === 'revoketemplate') required.push('revisionId');
  if (operation === 'revokebrand' || operation === 'confirmbrand') required.push('brandId');
  return {
    type: 'object',
    properties: Object.fromEntries(
      fields.map((field) => {
        if (!properties[field]) throw new Error(`office_argument_schema_missing:${field}`);
        return [field, properties[field]];
      })
    ),
    required,
    // Theme-choice render also needs a non-empty title and rejects the
    // documentId-branch fields; parseInvocation enforces the field exclusions.
    ...(operation === 'render'
      ? { anyOf: [{ required: ['documentId'] }, { required: ['theme', 'title'] }] }
      : {}),
    additionalProperties: false
  };
}

const THEME_COMMANDS = new Set([
  'applyTheme',
  'setThemeFonts',
  'setThemeColors',
  'setMasterBackground',
  'rearrangeTheme',
  'setSlideLayout',
  'convertLegacy'
]);

export interface OfficeArguments {
  outline?: unknown;
  generationId?: string;
  pageIndex?: number;
  overwrite?: boolean;
  targetVersion?: number;
  resumeReview?: boolean;
  documentId?: string;
  attachmentId?: string;
  format?: string;
  title?: string;
  theme?: string;
  preflight?: boolean;
  baseVersion?: number;
  baseDigest?: string;
  commands?: string;
  plan?: string;
  proposalId?: string;
  proposalDigest?: string;
  acceptedPatchIndexes?: number[];
  acceptedCommandIndexes?: number[];
  slideId?: string;
  target?: Record<string, unknown>;
  offset?: number;
  contentOffset?: number;
  sourceOffset?: number;
  sourceSearch?: string;
  textSearch?: string;
  formulaDependencies?: boolean;
  template?: { templateId?: string; revisionId?: string; preserveStructure?: boolean };
  kind?: string;
  tag?: string;
  source?: string;
  key?: string;
  name?: string;
  colors?: Record<string, unknown>;
  fonts?: Record<string, unknown>;
  brandId?: string;
  themeId?: string;
  variant?: string;
  revisionId?: string;
  purposes?: { order: number; purpose: string }[];
}

export interface ParsedInvocation {
  operation: Operation;
  args: OfficeArguments;
  /** Raw canonical-able JSON object of the body. */
  fields: Map<string, unknown>;
  partialConfirm: boolean;
  sourcePartialConfirm: boolean;
  commandPartialConfirm: boolean;
  hasThemeCommand: boolean;
  hasReplaceAllCommand: boolean;
  /** Render preview mode flag (theme or commands preview). */
  previewRender: boolean;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseInvocation(
  operation: string,
  body: string,
  options: { allowLegacyCreateReceipt?: boolean } = {}
): ParsedInvocation {
  const typedOperation = operation as ParsedInvocation['operation'];
  if (!(OPERATIONS as readonly string[]).includes(operation)) throw invalidRequest();
  if (body.length === 0) throw invalidRequest();
  if (utf8ByteLength(body) > MAX_OFFICE_CONTROL_BYTES)
    throw new OfficeArgumentError(
      `office: 本次提交超过 ${MAX_OFFICE_CONTROL_BYTES} 字节处理预算，请分批提交；这不是文档页数或工作表数量上限。`
    );
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw invalidRequest();
  }
  if (!isPlainObject(parsed)) throw invalidRequest();
  const allowed = (ALLOWED_FIELDS as Record<string, string>)[operation] ?? '';
  for (const field of Object.keys(parsed)) {
    if (!` ${allowed} `.includes(` ${field} `))
      throw new OfficeArgumentError(
        field === 'operation'
          ? 'office: operation belongs at the top level of the tool call, outside arguments. Remove arguments.operation and keep the top-level operation.'
          : typedOperation === 'compose' && field === 'replaceExisting'
            ? 'office: compose arguments accept only documentId, baseVersion, baseDigest and plan. Put replaceExisting inside plan: {kind:"docx",title:"Report",replaceExisting:true,blocks:[...]}; false appends, true replaces the body.'
            : `office: ${typedOperation} arguments accept only these fields: ${allowed || '(none)'}. Remove other fields.`
      );
  }
  const themeChoicePreview =
    typedOperation === 'render' &&
    typeof parsed['theme'] === 'string' &&
    parsed['theme'].trim() !== '' &&
    typeof parsed['title'] === 'string' &&
    parsed['title'].trim() !== '' &&
    parsed['documentId'] === undefined;
  if (
    allowed.split(' ').includes('documentId') &&
    typedOperation !== 'savetemplate' &&
    !themeChoicePreview &&
    (typeof parsed['documentId'] !== 'string' || parsed['documentId'].trim() === '')
  )
    throw new OfficeArgumentError(
      `office: ${typedOperation} requires arguments.documentId from the document receipt or selection.`
    );
  const args: OfficeArguments = {};
  if (
    typedOperation === 'setdefaults' &&
    typeof parsed['themeId'] === 'string' &&
    OFFICE_THEME_IDS.some((id) => id === parsed['themeId']) &&
    !['pptx', 'docx', 'xlsx'].includes(String(parsed['format']))
  )
    throw new OfficeArgumentError(
      'office: setdefaults with a theme name requires format (docx, xlsx or pptx), or use an exact templateId.'
    );
  if (
    !options.allowLegacyCreateReceipt &&
    typedOperation === 'create' &&
    parsed['template'] === undefined &&
    (typeof parsed['format'] !== 'string' || !isOfficeFormat(parsed['format']))
  )
    throw new OfficeArgumentError(
      'office: create requires an explicit format or a selected template. Use docx for Word, xlsx for spreadsheets or pptx for presentations.'
    );
  if (
    typedOperation === 'capabilities' &&
    parsed['format'] !== undefined &&
    (typeof parsed['format'] !== 'string' || !isOfficeFormat(parsed['format']))
  )
    throw new OfficeArgumentError(
      'office: capabilities format must be a supported document format.'
    );
  // DisallowUnknownFields on the Arguments struct: every field must be one of
  // the declared controls even when the operation lists it.
  const declared = new Set([
    'outline',
    'generationId',
    'pageIndex',
    'overwrite',
    'targetVersion',
    'resumeReview',
    'documentId',
    'attachmentId',
    'format',
    'title',
    'theme',
    'preflight',
    'baseVersion',
    'baseDigest',
    'commands',
    'plan',
    'proposalId',
    'proposalDigest',
    'acceptedPatchIndexes',
    'acceptedCommandIndexes',
    'slideId',
    'target',
    'offset',
    'contentOffset',
    'sourceOffset',
    'sourceSearch',
    'textSearch',
    'formulaDependencies',
    'template',
    'kind',
    'tag',
    'source',
    'key',
    'name',
    'colors',
    'fonts',
    'brandId',
    'themeId',
    'variant',
    'revisionId',
    'purposes'
  ]);
  for (const [field, value] of Object.entries(parsed)) {
    if (!declared.has(field)) throw invalidRequest();
    args[field as keyof OfficeArguments] = value as never;
  }
  if (
    operation === 'create' &&
    args.theme !== undefined &&
    !(
      typeof args.theme === 'string' &&
      ((OFFICE_THEME_IDS as readonly string[]).includes(args.theme) ||
        ['blank', ''].includes(args.theme) ||
        ((args.format === undefined || args.format === 'pptx') &&
          Object.hasOwn(DECK_THEMES, args.theme)))
    )
  )
    throw new OfficeArgumentError(
      'create.theme must be a short theme id: briefing, launch, defense, civic, studio or plain. A catalog key is not a theme id; use template: {templateId} for catalog entries.'
    );
  if (args.overwrite !== undefined && typeof args.overwrite !== 'boolean') throw invalidRequest();
  if (args.resumeReview !== undefined && typeof args.resumeReview !== 'boolean')
    throw invalidRequest();
  if ((args.baseVersion ?? 0) < 0) throw invalidRequest();
  if (
    args.template !== undefined &&
    (!isPlainObject(args.template) ||
      Object.keys(args.template).some(
        (key) => !['templateId', 'revisionId', 'preserveStructure'].includes(key)
      ) ||
      typeof args.template.templateId !== 'string' ||
      !args.template.templateId ||
      (args.template.revisionId !== undefined && typeof args.template.revisionId !== 'string') ||
      (args.template.preserveStructure !== undefined &&
        typeof args.template.preserveStructure !== 'boolean'))
  )
    throw new OfficeArgumentError(
      'office: template requires templateId, optional revisionId and optional boolean preserveStructure.'
    );
  if (args.baseDigest !== undefined && !/^[a-f0-9]{64}$/.test(args.baseDigest))
    throw new OfficeArgumentError(
      `office: baseDigest must be exactly 64 lowercase hexadecimal characters; received ${args.baseDigest.length}. No document change occurred. Copy the complete digest from the latest inspect or successful write receipt without changing its version.`
    );

  const sourcePartialConfirm = Object.prototype.hasOwnProperty.call(parsed, 'acceptedPatchIndexes');
  const commandPartialConfirm = Object.prototype.hasOwnProperty.call(
    parsed,
    'acceptedCommandIndexes'
  );
  const partialConfirm = sourcePartialConfirm || commandPartialConfirm;
  if (partialConfirm) {
    const indexes = commandPartialConfirm
      ? (args.acceptedCommandIndexes ?? [])
      : (args.acceptedPatchIndexes ?? []);
    if (
      (sourcePartialConfirm && commandPartialConfirm) ||
      operation !== 'confirm' ||
      indexes.length === 0 ||
      (args.baseVersion ?? 0) < 1 ||
      (args.baseDigest?.length ?? 0) !== 64 ||
      (args.proposalDigest?.length ?? 0) !== 64
    )
      throw invalidRequest();
    for (const index of indexes) {
      if (!Number.isSafeInteger(index) || index < 0) throw invalidRequest();
    }
  }

  // Command typing accepts the RawMessage dual form: a native JSON array or
  // a JSON string carrying the array (decoded once).
  const commandList = (raw: unknown): unknown[] | null => {
    let list: unknown;
    if (typeof raw === 'string') {
      try {
        list = JSON.parse(raw);
      } catch {
        return null;
      }
    } else list = raw;
    if (!Array.isArray(list)) return null;
    return list;
  };
  const commandTypes = new Set<string>();
  const rawCommands = commandList(args.commands);
  if (Object.prototype.hasOwnProperty.call(parsed, 'commands') && rawCommands === null)
    throw new OfficeArgumentError(
      'office: commands must be a JSON array of command objects. Pass the array directly to avoid double escaping; a legacy string must decode to a valid JSON array.'
    );
  if (rawCommands !== null) {
    if (rawCommands.length < 1)
      throw new OfficeArgumentError('office: commands must contain at least one edit.');
    for (const [index, item] of rawCommands.entries()) {
      if (!isPlainObject(item) || typeof item['type'] !== 'string' || !item['type'])
        throw new OfficeArgumentError(
          `office: commands[${index}].type is required. Use {"type":"rearrangeTheme","theme":"civic"}, not "command" or "operation". Correct the rejected call; no preview or edit has been produced.`
        );
      commandTypes.add(item['type']);
    }
  }
  const hasThemeCommand =
    operation === 'transact' && [...THEME_COMMANDS].some((theme) => commandTypes.has(theme));
  const hasReplaceAllCommand =
    (operation === 'transact' || operation === 'propose') && commandTypes.has('replaceAllText');

  /** Preview commands must be theme-only, 1–16 entries (legacy rule). */
  function commandsOnlyThemeMutations(raw: unknown): boolean {
    let list: unknown = raw;
    if (typeof raw === 'string') {
      try {
        list = JSON.parse(raw);
      } catch {
        return false;
      }
    }
    if (!Array.isArray(list) || list.length < 1 || list.length > 16) return false;
    return list.every(
      (item) =>
        isPlainObject(item) && typeof item['type'] === 'string' && THEME_COMMANDS.has(item['type'])
    );
  }

  if (operation === 'export' && Object.prototype.hasOwnProperty.call(parsed, 'targetVersion')) {
    if (args.targetVersion === undefined || args.targetVersion < 1) throw invalidRequest();
  }
  if (operation === 'redo') {
    if (!Number.isSafeInteger(args.targetVersion) || (args.targetVersion as number) < 1)
      throw invalidRequest();
  }

  if (operation === 'inspect') {
    for (const field of ['offset', 'contentOffset', 'sourceOffset'] as const) {
      if (
        Object.prototype.hasOwnProperty.call(parsed, field) &&
        (!Number.isSafeInteger(args[field]) || (args[field] as number) < 0)
      )
        throw invalidRequest();
    }
    for (const field of ['sourceSearch', 'textSearch'] as const) {
      if (
        Object.prototype.hasOwnProperty.call(parsed, field) &&
        (typeof args[field] !== 'string' || args[field] === '' || [...args[field]].length > 256)
      )
        throw invalidRequest();
    }
    if (
      parsed['sourceSearch'] !== undefined &&
      (args.sourceOffset !== undefined ||
        args.target !== undefined ||
        args.textSearch !== undefined)
    )
      throw invalidRequest();
    if (
      parsed['textSearch'] !== undefined &&
      (args.sourceOffset !== undefined ||
        args.offset !== undefined ||
        args.contentOffset !== undefined ||
        args.formulaDependencies !== undefined)
    )
      throw invalidRequest();
    if (
      Object.prototype.hasOwnProperty.call(parsed, 'formulaDependencies') &&
      (args.formulaDependencies !== true ||
        !isPlainObject(args.target) ||
        typeof args.target['sheetId'] !== 'string' ||
        typeof args.target['cell'] !== 'string')
    )
      throw invalidRequest();
  }

  const hasPreviewCommands = Object.prototype.hasOwnProperty.call(parsed, 'commands');
  const hasPreviewTheme = Object.prototype.hasOwnProperty.call(parsed, 'theme');
  const hasRenderDocument = Object.prototype.hasOwnProperty.call(parsed, 'documentId');
  const themeChoice =
    operation === 'render' && !hasRenderDocument && hasPreviewTheme && !hasPreviewCommands;
  const previewRender =
    operation === 'render' && hasRenderDocument && (args.theme !== undefined || hasPreviewCommands);
  if (themeChoice) {
    if (!args.theme?.trim() || !args.title?.trim()) throw invalidRequest();
    if (args.format !== undefined && args.format !== 'pptx')
      throw new OfficeArgumentError('选主题的预览只提供演示文稿。');
    for (const field of [
      'slideId',
      'target',
      'targetVersion',
      'preflight',
      'baseVersion',
      'baseDigest'
    ]) {
      if (Object.prototype.hasOwnProperty.call(parsed, field))
        throw new OfficeArgumentError(
          `主题封面预览不接受 ${field}；只传 theme、title 和可选 variant。`
        );
    }
  }
  if (operation === 'render' && Object.prototype.hasOwnProperty.call(parsed, 'targetVersion')) {
    if (!args.targetVersion || args.targetVersion < 1 || previewRender) throw invalidRequest();
  }
  if (operation === 'render' && hasPreviewCommands && hasPreviewTheme) {
    // Both preview controls together are ambiguous and rejected (legacy rule).
    throw invalidRequest();
  }
  if (previewRender) {
    if ((args.baseVersion ?? 0) < 1 || (args.baseDigest?.length ?? 0) !== 64)
      throw invalidRequest();
    if (hasPreviewCommands && !commandsOnlyThemeMutations(args.commands))
      throw new OfficeArgumentError(
        `office: render commands must contain 1–16 theme commands (${[...THEME_COMMANDS].join(', ')}). Content edits require transact. A failed render is not a preview or confirmation.`
      );
    const hasPreflight = Object.prototype.hasOwnProperty.call(parsed, 'preflight');
    const hasSlideId = Object.prototype.hasOwnProperty.call(parsed, 'slideId');
    if (hasPreflight && (args.preflight !== true || hasSlideId)) throw invalidRequest();
    const required = hasPreviewCommands ? ['commands'] : ['theme'];
    if (!hasPreflight) required.push('slideId');
    for (const field of ['baseVersion', 'baseDigest', ...required]) {
      if (
        !Object.prototype.hasOwnProperty.call(parsed, field) ||
        parsed[field as keyof typeof parsed] === null
      )
        throw invalidRequest();
    }
  } else if (operation === 'render' && !themeChoice) {
    const pinned =
      Object.prototype.hasOwnProperty.call(parsed, 'baseVersion') ||
      Object.prototype.hasOwnProperty.call(parsed, 'baseDigest');
    if (pinned && ((args.baseVersion ?? 0) < 1 || !args.baseDigest))
      throw new OfficeArgumentError('固定版本预览需要同时传入 baseVersion 和完整 baseDigest。');
    for (const field of ['theme', 'commands', 'preflight', 'title', 'format', 'variant']) {
      if (Object.prototype.hasOwnProperty.call(parsed, field))
        throw new OfficeArgumentError(
          `普通文档预览不接受 ${field}。使用 documentId 和可选 slideId/target；固定修订时同时传入 baseVersion/baseDigest。`
        );
    }
  }

  if (
    (hasThemeCommand || hasReplaceAllCommand) &&
    (parsed['baseVersion'] !== undefined || parsed['baseDigest'] !== undefined)
  ) {
    const hasVersion = Object.prototype.hasOwnProperty.call(parsed, 'baseVersion');
    const hasDigest = Object.prototype.hasOwnProperty.call(parsed, 'baseDigest');
    if (hasVersion !== hasDigest || (hasReplaceAllCommand && !hasVersion)) throw invalidRequest();
    if ((args.baseVersion ?? 0) < 1 || (args.baseDigest?.length ?? 0) !== 64)
      throw invalidRequest();
  }

  if (typedOperation === 'startgeneration') {
    // Validate input-only design rules before approval. Existing slide IDs are
    // still checked inside the authorized document transaction, never inferred.
    try {
      const outline: unknown =
        typeof args.outline === 'string' ? JSON.parse(args.outline) : args.outline;
      if (!isPlainObject(outline)) throw new Error('outline must be an object');
      validateOutline(outline as unknown as GenerationOutline);
    } catch (error) {
      throw new OfficeArgumentError(error instanceof Error ? error.message : 'invalid outline');
    }
  }

  return {
    operation: typedOperation,
    args,
    fields: new Map(Object.entries(parsed)),
    partialConfirm,
    sourcePartialConfirm,
    commandPartialConfirm,
    hasThemeCommand,
    hasReplaceAllCommand,
    previewRender
  };
}

/** Legacy request digest: sha256(operation 0x00 canonical(args)). */
export function requestDigest(operation: string, args: OfficeArguments): string {
  return sha256Hex(`${operation}\u0000${JSON.stringify(sortObject(args))}`);
}

function sortObject(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(sortObject);
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => [k, sortObject(v)]);
  return Object.fromEntries(entries);
}

export function assertFieldPresent(parsed: Map<string, unknown>, field: string): void {
  if (!parsed.has(field) || parsed.get(field) === null) throw invalidRequest();
}

export function assertAbsentOrNull(parsed: Map<string, unknown>, field: string): void {
  if (parsed.has(field) && parsed.get(field) === null) throw invalidRequest();
}
