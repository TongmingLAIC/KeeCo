import type { MobileTool } from '@keeco/shared/pluginUI/mobileTools';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { applicationCatalog } from '@keeco/shared/applications/catalog';
import todo from '@keeco/shared/assets/mobile/capabilities/catalog/todo.svg';
import { useHomeTodos } from '../HomeTodos';

function TodoPreview({ identity }: { identity: string }) {
  const todos = useHomeTodos(identity, true);
  const remaining =
    todos.isSuccess && !todos.hasNextPage
      ? todos.data.pages
          .flatMap((page) => page.todos)
          .filter((item) => !item.completed && item.details?.status !== 'cancelled').length
      : 0;
  return remaining ? copy('还有 {{count}} 件待办', { count: remaining }) : copy('查看和管理待办');
}

export default {
  order: 70,
  value: [
    {
      id: 'todos',
      searchOrder: 20,
      group: 'common',
      icon: todo,
      title: () => copy('我的待办'),
      to: applicationCatalog.todos.href,
      returnTo: 'market',
      Description: TodoPreview
    }
  ] satisfies MobileTool[]
};
