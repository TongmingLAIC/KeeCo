import { apiCommand } from '@keeco/shared/api/client';
import { ApiError, apiProblemCode } from '@keeco/shared/api/errors';

export const workPath = '/api/v1/feishu/work';

export function workCommand<T>(path: '' | '/preview' | '/chats' | '/respond', body: unknown) {
  const options = { inheritTenantScope: false };
  switch (path) {
    case '':
      return apiCommand<T>('/api/v1/feishu/work', body, options);
    case '/preview':
      return apiCommand<T>('/api/v1/feishu/work/preview', body, options);
    case '/chats':
      return apiCommand<T>('/api/v1/feishu/work/chats', body, options);
    case '/respond':
      return apiCommand<T>('/api/v1/feishu/work/respond', body, options);
  }
}

export function workError(error: unknown, fallback: string) {
  return error instanceof ApiError && apiProblemCode(error) === 'feishu_work_unavailable'
    ? error.message
    : fallback;
}
