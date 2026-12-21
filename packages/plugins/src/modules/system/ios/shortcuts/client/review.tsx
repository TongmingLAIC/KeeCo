import { type Reviews, standard } from '../../../../system-shared/client/reviews/core';

export default {
  'shortcut.run': {
    describe: standard(
      'shortcut.run',
      '请先核对快捷指令及传入的内容。打开后由快捷指令执行后续操作。'
    ),
    opened: '已打开快捷指令，请核对执行结果'
  }
} satisfies Reviews;
