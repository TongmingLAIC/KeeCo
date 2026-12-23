import { type DevicePlugin, paged, confirmed, untrusted } from '../define.js';

export default {
  actions: {
    'file.export': {
      guide:
        '将一个已授权附件另存到用户在系统选择器中选定的位置。不会授予目录访问权限。无法核实保存结果时请本人检查，切勿自动重试。'
    },
    'folder.grant': {
      revoke: 'folders',
      guide:
        '由用户在系统界面里为本机当前账号选择只读文件夹。只有用户选的文件夹及其下面的内容可以被列出和取用。结果里的 ref 用于 folder.list、folder.fetch 和 folder.revoke。取消和失败不得自动重试。'
    },
    'folders.read': {
      revoke: 'folders',
      guide: `仅列出当前账号在本机授权过的文件夹。未绑定账号的旧授权需用户重新选择。${paged}不需要用户确认。`
    },
    'folder.list': {
      revoke: 'folders',
      guide: `列出已授权文件夹里的文件和子文件夹，ref 来自 folders.read 或 folder.grant，path 是相对这个文件夹的路径，不给时列出最上层。只需用户查看时，图片用 ![说明](#folder/REF/PATH)，其他文件用 [文件名](#folder/REF/PATH)。REF 用文件夹 ref，PATH 用返回的完整相对路径做 URL 编码，无需导入附件。${paged}${confirmed}${untrusted}`
    },
    'folder.fetch': {
      revoke: 'folders',
      guide: `仅需用户查看文件时使用 folder.list 的原件链接。任务需要分析文件内容时，把已授权文件夹里的一个文件作为附件交给当前任务，path 来自 folder.list，文件不能超过16MB。${confirmed}${untrusted}`
    },
    'folder.revoke': {
      revoke: 'folders',
      guide: '撤回本机当前账号的一项文件夹授权，不影响其他账号或已导入的附件。不需要用户确认。'
    },
    'files.export': {
      revoke: 'folders',
      guide:
        '批量保存 2 到 8 个已授权的非空附件副本，合计不超过 16 MiB。attachmentId 指定第一项，additionalAttachmentIds 按顺序列出其余不同的附件。用户在系统中选一次保存位置。只在 completed 且 exported 等于 total 时确认全部保存。部分失败或结果未知时请本人检查目标，禁止自动重试。'
    },
    'file.pick': {
      guide: `由用户在系统选择器中一次选取最多 8 个文件，合计不超过 16 MiB。只导入所选副本，不授予目录权限。取消后不得自动重试。${untrusted}`
    }
  }
} satisfies DevicePlugin;
