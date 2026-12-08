import { desktopText, type DesktopLanguage } from './localization.js';
export interface StartupDiagnostic {
  code: string;
  message: string;
  action: string;
}

export interface StartupTimeoutAttribution {
  /** Last stage the backend reported before the deadline won. */
  stage: string | null;
  /** Milliseconds the host actually waited. */
  waitedMs: number;
  /** Backend log path shown to the user. */
  logPath: string | null;
  /** Total budget that elapsed; the floor for the reported wait. */
  timeoutMs: number;
}

/**
 * The timeout dialog reports the real cause: the stuck stage, how long the
 * host waited, and where the log lives. Disk advice stays out — the timeout
 * itself says nothing about disk state (that surface never classifies a
 * failure as disk-related).
 */
export function startupTimeoutCopy(
  attribution: StartupTimeoutAttribution,
  language: DesktopLanguage
): { message: string; details: string[] } {
  const waitedSeconds = Math.max(
    1,
    Math.round((attribution.waitedMs || attribution.timeoutMs) / 1000)
  );
  const stageLabel = attribution.stage
    ? language === 'en-US'
      ? `stage "${attribution.stage}"`
      : `阶段「${attribution.stage}」`
    : '';
  const message = `${desktopText('本地服务启动超时', language)}${language === 'en-US' ? '. ' : '。'}${desktopText(
    '启动在{{v0}}已等待 {{v1}} 秒仍未就绪，请查看日志文件后重试，不要删除数据库或密钥库。',
    language,
    { v0: stageLabel, v1: waitedSeconds }
  )}`;
  const details = attribution.logPath
    ? [desktopText('日志文件：{{v0}}', language, { v0: attribution.logPath })]
    : [];
  return { message, details };
}

/** Only fixed codes cross into the failure surface; exception payloads may contain secrets. */
export function startupDiagnostic(
  code: string,
  language: DesktopLanguage = 'zh-CN'
): StartupDiagnostic {
  const known: Record<string, [string, string]> = {
    desktop_data_root_unwritable: [
      '无法写入数据目录',
      '请检查所选目录的权限和磁盘空间后重新启动。现有数据不会被自动迁移或删除。'
    ],
    desktop_template_missing: [
      '安装文件不完整',
      '请使用完整安装包重新安装 KeeCo，保留原有数据目录。'
    ],
    desktop_node_runtime_missing: [
      '缺少本地运行组件',
      '安装版请重新安装完整包；开发环境请从工作区开发入口启动并指定 Node 24。'
    ],
    desktop_backend_missing: ['缺少本地服务文件', '请重新安装完整版本，保留原有数据目录。'],
    desktop_node_binary_required: [
      '尚未指定开发运行组件',
      '请通过当前工作区的开发入口启动，并使用受支持的 Node 运行时。'
    ],
    backend_spawn_failed: [
      '本地服务无法启动',
      '请检查安装是否完整、系统是否允许执行运行组件，再重新启动。'
    ],
    backend_start_timeout: [
      // Timeout dialogs report the real stuck stage, wait time and log path
      // (main.ts composes them); this fallback stays disk-neutral because the
      // timeout itself says nothing about disk state.
      '本地服务启动超时',
      '请检查本地服务日志后重试。不要删除数据库或密钥库。'
    ],
    backend_exited: [
      '本地服务在启动期间退出',
      '请检查本地服务日志并确认安装版本与数据兼容，不要删除数据库或密钥库。'
    ],
    desktop_config_invalid: ['本地配置无法读取', '请修复本地配置后重启，保留数据目录与密钥库。'],
    desktop_config_missing: [
      '本地配置缺少必要字段',
      '请检查本地监听地址、端口和来源配置，保留数据目录与密钥库。'
    ],
    desktop_config_mismatch: ['本地配置不一致', '请将本地来源地址与服务监听端口保持一致后重启。'],
    desktop_arg_invalid: ['启动参数无效', '请检查启动参数，或从正常应用入口启动。'],
    renderer_load_failed: [
      '界面加载失败',
      '可重新启动应用；如果仍然失败，请检查安装文件和本地服务状态。'
    ]
  };
  const safeCode = /^[a-z0-9_]{1,80}$/u.test(code) ? code : 'desktop_start_failed';
  const [message, action] = known[safeCode] ?? [
    'KeeCo 启动失败',
    '请记录下方错误代码并检查本地日志后重试，保留现有数据和密钥库。'
  ];
  return {
    code: safeCode,
    message: desktopText(message, language),
    action: desktopText(action, language)
  };
}
