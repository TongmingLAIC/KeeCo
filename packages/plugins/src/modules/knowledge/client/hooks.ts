import {
  useMutation,
  useQuery,
  useQueryClient,
  type UseMutationOptions,
  type UseQueryOptions
} from '@tanstack/react-query';
import { knowledgeApi } from '@keeco/plugins/knowledge/client/api/knowledge';
import {
  type CreateKnowledgeBaseRequest,
  type KnowledgeBase,
  type KnowledgeChunk,
  type KnowledgeDocument,
  type KnowledgeRetrievalResult,
  type KnowledgeScope,
  type KnowledgeWorkflowUsage,
  type RetrieveKnowledgeRequest,
  type UpdateKnowledgeBaseRequest
} from '@keeco/shared/api/types/knowledge';
import { ApiError } from '@keeco/shared/api/errors';
import { queryKeys } from '@keeco/shared/hooks/queryKeys';
import { keepUnchangedJson } from '@keeco/shared/hooks/useIdlePoll';

type QueryOptions<T> = Omit<UseQueryOptions<T, ApiError>, 'queryKey' | 'queryFn'>;

export function useKnowledgeBases(scope: KnowledgeScope, options?: QueryOptions<KnowledgeBase[]>) {
  return useQuery<KnowledgeBase[], ApiError>({
    queryKey: queryKeys.knowledge.bases(scope),
    queryFn: () => knowledgeApi(scope).list(),
    ...options
  });
}

export function useKnowledgeBase(
  scope: KnowledgeScope,
  id?: string,
  options?: QueryOptions<KnowledgeBase>
) {
  return useQuery<KnowledgeBase, ApiError>({
    ...options,
    queryKey: queryKeys.knowledge.base(scope, id ?? 'none'),
    queryFn: () => knowledgeApi(scope).get(id!),
    enabled: Boolean(id) && (options?.enabled ?? true)
  });
}

export function useCreateKnowledgeBase(
  scope: KnowledgeScope,
  options?: UseMutationOptions<KnowledgeBase, ApiError, CreateKnowledgeBaseRequest>
) {
  const queryClient = useQueryClient();
  return useMutation<KnowledgeBase, ApiError, CreateKnowledgeBaseRequest>({
    ...options,
    mutationFn: (body) => knowledgeApi(scope).create(body),
    onSuccess: async (base, variables, context, mutationContext) => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.knowledge.all });
      await options?.onSuccess?.(base, variables, context, mutationContext);
    }
  });
}

export function useUpdateKnowledgeBase(
  scope: KnowledgeScope,
  options?: UseMutationOptions<KnowledgeBase, ApiError, { id: string } & UpdateKnowledgeBaseRequest>
) {
  const queryClient = useQueryClient();
  return useMutation<KnowledgeBase, ApiError, { id: string } & UpdateKnowledgeBaseRequest>({
    ...options,
    mutationFn: ({ id, ...body }) => knowledgeApi(scope).update(id, body),
    onSuccess: async (base, variables, context, mutationContext) => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.knowledge.all });
      await options?.onSuccess?.(base, variables, context, mutationContext);
    }
  });
}

export function useDeleteKnowledgeBase(
  scope: KnowledgeScope,
  options?: UseMutationOptions<void, ApiError, { id: string }>
) {
  const queryClient = useQueryClient();
  return useMutation<void, ApiError, { id: string }>({
    ...options,
    mutationFn: ({ id }) => knowledgeApi(scope).remove(id),
    onSuccess: async (result, variables, context, mutationContext) => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.knowledge.all });
      await options?.onSuccess?.(result, variables, context, mutationContext);
    }
  });
}

export function useKnowledgeDocuments(
  scope: KnowledgeScope,
  knowledgeBaseId?: string,
  options?: QueryOptions<KnowledgeDocument[]>
) {
  return useQuery<KnowledgeDocument[], ApiError>({
    ...options,
    queryKey: queryKeys.knowledge.documents(scope, knowledgeBaseId ?? 'none'),
    queryFn: () => knowledgeApi(scope).listDocuments(knowledgeBaseId!),
    enabled: Boolean(knowledgeBaseId) && (options?.enabled ?? true)
  });
}

export function useUploadKnowledgeDocument(
  scope: KnowledgeScope,
  options?: UseMutationOptions<
    KnowledgeDocument,
    ApiError,
    { knowledgeBaseId: string; file: File; name?: string }
  >
) {
  const queryClient = useQueryClient();
  return useMutation<
    KnowledgeDocument,
    ApiError,
    { knowledgeBaseId: string; file: File; name?: string }
  >({
    ...options,
    mutationFn: ({ knowledgeBaseId, file, name }) =>
      knowledgeApi(scope).uploadDocument(knowledgeBaseId, file, name),
    onSuccess: async (document, variables, context, mutationContext) => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.knowledge.all });
      await options?.onSuccess?.(document, variables, context, mutationContext);
    }
  });
}

export function useRefreshKnowledgeDocument(
  scope: KnowledgeScope,
  options?: UseMutationOptions<KnowledgeDocument, ApiError, { id: string }>
) {
  const queryClient = useQueryClient();
  return useMutation<KnowledgeDocument, ApiError, { id: string }>({
    ...options,
    mutationFn: ({ id }) => knowledgeApi(scope).refreshDocument(id),
    onSuccess: async (document, variables, context, mutationContext) => {
      queryClient.setQueryData<KnowledgeDocument[]>(
        queryKeys.knowledge.documents(scope, document.knowledgeBaseId),
        (current) => {
          if (!current) return current;
          const index = current.findIndex((item) => item.id === document.id);
          if (index < 0) return current;
          const updated = keepUnchangedJson(current[index]!, document);
          if (updated === current[index]) return current;
          const next = [...current];
          next[index] = updated;
          return next;
        }
      );
      await options?.onSuccess?.(document, variables, context, mutationContext);
    }
  });
}

