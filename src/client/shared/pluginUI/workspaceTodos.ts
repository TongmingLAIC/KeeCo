import type { ComponentType, ReactNode } from 'react';
import type { PersonalTodo } from '@keeco/contracts';
import type { UseInfiniteQueryResult, InfiniteData } from '@tanstack/react-query';
import { optionalContribution } from './discovery';
type Scope = { identity: string; enabled: boolean };
export interface WorkspaceTodos {
  homeTasks: {
    requested(params: URLSearchParams): boolean;
    pageClass(params: URLSearchParams): string | undefined;
    usePage(): boolean;
    usePanel(scope: Scope): {
      open: boolean;
      empty: boolean;
      action: ReactNode;
      create: ReactNode;
      preview: ReactNode;
      page: (children: ReactNode, pendingEmpty: boolean) => ReactNode;
    };
    Summary: ComponentType<Scope & { children?: ReactNode }>;
  };
  useHomeTodos(
    identity: string,
    enabled: boolean
  ): UseInfiniteQueryResult<InfiniteData<{ todos: PersonalTodo[] }>>;
  todoHref(id: string): string;
}
const contribution = optionalContribution<WorkspaceTodos>(
  'workspace.todos',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/workspace.todos.ts',
    { eager: true, import: 'default' }
  )
);
export const homeTasks = contribution?.homeTasks;
export const useTaskPanel = homeTasks?.usePanel ?? (() => undefined);
export const useTaskPage = homeTasks?.usePage ?? (() => undefined);
export const useHomeTodos = contribution?.useHomeTodos ?? (() => undefined);
export const todoHref = contribution?.todoHref;
