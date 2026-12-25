import { sessionControlTools } from '@keeco/contracts';
import namespace from './session.namespace.js';
import { scriptReader } from '../script-capability.js';
import type { ToolCatalogContribution } from '../../catalog.js';

export default {
  order: 50,
  value: {
    module: 'sessions',
    entrypoint: '@keeco/plugins/sessions',
    owner: 'packages/plugins/src/modules/sessions',
    status: 'migrated',
    providerNames: { 会话与任务协作: 'Sessions and tasks' },
    groups: [
      {
        provider: { id: '@keeco/session-runtime', name: '会话与任务协作' },
        capabilities: [...sessionControlTools, scriptReader.id, ...namespace.value.ids]
      },
      {
        provider: { id: '@keeco/intent-router', name: '任务建议' },
        capabilities: ['intent.suggest']
      }
    ],
    zh: {
      'catalog.consult': ['委派任务', '将指定资料交给本任务已准入的技能或智能体。'],
      'tools.load': ['发现可用工具', '让智能体查找完成任务所需的工具，了解当前能使用哪些能力。'],
      'tools.script': ['批量读取并整理', '一次读取多个文件或网页，只把需要的内容带回对话。'],
      'agent.finish': ['完成任务并交付结果', '核对任务完成情况，向你提交最终答复和成果。'],
      'agent.plan': ['制定与更新任务计划', '把任务拆成步骤，并在执行过程中更新进度。'],
      'agent.result': ['读取任务执行结果', '查看工具已经返回的结果，为后续处理提供依据。'],
      'intent.suggest': [
        '推荐会话与项目入口',
        '查找合适的会话或项目，提供由你点击确认的打开或创建建议。'
      ],
      'session.delegation.events': ['查看委托事件', '读取任务事件与待审批操作。'],
      'session.delegation.respond': ['回应委托审批', '回应具体操作的审批请求。'],
      'session.targets': ['查找任务执行设备', '查看已获准的执行设备及授权范围。'],
      'session.delegation.cancel': ['取消委托任务', '请求停止委托任务，结果以执行端回执为准。'],
      'session.delegate': [
        '分派协作子任务',
        '将明确的子任务交给其他智能体，沿用当前任务的权限范围。'
      ],
      'session.delegations': ['查看协作任务进度', '查看已分派子任务的状态和已完成的结果。'],
      'session.evidence.read': ['查阅历史操作依据', '读取仍有权访问的历史操作记录，核对原始结果。'],
      'session.prompt': [
        '了解你的偏好与目标',
        '在合适的时候向你提问，帮助后续协作更符合你的目标。'
      ],
      'session.resource.link': ['关联会话资料', '将已有且有权访问的资料版本关联到当前会话。'],
      'session.resource.read': [
        '读取会话资料',
        '读取已关联到当前会话的资料，保持所引用的版本一致。'
      ],
      'session.surface.publish': [
        '展示会话交互内容',
        '在会话里展示表单、图表等内容，支持查看和交互。'
      ],
      'session.title': [
        '自动整理当前会话名称',
        '为当前会话生成简短标题，不会覆盖你已选定或通过管理功能设置的名称。'
      ]
    },
    en: {
      'session.delegation.events': [
        'Read delegation events',
        'Read task events and pending approvals.'
      ],
      'session.delegation.respond': [
        'Respond to delegation approval',
        'Decide a specific pending operation.'
      ],
      'session.targets': [
        'Find task execution devices',
        'Read authorized execution targets and their limits.'
      ],
      'session.delegation.cancel': [
        'Cancel a delegated task',
        'Request cancellation; the target receipt confirms the outcome.'
      ],
      'catalog.consult': [
        'Consult an installed capability',
        'Delegate the supplied material to the selected local executor.'
      ],
      'tools.load': ['Discover tools', 'Find authorized tools by purpose or exact name.'],
      'tools.script': [
        'Read and combine in bulk',
        'Read several files or pages at once and bring back only what is needed.'
      ],
      'agent.finish': [
        'Deliver task results',
        'Check task completion and deliver the final answer and artifacts.'
      ],
      'agent.plan': [
        'Update task plan',
        'Organize task steps and update progress during execution.'
      ],
      'agent.result': ['Read task results', 'Read results already returned by tools.'],
      'session.delegate': [
        'Delegate a task',
        'Assign a defined subtask to an agent within the current authorization scope.'
      ],
      'session.delegations': [
        'Read delegated task status',
        'Read the progress and results of delegated tasks.'
      ],
      'session.resource.read': [
        'Read conversation resources',
        'Read the pinned versions of resources attached to this conversation.'
      ],
      'session.resource.link': [
        'Attach a resource',
        'Attach an authorized existing resource version to this conversation.'
      ],
      'intent.suggest': [
        'Suggest conversations and projects',
        'Find relevant conversations or projects and offer explicit navigation choices.'
      ],
      'session.evidence.read': [
        'Read execution evidence',
        'Read authorized historical operation records and original results.'
      ],
      'session.prompt': [
        'Ask about preferences and goals',
        'Ask questions to understand the user’s preferences and goals.'
      ],
      'session.surface.publish': [
        'Display conversation content',
        'Present interactive forms, charts and other content.'
      ],
      'session.title': [
        'Organize the conversation title',
        'Generate a concise title without replacing an explicitly chosen title.'
      ]
    }
  } satisfies ToolCatalogContribution
};
