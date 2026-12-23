import { type Reviews, timed } from '../../client/core';

export default {
  'notification.schedule': {
    describe: timed('notification.schedule', '定时发系统通知', 'mobile'),
    completed: '通知已排定'
  }
} satisfies Reviews;
