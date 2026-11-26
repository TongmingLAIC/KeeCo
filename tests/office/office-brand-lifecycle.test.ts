import { expect, it } from 'vitest';
import { InMemoryDocumentStore } from '@keeco/document';
import { newEntityId } from '@keeco/ids';
import { OfficeService } from '../../packages/plugins/src/modules/office/service/src/service.js';
import { memoryOfficeTemplateCatalog } from '../../packages/plugins/src/modules/office/template-catalog.js';

function serviceWith(templates: ReturnType<typeof memoryOfficeTemplateCatalog>) {
  return new OfficeService({
    store: new InMemoryDocumentStore(),
    templates,
    attachments: {
      read: async () => {
        throw new Error('attachment not requested');
      },
      publish: async () => {
        throw new Error('publication not requested');
      }
    },
    installationAuthorizer: { authorize: async () => true },
    compute: async () => {
      throw new Error('compute not requested');
    }
  });
}

it('requires a person to confirm a brand and lets a person revoke it', async () => {
  const actor = { tenantId: newEntityId(), userId: newEntityId() };
  const templates = memoryOfficeTemplateCatalog();
  const saved = await templates.saveBrand({
    actor,
    key: 'corp',
    name: '公司品牌',
    colors: { ink: '#010203' },
    manifestStatus: 'pending'
  });
  const service = serviceWith(templates);
  const context = {
    actor,
    installationId: 'local',
    callId: 'brand-lifecycle',
    turnId: 'turn',
    source: 'model' as const
  };
  const body = JSON.stringify({ brandId: saved.brandId });

  await expect(
    service.invokeWithContext(context, 'confirmbrand', body, 'model-confirm')
  ).rejects.toMatchObject({ code: 'permission_denied' });

  const listed = (await service.invoke(actor, 'listbrands', '{}', '')) as {
    brands: { manifestStatus?: string }[];
  };
  expect(listed.brands[0]?.manifestStatus).toBe('pending');

  await expect(
    service.invokeWithContext(
      { ...context, source: 'human' },
      'confirmbrand',
      body,
      'human-confirm'
    )
  ).resolves.toMatchObject({
    brands: [{ brandId: saved.brandId, manifestStatus: 'confirmed' }]
  });

  await expect(service.invoke(actor, 'confirmbrand', '{}', 'missing')).rejects.toMatchObject({
    code: 'invalid_request'
  });

  await expect(service.invoke(actor, 'revokebrand', body, 'revoke-brand')).resolves.toMatchObject({
    brands: []
  });
  expect((await templates.listBrands(actor)).some((kit) => kit.brandId === saved.brandId)).toBe(
    false
  );
});
