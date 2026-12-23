import { useEffect, useState } from 'react';
import type { OfficeDocument } from '@keeco/shared/api/types/office';
import { invokeTemplateOperation } from './templateApi';
import type { TemplateRow } from './TemplatesSection';

export function useTemplatePreview(
  selected: TemplateRow | null,
  selectedVariant = '',
  invokeTemplate = invokeTemplateOperation
) {
  const [previewAttempt, setPreviewAttempt] = useState(0);
  const [preview, setPreview] = useState<{
    templateId: string;
    revisionId?: string;
    variant: string;
    pages: { order: number; svg: string; layout?: string }[];
    excerpt?: string[][];
    failed?: boolean;
  }>();
  useEffect(() => {
    if (!selected || (selected.format !== 'pptx' && selected.kind !== 'template')) return;
    const templateId = selected.templateId;
    const revisionId = selected.revisionId;
    const variant =
      selectedVariant !== '' && selectedVariant !== 'default' ? selectedVariant : undefined;
    const control = new AbortController();
    setPreview(undefined);
    void invokeTemplate(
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
          revisionId,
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
          setPreview({
            templateId,
            revisionId,
            variant: variant ?? 'default',
            pages: [],
            failed: true
          });
      });
    return () => control.abort();
  }, [selected, selectedVariant, previewAttempt, invokeTemplate]);
  return {
    preview:
      selected &&
      preview?.templateId === selected.templateId &&
      preview.revisionId === selected.revisionId &&
      preview.variant === (selectedVariant || 'default')
        ? preview
        : undefined,
    retry: () => setPreviewAttempt((value) => value + 1)
  };
}
