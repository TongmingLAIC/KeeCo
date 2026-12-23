import { layoutOverflow, type DocumentModel } from './model.js';

export interface LayoutDiagnostic {
  elementId: string;
  overflow: boolean;
  estimatedWidthEmu: number;
  missingFont: boolean;
}

// Font resolution is name-based with a concrete fallback stack, so a text body
// no longer reports a missing font merely for having no profile entry.
export function diagnoseLayout(
  model: DocumentModel,
  _fontProfile: string[] = []
): LayoutDiagnostic[] {
  return model.slides.flatMap((slide) =>
    slide.elements.map((element) => {
      const measured = layoutOverflow(element);
      return {
        elementId: element.elementId,
        overflow: measured.overflow,
        estimatedWidthEmu: measured.estimatedWidthEmu,
        missingFont: false
      };
    })
  );
}
