import type { Plugin } from '@keeco/cordis';
import { officeSnapshotKinds } from './filePreviews';
import { officeWriteActivity } from './writeActivity';

export const OFFICE_UI_VERSIONS = ['0.1.0'] as const;

export function createOfficeUIPlugin(): Plugin.Object {
  return {
    name: 'keeco-office-ui',
    inject: ['slots'],
    apply(ctx) {
      ctx.slots.register(
        {
          name: 'session.extensions',
          id: 'keeco.office-use',
          matches: (owner) => Boolean(officeWriteActivity(owner))
        },
        async () => (await import('./OfficeUse')).OfficeUse
      );
      for (const key of officeSnapshotKinds) {
        ctx.slots.register(
          {
            name: 'resource.viewer',
            key,
            matches: ({ description }) =>
              Boolean(description.documentId && description.documentVersion)
          },
          async () => (await import('./OfficeSnapshotPreview')).OfficeSnapshotPreview
        );
      }
    }
  };
}
