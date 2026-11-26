import tencent_meeting from '../modules/tencent-meeting/catalog-metadata.json' with { type: 'json' };
import gitee from '../modules/gitee/catalog-metadata.json' with { type: 'json' };
import github from '../modules/github/catalog-metadata.json' with { type: 'json' };
import wecom from '../modules/wecom/catalog-metadata.json' with { type: 'json' };
import wechat from '../modules/wechat/catalog-metadata.json' with { type: 'json' };
import dingtalk from '../modules/dingtalk/catalog-metadata.json' with { type: 'json' };
import telegram from '../modules/telegram/catalog-metadata.json' with { type: 'json' };
import appweave from '../modules/appweave/catalog-metadata.json' with { type: 'json' };
import authoring from '../modules/authoring/catalog-metadata.json' with { type: 'json' };
import automation from '../modules/automation/catalog-metadata.json' with { type: 'json' };
import browser from '../modules/browser/catalog-metadata.json' with { type: 'json' };
import coding from '../modules/coding/catalog-metadata.json' with { type: 'json' };
import computer from '../modules/computer/catalog-metadata.json' with { type: 'json' };
import connections from '../modules/connections/catalog-metadata.json' with { type: 'json' };
import connectors from '../modules/connectors/catalog-metadata.json' with { type: 'json' };
import conversion from '../modules/conversion/catalog-metadata.json' with { type: 'json' };
import credentials from '../modules/credentials/catalog-metadata.json' with { type: 'json' };
import data from '../modules/data/catalog-metadata.json' with { type: 'json' };
import device_link from '../modules/device-link/catalog-metadata.json' with { type: 'json' };
import directory from '../modules/directory/catalog-metadata.json' with { type: 'json' };
import enterprise_link from '../modules/enterprise-link/catalog-metadata.json' with { type: 'json' };
import external_agents from '../modules/external-agents/catalog-metadata.json' with { type: 'json' };
import feishu from '../modules/feishu/catalog-metadata.json' with { type: 'json' };
import interactions from '../modules/interactions/catalog-metadata.json' with { type: 'json' };
import klein from '../modules/klein/catalog-metadata.json' with { type: 'json' };
import knowledge from '../modules/knowledge/catalog-metadata.json' with { type: 'json' };
import knowledge_subscription from '../modules/knowledge-subscription/catalog-metadata.json' with { type: 'json' };
import linkee_community from '../modules/linkee-community/catalog-metadata.json' with { type: 'json' };
import meeting from '../modules/meeting/catalog-metadata.json' with { type: 'json' };
import meeting_agenda from '../modules/meeting-agenda/catalog-metadata.json' with { type: 'json' };
import memory from '../modules/memory/catalog-metadata.json' with { type: 'json' };
import model_routing from '../modules/model-routing/catalog-metadata.json' with { type: 'json' };
import notifications from '../modules/notifications/catalog-metadata.json' with { type: 'json' };
import office from '../modules/office/catalog-metadata.json' with { type: 'json' };
import personal_todos from '../modules/personal-todos/catalog-metadata.json' with { type: 'json' };
import projects from '../modules/projects/catalog-metadata.json' with { type: 'json' };
import sessions from '../modules/sessions/catalog-metadata.json' with { type: 'json' };
import skills from '../modules/skills/catalog-metadata.json' with { type: 'json' };
import speech from '../modules/speech/catalog-metadata.json' with { type: 'json' };
import system_calendar from '../modules/system-calendar/catalog-metadata.json' with { type: 'json' };
import websearch from '../modules/websearch/catalog-metadata.json' with { type: 'json' };
import whiteboard from '../modules/whiteboard/catalog-metadata.json' with { type: 'json' };
import workflows from '../modules/workflows/catalog-metadata.json' with { type: 'json' };

/** Each owning plugin supplies its own catalog copy; composition only aggregates it. */
export const pluginCatalogMetadata = new Map<
  string,
  { name?: string; summary?: string; tags?: string[]; english?: readonly [string, string] }
>(
  Object.entries(
    Object.assign(
      {},
      appweave,
      authoring,
      automation,
      browser,
      coding,
      computer,
      connections,
      wecom,
      wechat,
      dingtalk,
      telegram,

      connectors,
      github,
      gitee,
      tencent_meeting,
      conversion,
      credentials,
      data,
      device_link,
      directory,
      enterprise_link,
      external_agents,
      feishu,
      interactions,
      klein,
      knowledge,
      knowledge_subscription,
      linkee_community,
      meeting,
      meeting_agenda,
      memory,
      model_routing,
      notifications,
      office,
      personal_todos,
      projects,
      sessions,
      skills,
      speech,
      system_calendar,
      websearch,
      whiteboard,
      workflows
    )
  )
);
export const pluginCatalogEnglish: Readonly<Record<string, readonly [string, string]>> =
  Object.fromEntries(
    [...pluginCatalogMetadata].flatMap(([key, value]) =>
      value.english ? [[key, value.english]] : []
    )
  );
