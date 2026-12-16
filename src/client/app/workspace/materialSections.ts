import {
  BookOpen,
  Database,
  Files,
  FolderOpen,
  LayoutGrid,
  Monitor,
  Star,
  Users
} from 'lucide-react';

export const localFilesHref = '/files?section=local';

export const fileSections = [
  { key: 'self', label: '产物', href: '/files?section=self', icon: Files },
  { key: 'local', label: '此电脑', href: localFilesHref, icon: Monitor },
  { key: 'templates', label: '模板', href: '/files?section=templates', icon: LayoutGrid }
] as const;

export const knowledgeSections = [
  { key: 'knowledge', label: '知识库', href: '/knowledge', icon: BookOpen },
  { key: 'memory', label: '记忆', href: '/memory/personal', icon: Database },
  { key: 'highlights', label: '收藏夹', href: '/highlights', icon: Star },
  { key: 'tenant', label: '共享资料', href: '/files?section=tenant', icon: Users },
  { key: 'sources', label: '已接入资料', href: '/files/sources', icon: FolderOpen }
] as const;

export type MaterialArea = 'files' | 'knowledge';
export type FileSection = (typeof fileSections)[number]['key'];

export function materialSection(pathname: string, search: string) {
  pathname = pathname.replace(/\/+$/, '');
  if (pathname === '/files/meetings') return 'meetings';
  if (pathname === '/files') {
    const params = new URLSearchParams(search);
    const section = params.get('section');
    if (section === 'templates' || section === 'local' || section === 'tenant') return section;
    if (
      !section &&
      !params.has('folderId') &&
      !params.has('fileId') &&
      !params.has('type') &&
      ['recent', 'favorites', 'mine', 'shared'].includes(params.get('view') ?? '')
    )
      return 'all';
    return 'self';
  }
  return knowledgeSections.find((item) => item.href === pathname)?.key ?? 'all';
}

export function materialArea(pathname: string, search: string): MaterialArea | undefined {
  const path = pathname.replace(/\/+$/, '');
  if (
    /^\/(knowledge|highlights|memory)(\/|$)/.test(path) ||
    path === '/files/sources' ||
    path === '/files/meetings' ||
    materialSection(path, search) === 'tenant'
  )
    return 'knowledge';
  if (/^\/files(\/|$)/.test(path)) return 'files';
}
