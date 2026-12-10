import { ApiError, apiProblemCode } from '@keeco/shared/api/errors';

export function isTransientSessionReadError(error: unknown) {
  return (
    error instanceof TypeError ||
    (error instanceof ApiError &&
      ([0, 408, 429].includes(error.status) ||
        (error.status === 409 && apiProblemCode(error) === 'peer_read_changed') ||
        error.status >= 500))
  );
}
