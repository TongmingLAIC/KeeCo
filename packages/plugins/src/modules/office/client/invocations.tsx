import { useEffect } from 'react';
import type {
  RecordedInvocation,
  InvocationPresentation
} from '@keeco/shared/pluginUI/invocations';
import { OfficeGenerationActivity } from './OfficeGenerationActivity';
import { officeGenerationReference, officeGenerationReceipt } from './officeGeneration';

type GenerationActivity = {
  documentId: string;
  output: unknown;
  call: RecordedInvocation;
  nextPage: boolean;
};
function latestActivities(items: readonly RecordedInvocation[]) {
  const latest = new Map<string, GenerationActivity>();
  for (const call of items) {
    const receipt =
      officeGenerationReference(call.activity.output) ??
      officeGenerationReceipt(call.activity.output);
    if (receipt)
      latest.set(receipt.documentId, {
        documentId: receipt.documentId,
        output: call.activity.output,
        call,
        nextPage: false
      });
    else if (latest.size === 1 && /(?:^|[_.])generatepage$/.test(call.activity.operation ?? '')) {
      const activity = [...latest.values()][0];
      if (
        activity.call.activity.subject === call.activity.subject &&
        ['running', 'failed'].includes(call.status)
      )
        latest.set(activity.documentId, { ...activity, call, nextPage: true });
    }
  }
  // A run may span many model turns and plugin cards. Keep its current outline
  // at the latest relevant call, instead of repeating it in every old card.
  return [...latest.values()].map(({ call, output, nextPage }) => ({
    callId: call.id,
    render(running: boolean, grouped: boolean) {
      const live = running && call.status === 'running';
      const failed = call.status === 'failed';
      return (
        <OfficeGenerationActivity
          output={output}
          running={grouped ? nextPage && live : live}
          failed={grouped ? nextPage && failed : failed}
          nextPage={grouped ? nextPage : live || failed}
        />
      );
    }
  }));
}

function nativeOfficeDocumentRevision(
  item: RecordedInvocation
): { documentId: string; version: number } | undefined {
  if (item.status !== 'succeeded' || item.kind !== 'tool') return undefined;
  const scope = item.activity.details?.find((detail) => detail.label === 'Cordis 插件作用域');
  if (
    !scope?.items.some((row) =>
      row.some((field) => field.label === '插件' && field.text === 'keeco-office')
    )
  )
    return undefined;
  const receipt = item.activity.details?.find((detail) => detail.label === 'Document 回执');
  const fields = receipt?.items.flat() ?? [];
  const documentId = fields.find((field) => field.label === '文档 ID')?.text;
  const versionText = fields.find((field) => field.label === '版本')?.text;
  const version = Number(versionText);
  if (!documentId || !versionText || !Number.isSafeInteger(version) || version < 1)
    return undefined;
  return { documentId, version };
}

function RevisionObserver({ item }: { item: RecordedInvocation }) {
  const documentRevision = nativeOfficeDocumentRevision(item);
  const updatedDocumentId = documentRevision?.documentId;
  const updatedVersion = documentRevision?.version;
  useEffect(() => {
    if (!updatedDocumentId || !updatedVersion) return;
    window.dispatchEvent(
      new CustomEvent('office-document-updated', {
        detail: { documentId: updatedDocumentId, version: updatedVersion }
      })
    );
  }, [item.id, updatedDocumentId, updatedVersion]);
  return null;
}

export const officeInvocations: InvocationPresentation = {
  details: latestActivities,
  Observer: RevisionObserver
};
