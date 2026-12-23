import { apiRequest } from '@keeco/shared/api/client';
import type { OfficeDocument } from '@keeco/shared/api/types/office';
import { templateOffice, type TemplateOffice } from '@keeco/shared/pluginUI/templateOffice';
import { isTemplateLibraryOperation, templateLibraryInstallation } from '../public';

export const invokeTemplateOperation: TemplateOffice['invokeTemplateOperation'] = (
  operation,
  input,
  requestKey,
  signal,
  projectId
) => {
  if (projectId || !isTemplateLibraryOperation(operation))
    return (
      templateOffice?.invokeTemplateOperation(operation, input, requestKey, signal, projectId) ??
      Promise.reject(new Error('文档编辑功能暂不可用'))
    );
  return apiRequest<OfficeDocument>(
    `/api/self/v1/plugins/${encodeURIComponent(templateLibraryInstallation)}/tools/${operation}`,
    {
      method: 'POST',
      body: { input },
      headers: requestKey ? { 'Idempotency-Key': requestKey } : undefined,
      signal
    }
  );
};
