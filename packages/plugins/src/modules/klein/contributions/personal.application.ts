import type { PersonalApplication } from '../../../composition/slots/personal.application.js';

export default {
  order: 20,
  value: {
    domain: 'klein',
    destination: (id) =>
      id === 'klein.install'
        ? '当前项目的编译产物'
        : id === 'klein.observe' || id === 'klein.rehearse'
          ? '当前会话网站标签'
          : '当前会话授权的项目源码',
    producer: true
  } satisfies PersonalApplication
};
