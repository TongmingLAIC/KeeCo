import { isPicturePlacement, type PicturePlacement } from './picture.js';
import { placeDiagramLabels } from './diagram-labels.js';
import {
  canvasBox,
  isCanvasHeadline,
  type CanvasHeadline,
  isCanvasFrame,
  validateDrawing,
  type DrawingLayer,
  type CanvasFrame
} from './drawing.js';
import { isRelationshipDiagram } from './relationship-diagrams.js';
import { assertOfficeControlBudget } from './resource-budget.js';
import {
  OFFICE_CHART_KINDS,
  validateTableCells,
  OfficeError,
  type DocumentCommand,
  type InsertSlideCommand,
  type OfficeChartKind,
  type OfficeChartSeries,
  type SetNotesCommand,
  type SetTextBodyCommand
} from './protocol.js';
import { isDeckTheme, isSlideLayout, type DeckTheme, type SlideLayout } from './templates.js';
import { isOfficeThemeId, type OfficeThemeId } from './theme-ids.js';
import { isStandaloneValue } from './briefing.js';
import { legacyThemeTarget } from './theme-variants.js';

interface SlidePicture {
  assetId: string;
  name?: string;
  frame?: CanvasFrame;
  picture?: PicturePlacement;
}

export interface SlideSpec {
  title: string;
  bullets?: string[];
  notes?: string;
  drawing?: DrawingLayer[];
  autoPlaceLabels?: boolean;
  headline?: CanvasHeadline;
  blocks?: { heading: string; body: string }[];
  clientRef: string;
  layout?: SlideLayout;
  /** Exact source page to clone when following an uploaded template. */
  templateSlideId?: string;
  /** Exact source text objects to replace after cloning. These remove any
   * dependence on placeholder names in atypical uploaded templates. */
  titleElementId?: string;
  bodyElementId?: string;
  /** Explicit text mapping for all body frames on an in-place template page. */
  textBodies?: { elementId: string; paragraphs: string[] }[];
  /** Named slots from the inspected template page. Resolved by the generation host. */
  slots?: Record<string, unknown>;
  /** Fills the layout picture placeholder. The asset is already authorized. Omit geometry. */
  image?: SlidePicture;
  images?: (SlidePicture & { frame: CanvasFrame })[];
  /** Fills the layout chart placeholder. Omit geometry. */
  chart?: {
    frame?: CanvasFrame;
    chartType: OfficeChartKind;
    highlightCategory?: string;
    title?: string;
    categories: string[];
    series: OfficeChartSeries[];
  };
  /** Fills the layout table placeholder. Omit geometry. */
  table?: { rows: number; columns: number; cells?: string[][]; frame?: CanvasFrame };
}

export interface DeckPlan {
  title: string;
  audience?: string;
  theme?: DeckTheme | OfficeThemeId;
  replaceExisting?: boolean;
  /** Fill the inspected source pages in place, retaining persistent slide IDs. */
  reuseTemplateSlides?: boolean;
  /** preserveTemplate is the safe default for an existing deck without an
   * explicit theme/layout request; newTheme intentionally creates new styles. */
  designMode?: 'preserveTemplate' | 'newTheme';
  slides: SlideSpec[];
}

export function isBriefingCover(spec: Partial<SlideSpec>, deckTitle: string): boolean {
  return (
    !!deckTitle.trim() &&
    spec.title?.trim() === deckTitle.trim() &&
    !spec.layout &&
    !spec.blocks &&
    !spec.image &&
    !spec.images &&
    !spec.drawing &&
    !spec.headline &&
    !spec.table &&
    !spec.chart &&
    (spec.bullets === undefined ||
      (Array.isArray(spec.bullets) &&
        spec.bullets.length <= 2 &&
        spec.bullets.every(
          (line) => typeof line === 'string' && !/[\r\n]/.test(line) && line.length <= 24
        )))
  );
}

function briefingLayout(spec: SlideSpec): SlideLayout {
  if (spec.image) return spec.chart || spec.table ? 'exhibit' : 'picture';
  if (spec.chart || spec.table) return 'data';
  if (
    spec.blocks?.length === 2 ||
    (spec.bullets?.length === 2 && spec.bullets.every((line) => line.includes('\n')))
  )
    return 'comparison';
  if (spec.blocks?.length === 3) return 'decision';
  if (!spec.drawing && !spec.images && !spec.bullets?.length) return 'section';
  if (isStandaloneValue(spec.title) && spec.bullets?.length === 1 && spec.bullets[0]!.length <= 40)
    return 'figure';
  return 'bullets';
}

