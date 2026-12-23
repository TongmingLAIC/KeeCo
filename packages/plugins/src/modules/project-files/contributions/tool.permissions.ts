import type { ToolPermissionContribution } from '../../../composition/tool-permissions.js';

export default {
  order: 50,
  value: {
    module: 'project-files',
    definitions: [
      {
        id: 'project.process.run',
        title: '执行项目命令',
        description: '在任务绑定的项目环境中执行命令，遵守项目沙箱限制。',
        domain: '命令',
        delegated: false
      },
      {
        id: 'project.environment.prepare',
        title: '准备项目依赖',
        description:
          '按项目锁文件从公共 npm registry 下载并校验依赖包；不执行安装脚本，不上传项目源码。',
        domain: '命令',
        delegated: false
      }
    ]
  } as const satisfies ToolPermissionContribution
};
