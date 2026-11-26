import {
  repositoryIntegrateReviewSchema,
  repositoryIntegrateSchema,
  type RepositoryIntegrateReviewRequest,
  type RepositoryIntegrateRequest,
  type RepositoryIntegrateReview,
  type RepositoryIntegrateResult,
  repositoryPushReviewSchema,
  repositoryFetchRequestSchema,
  repositoryCompareRequestSchema,
  repositoryCompareFileSchema,
  type RepositoryCompareRequest,
  type RepositoryCompareFileRequest,
  type RepositoryComparison,
  type RepositoryComparisonPatch,
  type RepositoryFetchRequest,
  repositoryPushRequestSchema,
  repositoryPushLookupSchema,
  repositoryPushListSchema,
  type RemoteRepositoryView,
  type RepositoryProvider,
  type RepositoryProjectRef,
  type RepositoryPushReviewRequest,
  type RepositoryPushRequest,
  type RepositoryPushReview,
  type RepositoryPushSubmission,
  type RepositoryPushLookup,
  type RepositoryPushList,
  type RepositoryFetchResult
} from '@keeco/contracts';
import {
  ConnectorInvokeError,
  type ConnectorInvokeContext,
  type ConnectorOperation
} from '@keeco/connections';

export interface RepositoryPushContext {
  authority: NonNullable<ConnectorInvokeContext['authority']>;
  signal: AbortSignal;
  markEffectStarted?: () => void;
}
export interface RepositoryPushSource extends RepositoryPushContext {
  repository: RemoteRepositoryView;
  token: string;
  login: string;
}
/** Implemented by a trusted project runtime, never selected through operation input. */
export interface RepositoryPushHost {
  integrateReview?(
    input: RepositoryPushContext & {
      repository: RemoteRepositoryView;
      request: RepositoryIntegrateReviewRequest;
    }
  ): Promise<RepositoryIntegrateReview>;
  integrate?(
    input: RepositoryPushContext & {
      repository: RemoteRepositoryView;
      request: RepositoryIntegrateRequest;
    }
  ): Promise<RepositoryIntegrateResult>;
  compare?(
    input: RepositoryPushContext & {
      repository: RemoteRepositoryView;
      request: RepositoryCompareRequest;
    }
  ): Promise<RepositoryComparison>;
  patch?(
    input: RepositoryPushContext & {
      repository: RemoteRepositoryView;
      request: RepositoryCompareFileRequest;
    }
  ): Promise<RepositoryComparisonPatch>;
  fetch?(
    input: RepositoryPushSource & {
      request: RepositoryFetchRequest;
      verifyRepository(): Promise<void>;
    }
  ): Promise<RepositoryFetchResult>;
  review(
    input: RepositoryPushSource & { request: RepositoryPushReviewRequest }
  ): Promise<RepositoryPushReview>;
  push(
    input: RepositoryPushSource & { request: RepositoryPushRequest }
  ): Promise<RepositoryPushSubmission>;
  list(
    input: RepositoryPushContext & { provider: RepositoryProvider; request: RepositoryPushList }
  ): Promise<RepositoryPushSubmission[]>;
  verify(
    input: RepositoryPushContext & {
      repository: RemoteRepositoryView;
      request: RepositoryPushLookup;
      readHead(branch: string, signal: AbortSignal): Promise<string>;
    }
  ): Promise<RepositoryPushSubmission>;
}
const properties = {
  owner: { type: 'string', description: 'Repository owner (user or organization name).' },
  repo: { type: 'string', description: 'Repository name, without the owner prefix.' },
  projectId: { type: 'string', description: 'KeeCo project ID holding the local clone.' },
  branch: { type: 'string', description: 'Remote branch name, e.g. main.' }
};
const comparisonProperties = {
  ...properties,
  expectedRepositoryId: {
    type: 'string',
    description: 'Repository identity from the latest fetch receipt; a mismatch refuses the call.'
  },
  localCommit: {
    type: ['string', 'null'],
    description: 'Local HEAD commit at the last observation; null when the branch has no commits.'
  },
  remoteCommit: { type: 'string', description: 'Exact fetched remote commit to compare against.' }
};
export const repositoryComparisonOperations: ConnectorOperation[] = [
  {
    id: 'compare',
    title: '审阅获取的文件变更',
    effect: 'none',
    timeoutMs: 90_000,
    description:
      'Compare the common ancestor to the exact fetched remote commit. Local HEAD and the managed remote observation must still match. Unrelated history is explicitly a direct tree comparison; no merge is performed. At most 500 files are returned, with truncation reported.',
    inputSchema: {
      type: 'object',
      properties: comparisonProperties,
      required: Object.keys(comparisonProperties),
      additionalProperties: false
    }
  },
  {
    id: 'compare-file',
    title: '读取已审阅文件差异',
    effect: 'none',
    timeoutMs: 90_000,
    description:
      'Read one immutable file patch from an exact comparison revision. Never reads working files or follows file symlinks; large/binary/metadata-only changes are explicit.',
    inputSchema: {
      type: 'object',
      properties: {
        ...comparisonProperties,
        path: { type: 'string', description: 'Repository-relative file path from the comparison.' },
        expectedRevision: {
          type: 'string',
          description: 'Comparison revision from the compare receipt; a mismatch refuses the call.'
        }
      },
      required: [...Object.keys(comparisonProperties), 'path', 'expectedRevision'],
      additionalProperties: false
    }
  }
];
const integrationProperties = {
  ...comparisonProperties,
  expectedComparisonRevision: {
    type: 'string',
    description: 'Comparison revision from the compare receipt; a mismatch refuses the call.'
  }
};
export const repositoryIntegrationOperations: ConnectorOperation[] = [
  {
    id: 'integrate-review',
    title: '审阅远端合入',
    effect: 'none',
    timeoutMs: 90_000,
    description:
      'Review applying an exact fetched commit to the current local branch. Checks current comparison, index, work files, Git operation and affected paths. Does not change files.',
    inputSchema: {
      type: 'object',
      properties: integrationProperties,
      required: Object.keys(integrationProperties),
      additionalProperties: false
    }
  },
  {
    id: 'integrate',
    title: '合入已审阅远端提交',
    effect: 'external-unknown',
    effectBoundary: 'explicit',
    timeoutMs: 90_000,
    description:
      'Explicitly apply the reviewed remote commit to the local branch. Fast-forward when possible; divergent histories stop before committing and use the project Git continuation/abort workflow. Never stashes, resets, pushes, retries or changes upstream configuration. Unknown results require state inspection.',
    inputSchema: {
      type: 'object',
      properties: {
        ...integrationProperties,
        expectedRevision: {
          type: 'string',
          description: 'Review revision from integrate-review; a mismatch refuses the call.'
        },
        confirm: { const: true, description: 'Must be exactly true to execute the reviewed write.' }
      },
      required: [...Object.keys(integrationProperties), 'expectedRevision', 'confirm'],
      additionalProperties: false
    }
  }
];
export const repositoryFetchOperation: ConnectorOperation = {
  id: 'fetch',
  title: '获取远端分支更新',
  effect: 'idempotent',
  timeoutMs: 300_000,
  description:
    'Download one authorized remote branch into the project object database and a managed observation ref. Does not merge, check out, edit working files or index, configure upstreams, push, or delete refs. Returned comparison is against localCommit at fetchedAt. A failure may leave downloaded objects or an updated observation; it is not a failed remote write.',
  inputSchema: {
    type: 'object',
    properties: {
      ...properties,
      expectedRepositoryId: {
        type: 'string',
        description:
          'Repository identity from the earlier repository read; a mismatch refuses the call.'
      }
    },
    required: [...Object.keys(properties), 'expectedRepositoryId'],
    additionalProperties: false
  }
};
export const repositoryPushOperations: ConnectorOperation[] = [
  {
    id: 'verify-push',
    title: '核验推送的远端提交',
    effect: 'none',
    timeoutMs: 90_000,
    description:
      'Read the original submission by commandKey and observe its exact remote branch. This never pushes or changes the original write receipt. A matching observed commit proves only the branch value at checkedAt; a different or unreadable branch does not prove the write failed.',
    inputSchema: {
      type: 'object',
      properties: {
        owner: properties.owner,
        repo: properties.repo,
        projectId: properties.projectId,
        commandKey: {
          type: 'string',
          description: 'Idempotency key of the original push submission.'
        }
      },
      required: ['owner', 'repo', 'projectId', 'commandKey'],
      additionalProperties: false
    }
  },
  {
    id: 'push-review',
    title: '审阅待推送提交',
    effect: 'none',
    timeoutMs: 90_000,
    description:
      'Review the local project commit and the chosen remote branch before pushing. Retain the returned revision; this does not grant push permission.',
    inputSchema: {
      type: 'object',
      properties,
      required: Object.keys(properties),
      additionalProperties: false
    }
  },
  {
    id: 'push',
    title: '推送已审阅提交',
    effect: 'external-unknown',
    effectBoundary: 'explicit',
    timeoutMs: 300_000,
    description:
      'Push the exact reviewed commit with independent push authorization. Reuse commandKey and identical arguments when a response is lost. Pending or unknown is not permission to issue another write; query push-submissions. Does not force-rewrite history or push tags.',
    inputSchema: {
      type: 'object',
      properties: {
        ...properties,
        expectedRevision: {
          type: 'string',
          description: 'Review revision from push-review; a mismatch refuses the call.'
        },
        commandKey: {
          type: 'string',
          description:
            'Idempotency key for this push; reuse it verbatim when a response is lost. Never issue a second key for the same write.'
        }
      },
      required: [...Object.keys(properties), 'expectedRevision', 'commandKey'],
      additionalProperties: false
    }
  },
  {
    id: 'push-submissions',
    title: '查询自己的推送记录',
    effect: 'none',
    description:
      'Read the latest 50 submissions owned by this account, connection, repository and project, or one exact commandKey regardless of age. Never resends a write.',
    inputSchema: {
      type: 'object',
      properties: {
        owner: properties.owner,
        repo: properties.repo,
        projectId: properties.projectId,
        commandKey: {
          type: 'string',
          description: 'Optional: return only the submission with this exact idempotency key.'
        }
      },
      required: ['owner', 'repo', 'projectId'],
      additionalProperties: false
    }
  }
];
export async function invokeRepositoryPush(
  operation: string,
  input: Record<string, unknown>,
  context: ConnectorInvokeContext,
  provider: RepositoryProvider,
  host: RepositoryPushHost,
  source: (
    target: RepositoryProjectRef
  ) => Promise<Omit<RepositoryPushSource, keyof RepositoryPushContext>>,
  readHead: (
    target: RepositoryProjectRef,
    repository: RemoteRepositoryView,
    branch: string,
    signal: AbortSignal
  ) => Promise<string>
) {
  if (!context.authority || !context.signal)
    throw new ConnectorInvokeError('repository_access_denied', '推送操作缺少当前账号授权。');
  const schema =
    operation === 'integrate-review'
      ? repositoryIntegrateReviewSchema
      : operation === 'integrate'
        ? repositoryIntegrateSchema
        : operation === 'compare'
          ? repositoryCompareRequestSchema
          : operation === 'compare-file'
            ? repositoryCompareFileSchema
            : operation === 'push'
              ? repositoryPushRequestSchema
              : operation === 'fetch'
                ? repositoryFetchRequestSchema
                : operation === 'push-review'
                  ? repositoryPushReviewSchema
                  : operation === 'verify-push'
                    ? repositoryPushLookupSchema
                    : repositoryPushListSchema;
  const parsed = schema.safeParse(input);
  if (!parsed.success)
    throw new ConnectorInvokeError('repository_invalid_input', '推送请求参数不合法。');
  const shared = {
    authority: context.authority,
    signal: context.signal,
    ...(context.markEffectStarted ? { markEffectStarted: context.markEffectStarted } : {})
  };
  await context.authority.revalidate();
  if (operation === 'push-submissions')
    return { submissions: await host.list({ ...shared, provider, request: parsed.data }) };
  const resolved = await source(parsed.data);
  context.signal.throwIfAborted();
  await context.authority.revalidate();
  if (operation === 'integrate-review' || operation === 'integrate') {
    if (operation === 'integrate-review' && host.integrateReview)
      return {
        review: await host.integrateReview({
          ...shared,
          repository: resolved.repository,
          request: repositoryIntegrateReviewSchema.parse(parsed.data)
        })
      };
    if (operation === 'integrate' && host.integrate)
      return {
        result: await host.integrate({
          ...shared,
          repository: resolved.repository,
          request: repositoryIntegrateSchema.parse(parsed.data)
        })
      };
    throw new ConnectorInvokeError('repository_unavailable', '当前宿主未提供合入能力。');
  }
  if (operation === 'compare' || operation === 'compare-file') {
    if (operation === 'compare' && host.compare)
      return {
        comparison: await host.compare({
          ...shared,
          repository: resolved.repository,
          request: repositoryCompareRequestSchema.parse(parsed.data)
        })
      };
    if (operation === 'compare-file' && host.patch)
      return {
        ...(await host.patch({
          ...shared,
          repository: resolved.repository,
          request: repositoryCompareFileSchema.parse(parsed.data)
        }))
      };
    throw new ConnectorInvokeError('repository_unavailable', '当前宿主未提供文件差异审阅能力。');
  }
  if (operation === 'fetch') {
    if (!host.fetch)
      throw new ConnectorInvokeError('repository_unavailable', '当前宿主未提供获取更新能力。');
    return {
      fetched: await host.fetch({
        ...shared,
        ...resolved,
        request: repositoryFetchRequestSchema.parse(parsed.data),
        verifyRepository: async () => {
          await context.authority!.revalidate();
          const current = await source(parsed.data);
          if (
            current.repository.externalId !== resolved.repository.externalId ||
            current.repository.fullName !== resolved.repository.fullName
          )
            throw new ConnectorInvokeError(
              'repository_review_changed',
              '获取期间仓库身份已变化，请重新选择仓库。'
            );
        }
      })
    };
  }
  if (operation === 'verify-push')
    return {
      submission: await host.verify({
        ...shared,
        repository: resolved.repository,
        request: repositoryPushLookupSchema.parse(parsed.data),
        readHead: (branch, signal) => readHead(parsed.data, resolved.repository, branch, signal)
      })
    };
  if (operation === 'push')
    return {
      submission: await host.push({
        ...shared,
        ...resolved,
        request: repositoryPushRequestSchema.parse(parsed.data)
      })
    };
  return {
    review: await host.review({
      ...shared,
      ...resolved,
      request: repositoryPushReviewSchema.parse(parsed.data)
    })
  };
}
