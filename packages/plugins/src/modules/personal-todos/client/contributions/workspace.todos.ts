import { applicationCatalog } from '@keeco/shared/applications/catalog';
import { homeTasks } from '../HomeTodoPanel';
import { useHomeTodos } from '../HomeTodos';

const value = {
  homeTasks,
  useHomeTodos,
  todoHref: (id: string) => applicationCatalog.todos.href + '&todoId=' + encodeURIComponent(id)
};
export default { value };
