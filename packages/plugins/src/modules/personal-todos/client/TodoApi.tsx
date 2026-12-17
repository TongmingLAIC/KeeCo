import { createContext, useContext, useMemo } from 'react';
import { apiCommand, apiGet } from '@keeco/shared/api';
export type TodoItemFailure = (id: string, error: unknown, read?: boolean) => Promise<void>;
const Context = createContext({ get: apiGet, command: apiCommand, remote: false });
export function TodoApiProvider({
  connectionId,
  children
}: {
  connectionId?: string;
  children: React.ReactNode;
}) {
  const value = useMemo(() => {
    if (!connectionId) return { get: apiGet, command: apiCommand, remote: false };
    const request = <T,>(input: unknown, signal?: AbortSignal) =>
      apiCommand<T>(
        '/api/v1/account/resources/todos',
        { connectionId, input },
        { ...(signal ? { signal } : {}) }
      );
    const get: typeof apiGet = <T,>(path: string, options?: Parameters<typeof apiGet>[1]) => {
      const root = '/api/v1/personal-todos',
        suffix = path.slice(root.length);
      if (!path.startsWith(root)) return apiGet<T>(path, options);
      const input =
        suffix === '/capabilities'
          ? { action: 'capabilities' }
          : suffix === '/people'
            ? { action: 'people', ...options?.query }
            : suffix
              ? { action: 'get', id: decodeURIComponent(suffix.slice(1)) }
              : { action: 'list', ...options?.query };
      return request<T>(input, options?.signal ?? undefined);
    };
    const command: typeof apiCommand = <T,>(
      path: string,
      body: unknown,
      options?: Parameters<typeof apiCommand>[2]
    ) => {
      const root = '/api/v1/personal-todos';
      if (!path.startsWith(root)) return apiCommand<T>(path, body, options);
      const parts = path.slice(root.length).split('/').filter(Boolean);
      return request<T>(
        {
          action:
            parts[1] === 'share'
              ? 'share'
              : parts[1] === 'delete'
                ? 'delete'
                : parts[0]
                  ? 'update'
                  : 'create',
          ...(parts[0] ? { id: decodeURIComponent(parts[0]) } : {}),
          body
        },
        options?.signal ?? undefined
      );
    };
    return { get, command, remote: true };
  }, [connectionId]);
  return <Context.Provider value={value}>{children}</Context.Provider>;
}
export const useTodoApi = () => useContext(Context);