export function composeDeck(
  plan: DeckPlan,
  afterSlideId?: string,
  existingSlideIds: string[] = [],
  page = { pageWidthEmu: 9144000, pageHeightEmu: 5143500 },
  fillTemplateSlots?: (slideId: string, spec: SlideSpec) => DocumentCommand[]
): DocumentCommand[] {
  if (
    !plan ||
    typeof plan.title !== 'string' ||
    Object.keys(plan).some(
      (key) =>
        ![
          'title',
          'audience',
          'slides',
          'theme',
          'replaceExisting',
          'designMode',
          'reuseTemplateSlides'
        ].includes(key)
    ) ||
    (plan.audience !== undefined && typeof plan.audience !== 'string') ||
    (plan.theme !== undefined && !isDeckTheme(plan.theme) && !isOfficeThemeId(plan.theme)) ||
    (plan.replaceExisting !== undefined && typeof plan.replaceExisting !== 'boolean') ||
    (plan.reuseTemplateSlides !== undefined && typeof plan.reuseTemplateSlides !== 'boolean') ||
    (plan.designMode !== undefined &&
      !['preserveTemplate', 'newTheme'].includes(plan.designMode)) ||
    !Array.isArray(plan.slides) ||
    !plan.slides.length
  ) {
    throw new OfficeError(
      'operationInvalid',
      'DeckPlan requires a title and a non-empty slides array with valid plan fields.'
    );
  }
  assertOfficeControlBudget(plan);
  const requestedNewStyle =
    plan.theme !== undefined || plan.slides.some((spec) => spec?.layout !== undefined);
  const preserveTemplate =
    plan.designMode === 'preserveTemplate' ||
    (plan.designMode !== 'newTheme' && existingSlideIds.length > 0);
  if (requestedNewStyle && plan.designMode !== 'newTheme') {
    throw new OfficeError(
      'operationInvalid',
      'A generated theme/layout requires the explicit designMode=newTheme boundary. Existing and uploaded presentations otherwise preserve their real template by default.'
    );
  }
  if (preserveTemplate && requestedNewStyle) {
    throw new OfficeError(
      'operationInvalid',
      "preserveTemplate cannot apply a new theme or generated layout. Use the uploaded template's source slides, or set designMode=newTheme only when the user explicitly requests a new style."
    );
  }
  if (plan.reuseTemplateSlides && (!preserveTemplate || plan.replaceExisting))
    throw new OfficeError(
      'operationInvalid',
      'Reusing template slides requires preserveTemplate without replacement.'
    );
  const commands: DocumentCommand[] = [];
  // Generated shapes reference scheme colors. Install the requested theme in
  // the package too, including when create() used the default Office theme.
  if (!preserveTemplate && plan.theme && isDeckTheme(plan.theme))
    commands.push({ type: 'applyTheme', theme: plan.theme });
  let previous = afterSlideId;
  for (const [index, input] of plan.slides.entries()) {
    let spec = input;
    if (
      !spec ||
      typeof spec.title !== 'string' ||
      typeof spec.clientRef !== 'string' ||
      Object.keys(spec).some(
        (key) =>
          ![
            'title',
            'clientRef',
            'bullets',
            'blocks',
            'drawing',
            'autoPlaceLabels',
            'headline',
            'notes',
            'layout',
            'templateSlideId',
            'titleElementId',
            'bodyElementId',
            'textBodies',
            'slots',
            'chart',
            'table',
            'images',
            'image'
          ].includes(key)
      ) ||
      (spec.notes !== undefined && typeof spec.notes !== 'string') ||
      (spec.layout !== undefined && !isSlideLayout(spec.layout)) ||
      [spec.templateSlideId, spec.titleElementId, spec.bodyElementId].some(
        (value) => value !== undefined && (typeof value !== 'string' || !value)
      )
    ) {
      throw new OfficeError('operationInvalid', 'Invalid slide plan fields.');
    }
    if (
      spec.slots !== undefined &&
      (!fillTemplateSlots ||
        !plan.reuseTemplateSlides ||
        plan.designMode !== 'preserveTemplate' ||
        plan.slides.length !== 1 ||
        Object.keys(spec).some(
          (key) => !['slots', 'clientRef', 'title', 'templateSlideId', 'notes'].includes(key)
        ))
    )
      throw new OfficeError(
        'operationInvalid',
        'slots requires one preserved outline page without element-level content.'
      );
    if (
      spec.bullets !== undefined &&
      (!Array.isArray(spec.bullets) || spec.bullets.some((line) => typeof line !== 'string'))
    )
      throw new OfficeError('operationInvalid', 'Slide bullets must be text.');
    if (
      plan.designMode === 'newTheme' &&
      (plan.theme === 'briefing' ||
        (plan.theme && legacyThemeTarget(plan.theme)?.themeId === 'briefing')) &&
      spec.layout === undefined
    ) {
      const cover = index === 0 && plan.slides.length > 1 && isBriefingCover(spec, plan.title);
      spec = { ...spec, layout: cover ? 'cover' : briefingLayout(spec) };
    }
    if (
      spec.headline !== undefined &&
      (preserveTemplate || spec.layout !== 'canvas' || !isCanvasHeadline(spec.headline))
    ) {
      throw new OfficeError(
        'operationInvalid',
        '自由画布标题使用页内百分比 x、y、w、h 和 8 至 144 磅的 size。'
      );
    }
    if (
      spec.autoPlaceLabels !== undefined &&
      (typeof spec.autoPlaceLabels !== 'boolean' || preserveTemplate || spec.layout !== 'canvas')
    )
      throw new OfficeError('operationInvalid', '自动避让标注仅适用于新设计的自由画布。');
    if (spec.drawing !== undefined) {
      if (preserveTemplate)
        throw new OfficeError(
          'operationInvalid',
          '自由构图需要新设计。编辑已有页请使用 insertDrawing 并指定目标页。'
        );
      validateDrawing(spec.drawing);
    }
    if (spec.blocks !== undefined) {
      const count =
        spec.layout === 'case-study' || spec.layout === 'columns' || spec.layout === 'comparison'
          ? 2
          : spec.layout === 'steps' ||
              spec.layout === 'decision' ||
              spec.layout === 'branch' ||
              isRelationshipDiagram(spec.layout ?? '')
            ? 3
            : 0;
      if (
        (!count && spec.layout !== 'swimlane') ||
        preserveTemplate ||
        spec.bullets !== undefined ||
        !Array.isArray(spec.blocks) ||
        (spec.layout === 'swimlane'
          ? spec.blocks.length < 2 || spec.blocks.length > 6
          : spec.blocks.length !== count) ||
        spec.blocks.some(
          (block) =>
            !block ||
            Object.keys(block).some((key) => key !== 'heading' && key !== 'body') ||
            typeof block.heading !== 'string' ||
            !block.heading.trim() ||
            (spec.layout === 'swimlane' && /[\r\n]/.test(block.heading)) ||
            typeof block.body !== 'string' ||
            !block.body.trim()
        )
      ) {
        throw new OfficeError(
          'operationInvalid',
          'New-theme case-study, columns and comparison require two labeled blocks; steps, branch, decision, architecture, pipeline and cycle require three. Swimlane takes two to six ordered actions across two to four owners. Supply heading and body for each, without bullets.'
        );
      }
    }
    if (
      spec.textBodies !== undefined &&
      (!plan.reuseTemplateSlides ||
        spec.bullets !== undefined ||
        spec.bodyElementId !== undefined ||
        !Array.isArray(spec.textBodies) ||
        spec.textBodies.some(
          (body) =>
            !body ||
            typeof body.elementId !== 'string' ||
            !body.elementId ||
            Object.keys(body).some((key) => !['elementId', 'paragraphs'].includes(key)) ||
            !Array.isArray(body.paragraphs) ||
            body.paragraphs.some((text) => typeof text !== 'string')
        ) ||
        new Set(spec.textBodies.map((body) => body.elementId)).size !== spec.textBodies.length)
    )
      throw new OfficeError(
        'operationInvalid',
        'textBodies requires unique inspected body targets on a reused template page; do not combine it with bullets/bodyElementId.'
      );
    if (
      spec.images !== undefined &&
      (spec.image !== undefined ||
        !Array.isArray(spec.images) ||
        !spec.images.length ||
        spec.images.some((image) => !image?.frame))
    )
      throw new OfficeError(
        'operationInvalid',
        'Use images with a frame for each picture, or a single image placeholder.'
      );
    const pictures = spec.images ?? (spec.image === undefined ? [] : [spec.image]);
    for (const image of pictures) {
      if (
        !image ||
        typeof image.assetId !== 'string' ||
        !image.assetId.trim() ||
        (image.name !== undefined && typeof image.name !== 'string') ||
        (image.picture !== undefined && (!image.frame || !isPicturePlacement(image.picture))) ||
        Object.keys(image).some((key) => !['assetId', 'name', 'frame', 'picture'].includes(key))
      )
        throw new OfficeError(
          'operationInvalid',
          'Slide image must name an authorized asset and valid placement.'
        );
    }
    if (spec.chart !== undefined && !validChart(spec.chart))
      throw new OfficeError(
        'operationInvalid',
        'Slide chart must name a chart type, categories and series of equal length.'
      );
    if (
      spec.table !== undefined &&
      (!spec.table ||
        !Number.isSafeInteger(spec.table.rows) ||
        !Number.isSafeInteger(spec.table.columns) ||
        spec.table.rows < 1 ||
        spec.table.columns < 1)
    )
      throw new OfficeError(
        'operationInvalid',
        'Slide table must give a positive row and column count.'
      );
    for (const media of [...pictures, spec.chart, spec.table]) {
      if (media?.frame === undefined) continue;
      if (
        preserveTemplate ||
        spec.layout !== 'canvas' ||
        !isCanvasFrame(media.frame) ||
        Object.keys(media.frame).some((key) => !['x', 'y', 'w', 'h'].includes(key))
      ) {
        throw new OfficeError(
          'operationInvalid',
          '自定义媒体位置需要新设计的 canvas 画布。frame 用整页百分比给出 x、y、w、h 并保持在页内。'
        );
      }
    }
    if (spec.table) validateTableCells(spec.table.cells, spec.table.rows, spec.table.columns);
    if (preserveTemplate) {
      const sourceSlideId =
        spec.templateSlideId ?? existingSlideIds[index % existingSlideIds.length];
      if (!sourceSlideId || !existingSlideIds.includes(sourceSlideId))
        throw new OfficeError(
          'operationInvalid',
          'Template composition requires a valid inspected templateSlideId for every slide.'
        );
      if (spec.slots !== undefined && fillTemplateSlots) {
        commands.push(...fillTemplateSlots(sourceSlideId, spec));
        if (spec.notes !== undefined)
          commands.push({ type: 'setNotes', slideId: sourceSlideId, text: spec.notes });
        continue;
      }
      if (plan.reuseTemplateSlides) {
        if (!spec.titleElementId || (spec.bullets !== undefined && !spec.bodyElementId))
          throw new OfficeError(
            'operationInvalid',
            'Inspect the template page and supply its real titleElementId/bodyElementId before filling it.'
          );
        commands.push(bodyCommand(spec.titleElementId, [spec.title], true));
        if (spec.bullets !== undefined)
          commands.push(
            bodyCommand(spec.bodyElementId!, spec.bullets.length ? spec.bullets : [''], true)
          );
        for (const body of spec.textBodies ?? [])
          commands.push(
            bodyCommand(body.elementId, body.paragraphs.length ? body.paragraphs : [''], true)
          );
        commands.push(...mediaCommands({ ...spec, clientRef: sourceSlideId }, page));
        if (spec.notes !== undefined)
          commands.push({ type: 'setNotes', slideId: sourceSlideId, text: spec.notes });
        continue;
      }
      commands.push({
        type: 'duplicateSlide',
        sourceSlideId,
        clientRef: spec.clientRef,
        afterSlideId: previous,
        titleElementId: spec.titleElementId,
        bodyElementId: spec.bodyElementId
      });
      commands.push(bodyCommand(spec.clientRef + ':title', [spec.title], true));
      if (spec.bullets !== undefined)
        commands.push(
          bodyCommand(spec.clientRef + ':body', spec.bullets.length ? spec.bullets : [''], true)
        );
      commands.push(...mediaCommands(spec, page));
      previous = spec.clientRef;
      if (spec.notes)
        commands.push({
          type: 'setNotes',
          slideId: spec.clientRef,
          text: spec.notes
        });
      continue;
    }
    const insert: InsertSlideCommand = {
      type: 'insertSlide',
      clientRef: spec.clientRef,
      title: spec.title,
      afterSlideId: previous
    };
    if (spec.headline) insert.headline = spec.headline;
    commands.push(insert);
    const styled = plan.theme !== undefined || spec.layout !== undefined;
    if (styled) {
      if (spec.blocks || plan.theme === undefined || isDeckTheme(plan.theme))
        insert.theme = plan.theme ?? 'business';
      insert.layout = spec.layout ?? 'bullets';
      insert.bullets =
        spec.blocks?.map((block) => block.heading + '\n' + block.body) ?? spec.bullets ?? [];
    }
    if (spec.bullets !== undefined) {
      if (!styled)
        commands.push(
          bodyCommand(spec.clientRef + ':body', spec.bullets.length ? spec.bullets : [''])
        );
    }
    commands.push(...mediaCommands(spec, page));
    previous = spec.clientRef;
    if (spec.notes) {
      const notes: SetNotesCommand = {
        type: 'setNotes',
        slideId: spec.clientRef,
        text: spec.notes
      };
      commands.push(notes);
    }
  }
  // Insert first so the package always has at least one slide. Replacement is
  // explicit, atomic and bound to the caller's current document baseline.
  if (plan.replaceExisting)
    commands.push(
      ...existingSlideIds.map((slideId) => ({
        type: 'deleteSlide' as const,
        slideId
      }))
    );
  return commands;
}

