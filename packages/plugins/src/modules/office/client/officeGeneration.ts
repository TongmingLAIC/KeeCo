import type { DocumentFormat, OfficeDocument } from '@keeco/shared/api/types/office';

export function officeVisibleSlides(document?: OfficeDocument) {
  const generation = document?.generation;
  const templates =
    generation?.designMode === 'preserveTemplate' && generation.replaceExisting
      ? (generation.sourceSlideIds ?? [])
      : [];
  return (document?.result?.inspect?.slides ?? []).filter(
    (slide) => !templates.includes(slide.slideId)
  );
}

/** A slide show skips slides hidden during a show, matching PowerPoint and the
 *  print preview; the editor's thumbnail list still shows them. */
export function officePresentableSlides<T extends { hidden?: boolean }>(slides: readonly T[]): T[] {
  return slides.filter((slide) => !slide.hidden);
}

/** The index in `presentable` to open the show at, given the editor's current
 *  slide. When that slide is hidden, fall back to the nearest visible slide
 *  before it (or 0), so the show opens near where the author was. */
export function officePresentStart(
  slides: readonly { slideId: string; hidden?: boolean }[],
  presentable: readonly { slideId: string }[],
  slideId: string | undefined
): number {
  const direct = presentable.findIndex((slide) => slide.slideId === slideId);
  if (direct >= 0) return direct;
  const current = slides.findIndex((slide) => slide.slideId === slideId);
  if (current < 0) return 0;
  const visibleBefore = slides.slice(0, current).filter((slide) => !slide.hidden).length;
  // The last visible slide before the hidden one is at index visibleBefore - 1;
  // clamp to 0 when everything before it is also hidden.
  return Math.min(Math.max(0, visibleBefore - 1), Math.max(0, presentable.length - 1));
}

export type {
  OfficeGenerationStep,
  OfficeGenerationPage,
  OfficeGeneration
} from '@keeco/shared/api/office-generation';
import type { OfficeGenerationPage, OfficeGeneration } from '@keeco/shared/api/office-generation';

