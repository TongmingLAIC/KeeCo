import { isPicturePlacement } from './picture.js';
import { DRAWING_KINDS, isCanvasHeadline, validateDrawing } from './drawing.js';
import {
  OFFICE_CHART_KINDS,
  validateTableCells,
  OfficeError,
  type DocumentCommand,
  type OfficeChartSeries
} from './protocol.js';
import { assertOfficeControlBudget } from './resource-budget.js';
import { isDeckTheme, isSlideLayout, SLIDE_LAYOUTS } from './templates.js';
import { isOfficeThemeId, OFFICE_THEME_IDS } from './theme-ids.js';
import { isThemeVariant } from './theme-variants.js';
import { THEME_LAYOUTS } from './theme-package.js';

const fields: Record<DocumentCommand['type'], string[]> = {
  replaceText: ['elementId', 'paragraphId', 'expectedText', 'text', 'allowOverflow'],
  replaceAllText: [
    'find',
    'replacement',
    'expectedMatches',
    'slideId',
    'elementId',
    'allowOverflow'
  ],
  setTextBody: ['elementId', 'paragraphs', 'stylePolicy', 'expectedText', 'allowOverflow'],
  replaceTextRange: [
    'elementId',
    'paragraphId',
    'range',
    'expectedText',
    'text',
    'stylePolicy',
    'allowOverflow'
  ],
  setSoftBreak: ['elementId', 'paragraphId', 'offset', 'expectedText', 'action'],
  setTextRangeStyle: [
    'elementId',
    'range',
    'expectedText',
    'baseline',
    'fontSizePt',
    'textColor',
    'highlightColor',
    'characterSpacingPt',
    'bold',
    'italic',
    'underline',
    'strike',
    'fontLatin',
    'fontEa'
  ],
  setNotes: ['slideId', 'text'],
  insertSlide: ['clientRef', 'title', 'afterSlideId', 'theme', 'layout', 'bullets', 'headline'],
  duplicateSlide: ['sourceSlideId', 'titleElementId', 'bodyElementId', 'afterSlideId', 'clientRef'],
  moveSlide: ['slideId', 'afterSlideId'],
  deleteSlide: ['slideId'],
  insertImage: [
    'picture',
    'slideId',
    'clientRef',
    'assetId',
    'name',
    'requirePlaceholder',
    'xEmu',
    'yEmu',
    'cxEmu',
    'cyEmu'
  ],
  insertChart: [
    'sharePlaceholder',
    'slideId',
    'clientRef',
    'chartType',
    'highlightCategory',
    'title',
    'showLegend',
    'categories',
    'series',
    'xEmu',
    'yEmu',
    'cxEmu',
    'cyEmu'
  ],
  setChartData: [
    'elementId',
    'chartType',
    'highlightCategory',
    'title',
    'showLegend',
    'categories',
    'series'
  ],
  setTransform: ['elementId', 'xEmu', 'yEmu', 'cxEmu', 'cyEmu', 'rotationDeg', 'flipH', 'flipV'],
  setPictureLum: ['elementId', 'brightness', 'contrast'],
  setShapePreset: ['elementId', 'preset'],
  setPictureTransparency: ['elementId', 'transparency'],
  setPictureGrayscale: ['elementId', 'grayscale'],
  duplicateElement: ['elementId', 'clientRef', 'name', 'xEmu', 'yEmu', 'cxEmu', 'cyEmu'],
  insertTableRow: ['elementId', 'row', 'sourceRow'],
  deleteTableRow: ['elementId', 'row'],
  insertTableColumn: ['elementId', 'column', 'sourceColumn'],
  deleteTableColumn: ['elementId', 'column'],
  setTableCell: ['elementId', 'row', 'column', 'text'],
  setTableCellAnchor: ['elementId', 'row', 'column', 'anchor'],
  setTableColumnWidth: ['elementId', 'column', 'widthEmu'],
  setTableRowHeight: ['elementId', 'row', 'heightEmu'],
  setTableCellFill: ['elementId', 'row', 'column', 'fillColor'],
  setTableStyle: [
    'elementId',
    'styleId',
    'firstRow',
    'lastRow',
    'firstColumn',
    'lastColumn',
    'bandColumn',
    'bandRow'
  ],
  setElementHyperlink: ['elementId', 'url'],
  setPictureCrop: ['elementId', 'crop'],
  setTextColumns: ['elementId', 'count', 'spacingEmu'],
  setTextDirection: ['elementId', 'direction'],
  setElementStyle: [
    'elementId',
    'fillColor',
    'fillTransparency',
    'lineColor',
    'lineWidthPt',
    'lineDash',
    'lineStartArrow',
    'lineEndArrow',
    'lineTransparency',
    'glow',
    'highlightColor',
    'textColor',
    'fontSizePt',
    'characterSpacingPt',
    'baseline',
    'bold',
    'italic',
    'underline',
    'strike',
    'align',
    'fontLatin',
    'fontEa',
    'textAnchor',
    'shadow',
    'softEdgePt',
    'textInsets',
    'autoFit'
  ],
  setParagraphProps: [
    'elementId',
    'paragraphId',
    'align',
    'lineSpacingPercent',
    'spaceBeforePt',
    'spaceAfterPt',
    'indentLevel',
    'bullet',
    'bulletChar',
    'bulletColor',
    'bulletNumberType'
  ],
  insertTable: [
    'sharePlaceholder',
    'slideId',
    'clientRef',
    'rows',
    'columns',
    'cells',
    'xEmu',
    'yEmu',
    'cxEmu',
    'cyEmu'
  ],
  applyTheme: ['theme'],
  insertDrawing: ['slideId', 'layers'],
  insertTextBox: ['slideId', 'clientRef', 'text', 'xEmu', 'yEmu', 'cxEmu', 'cyEmu', 'direction'],
  deleteElement: ['elementId'],
  setElementOrder: ['elementId', 'order'],
  groupElements: ['slideId', 'elementIds', 'name'],
  ungroupElement: ['elementId'],
  setThemeColors: ['colors'],
  setThemeFonts: ['majorLatin', 'majorEa', 'minorLatin', 'minorEa'],
  setMasterBackground: ['color'],
  setSlideSize: ['size'],
  setSlideHidden: ['slideId', 'hidden'],
  setSlideBackground: ['slideId', 'color'],
  setSlideFooter: ['slideId', 'text'],
  setSlideNumber: ['slideId', 'show'],
  setSlideTransition: ['slideId', 'effect', 'durationMs'],
  setBrandMark: ['assetId'],
  setSlideLayout: ['slideId', 'layout'],
  rearrangeTheme: ['theme', 'variant'],
  convertLegacy: []
};
const styleFields = [
  'highlightColor',
  'characterSpacingPt',
  'baseline',
  'fillColor',
  'fillTransparency',
  'lineColor',
  'lineWidthPt',
  'lineDash',
  'lineStartArrow',
  'lineEndArrow',
  'lineTransparency',
  'glow',
  'textColor',
  'fontSizePt',
  'bold',
  'italic',
  'underline',
  'strike',
  'align',
  'fontLatin',
  'fontEa',
  'textAnchor',
  'shadow',
  'softEdgePt',
  'textInsets',
  'autoFit'
];
const paragraphFields = [
  'align',
  'lineSpacingPercent',
  'spaceBeforePt',
  'spaceAfterPt',
  'indentLevel',
  'bullet',
  'bulletChar',
  'bulletColor',
  'bulletNumberType'
];
const optional = new Set([
  'durationMs',
  'picture',
  'sourceRow',
  'sourceColumn',
  'sharePlaceholder',
  'cells',
  'paragraphId',
  'title',
  'showLegend',
  'titleElementId',
  'bodyElementId',
  'afterSlideId',
  'name',
  'requirePlaceholder',
  'theme',
  'layout',
  'headline',
  'highlightCategory',
  'variant',
  'bullets',
  'colors',
  'majorLatin',
  'majorEa',
  'minorLatin',
  'minorEa',
  'stylePolicy',
  'allowOverflow',
  'rotationDeg',
  'flipH',
  'flipV',
  'vert',
  'styleId',
  'firstRow',
  'lastRow',
  'firstColumn',
  'lastColumn',
  'bandColumn',
  'bandRow',
  'spacingEmu',
  'direction',
  ...styleFields,
  ...paragraphFields
]);
const hex = (value: unknown): value is string =>
  typeof value === 'string' && /^#[a-f0-9]{6}$/i.test(value);