function validChart(chart: NonNullable<SlideSpec['chart']>): boolean {
  return (
    OFFICE_CHART_KINDS.includes(chart.chartType) &&
    (chart.title === undefined || (typeof chart.title === 'string' && chart.title.trim() !== '')) &&
    Array.isArray(chart.categories) &&
    chart.categories.length > 0 &&
    chart.categories.every((item) => typeof item === 'string' && item.trim() !== '') &&
    Array.isArray(chart.series) &&
    chart.series.length > 0 &&
    chart.series.every(
      (item) =>
        !!item &&
        typeof item.name === 'string' &&
        item.name.trim() !== '' &&
        Array.isArray(item.values) &&
        item.values.length === chart.categories.length &&
        item.values.every((value) => typeof value === 'number' && Number.isFinite(value))
    )
  );
}

function mediaCommands(
  spec: SlideSpec,
  page: { pageWidthEmu: number; pageHeightEmu: number }
): DocumentCommand[] {
  const placement = (frame?: CanvasFrame) => {
    if (!frame) return {};
    const box = canvasBox(frame, page.pageWidthEmu, page.pageHeightEmu);
    return { xEmu: box.x, yEmu: box.y, cxEmu: box.cx, cyEmu: box.cy };
  };

  const share =
    spec.layout === 'data' &&
    !spec.templateSlideId &&
    spec.chart &&
    spec.table &&
    !spec.chart.frame &&
    !spec.table.frame
      ? { sharePlaceholder: true }
      : {};
  const commands: DocumentCommand[] = [];
  const pictures = spec.images ?? (spec.image ? [spec.image] : []);
  for (const [index, image] of pictures.entries()) {
    const picture = image.picture ?? (spec.images ? { fit: 'cover' as const } : undefined);
    commands.push({
      type: 'insertImage',
      slideId: spec.clientRef,
      clientRef: spec.images ? `${spec.clientRef}:image:${index + 1}` : `${spec.clientRef}:image`,
      assetId: image.assetId,
      ...(image.name ? { name: image.name } : {}),
      ...(picture ? { picture } : {}),
      ...placement(image.frame),
      requirePlaceholder: image.frame === undefined
    });
  }
  if (spec.chart)
    commands.push({
      type: 'insertChart',
      ...share,
      slideId: spec.clientRef,
      clientRef: `${spec.clientRef}:chart`,
      chartType: spec.chart.chartType,
      ...(spec.chart.highlightCategory !== undefined
        ? { highlightCategory: spec.chart.highlightCategory }
        : {}),
      ...placement(spec.chart.frame),
      ...(spec.chart.title ? { title: spec.chart.title } : {}),
      categories: spec.chart.categories,
      series: spec.chart.series
    });
  if (spec.table) {
    commands.push({
      type: 'insertTable',
      ...share,
      slideId: spec.clientRef,
      clientRef: `${spec.clientRef}:table`,
      rows: spec.table.rows,
      ...placement(spec.table.frame),
      columns: spec.table.columns,
      ...(spec.table.cells ? { cells: spec.table.cells } : {})
    });
  }
  if (spec.drawing) {
    const layers =
      spec.autoPlaceLabels && !pictures.length && !spec.chart && !spec.table
        ? placeDiagramLabels(
            spec.drawing,
            [
              spec.headline ?? { x: 5, y: 4, w: 90, h: 17 },
              ...(spec.bullets?.length ? [{ x: 5, y: 68, w: 90, h: 28 }] : [])
            ],
            page.pageWidthEmu,
            page.pageHeightEmu
          )
        : spec.drawing;
    commands.push({ type: 'insertDrawing', slideId: spec.clientRef, layers });
  }
  return commands;
}

function bodyCommand(
  elementId: string,
  lines: string[],
  inheritTemplateStyle = false
): SetTextBodyCommand {
  return {
    type: 'setTextBody',
    elementId,
    ...(inheritTemplateStyle ? { stylePolicy: 'inheritFirstRun' as const } : {}),
    paragraphs: lines.map((line) => ({ runs: [{ text: line }] }))
  };
}

export function composePageBody(elementId: string, spec: SlideSpec): SetTextBodyCommand {
  return bodyCommand(elementId, [spec.title, ...(spec.bullets ?? [])]);
}
