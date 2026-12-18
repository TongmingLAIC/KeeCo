import content from './guide-content.json';

export interface GuideItem {
  title: string;
  description: string;
  operations?: string;
  preview?: string;
}

export interface PluginGuide {
  key: string;
  section: string;
  name: string;
  summary: string;
  about: string;
  category: string;
  platform: string;
  publisher?: string;
  parent?: string;
  features: GuideItem[];
  count?: number;
  functions?: GuideItem[];
  skills?: GuideItem[];
  mcp?: GuideItem[];
  scope: string;
  permission: string;
  access: string;
  example: GuideItem;
  steps?: string[];
}

export const guides: PluginGuide[] = content;