const TABLE_STYLE_FLAGS = new Set([
  'firstRow',
  'lastRow',
  'firstColumn',
  'lastColumn',
  'bandColumn',
  'bandRow'
]);
// The control characters are the thing being detected: untrusted command
// strings must not carry them, so the regexes are intentional
// (no-control-regex is suppressed locally, not by weakening the check).
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/u;
const SURROGATES = /[\uD800-\uDFFF]/u;
const text = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.length <= 200_000 &&
  !CONTROL_CHARS.test(value) &&
  !SURROGATES.test(value);
const integer = (value: unknown): value is number =>
  Number.isSafeInteger(value) && Math.abs(value as number) <= 2147483647;
const finite = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);
export function commandArgumentNames(type: DocumentCommand['type']) {
  return fields[type].filter((field) => field !== 'allowOverflow');
}

function rejectArguments(path: string, reason = 'fields are missing or unsupported'): never {
  throw new OfficeError(
    'operationInvalid',
    `invalid arguments: ${path}: ${reason}. Supply correct parameters before retrying.`
  );
}

export function validateCommands(value: unknown): asserts value is DocumentCommand[] {
  if (!Array.isArray(value) || value.length < 1)
    rejectArguments('commands', 'expected a non-empty command array');
  assertOfficeControlBudget(value);
  const refs = new Set<string>();
  for (let index = 0; index < value.length; index += 1) {
    const command = value[index];
    const invalid = (reason = 'fields are missing or unsupported'): never =>
      rejectArguments(`commands[${index}]`, reason);
    if (!command || typeof command !== 'object') invalid('expected a command object with type');
    if (!Object.hasOwn(fields, command.type))
      invalid(
        `unsupported PPTX command type. Supported: ${Object.keys(fields).join(', ')}. To replace a text box use {type:"setTextBody",elementId:"<inspect elementId>",paragraphs:[{runs:[{text:"..."}]}]}`
      );
    const allowed = fields[command.type as DocumentCommand['type']];
    const unexpected = Object.keys(command).filter(
      (key) => key !== 'type' && !allowed.includes(key)
    );
    if (unexpected.length > 0) {
      const named = unexpected.filter((key) => /^[A-Za-z][A-Za-z0-9]{0,40}$/.test(key));
      invalid(
        named.length > 0
          ? `${String(command.type)} does not accept ${named.map((key) => `"${key}"`).join(', ')}. Allowed fields: ${allowed.join(', ')}`
          : 'fields are missing or unsupported'
      );
    }
    if ('allowOverflow' in command && command.allowOverflow !== true)
      invalid('allowOverflow accepts only the literal true');
    for (const field of allowed) {
      const item = command[field];
      if (item === undefined && optional.has(field)) continue;
      if (
        command.type === 'setTextBody' &&
        field === 'expectedText' &&
        command.stylePolicy !== 'preserveRuns' &&
        item === undefined
      )
        continue;
      // This command validates baseline below as an optional style patch.
      // Omitting it must preserve existing superscript/subscript formatting.
      if (command.type === 'setTextRangeStyle' && field === 'baseline') continue;
      if (
        command.type === 'replaceAllText' &&
        ['slideId', 'elementId'].includes(field) &&
        item === undefined
      )
        continue;
      if (
        (command.type === 'duplicateElement' ||
          command.type === 'insertImage' ||
          command.type === 'insertChart' ||
          command.type === 'insertTable') &&
        ['xEmu', 'yEmu', 'cxEmu', 'cyEmu'].includes(field) &&
        item === undefined
      )
        continue;
      if (item === undefined)
        invalid(`${command.type} requires field ${field}; allowed fields: ${allowed.join(', ')}`);
      if (field === 'picture') {
        if (!isPicturePlacement(item) || command.xEmu === undefined)
          invalid('picture requires cover or contain and an explicit frame');
        continue;
      }
      if (field === 'headline') {
        if (command.layout !== 'canvas' || !isCanvasHeadline(item))
          invalid('headline requires a valid canvas title frame and point size');
        continue;
      }
      if (field === 'layers') {
        validateDrawing(item);
        continue;
      }
      if (field === 'requirePlaceholder' || field === 'sharePlaceholder') {
        if (item !== undefined && typeof item !== 'boolean') invalid();
        continue;
      }
      if (field === 'showLegend') {
        if (typeof item !== 'boolean') invalid('showLegend must be a boolean');
        continue;
      }
      if (field === 'vert') {
        if (!['vert', 'vert270', 'eaVert'].includes(item as string))
          invalid('vert must be vert, vert270 or eaVert');
        continue;
      }
      if (field === 'elementIds') {
        if (
          !Array.isArray(item) ||
          item.length < 2 ||
          item.length > 1024 ||
          item.some((id) => typeof id !== 'string' || !id || id.length > 128) ||
          new Set(item).size !== item.length
        )
          invalid('elementIds must list two or more unique element ids');
        continue;
      }
      if (
        ['paragraphs', 'range', 'bullets', 'colors', 'categories', 'series', 'cells'].includes(
          field
        )
      )
        continue;
      // setPictureCrop's crop object is range-checked in its own branch below.
      if (field === 'crop') continue;
      if (field === 'expectedMatches') {
        if (!integer(item) || item < 1) invalid();
        continue;
      }
      if (styleFields.includes(field)) continue;
      if (paragraphFields.includes(field)) continue;
      // setTransform orientation fields are typed and range-checked below.
      if (field === 'rotationDeg' || field === 'flipH' || field === 'flipV') continue;
      // setPictureLum/setPictureTransparency numbers are range-checked below.
      if (field === 'brightness' || field === 'contrast' || field === 'transparency') {
        if (!finite(item)) invalid();
        continue;
      }
      if (field === 'grayscale') {
        if (typeof item !== 'boolean') invalid('grayscale must be a boolean');
        continue;
      }
      // Boolean opt-out; the literal-true requirement is checked above.
      if (field === 'allowOverflow') continue;
      if (field === 'hidden') {
        if (typeof item !== 'boolean') invalid('hidden must be a boolean');
        continue;
      }
      if (field === 'show') {
        if (typeof item !== 'boolean') invalid('show must be a boolean');
        continue;
      }
      if (command.type === 'setTableStyle' && TABLE_STYLE_FLAGS.has(field)) {
        if (typeof item !== 'boolean') invalid(`${field} must be a boolean`);
        continue;
      }
      if (
        [
          'xEmu',
          'yEmu',
          'cxEmu',
          'cyEmu',
          'row',
          'sourceRow',
          'column',
          'sourceColumn',
          'offset',
          'rows',
          'columns',
          'widthEmu',
          'heightEmu',
          'durationMs',
          'count',
          'spacingEmu'
        ].includes(field)
      ) {
        if (
          !integer(item) ||
          (['cxEmu', 'cyEmu', 'row', 'sourceRow', 'column', 'sourceColumn'].includes(field) &&
            item < 0)
        )
          invalid();
      } else if (!text(item)) invalid();
      if (
        [
          'elementId',
          'slideId',
          'sourceSlideId',
          'titleElementId',
          'bodyElementId',
          'clientRef',
          'afterSlideId',
          'paragraphId',
          'assetId'
        ].includes(field) &&
        (typeof item !== 'string' || !item || item.length > 128)
      )
        invalid();
    }
    if (command.clientRef) {
      if (refs.has(command.clientRef)) invalid();
      refs.add(command.clientRef);
    }
    if (command.type === 'duplicateElement') {
      const frame = [command.xEmu, command.yEmu, command.cxEmu, command.cyEmu];
      if (
        frame.some((value) => value !== undefined) &&
        (!frame.every(integer) || command.cxEmu <= 0 || command.cyEmu <= 0)
      )
        invalid(
          'duplicateElement requires a complete positive-size frame when positioning the copy'
        );
      if (command.name !== undefined && !command.name.trim()) invalid('name must be nonempty');
    }
    if (command.type === 'insertSlide') {
      if (
        command.theme !== undefined &&
        !isDeckTheme(command.theme) &&
        !isOfficeThemeId(command.theme)
      )
        invalid();
      if (command.layout !== undefined && !isSlideLayout(command.layout)) {
        invalid(`insertSlide layout must be one of ${SLIDE_LAYOUTS.join(', ')}`);
      }
      if (command.bullets !== undefined) {
        if (
          !Array.isArray(command.bullets) ||
          command.bullets.some((line: unknown) => !text(line))
        ) {
          invalid('insertSlide bullets must be an array of plain text strings');
        }
      }
    }
    if (command.type === 'applyTheme' && !isDeckTheme(command.theme)) invalid();
    if (command.type === 'setThemeColors') {
      const colors = command.colors;
      if (!colors || typeof colors !== 'object' || Array.isArray(colors)) invalid();
      const slots = [
        'ink',
        'accent',
        'paper',
        'soft',
        'muted',
        'accent3',
        'accent4',
        'accent5',
        'accent6'
      ];
      if (
        !Object.keys(colors).every((key) => slots.includes(key)) ||
        !slots.some((key) => colors[key as keyof typeof colors] !== undefined)
      )
        invalid();
      for (const value of Object.values(colors)) if (value !== undefined && !hex(value)) invalid();
    }
    if (
      command.type === 'setSlideLayout' &&
      !THEME_LAYOUTS.includes(command.layout as (typeof THEME_LAYOUTS)[number])
    )
      invalid(`setSlideLayout layout must be one of ${THEME_LAYOUTS.join(', ')}`);
    if (command.type === 'rearrangeTheme' && !isOfficeThemeId(command.theme))
      invalid(`rearrangeTheme theme must be one of ${OFFICE_THEME_IDS.join(', ')}`);
    if (
      command.type === 'rearrangeTheme' &&
      command.variant !== undefined &&
      !isThemeVariant(command.theme, command.variant)
    )
      invalid('rearrangeTheme variant must belong to the chosen theme');
    if (command.type === 'setThemeFonts') {
      if (
        !['majorLatin', 'majorEa', 'minorLatin', 'minorEa'].some(
          (key) => command[key as keyof typeof command] !== undefined
        )
      )
        invalid();
      for (const key of ['majorLatin', 'majorEa', 'minorLatin', 'minorEa']) {
        const value = command[key as keyof typeof command];
        if (
          value !== undefined &&
          (typeof value !== 'string' ||
            value.length > 64 ||
            /["'<>\]]/.test(value) ||
            !value.trim())
        )
          invalid();
      }
    }
    if (
      (command.type === 'setMasterBackground' || command.type === 'setSlideBackground') &&
      !(command.color === 'transparent' || command.color === 'inherit' || hex(command.color))
    )
      invalid();
    if (command.type === 'setSlideFooter') {
      if (typeof command.text !== 'string' || command.text.length > 1024)
        invalid('text must be a string of at most 1024 characters');
    }
    if (command.type === 'setSlideTransition') {
      if (
        !['none', 'fade', 'push', 'wipe', 'cover', 'zoom', 'flip', 'cut'].includes(command.effect)
      )
        invalid('effect must be one of none, fade, push, wipe, cover, zoom, flip or cut');
      if (
        command.durationMs !== undefined &&
        (!integer(command.durationMs) || command.durationMs < 0 || command.durationMs > 60000)
      )
        invalid('durationMs must be an integer between 0 and 60000');
    }
    if (command.type === 'setElementHyperlink') {
      // Empty clears the link; otherwise require an http(s) or mailto target.
      if (command.url !== '' && !/^(https?:\/\/|mailto:)\S+$/i.test(command.url))
        invalid('url must be an http(s):// or mailto: address, or empty to remove');
      if (command.url.length > 2048) invalid('url is too long');
    }
    if (command.type === 'setTextDirection') {
      if (!['horz', 'vert', 'vert270', 'eaVert'].includes(command.direction))
        invalid('direction must be horz, vert, vert270 or eaVert');
    }
    if (
      command.type === 'insertTextBox' &&
      command.direction !== undefined &&
      !['vert', 'vert270', 'eaVert'].includes(command.direction)
    )
      invalid('direction must be vert, vert270 or eaVert');
    if (command.type === 'setTextColumns') {
      if (!integer(command.count) || command.count < 1 || command.count > 16)
        invalid('count must be an integer from 1 to 16');
      if (
        command.spacingEmu !== undefined &&
        (!integer(command.spacingEmu) || command.spacingEmu < 0 || command.spacingEmu > 914400)
      )
        invalid('spacingEmu must be an integer from 0 to 914400');
    }
    if (command.type === 'setPictureCrop') {
      const crop = command.crop as Record<string, unknown> | undefined;
      const sides = ['left', 'top', 'right', 'bottom'];
      if (
        typeof crop !== 'object' ||
        crop === null ||
        Object.keys(crop).length !== sides.length ||
        sides.some((side) => !(side in crop))
      )
        invalid('crop requires exactly left, top, right and bottom');
      for (const side of sides) {
        const value = crop![side];
        if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 99)
          invalid('crop insets must be percentages from 0 to 99');
      }
      // Each axis must leave at least one percent of the source visible.
      if ((crop!.left as number) + (crop!.right as number) >= 100)
        invalid('left plus right crop must leave at least 1 percent visible');
      if ((crop!.top as number) + (crop!.bottom as number) >= 100)
        invalid('top plus bottom crop must leave at least 1 percent visible');
    }
    if (
      command.type === 'setSlideSize' &&
      command.size !== 'standard' &&
      command.size !== 'widescreen'
    )
      invalid();
    if (
      command.type === 'setElementOrder' &&
      !['forward', 'backward', 'front', 'back'].includes(command.order)
    )
      invalid();
    if (
      command.type === 'setTableCellFill' &&
      !(command.fillColor === 'none' || hex(command.fillColor))
    )
      invalid();
    if (command.type === 'setTableStyle') {
      const keys = [
        'styleId',
        'firstRow',
        'lastRow',
        'firstColumn',
        'lastColumn',
        'bandColumn',
        'bandRow'
      ] as const;
      // A style command must change at least one field beyond the target element.
      if (keys.every((key) => command[key] === undefined)) invalid();
      // A style GUID is a braced 8-4-4-4-12 hex string.
      if (
        command.styleId !== undefined &&
        !/^\{[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}\}$/.test(
          command.styleId
        )
      )
        invalid();
    }
    if (
      command.type === 'setTableCellAnchor' &&
      !['top', 'center', 'bottom'].includes(command.anchor)
    )
      invalid();
    if (command.type === 'setElementStyle') {
      if (
        command.highlightColor !== undefined &&
        command.highlightColor !== 'transparent' &&
        !hex(command.highlightColor)
      )
        invalid();
      if (
        command.characterSpacingPt !== undefined &&
        (!Number.isFinite(command.characterSpacingPt) ||
          command.characterSpacingPt < -20 ||
          command.characterSpacingPt > 100)
      )
        invalid();
      if (
        command.baseline !== undefined &&
        (!Number.isInteger(command.baseline) ||
          command.baseline < -100000 ||
          command.baseline > 100000)
      )
        invalid();
      if (!styleFields.some((key) => command[key] !== undefined)) invalid();
      for (const key of ['fillColor', 'textColor']) {
        if (
          command[key] !== undefined &&
          !(key === 'fillColor' && command[key] === 'transparent') &&
          // Empty textColor removes the explicit fill so the run inherits the
          // placeholder/master colour again (mirrors fontLatin/fontEa "").
          !(key === 'textColor' && command[key] === '') &&
          (typeof command[key] !== 'string' || !/^#[a-f0-9]{6}$/i.test(command[key]))
        )
          invalid();
      }
      if (
        command.lineColor !== undefined &&
        // 'none' removes the line; otherwise a #rrggbb colour.
        command.lineColor !== 'none' &&
        (typeof command.lineColor !== 'string' || !/^#[a-f0-9]{6}$/i.test(command.lineColor))
      )
        invalid();
      if (
        command.fillTransparency !== undefined &&
        (!Number.isFinite(command.fillTransparency) ||
          command.fillTransparency < 0 ||
          command.fillTransparency > 100)
      )
        invalid();
      if (
        command.lineWidthPt !== undefined &&
        (!Number.isFinite(command.lineWidthPt) ||
          command.lineWidthPt < 0.25 ||
          command.lineWidthPt > 20)
      )
        invalid();
      if (
        command.lineDash !== undefined &&
        ![
          'solid',
          'dash',
          'dot',
          'sysDash',
          'sysDot',
          'sysDashDot',
          'sysDashDotDot',
          'lgDash',
          'lgDashDot',
          'lgDashDotDot'
        ].includes(command.lineDash)
      )
        invalid();
      if (
        command.lineTransparency !== undefined &&
        (!Number.isFinite(command.lineTransparency) ||
          command.lineTransparency < 0 ||
          command.lineTransparency > 100)
      )
        invalid();
      if (
        command.fontSizePt !== undefined &&
        (!Number.isFinite(command.fontSizePt) || command.fontSizePt < 1 || command.fontSizePt > 400)
      )
        invalid();
      if (
        [
          'bold',
          'italic',
          'underline',
          'strike',
          'shadow',
          'lineStartArrow',
          'lineEndArrow',
          'glow'
        ].some((key) => command[key] !== undefined && typeof command[key] !== 'boolean')
      )
        invalid();
      if (command.align !== undefined && !['left', 'center', 'right'].includes(command.align))
        invalid();
      if (
        command.textAnchor !== undefined &&
        !['top', 'center', 'bottom'].includes(command.textAnchor)
      )
        invalid();
      if (
        command.softEdgePt !== undefined &&
        (!Number.isFinite(command.softEdgePt) || command.softEdgePt < 0 || command.softEdgePt > 100)
      )
        invalid();
      if (
        command.autoFit !== undefined &&
        !['none', 'shrinkText', 'resizeShape'].includes(command.autoFit)
      )
        invalid();
      for (const key of ['fontLatin', 'fontEa']) {
        const value = command[key];
        // Empty string resets the explicit typeface so the theme font applies again.
        if (
          value !== undefined &&
          (typeof value !== 'string' ||
            value.length > 64 ||
            (value !== '' && (/["'<>[\]]/.test(value) || !value.trim())))
        )
          invalid();
      }
      if (command.textInsets !== undefined) {
        const insets = command.textInsets as Record<string, unknown>;
        const sides = ['left', 'right', 'top', 'bottom'];
        if (
          typeof insets !== 'object' ||
          insets === null ||
          Object.keys(insets).some((key) => !sides.includes(key)) ||
          !sides.some((key) => insets[key] !== undefined)
        )
          invalid();
        for (const key of sides) {
          const value = insets[key];
          if (
            value !== undefined &&
            (!integer(value) || (value as number) < 0 || (value as number) > 914400)
          )
            invalid();
        }
      }
    }
    if (command.type === 'setParagraphProps') {
      if (!paragraphFields.some((key) => command[key] !== undefined)) invalid();
      if (
        command.align !== undefined &&
        !['left', 'center', 'right', 'justify', 'distribute'].includes(command.align)
      )
        invalid();
      for (const key of ['lineSpacingPercent']) {
        if (
          command[key] !== undefined &&
          (!finite(command[key]) || command[key] < 10 || command[key] > 1000)
        )
          invalid();
      }
      for (const key of ['spaceBeforePt', 'spaceAfterPt']) {
        if (
          command[key] !== undefined &&
          (!finite(command[key]) || command[key] < 0 || command[key] > 500)
        )
          invalid();
      }
      if (
        command.indentLevel !== undefined &&
        (!integer(command.indentLevel) || command.indentLevel < 0 || command.indentLevel > 8)
      )
        invalid();
      if (command.bullet !== undefined && !['none', 'char', 'number'].includes(command.bullet))
        invalid();
      if (
        command.bulletChar !== undefined &&
        (typeof command.bulletChar !== 'string' || [...command.bulletChar].length !== 1)
      )
        invalid();
      if ((command.bullet === 'char') !== (command.bulletChar !== undefined)) invalid();
      if (
        command.bulletColor !== undefined &&
        command.bulletColor !== '' &&
        (typeof command.bulletColor !== 'string' || !/^#[a-f0-9]{6}$/i.test(command.bulletColor))
      )
        invalid();
      if (
        command.bulletNumberType !== undefined &&
        ![
          'arabicPeriod',
          'alphaLcPeriod',
          'alphaUcPeriod',
          'romanLcPeriod',
          'romanUcPeriod'
        ].includes(command.bulletNumberType)
      )
        invalid();
      if (command.bulletNumberType !== undefined && command.bullet !== 'number') invalid();
    }
    if (command.type === 'insertTable') {
      validateTableCells(command.cells, command.rows, command.columns);
      for (const key of ['rows', 'columns']) {
        if (!integer(command[key]) || command[key] < 1) invalid();
      }
      const geometry = [command.xEmu, command.yEmu, command.cxEmu, command.cyEmu];
      const present = geometry.some((value) => value !== undefined);
      if (present && (!geometry.every(integer) || command.cxEmu! <= 0 || command.cyEmu! <= 0))
        invalid();
    }
    if (command.type === 'setTransform') {
      if (
        command.rotationDeg !== undefined &&
        (!finite(command.rotationDeg) || command.rotationDeg < -360 || command.rotationDeg > 360)
      )
        invalid();
      if (
        ['flipH', 'flipV'].some(
          (key) => command[key] !== undefined && typeof command[key] !== 'boolean'
        )
      )
        invalid();
    }
    if (command.type === 'setPictureLum') {
      for (const key of ['brightness', 'contrast'] as const) {
        if (!finite(command[key]) || command[key] < -100 || command[key] > 100) invalid();
      }
    }
    if (
      command.type === 'setShapePreset' &&
      (!DRAWING_KINDS.includes(command.preset as (typeof DRAWING_KINDS)[number]) ||
        command.preset === 'path' ||
        command.preset === 'text')
    )
      invalid('preset must be a drawable OOXML geometry name');
    if (
      command.type === 'setPictureTransparency' &&
      (!finite(command.transparency) || command.transparency < 0 || command.transparency > 100)
    )
      invalid();
    if (command.type === 'setTableColumnWidth' && command.widthEmu <= 0) invalid();
    if (command.type === 'setTableRowHeight' && command.heightEmu <= 0) invalid();
    if (command.type === 'insertImage') {
      const geometry = [command.xEmu, command.yEmu, command.cxEmu, command.cyEmu];
      if (
        geometry.some((value) => value !== undefined) &&
        geometry.some((value) => value === undefined)
      )
        invalid();
      if (
        command.cxEmu !== undefined &&
        (!integer(command.cxEmu) ||
          !integer(command.cyEmu) ||
          command.cxEmu <= 0 ||
          command.cyEmu! <= 0)
      )
        invalid();
    }
    if (command.type === 'insertChart' || command.type === 'setChartData') {
      if (!OFFICE_CHART_KINDS.includes(command.chartType)) invalid();
      if (
        !Array.isArray(command.categories) ||
        command.categories.length < 1 ||
        command.categories.some((value: unknown) => typeof value !== 'string' || !text(value))
      )
        invalid();
      if (!Array.isArray(command.series) || command.series.length < 1) invalid();
      if (
        command.highlightCategory !== undefined &&
        (command.series.length !== 1 ||
          !['bar', 'column'].includes(command.chartType) ||
          command.categories.filter((value: string) => value === command.highlightCategory)
            .length !== 1)
      )
        invalid('highlightCategory must name one category in a single-series bar or column chart');
      for (const item of command.series as OfficeChartSeries[]) {
        if (
          !item ||
          typeof item !== 'object' ||
          Object.keys(item).some((key) => !['name', 'values'].includes(key)) ||
          typeof item.name !== 'string' ||
          !item.name.trim() ||
          !Array.isArray(item.values) ||
          item.values.length !== command.categories.length ||
          item.values.some((value) => !finite(value) || Math.abs(value) > 1e15)
        )
          invalid();
      }
      if (
        command.title !== undefined &&
        (typeof command.title !== 'string' || !text(command.title))
      )
        invalid();
      if (command.showLegend !== undefined && typeof command.showLegend !== 'boolean') invalid();
      if (command.type === 'insertChart') {
        const geometry = [command.xEmu, command.yEmu, command.cxEmu, command.cyEmu];
        const present = geometry.some((value) => value !== undefined);
        if (present && !geometry.every(integer)) invalid();
        if (present && (command.cxEmu! <= 0 || command.cyEmu! <= 0)) invalid();
      }
    }
    if (command.type === 'setTextBody') {
      if (
        command.stylePolicy !== undefined &&
        !['inheritFirstRun', 'preserveRuns'].includes(command.stylePolicy)
      )
        invalid();
      if (command.stylePolicy === 'preserveRuns' && typeof command.expectedText !== 'string')
        invalid();
      if (command.stylePolicy !== 'preserveRuns' && command.expectedText !== undefined) invalid();
      if (!Array.isArray(command.paragraphs) || command.paragraphs.length < 1) invalid();
      for (const paragraph of command.paragraphs) {
        if (
          !paragraph ||
          Object.keys(paragraph).some((key) => key !== 'runs') ||
          !Array.isArray(paragraph.runs)
        )
          invalid();
        for (const run of paragraph.runs) {
          if (
            !run ||
            !text(run.text) ||
            Object.keys(run).some((key) => !['text', 'lang', 'fontSizeHundredths'].includes(key))
          )
            invalid();
          if (
            command.stylePolicy === 'preserveRuns' &&
            (run.lang !== undefined ||
              run.fontSizeHundredths !== undefined ||
              run.text.includes('\n'))
          )
            invalid();
          if (
            run.lang !== undefined &&
            (typeof run.lang !== 'string' || !/^[A-Za-z0-9-]{1,35}$/.test(run.lang))
          )
            invalid();
          if (
            run.fontSizeHundredths !== undefined &&
            (!integer(run.fontSizeHundredths) ||
              run.fontSizeHundredths < 100 ||
              run.fontSizeHundredths > 400000)
          )
            invalid();
        }
      }
    }
    if (command.type === 'replaceText' && !command.expectedText) {
      invalid(
        'replaceText requires expectedText to be the current non-empty text in that object. An empty text box is written with setTextBody: elementId and paragraphs:[{runs:[{text:"..."}]}]'
      );
    }
    if (
      command.type === 'replaceAllText' &&
      (!command.find ||
        [...command.find].length > 256 ||
        /[\r\n]/u.test(command.find) ||
        [...command.replacement].length > 65536 ||
        command.find === command.replacement)
    )
      invalid();
    if (command.type === 'replaceTextRange') {
      const range = command.range;
      if (
        !range ||
        Object.keys(range).some((key) => !['startScalar', 'endScalar'].includes(key)) ||
        !integer(range.startScalar) ||
        !integer(range.endScalar) ||
        range.startScalar < 0 ||
        range.endScalar < range.startScalar ||
        command.stylePolicy !== 'inheritRangeStart'
      )
        invalid();
    }
    if (command.type === 'setSoftBreak') {
      if (
        typeof command.paragraphId !== 'string' ||
        !integer(command.offset) ||
        command.offset < 0 ||
        typeof command.expectedText !== 'string' ||
        !['insert', 'remove'].includes(command.action)
      )
        invalid();
    }
    if (command.type === 'setTextRangeStyle') {
      const range = command.range;
      if (
        !range ||
        Object.keys(range).some((key) => !['startScalar', 'endScalar'].includes(key)) ||
        !integer(range.startScalar) ||
        !integer(range.endScalar) ||
        range.startScalar < 0 ||
        range.endScalar <= range.startScalar ||
        typeof command.expectedText !== 'string' ||
        !command.expectedText ||
        ![
          'baseline',
          'fontSizePt',
          'textColor',
          'highlightColor',
          'characterSpacingPt',
          'bold',
          'italic',
          'underline',
          'strike',
          'fontLatin',
          'fontEa'
        ].some((key) => command[key] !== undefined) ||
        (command.baseline !== undefined &&
          (!Number.isInteger(command.baseline) ||
            command.baseline < -100000 ||
            command.baseline > 100000)) ||
        (command.fontSizePt !== undefined &&
          (!Number.isFinite(command.fontSizePt) ||
            command.fontSizePt < 1 ||
            command.fontSizePt > 400)) ||
        (command.characterSpacingPt !== undefined &&
          (!Number.isFinite(command.characterSpacingPt) ||
            command.characterSpacingPt < -20 ||
            command.characterSpacingPt > 100)) ||
        (command.textColor !== undefined && command.textColor !== '' && !hex(command.textColor)) ||
        (command.highlightColor !== undefined &&
          command.highlightColor !== 'transparent' &&
          !hex(command.highlightColor)) ||
        ['bold', 'italic', 'underline', 'strike'].some(
          (key) => command[key] !== undefined && typeof command[key] !== 'boolean'
        ) ||
        ['fontLatin', 'fontEa'].some(
          (key) =>
            command[key] !== undefined &&
            (typeof command[key] !== 'string' ||
              command[key].length > 64 ||
              /["'<>\]]/u.test(command[key]))
        )
      )
        invalid();
    }
  }
}
