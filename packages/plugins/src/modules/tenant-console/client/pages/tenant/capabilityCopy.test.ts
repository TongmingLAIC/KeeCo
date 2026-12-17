import { describe, expect, it } from 'vitest';
import { capabilityCopy, matchesCapability } from './capabilityCopy';

const capability = {
  id: 'project.read',
  title: '读取项目',
  name: '读取项目',
  description: '查看项目资料',
  domain: '项目',
  i18n: {
    defaultLocale: 'zh-CN',
    translations: {
      'zh-CN': { name: '读取项目', description: '查看项目资料' },
      en: { name: 'Read project', description: 'Read project materials' }
    }
  }
};

describe('capability presentation', () => {
  it('resolves bilingual titles and descriptions into renderable text', () => {
    expect(capabilityCopy(capability, 'zh-CN')).toEqual({
      title: '读取项目',
      purpose: '查看项目资料'
    });
    expect(capabilityCopy(capability, 'en-US')).toEqual({
      title: 'Read project',
      purpose: 'Read project materials'
    });
  });

  it('keeps legacy text and searches both translations without object coercion', () => {
    expect(
      capabilityCopy({ ...capability, i18n: undefined, description: '旧说明' }, 'zh-CN').purpose
    ).toBe('旧说明');
    expect(matchesCapability(capability, '项目资料')).toBe(true);
    expect(matchesCapability(capability, 'project materials')).toBe(true);
    expect(matchesCapability(capability, '[object Object]')).toBe(false);
  });
});
