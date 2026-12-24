import { type DevicePlugin } from '../../../../libraries/devices/define.js';
import { notes, noteDraft } from './discovery.js';
export default {
  discovery: { kind: 'draft', action: 'note.create', topic: notes, matches: noteDraft },
  actions: {
    'note.create': {
      completedAs: 'opened',
      guide:
        '将标题和正文交给手机上的笔记应用或记事本。部分应用可能仅打开空白编辑器，请本人核对并保存。opened 只代表交接，不可声称已保存。无法读取、改写或删除已有笔记。'
    }
  }
} satisfies DevicePlugin;
