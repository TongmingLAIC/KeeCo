import type { PersonalApplication } from '../../../composition/slots/personal.application.js';

export default {
  order: 30,
  value: {
    domain: 'appweave',
    destination: (id) =>
      id === 'appweave.capture' ? '当前会话授权的网站标签' : '本机织语任务与授权资料',
    producer: true
  } satisfies PersonalApplication
};
