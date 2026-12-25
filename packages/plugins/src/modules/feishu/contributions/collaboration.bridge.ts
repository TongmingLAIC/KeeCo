import type { CollaborationBridge } from '../../../composition/slots/collaboration.bridge.js';
import {
  calendarContainersRegistration,
  FEISHU_APP_REVISION,
  retainsFeishuConfiguration
} from '../capabilities/calendar.installation.js';
import {
  collaborationApplication,
  feishuMcpCatalog,
  readFeishuGrantedScopes,
  readFeishuPublishedApplication
} from '../capabilities/collaboration.integration.js';
import {
  renderFeishuCard,
  renderFeishuMessageParts,
  knowledgeConsentCard
} from '../capabilities/collaboration.channels.js';
import { judgeFeishuWork } from '../capabilities/collaboration.judgment.js';
import { jobReads } from '../host/job-reads.js';
import { registerFeishuPermissionRoutes } from '../host/permissions.js';

export default {
  order: 10,
  value: {
    id: collaborationApplication.id,
    revision: FEISHU_APP_REVISION,
    catalog: feishuMcpCatalog,
    jobReads,
    calendar(store) {
      const { attachFeishuHost, feishuSource, calendarSource } = store;
      if (!attachFeishuHost || !feishuSource || !calendarSource) return;
      return {
        source: calendarSource,
        get active() {
          return store.feishuHost;
        },
        attach: (host) => attachFeishuHost(host),
        ensure: (owner) => feishuSource.ensure(owner)
      };
    },
    containers: calendarContainersRegistration,
    retained: retainsFeishuConfiguration,
    scopes: readFeishuGrantedScopes,
    publication: readFeishuPublishedApplication,
    permissions: registerFeishuPermissionRoutes,
    card: renderFeishuCard,
    parts: renderFeishuMessageParts,
    consent: knowledgeConsentCard,
    judge: judgeFeishuWork
  } satisfies CollaborationBridge
};
