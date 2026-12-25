import { EventEmitter } from 'node:events';
import { expect, it } from 'vitest';
import { createSystemNotifications } from '../apps/desktop/src/system-notifications.js';

class Shown extends EventEmitter {
  visible = false;
  constructor(readonly content: { title: string; body: string }) {
    super();
  }
  show = () => {
    this.visible = true;
  };
  close = () => {
    this.visible = false;
  };
}

it('raises each notification once, opens its page on a click and stays quiet while the person watches', () => {
  const shown: Shown[] = [];
  const opened: (string | undefined)[] = [];
  let watching = false;
  const notifications = createSystemNotifications({
    create: (content) => {
      const notification = new Shown(content);
      shown.push(notification);
      return notification;
    },
    watching: () => watching,
    open: (route) => opened.push(route)
  });
  const first = { id: 'a', title: '任务已完成', body: '', route: '/session' };
  notifications.show(first);
  notifications.show(first);
  expect(shown.map(({ content, visible }) => ({ ...content, visible }))).toEqual([
    { title: '任务已完成', body: '', visible: true }
  ]);
  shown[0]!.emit('click');
  expect(opened).toEqual(['/session']);

  watching = true;
  notifications.show({ id: 'b', title: '正在看', body: '' });
  watching = false;
  notifications.show({ id: 'b', title: '正在看', body: '' });
  expect(shown).toHaveLength(1);

  notifications.show({ id: 'c', title: '还在屏幕上', body: '' });
  notifications.dispose();
  expect(shown[1]!.visible).toBe(false);
  shown[1]!.emit('click');
  notifications.show({ id: 'd', title: '退出后', body: '' });
  expect(shown).toHaveLength(2);
  expect(opened).toHaveLength(1);
});
