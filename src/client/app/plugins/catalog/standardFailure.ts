import { ApiError, apiProblemCode } from '../../../shared/api/errors';
import { interfaceCopy } from '../../../shared/interfaceCopy';
import { catalogFailure } from './failureContributions';

/** Only known server categories become copy; process output and remote messages are never rendered. */
export function standardPluginFailure(reason: string | null | undefined): string {
  const contributed = catalogFailure(reason);
  if (contributed) return contributed;
  switch (reason) {
    case 'activation_failed':
    case 'component_failed':
      return interfaceCopy('插件组件未能启动。');
    case 'connection_approval_required':
      return interfaceCopy('此版本尚未获得连接授权。请先恢复安装，再保存连接授权并启用。');
    case 'connection_approval_changed':
      return interfaceCopy('连接授权与当前版本不一致。请先恢复安装，再核对并保存连接授权。');
    case 'connection_failed':
      return interfaceCopy(
        '无法连接插件服务或启动插件程序。请检查服务和程序配置，恢复安装后再启用。'
      );
    case 'mcp_authentication_failed':
      return interfaceCopy('MCP 服务未接受凭据。请在 JSON 中更新凭据后重试。');
    case 'mcp_access_denied':
      return interfaceCopy('MCP 服务拒绝访问。请核对账号的服务权限后重试。');
    case 'mcp_endpoint_invalid':
      return interfaceCopy('MCP 服务地址不可用。请核对 JSON 中的 URL。');
    case 'mcp_service_unavailable':
      return interfaceCopy('MCP 服务暂时无法处理请求。请稍后重试。');
    case 'protocol_incompatible':
      return interfaceCopy('插件服务的协议版本不受当前宿主支持。请核对服务与宿主版本后再启用。');
    case 'manifest_dependency_unresolved':
      return interfaceCopy(
        '插件依赖尚未满足。请检查所需插件是否已启用、版本是否兼容，以及是否有多个提供方。'
      );
    case 'manifest_plugin_declaration_unsupported':
      return interfaceCopy(
        '此版本使用了旧的插件声明。请将 package.json 中的 keeco.plugin 移到 Cordis patch 的 keeco 行，并发布新版本。'
      );
    case 'bundle_contract_required':
      return interfaceCopy(
        '请在 Cordis patch 中添加 1.1 版 keeco 声明，列出公开能力。没有公开能力时填写 capabilities: []。'
      );
    case 'capability_contract_mismatch':
      return interfaceCopy(
        '插件声明与实际注册的能力不一致。请核对操作、输入输出、副作用及权限后重新发布。'
      );
    case 'credentials_unavailable':
      return interfaceCopy(
        '无法读取已授权的连接凭据。请检查宿主密钥库，或恢复安装后重新保存凭据。'
      );
    case 'host_unavailable':
    case 'owner_unavailable':
      return interfaceCopy('当前宿主无法运行此插件。请检查宿主连接及支持的运行方式。');
    case 'permission_denied':
    case 'unauthorized':
      return interfaceCopy('当前账号没有执行此操作的权限。请检查该插件的授权。');
    case 'package_changed':
    case 'asset_unavailable':
      return interfaceCopy('插件版本或文件已变化。请恢复安装，并重新核对安装版本。');
    case 'local_files_in_use':
      return interfaceCopy('还有其他安装在使用这些本地文件。请保留文件卸载，或先移除相关安装。');
    case 'cleanup_unconfirmed':
    case 'release_failed':
      return interfaceCopy('尚未确认插件资源已释放。请重试恢复安装；确认完成前不能重新启用。');
    case 'operation_canceled':
      return interfaceCopy('操作已中止。请恢复安装后再试。');
    case 'cas_conflict':
      return interfaceCopy('安装状态已变化。请按刷新后的状态继续操作。');
    case 'plugin_control_unsettled':
      return interfaceCopy('操作未确认，请刷新状态后重试。');
    case 'operation_pending':
      return interfaceCopy('插件仍有未结束的安装操作。请先恢复安装。');
    default:
      return interfaceCopy('插件操作失败，暂未取得具体原因。请检查运行状态并恢复安装后重试。');
  }
}

export function standardPluginActionFailure(
  cause: unknown,
  describeReason?: (reason: string) => string | undefined
): string {
  if (cause instanceof ApiError) {
    if (cause.status === 0) return interfaceCopy('请求连接中断。请以重新读取的安装状态为准。');
    const body = cause.body as { error?: { reason?: unknown } } | undefined;
    const reason =
      typeof body?.error?.reason === 'string' ? body.error.reason : apiProblemCode(cause);
    return (reason && describeReason?.(reason)) || standardPluginFailure(reason);
  }
  return interfaceCopy('操作请求未返回结果。请以重新读取的安装状态为准。');
}
