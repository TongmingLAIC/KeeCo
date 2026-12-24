import { afterEach, expect, it, vi } from 'vitest';
import * as api from '@keeco/shared/api/client';
import { invokeTemplateOperation } from './templateApi';

afterEach(() => vi.restoreAllMocks());

it.each([
  'listtemplates',
  'previewtemplate',
  'savetemplate',
  'confirmtemplate',
  'revoketemplate'
] as const)(
  'sends %s to the template library with the original invocation context',
  async (operation) => {
    const request = vi.spyOn(api, 'apiRequest').mockResolvedValue({ templates: [] });
    const input =
      operation === 'savetemplate'
        ? { attachmentId: 'upload', name: '提案', format: 'docx', kind: 'template' }
        : {};
    const signal = new AbortController().signal;
    await invokeTemplateOperation(operation, input, 'request-id', signal);
    expect(request).toHaveBeenCalledExactlyOnceWith(
      '/api/self/v1/plugins/deployment%3Akeeco.templates.library/tools/' + operation,
      { method: 'POST', body: { input }, headers: { 'Idempotency-Key': 'request-id' }, signal }
    );
  }
);

it('does not fall back to Office when a personal write is rejected', async () => {
  const error = new Error('模板库已停用');
  const request = vi.spyOn(api, 'apiRequest').mockRejectedValue(error);
  await expect(
    invokeTemplateOperation('savetemplate', { attachmentId: 'upload' }, 'request-id')
  ).rejects.toBe(error);
  expect(request).toHaveBeenCalledTimes(1);
});

it('keeps project templates in the project scope and Office document creation in Office', async () => {
  const request = vi.spyOn(api, 'apiRequest').mockResolvedValue({});
  await invokeTemplateOperation(
    'savetemplate',
    { attachmentId: 'upload' },
    'save',
    undefined,
    'project-one'
  );
  await invokeTemplateOperation('create', { title: '报告' }, 'create');
  await invokeTemplateOperation('listbrands', {});
  expect(request.mock.calls.map(([url]) => url)).toEqual([
    '/api/v1/projects/project-one/templates/savetemplate',
    '/api/self/v1/plugins/deployment%3Akeeco.office.office/tools/create',
    '/api/self/v1/plugins/deployment%3Akeeco.office.office/tools/listbrands'
  ]);
});
