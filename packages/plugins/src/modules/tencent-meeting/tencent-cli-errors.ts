/** Only fixed messages leave the adapter; official logs may include private payloads. */
export function tencentCliLoginError(detail: string, code: number | null, aborted: boolean) {
  if (aborted) return '腾讯会议授权已中断，请重试。';
  if (/keychain|keyring|master key/i.test(detail))
    return '腾讯会议官方组件无法访问系统钥匙串，请确认系统钥匙串可用后重试。';
  if (/save user config failed|save encrypted config|update app metadata/i.test(detail))
    return '腾讯会议官方组件未能保存授权凭据，请重试。';
  if (/timeout|timed out|deadline/i.test(detail))
    return '腾讯会议官方组件等待授权或网络响应超时，请重试。';
  if (
    /no such host|connection refused|network is unreachable|tls handshake|connection reset|unexpected EOF|network error/i.test(
      detail
    )
  )
    return '腾讯会议官方组件连接授权服务失败，请检查网络后重试。';
  if (/polling authorization result failed/i.test(detail))
    return '腾讯会议官方组件未能接收授权结果，请重试。';
  return `腾讯会议官方组件未完成登录（${code === null ? '进程终止' : `退出码 ${code}`}），请重试。`;
}
