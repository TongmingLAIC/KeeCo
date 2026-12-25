import { committedOfficeReceipt } from './history-tools.js';

interface RecordedCall {
  readonly tool: string;
  readonly arguments: Record<string, unknown>;
  readonly value: unknown;
}

/** What a Run's own receipts leave open about one document it saved. */
export interface OpenOfficeDeliverable {
  readonly documentId: string;
  readonly name: string;
  readonly version: number;
  /** Outline progress while pages this Run started are still missing. */
  readonly generation?: { readonly completed: number; readonly total: number };
  /** Outline pages, numbered from 1, saved after they were last looked at. */
  readonly pages: readonly number[];
  /** The last write asked for an inspection that never followed. */
  readonly uninspected: boolean;
}

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

interface Progress {
  name: string;
  version: number;
  wrote: boolean;
  /** Versions this Run produced a page in; an earlier Run answers for the others. */
  generated: Set<number>;
  /** The newest version whose write asked for an inspection, and the newest one read. */
  inspectionDue: number;
  read: number;
  /** The newest version read with every page's layout, and the newest render of each page. */
  readAll: number;
  rendered: Map<string, number>;
  outline?: { version: number; status: unknown; pages: Record<string, unknown>[] };
}

/** The documents a Run's own receipts show it wrote. */
export function savedOfficeDocuments(calls: readonly RecordedCall[]): string[] {
  const saved = calls.flatMap((call) => {
    const receipt = committedOfficeReceipt(call.tool, call.arguments, {
      outcome: 'succeeded',
      result: call.value
    });
    return receipt &&
      !['open', 'inspect', 'render', 'export'].includes(String(receipt.invocation.operation))
      ? [String(receipt.result.documentId)]
      : [];
  });
  return [...new Set(saved)];
}

/** Versions decide, not call order: parallel reads settle in any order. */
export function openOfficeDeliverables(calls: readonly RecordedCall[]): OpenOfficeDeliverable[] {
  const documents = new Map<string, Progress>();
  for (const call of calls) {
    const receipt = committedOfficeReceipt(call.tool, call.arguments, {
      outcome: 'succeeded',
      result: call.value
    });
    if (!receipt) continue;
    const { result, invocation } = receipt;
    const args = invocation.arguments as Record<string, unknown>;
    const metadata = record(result.metadata) ? result.metadata : {};
    const id = String(result.documentId);
    const version = Number(result.version);
    const progress: Progress = documents.get(id) ?? {
      name: '',
      version: 0,
      wrote: false,
      generated: new Set(),
      inspectionDue: 0,
      read: 0,
      readAll: 0,
      rendered: new Map()
    };
    documents.set(id, progress);
    if (version >= progress.version) {
      progress.version = version;
      if (typeof result.sourceName === 'string') progress.name = result.sourceName;
    }
    const outline = record(metadata.generation) ? metadata.generation : result.generation;
    if (
      record(outline) &&
      Array.isArray(outline.pages) &&
      version >= (progress.outline?.version ?? 0)
    )
      progress.outline = { version, status: outline.status, pages: outline.pages.filter(record) };
    switch (invocation.operation) {
      case 'inspect':
        progress.read = Math.max(progress.read, version);
        // A text window or a search carries no page layout.
        if (!metadata.partial && !metadata.coverage && !metadata.textSearch)
          progress.readAll = Math.max(progress.readAll, version);
        break;
      case 'render':
        // A theme or command preview shows a candidate, not the saved document.
        if (args.theme !== undefined || args.commands !== undefined) break;
        progress.read = Math.max(progress.read, version);
        if (typeof metadata.slideId === 'string')
          progress.rendered.set(
            metadata.slideId,
            Math.max(progress.rendered.get(metadata.slideId) ?? 0, version)
          );
        break;
      case 'open':
      case 'export':
        break;
      default:
        progress.wrote = true;
        if (invocation.operation === 'generatepage') progress.generated.add(version);
        if (metadata.inspectionRequired === true)
          progress.inspectionDue = Math.max(progress.inspectionDue, version);
    }
  }
  return [...documents].flatMap(([documentId, progress]) => {
    const { outline } = progress;
    if (!progress.wrote) return [];
    const completed = outline?.pages.filter((page) => page.status === 'completed').length ?? 0;
    const pages = (outline?.pages ?? []).flatMap((page, index) =>
      typeof page.slideId === 'string' &&
      typeof page.version === 'number' &&
      progress.generated.has(page.version) &&
      page.version > Math.max(progress.readAll, progress.rendered.get(page.slideId) ?? 0)
        ? [index + 1]
        : []
    );
    const unfinished =
      progress.generated.size > 0 && outline !== undefined && completed < outline.pages.length;
    const uninspected = progress.inspectionDue > progress.read;
    return unfinished || pages.length || uninspected
      ? [
          {
            documentId,
            name: progress.name,
            version: progress.version,
            ...(unfinished ? { generation: { completed, total: outline.pages.length } } : {}),
            pages,
            uninspected
          }
        ]
      : [];
  });
}