export function useDeleteKnowledgeDocument(
  scope: KnowledgeScope,
  options?: UseMutationOptions<void, ApiError, { id: string; knowledgeBaseId: string }>
) {
  const queryClient = useQueryClient();
  return useMutation<void, ApiError, { id: string; knowledgeBaseId: string }>({
    ...options,
    mutationFn: ({ id }) => knowledgeApi(scope).deleteDocument(id),
    onSuccess: async (result, variables, context, mutationContext) => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.knowledge.all });
      await options?.onSuccess?.(result, variables, context, mutationContext);
    }
  });
}

export function useKnowledgeChunks(
  scope: KnowledgeScope,
  knowledgeBaseId?: string,
  documentId?: string,
  options?: QueryOptions<KnowledgeChunk[]>
) {
  return useQuery<KnowledgeChunk[], ApiError>({
    ...options,
    queryKey: queryKeys.knowledge.chunks(scope, knowledgeBaseId ?? 'none', documentId ?? 'none'),
    queryFn: () => knowledgeApi(scope).listChunks(knowledgeBaseId!, documentId!),
    enabled: Boolean(knowledgeBaseId) && Boolean(documentId) && (options?.enabled ?? true)
  });
}

export function useAddKnowledgeChunk(
  scope: KnowledgeScope,
  options?: UseMutationOptions<
    KnowledgeChunk,
    ApiError,
    { knowledgeBaseId: string; documentId: string; content: string }
  >
) {
  const queryClient = useQueryClient();
  return useMutation<
    KnowledgeChunk,
    ApiError,
    { knowledgeBaseId: string; documentId: string; content: string }
  >({
    ...options,
    mutationFn: ({ knowledgeBaseId, documentId, content }) =>
      knowledgeApi(scope).addChunk(knowledgeBaseId, documentId, content),
    onSuccess: async (chunk, variables, context, mutationContext) => {
      await queryClient.invalidateQueries({
        queryKey: queryKeys.knowledge.chunks(scope, variables.knowledgeBaseId, variables.documentId)
      });
      await options?.onSuccess?.(chunk, variables, context, mutationContext);
    }
  });
}

export function useUpdateKnowledgeChunk(
  scope: KnowledgeScope,
  options?: UseMutationOptions<
    KnowledgeChunk,
    ApiError,
    { knowledgeBaseId: string; documentId: string; chunkId: string; content: string }
  >
) {
  const queryClient = useQueryClient();
  return useMutation<
    KnowledgeChunk,
    ApiError,
    { knowledgeBaseId: string; documentId: string; chunkId: string; content: string }
  >({
    ...options,
    mutationFn: ({ knowledgeBaseId, documentId, chunkId, content }) =>
      knowledgeApi(scope).updateChunk(knowledgeBaseId, documentId, chunkId, content),
    onSuccess: async (chunk, variables, context, mutationContext) => {
      await queryClient.invalidateQueries({
        queryKey: queryKeys.knowledge.chunks(scope, variables.knowledgeBaseId, variables.documentId)
      });
      await options?.onSuccess?.(chunk, variables, context, mutationContext);
    }
  });
}

export function useDeleteKnowledgeChunk(
  scope: KnowledgeScope,
  options?: UseMutationOptions<
    void,
    ApiError,
    { knowledgeBaseId: string; documentId: string; chunkId: string }
  >
) {
  const queryClient = useQueryClient();
  return useMutation<
    void,
    ApiError,
    { knowledgeBaseId: string; documentId: string; chunkId: string }
  >({
    ...options,
    mutationFn: ({ knowledgeBaseId, documentId, chunkId }) =>
      knowledgeApi(scope).deleteChunk(knowledgeBaseId, documentId, chunkId),
    onSuccess: async (result, variables, context, mutationContext) => {
      await queryClient.invalidateQueries({
        queryKey: queryKeys.knowledge.chunks(scope, variables.knowledgeBaseId, variables.documentId)
      });
      await options?.onSuccess?.(result, variables, context, mutationContext);
    }
  });
}

/** Retrieval is an on-demand probe, not a cached view — model it as a mutation. */
export function useRetrieveKnowledge(
  scope: KnowledgeScope,
  options?: UseMutationOptions<
    KnowledgeRetrievalResult[],
    ApiError,
    { knowledgeBaseId: string } & RetrieveKnowledgeRequest
  >
) {
  return useMutation<
    KnowledgeRetrievalResult[],
    ApiError,
    { knowledgeBaseId: string } & RetrieveKnowledgeRequest
  >({
    ...options,
    mutationFn: ({ knowledgeBaseId, ...body }) =>
      knowledgeApi(scope).retrieve(knowledgeBaseId, body)
  });
}

export function useKnowledgeWorkflowUsage(
  scope: KnowledgeScope,
  knowledgeBaseId?: string,
  options?: QueryOptions<KnowledgeWorkflowUsage[]>
) {
  return useQuery<KnowledgeWorkflowUsage[], ApiError>({
    ...options,
    queryKey: queryKeys.knowledge.workflowUsage(scope, knowledgeBaseId ?? 'none'),
    queryFn: () => knowledgeApi(scope).listWorkflowUsage(knowledgeBaseId!),
    enabled: Boolean(knowledgeBaseId) && (options?.enabled ?? true)
  });
}
