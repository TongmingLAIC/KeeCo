import { type Reviews, standard } from '../../../../system-shared/client/reviews/core';

export default {
  'note.create': {
    describe: standard('note.create', '内容会交给笔记应用，由你决定是否保存。', '打开笔记应用'),
    opened: '已交给笔记应用，请核对保存结果'
  }
} satisfies Reviews;
