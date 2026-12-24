import { ApiError, apiProblemCode } from '@keeco/shared/api/errors';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';

export function attachmentReadFailure(error: unknown, fallback: string) {
  if (
    error instanceof ApiError &&
    (error.status === 410 || (error.status === 409 && !isTransientSessionReadError(error)))
  )
    return interfaceCopy('无法读取原文件，请检查文件位置和访问权限。');
  return fallback;
}

export function isTransientSessionReadError(error: unknown) {
  return (
    error instanceof TypeError ||
    (error instanceof ApiError &&
      ([0, 408, 429].includes(error.status) ||
        (error.status === 409 && apiProblemCode(error) === 'peer_read_changed') ||
        error.status >= 500))
  );
}
