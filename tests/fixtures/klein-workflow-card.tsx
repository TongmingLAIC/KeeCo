import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import WorkflowCallCard from '../../packages/plugins/src/modules/klein/client/WorkflowCallCard';
import { appSiteStyle } from '../../src/client/app/siteConfig';
import { setupI18n } from '../../src/client/shared/i18n';
import '../../src/client/components/basic/foundations.css';
import '../../src/client/app/session/session.css';

const graph = {
  nodes: [
    { id: '读取项目', type: 'read', tool: 'project.read', depends_on: [] },
    {
      id: '创建记录',
      type: 'form',
      tool: 'record.create',
      depends_on: ['读取项目'],
      verify: 'record.read'
    }
  ]
};
const waiting = location.hash !== '#completed';
setupI18n('zh-CN');
createRoot(document.getElementById('root')!).render(
  <main style={appSiteStyle}>
    <QueryClientProvider client={new QueryClient()}>
      <WorkflowCallCard
        sessionId="session"
        itemId="call"
        identity="run_workflow"
        tool="plugin.native-records"
        status="succeeded"
        result={{
          graph,
          status: waiting ? 'waiting_user' : 'completed',
          steps: graph.nodes.map((node, index) => ({
            id: node.id,
            status: waiting && index === 1 ? 'waiting_user' : 'completed'
          })),
          ...(waiting ? { handoff: { node: '创建记录', missing: ['标题'] } } : {})
        }}
      />
    </QueryClientProvider>
  </main>
);
