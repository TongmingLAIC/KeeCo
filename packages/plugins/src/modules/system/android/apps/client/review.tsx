import { type Reviews, standard } from '../../../../system-shared/client/reviews/core';

export default {
  'app.open': {
    describe: standard('app.open', '将请求打开指定应用的主界面，不读取应用内容。', '打开应用'),
    opened: '已请求打开应用'
  }
} satisfies Reviews;
