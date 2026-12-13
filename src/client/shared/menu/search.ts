import type { ApplicationPage, DesktopMenuApplication, DesktopMenuGroup } from './types';

/**
 * 菜单搜索（设计方案 §2.4）：只索引已授权目录里的大菜单名称 / 别名与
 * 小菜单名称 / 别名，不触发远程资源搜索；不区分英文大小写。结果标注
 * 来源路径按功能分组，如“AI 与应用管理 → 模型与供应商 → 语音识别”。
 */

export interface MenuSearchMatch {
  key: string;
  kind: 'application' | 'page';
  applicationId: string;
  pageId?: string;
  title: string;
  sourcePath: string;
}

export interface MenuSearchGroup {
  group: Pick<DesktopMenuGroup, 'id' | 'name'>;
  applications: DesktopMenuApplication[];
}

interface WeightedMatch extends MenuSearchMatch {
  weight: number;
}

function normalize(value: string): string {
  return value.trim().toLocaleLowerCase();
}

function matchesKeyword(keywords: string[], query: string): number {
  let best = 0;
  for (const keyword of keywords) {
    const value = normalize(keyword);
    if (!value) continue;
    if (value === query) return 3;
    if (value.startsWith(query)) best = Math.max(best, 2);
    else if (value.includes(query)) best = Math.max(best, 1);
  }
  return best;
}

function pageKeywords(page: ApplicationPage): string[] {
  return [page.label, ...(page.aliases ?? [])];
}

function applicationKeywords(application: DesktopMenuApplication): string[] {
  return [application.name, application.description, ...(application.aliases ?? [])];
}

/**
 * 在可见功能组内搜索。空查询返回空数组（调用方此时展示分组网格）。
 * 返回顺序：前缀命中优先于包含命中，应用条目优先于页面条目。
 */
export function searchMenuGroups(groups: MenuSearchGroup[], query: string): MenuSearchMatch[] {
  const keyword = normalize(query);
  if (!keyword) return [];
  const matches: WeightedMatch[] = [];
  for (const { group, applications } of groups) {
    for (const application of applications) {
      const sameName = applications.some(
        (other) => other.id !== application.id && other.name === application.name
      );
      const applicationName = sameName
        ? `${application.scope === 'tenant' ? '当前工作区' : '全局'} · ${application.name}`
        : application.name;
      const applicationWeight = matchesKeyword(applicationKeywords(application), keyword);
      if (applicationWeight > 0) {
        matches.push({
          key: `app:${application.id}`,
          kind: 'application',
          applicationId: application.id,
          title: application.name,
          sourcePath: `${group.name} → ${applicationName}`,
          weight: applicationWeight * 4
        });
      }
      for (const page of application.pages) {
        const pageWeight = matchesKeyword(pageKeywords(page), keyword);
        if (pageWeight > 0) {
          matches.push({
            key: `page:${application.id}:${page.id}`,
            kind: 'page',
            applicationId: application.id,
            pageId: page.id,
            title: page.label,
            sourcePath: `${group.name} → ${applicationName} → ${page.label}`,
            weight: pageWeight * 2 + 1
          });
        }
      }
    }
  }
  return matches
    .sort((left, right) => right.weight - left.weight)
    .map(({ weight: _weight, ...match }) => match);
}
