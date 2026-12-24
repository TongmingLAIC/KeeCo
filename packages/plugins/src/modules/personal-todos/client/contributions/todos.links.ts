import type { TodoLinks } from '@keeco/shared/pluginUI/todoLinks';
import { listLinkedPersonalTodos } from '../api/personalTodoLinks';
const value = listLinkedPersonalTodos;
export default { value: value satisfies TodoLinks };