/** Identifies the last generated or regenerated page; ordinary edits do not move it. */
export function officeLatestGenerationPage(generation: OfficeGeneration) {
  let latest: { page: OfficeGenerationPage; index: number } | undefined;
  generation.pages.slice(0, generation.completedPages).forEach((page, index) => {
    if (!latest || (page.version ?? 0) >= (latest.page.version ?? 0)) latest = { page, index };
  });
  return latest;
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === 'string' && value.length <= 2_000_000) {
    try {
      value = JSON.parse(value) as unknown;
    } catch {
      return;
    }
  }
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Only explicit generation receipts become progress, never guessed prose or a timer. */
export function officeGenerationReceipt(value: unknown) {
  const envelope = record(value);
  const root = record(envelope?.receipt) ?? envelope;
  const result = record(root?.result) ?? record(root?.metadata);
  const generation = record(root?.generation ?? result?.generation);
  if (
    !root ||
    typeof root.documentId !== 'string' ||
    typeof generation?.id !== 'string' ||
    typeof generation.title !== 'string' ||
    !['pptx', 'docx', 'xlsx'].includes(String(generation.format)) ||
    !['planned', 'generating', 'completed'].includes(String(generation.status)) ||
    !Array.isArray(generation.pages) ||
    generation.pages.length > 30 ||
    !Number.isInteger(generation.completedPages) ||
    Number(generation.completedPages) < 0 ||
    Number(generation.completedPages) > generation.pages.length
  )
    return;
  const pages: OfficeGenerationPage[] = [];
  for (const value of generation.pages) {
    const page = record(value);
    if (
      !page ||
      typeof page.title !== 'string' ||
      typeof page.purpose !== 'string' ||
      !['pending', 'completed'].includes(String(page.status))
    )
      return;
    const steps = Array.isArray(page.steps)
      ? page.steps.slice(0, 12).flatMap((value) => {
          const step = record(value);
          return step &&
            typeof step.key === 'string' &&
            typeof step.label === 'string' &&
            typeof step.detail === 'string' &&
            typeof step.completed === 'boolean'
            ? [
                {
                  key: step.key,
                  label: step.label,
                  detail: step.detail,
                  completed: step.completed,
                  durationMs: typeof step.durationMs === 'number' ? step.durationMs : undefined
                }
              ]
            : [];
        })
      : [];
    pages.push({
      title: page.title,
      purpose: page.purpose,
      status: page.status as OfficeGenerationPage['status'],
      steps,
      layout: typeof page.layout === 'string' ? page.layout : undefined,
      templateSlideId: typeof page.templateSlideId === 'string' ? page.templateSlideId : undefined,
      templateSheetId: typeof page.templateSheetId === 'string' ? page.templateSheetId : undefined,
      templateSheetName:
        typeof page.templateSheetName === 'string' ? page.templateSheetName : undefined,
      templatePage: typeof page.templatePage === 'number' ? page.templatePage : undefined,
      version: typeof page.version === 'number' ? page.version : undefined,
      slideId: typeof page.slideId === 'string' ? page.slideId : undefined,
      blockId: typeof page.blockId === 'string' ? page.blockId : undefined,
      sheetId: typeof page.sheetId === 'string' ? page.sheetId : undefined
    });
  }
  const completed = Number(generation.completedPages);
  if (pages.some((page, index) => page.status !== (index < completed ? 'completed' : 'pending')))
    return;
  return {
    documentId: root.documentId,
    version: typeof root.version === 'number' ? root.version : undefined,
    digest: typeof root.digest === 'string' ? root.digest : undefined,
    name: typeof root.name === 'string' ? root.name : generation.title,
    pageIndex:
      typeof root.generatedPage === 'number'
        ? root.generatedPage
        : typeof result?.generatedPage === 'number'
          ? result.generatedPage
          : undefined,
    generation: {
      id: generation.id,
      title: generation.title,
      format: generation.format as DocumentFormat,
      status: generation.status as OfficeGeneration['status'],
      completedPages: completed,
      baseVersion:
        typeof generation.baseVersion === 'number' &&
        Number.isSafeInteger(generation.baseVersion) &&
        generation.baseVersion > 0
          ? generation.baseVersion
          : undefined,
      designMode:
        generation.designMode === 'preserveTemplate' || generation.designMode === 'newTheme'
          ? generation.designMode
          : undefined,
      theme: typeof generation.theme === 'string' ? generation.theme : undefined,
      templateName:
        typeof generation.templateName === 'string' ? generation.templateName : undefined,
      replaceExisting: generation.replaceExisting === true,
      sourceSlideIds: Array.isArray(generation.sourceSlideIds)
        ? generation.sourceSlideIds.filter((id): id is string => typeof id === 'string')
        : undefined,
      pages
    } satisfies OfficeGeneration
  };
}

/** A short receipt identifies the document; the UI always reads its current outline. */
export function officeGenerationReference(value: unknown) {
  const envelope = record(value);
  const root = record(envelope?.receipt) ?? envelope;
  const ref = record(root?.generationRef);
  if (
    !root ||
    typeof root.documentId !== 'string' ||
    !Number.isInteger(root.version) ||
    Number(root.version) < 1 ||
    typeof ref?.id !== 'string' ||
    typeof ref.title !== 'string' ||
    !['pptx', 'docx', 'xlsx'].includes(String(ref.format)) ||
    !Number.isInteger(ref.completedPages) ||
    !Number.isInteger(ref.totalPages) ||
    Number(ref.totalPages) < 0 ||
    Number(ref.totalPages) > 30 ||
    Number(ref.completedPages) < 0 ||
    Number(ref.completedPages) > Number(ref.totalPages)
  )
    return;
  return {
    documentId: root.documentId,
    version: Number(root.version),
    generationId: ref.id,
    title: ref.title,
    completedPages: Number(ref.completedPages),
    totalPages: Number(ref.totalPages),
    pageIndex: Number.isInteger(root.generatedPage) ? Number(root.generatedPage) : undefined
  };
}
