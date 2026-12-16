import { ApiError, apiProblemCode } from '@keeco/shared/api';

const METHOD_BY_STAGE = {
  idle: 'tenant.workflows.debug-runtime-revisions.executions.create',
  saving: 'tenant.workflows.debug-snapshots.create',
  compiling: 'tenant.workflows.debug-snapshots.runtime-revisions.create',
  starting: 'tenant.workflows.debug-runtime-revisions.executions.create',
  polling: 'runtime.executions.get',
  result: 'runtime.executions.result',
  done: 'runtime.executions.get'
} as const;

export type WorkflowDebugStage = keyof typeof METHOD_BY_STAGE;
type DebugMethod = (typeof METHOD_BY_STAGE)[WorkflowDebugStage];

export interface DebugPlatformStatus {
  method: DebugMethod;
  status: string;
  parameters?: Record<string, string>;
  code?: string;
  phase?: string;
  requestId?: string;
  childFailureCode?: string;
}

const FAILURE_COPY: Readonly<Record<string, string>> = {
  http_0: '网络连接暂时不可用，请检查网络后重试',
  http_401: '本次操作未获授权，请检查访问权限后重试',
  http_403: '当前账号没有运行这个工作流的权限',
  http_404: '当前工作流配置已不存在，请刷新页面',
  http_409: '工作流配置刚刚发生变化，请保存后重试',
  http_429: '当前请求较多，请稍后重试',
  workflow_debug_orphan_dependency: '工作流存在已删除节点留下的依赖，请保存后重试',
  debug_dependency_requires_candidate: '工作流依赖版本不可用，请检查子工作流或依赖配置后重试',
  workflow_debug_subworkflow_runtime_unavailable:
    '子工作流尚未发布到 {environmentId} 环境，请先发布对应版本后重试',
  workflow_debug_database_unavailable: '数据库暂时不可用，请确认数据库服务后重试',
  workflow_debug_compile_unavailable: '调试运行时编译失败，请检查具体编译环节',
  workflow_debug_plugin_selection_unavailable: '调试工作流插件选择暂时不可用，请检查插件配置',
  workflow_debug_plugin_default_policy_unavailable:
    '调试工作流默认插件策略不可用，请检查租户插件策略',
  workflow_debug_plugin_selection_store_unavailable:
    '调试工作流插件选择存储不可用，请检查数据库服务',
  workflow_debug_plugin_selection_resolution_failed:
    '调试工作流插件选择解析失败，请检查插件投影和策略',
  workflow_debug_plugin_selection_publish_failed: '调试工作流插件选择发布失败，请稍后重试',
  workflow_debug_deployment_policy_unavailable: '调试运行时部署策略暂时不可用，请检查运行环境配置',
  workflow_debug_dependency_unavailable: '工作流依赖暂时无法解析，请检查依赖版本和授权',
  workflow_debug_plugin_binding_unavailable: '工作流插件绑定暂时不可用，请检查插件配置',
  workflow_debug_model_revision_unavailable: '调试工作流使用的模型版本不可用，请检查模型配置',
  workflow_debug_provider_credential_unavailable: '模型服务凭据不可用，请检查默认模型凭据',
  workflow_debug_plugin_composition_unavailable: '调试工作流的插件组合不可用，请检查插件配置',
  workflow_debug_runtime_executor_unavailable: '运行器暂未就绪，请确认 Runtime Executor 已启动',
  workflow_debug_execution_data_unavailable: '执行数据暂时不可用，请稍后重试',
  workflow_debug_result_unavailable: '执行已完成，但结果暂时无法读取，请稍后重试',
  workflow_execution_result_pending: '执行已完成，结果正在同步，请稍后重试'
};

// Host-owned copy is declared by wire method and status. It is rendered only
// in a platform status row; conversation bodies contain user/model output.
const HOST_COPY: Readonly<Record<DebugMethod, Readonly<Record<string, string>>>> = {
  'tenant.workflows.debug-snapshots.create': {
    ...FAILURE_COPY,
    internal_error: '保存草稿或创建调试快照失败，请稍后重试'
  },
  'tenant.workflows.debug-snapshots.runtime-revisions.create': {
    ...FAILURE_COPY,
    internal_error: '编译调试运行时失败，请稍后重试'
  },
  'tenant.workflows.debug-runtime-revisions.executions.create': {
    ...FAILURE_COPY,
    internal_error: '启动调试执行失败，请稍后重试'
  },
  'runtime.executions.get': {
    ...FAILURE_COPY,
    running: '正在生成…',
    waiting: '本轮调试正在等待，请查看上方待办。',
    suspended: '本轮调试已暂停，等待外部条件恢复后会自动继续。',
    cancelled: '本轮调试已停止。',
    failed: '本轮执行失败。',
    timed_out: '本轮调试已超时。',
    internal_error: '等待调试执行完成失败，请稍后重试'
  },
  'runtime.executions.result': {
    ...FAILURE_COPY,
    non_conversational_output: '工作流已完成，未返回对话文本。',
    internal_error: '读取调试结果失败，请稍后重试'
  }
};

export function workflowDebugPlatformCopy(status: DebugPlatformStatus): string {
  const copy = HOST_COPY[status.method][status.status];
  if (!copy) return status.method;
  return copy.replace(/\{(\w+)\}/g, (_, key: string) => status.parameters?.[key] ?? '对应');
}

export function workflowDebugPlatformFailure(
  error: unknown,
  stage: WorkflowDebugStage = 'starting'
): DebugPlatformStatus {
  const method = METHOD_BY_STAGE[stage];
  if (!(error instanceof ApiError)) return { method, status: 'unavailable' };
  const code = apiProblemCode(error);
  const httpStatus = `http_${error.status}`;
  const status =
    code && HOST_COPY[method][code]
      ? code
      : HOST_COPY[method][httpStatus]
        ? httpStatus
        : (code ?? 'unavailable');
  const body =
    error.body && typeof error.body === 'object'
      ? (error.body as Record<string, unknown>)
      : undefined;
  return {
    method,
    status,
    parameters: {
      environmentId: typeof body?.environmentId === 'string' ? body.environmentId : '对应'
    },
    code: code && code !== 'internal_error' ? code : undefined,
    phase: typeof body?.debugPhase === 'string' ? body.debugPhase : undefined,
    requestId: error.requestId
  };
}
