import type { LocalHostStartupStage } from '@keeco/contracts/local-browser-access';
import { desktopText, type DesktopLanguage } from './localization.js';

export type StartupStage = 'environment' | 'service' | LocalHostStartupStage | 'workspace';
export type StartupTimes = Partial<Record<StartupStage, number>>;
export type StartupDistribution = 'direct' | 'store' | 'development';
type NextAction = 'retry' | 'copy' | 'config' | 'install';

export interface StartupDiagnostic {
  code: string;
  message: string;
  action: string;
  next: NextAction;
}

type Guidance = readonly [title: string, instruction: string, next?: NextAction];
const install: Guidance = [
  '安装文件不完整',
  '请重新安装 KeeCo 的完整版本，然后打开原来的工作区。',
  'install'
];
const keychain: Guidance = [
  '无法使用系统钥匙库',
  '请解锁系统钥匙库，在系统询问时允许 KeeCo 访问，然后重试。'
];
const config: Guidance = [
  '无法读取启动配置',
  '可以定位配置文件，交给配置这台设备的人检查，修复后再试。',
  'config'
];

// Only these codes can enter a report. Even a single-word exception can contain private data.
const guidance: Readonly<Record<string, Guidance>> = {
  desktop_data_root_unwritable: [
    '无法写入数据文件夹',
    '请确认数据所在的磁盘已连接，且当前账户有写入权限，然后重试。'
  ],
  desktop_data_root_not_absolute: [
    '找不到指定的数据文件夹',
    '请使用数据文件夹的完整路径启动 KeeCo。'
  ],
  desktop_template_missing: install,
  desktop_backend_missing: install,
  desktop_renderer_missing: ['缺少工作区界面文件', install[1], 'install'],
  desktop_node_runtime_missing: ['缺少本地运行组件', install[1], 'install'],
  desktop_node_binary_required: install,
  backend_spawn_failed: ['本地服务无法启动', '请确认系统允许 KeeCo 运行，然后重试。'],
  backend_stop_pending: ['上一次启动仍在结束', '请稍后重试。如果问题持续，可以反馈诊断信息。'],
  backend_start_timeout: ['打开工作区超时', '本地服务没有及时响应。请稍后重试。'],
  backend_exited: ['工作区未能打开', 'KeeCo 在准备工作区时意外停止了。请再试一次。'],
  backend_crash_loop: ['本地服务多次中断', '可以复制诊断信息，帮助维护者排查中断的原因。', 'copy'],
  desktop_config_invalid: config,
  desktop_config_missing: config,
  desktop_config_mismatch: [
    '启动配置中的地址不一致',
    '请让配置这台设备的人检查本地地址和服务端口，修复后再试。',
    'config'
  ],
  desktop_port_unavailable: ['无法建立本机连接', '请稍后重试。如果问题持续，可以反馈诊断信息。'],
  desktop_arg_invalid: ['启动选项无效', '请从应用图标打开 KeeCo，或检查自定义的启动选项。'],
  renderer_load_failed: ['无法显示工作区', '界面加载中断了。请重新尝试打开工作区。'],
  host_key_unavailable: keychain,
  local_key_locked: keychain,
  local_key_unavailable: [
    '工作区密钥暂不可用',
    '请确认当前系统账户可以访问这份资料使用的钥匙库，再重试启动。'
  ],
  local_disk_full: ['可用磁盘空间不足', '请在存放 KeeCo 数据的磁盘上腾出空间，再重试启动。'],
  local_data_in_use: ['工作区正被占用', '请退出正在使用同一份资料的另一个 KeeCo，再回到这里重试。'],
  local_data_readonly: [
    '工作区资料只读',
    '请检查资料所在的磁盘和文件夹，让当前账户获得写入权限后重试。'
  ],
  local_data_newer: [
    '这份资料需要更新版本的 KeeCo',
    '请使用创建或上次打开这份资料的 KeeCo 版本，或安装更新的版本。',
    'install'
  ],
  local_data_check_failed: [
    '工作区资料未通过检查',
    '请保留原有资料，复制诊断信息并联系维护者确认恢复办法。',
    'copy'
  ],
  local_data_upgrade_failed: [
    '工作区资料升级中断',
    '请保留原有资料和备份，复制诊断信息并反馈这次升级问题。',
    'copy'
  ],
  local_port_in_use: ['本地连接已被占用', '请关闭使用同一服务端口的程序，然后重试。'],
  desktop_start_failed: [
    '工作区未能打开',
    'KeeCo 尚未确定中断原因。可以先重试，也可以复制诊断信息获取帮助。'
  ]
};

export function startupDiagnostic(
  code: string,
  language: DesktopLanguage = 'zh-CN',
  distribution: StartupDistribution = 'direct',
  stage?: StartupStage
): StartupDiagnostic {
  const safeCode = Object.hasOwn(guidance, code) ? code : 'desktop_start_failed';
  const [title, instruction, next = 'retry'] = guidance[safeCode]!;
  let action = instruction;
  if (safeCode === 'backend_exited' && stage === 'local-data')
    action = 'KeeCo 在打开本机资料时意外停止了。请重试启动。';
  if (safeCode === 'backend_exited' && stage === 'builtin-apps')
    action = 'KeeCo 在准备内置应用时意外停止了。请重试启动。';
  if (next === 'install' && distribution === 'store')
    action = '请通过 TestFlight 或 App Store 更新 KeeCo，再打开工作区。';
  if (next === 'install' && distribution === 'development')
    action =
      safeCode === 'local_data_newer'
        ? '请更新工作区代码，构建支持这份资料的版本后重试。'
        : '请确认已安装项目依赖，并从项目目录运行 npm run dev 重新构建桌面应用。';
  return {
    code: safeCode,
    message: desktopText(title, language),
    action: desktopText(action, language),
    next: next === 'install' && distribution !== 'direct' ? 'retry' : next
  };
}

const stages: Record<StartupStage, string> = {
  environment: '检查启动环境',
  service: '启动本地服务',
  'local-data': '打开本机资料',
  'builtin-apps': '准备内置应用',
  workspace: '加载工作区界面'
};

export function startupStageLabel(stage: StartupStage, language: DesktopLanguage): string {
  return desktopText(stages[stage], language);
}

export interface StartupReport {
  diagnostic: StartupDiagnostic;
  stage: StartupStage;
  started: StartupTimes;
  time: Date;
  version: string;
  system: string;
  attempt: number;
}

export function startupReportFields(
  report: StartupReport,
  language: DesktopLanguage
): [string, string][] {
  const time = new Intl.DateTimeFormat(language, {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
    timeZoneName: 'shortOffset'
  }).format(report.time);
  return [
    [desktopText('错误代码', language), report.diagnostic.code],
    [desktopText('启动步骤', language), startupStageLabel(report.stage, language)],
    [desktopText('发生时间', language), time],
    [desktopText('启动次数', language), String(report.attempt)],
    [desktopText('KeeCo 版本', language), report.version],
    [desktopText('操作系统', language), report.system]
  ];
}

export function startupReportText(report: StartupReport, language: DesktopLanguage): string {
  return [
    'KeeCo · ' + report.diagnostic.message,
    ...startupReportFields(report, language).map(([label, value]) => label + '  ' + value)
  ].join('\n');
}
