const permissionLabels = new Map([
  ['connector.http-request.get', '读取已授权的 HTTP 服务'],
  ['connector.http-request.post', '向已授权的 HTTP 服务发送请求']
]);
export const connectionPermissionLabel = (permission: string) => permissionLabels.get(permission);
