import { pluginTool } from '../lib/plugin-tools.mjs';

interface SlideText {
  name?: string;
  text: string;
  paragraphs: unknown;
}

interface Presentation {
  model: { slides: { slideId: string; elements: SlideText[] }[] };
  parts: unknown;
}

interface DisplayList {
  items: {
    elementId: string;
    x: number;
    y: number;
    width: number;
    height: number;
    chart?: unknown;
    overflow?: boolean;
  }[];
}

export interface SlideSpec {
  clientRef: string;
  layout: string;
  title: string;
  bullets: string[];
}

export const presentationTools = () =>
  pluginTool<{
    createNodeHost(): unknown;
    createPresentation(title: string): Uint8Array;
    openDocument(bytes: Uint8Array, host: unknown): Presentation;
    composeDeck(
      plan: {
        title: string;
        designMode: string;
        theme: string;
        replaceExisting: boolean;
        slides: SlideSpec[];
      },
      after: string | undefined,
      ids: string[]
    ): unknown[];
    applyCommands(
      deck: Presentation,
      commands: unknown[],
      host: unknown,
      options?: { singleSlide: boolean }
    ): { output: Uint8Array };
    displayList(model: Presentation['model'], id: string, parts: unknown): DisplayList;
    renderSvg(list: DisplayList): string;
    textOccupancy(
      element: SlideText,
      paragraphs: unknown
    ): { estimatedMaxLines: number; estimatedLines: number };
    OFFICE_THEME_VARIANTS: Record<
      string,
      readonly { ink: string; paper: string; accent: string }[]
    >;
    templates: URL;
  }>('office.kernel');

export const documentReview = () =>
  pluginTool<{
    chartData(
      parts: unknown,
      element: SlideText
    ): { categories: string[]; series: { name: string; values: number[] }[] } | undefined;
    calculateSheetCells(
      cells: readonly { cell: string }[],
      addresses: readonly string[]
    ): ReadonlyMap<string, { rawValue?: unknown }>;
    officeSkillEvaluationTasks: readonly { id: string }[];
    docxStructureFailures(input: {
      blocks: { style: string; text: string }[];
      plannedHeadings: string[];
    }): string[];
    pptStructureFailures(input: {
      pages: { title: string; body: string; overflow: boolean }[];
      plannedPages: number;
    }): string[];
    templatePartFailures(before: Record<string, string>, after: Record<string, string>): string[];
    xlsxStructureFailures(input: {
      formulas: { cell: string; formula: string; recalculated: number | null }[];
      expected: { cell: string; value: number }[];
      overwrittenFormulaCells: string[];
    }): string[];
  }>('office.review');
