import { pgSessionStore } from '@keeco/session';
export async function seed({
  api,
  pool,
  insert,
  me,
  newEntityId,
  createHash,
  randomBytes,
  config,
  report
}) {
  const tenantId = me.tenantId,
    userId = me.id ?? me.userId,
    accountId = me.accountId;
  report.actorFields = { tenantId, userId, accountId };
  const title = '布局验收：跨部门年度资料整理与协作进展详细记录';
  const description = '这是一条用于检查有数据页面布局的记录，包含长名称、详细说明与可操作状态。';
  const agents = [];
  const provider = (
    await api('/api/v1/model-providers?scope=own', {
      providerKey: 'layout',
      name: title + ' 个人供应商',
      baseUrl: 'https://layout-acceptance.invalid/v1',
      apiKey: randomBytes(24).toString('base64url')
    })
  ).data;
  for (let i = 0; i < 12; i++) {
    await insert('app_notifications', {
      id: newEntityId(),
      tenant_id: tenantId,
      user_id: userId,
      title: title + ' ' + i,
      body:
        i % 2 === 0
          ? description.repeat(3)
          : 'document_reference_' + 'very_long_segment_'.repeat(12),
      level: ['info', 'success', 'warning', 'error'][i % 4],
      action_label: i % 2 ? '查看关联会话和处理详情' : '',
      action_route: i % 2 ? '/session' : ''
    });
    await api('/api/v1/files/folders', { name: title + ' 文件夹 ' + i });
    const content = Buffer.from('# ' + title + '\n\n' + description.repeat(10));
    await insert('document_revisions', {
      tenant_id: tenantId,
      owner_user_id: userId,
      document_id: newEntityId(),
      version: 1,
      content,
      content_digest: createHash('sha256').update(content).digest('hex'),
      format: 'markdown',
      source_name: title + ' ' + i + '.md'
    });
    await insert('knowledge_bases', {
      id: newEntityId(),
      tenant_id: tenantId,
      owner_user_id: userId,
      name: title + ' 知识库 ' + i,
      description: description.repeat(3),
      visibility: 'private',
      status: ['ready', 'provisioning', 'failed', 'disabled'][i % 4],
      item_count: 24 + i,
      enabled: i % 4 !== 3
    });
    await api('/api/v1/automation-tasks', {
      name: title + ' 自动化 ' + i,
      prompt: description.repeat(6),
      schedule: {
        kind: 'weekly',
        time: '08:30',
        weekdays: [1, 2, 3, 4, 5],
        timezone: 'Asia/Shanghai'
      },
      enabled: false
    });
    if (i < 6) {
      const agent = await api('/api/v1/agents', {
        name: title + ' 智能体 ' + i,
        spec: {
          apiVersion: 'agent.tlaic.io/v1alpha1',
          kind: 'Agent',
          metadata: {
            key: 'layout-agent-' + i,
            name: title + ' 智能体 ' + i,
            description: description.repeat(4),
            tags: ['布局验收', '长标签内容排版检查']
          },
          instructions: { system: 'Only used for layout acceptance; never executed.' },
          executionRequirements: {
            deploymentTarget: 'platform',
            sandboxProvider: '',
            networkPolicy: 'isolated'
          },
          graph: { nodes: [], controlEdges: [] }
        }
      });
      agents.push(agent.id);
      const built = await api(`/api/v1/agents/candidates/build?agentId=${agent.id}`, {
        expectedDraftVersion: 1
      });
      const candidateId = built.candidate.id;
      await api(
        `/api/v1/agents/candidates/validations?agentId=${agent.id}&candidateId=${candidateId}`,
        {}
      );
      const admission = await api(
        `/api/v1/agents/candidates/admission-decisions?agentId=${agent.id}&candidateId=${candidateId}`,
        {}
      );
      const release = await api(`/api/v1/agents/releases?agentId=${agent.id}`, {
        revisionId: admission.revision.id,
        channel: 'stable'
      });
      await api('/api/v1/agent-installations', { agentId: agent.id, releaseId: release.id });
      report.seeded.installedAgents = (report.seeded.installedAgents ?? 0) + 1;
    }
    const key = await api('/api/self/v1/gateway/api-keys', {
      name: title + ' API Key ' + i,
      purpose: 'general'
    });
    await insert('usage_events', {
      id: newEntityId(),
      tenant_id: tenantId,
      subject_user_id: userId,
      account_id: accountId,
      request_id: 'layout-usage-' + i,
      model_id: 'layout-model-' + i,
      protocol: 'openai.chat',
      status: i % 3 ? 'succeeded' : 'failed',
      prompt_tokens: 123456 + i * 1000,
      completion_tokens: 78901 + i * 1000,
      total_tokens: 202357 + i * 2000,
      cost_micros: 3210000 + i * 10000,
      cost_decimal: '3.21',
      currency: 'CNY',
      legacy_model_name: title + ' 模型 ' + i,
      legacy_agent_id: agents[i % agents.length],
      legacy_agent_name: title + ' 智能体 ' + (i % agents.length),
      legacy_client_id: key.id,
      legacy_client_kind: 'api_key',
      legacy_client_label: title + ' API Key ' + i,
      created_at: new Date(Date.now() - Math.min(i, new Date().getDate() - 1) * 86400000)
    });
    await insert('skills', {
      id: newEntityId(),
      tenant_id: tenantId,
      key: 'layout-check-' + i,
      name: title + ' 技能 ' + i,
      description: description.repeat(3),
      created_by: userId
    });
    await insert('workflows', {
      id: newEntityId(),
      tenant_id: tenantId,
      name: title + ' 工作流 ' + i,
      description: description.repeat(3),
      tags: JSON.stringify(['布局验收', '资料整理', '长标签布局检查']),
      created_by: userId,
      updated_by: userId
    });
    const model = (
      await api('/api/v1/models?scope=own', {
        providerId: provider.id,
        modelId: 'layout-model-' + i,
        upstreamModelId: 'layout-model-' + i,
        name: { zh: title + ' 模型 ' + i },
        modelVendor: 'OpenAI',
        modelTypes: ['llm'],
        modelFeatures: ['reasoning', 'tool_call'],
        contextLength: 128000,
        maxOutputTokens: 8192,
        protocol: 'openai.chat',
        pricing: { currency: 'CNY', inputPer1k: '0.002', outputPer1k: '0.008' }
      })
    ).data;
    if (i < 8) {
      await pool.query('UPDATE models SET owner_user_id=NULL WHERE id=$1', [model.id]);
      await insert('model_grants', {
        id: newEntityId(),
        tenant_id: tenantId,
        model_catalog_id: model.id,
        scope: 'user',
        subject_id: userId,
        created_at: new Date()
      });
    }
    await api('/api/v1/connections', {
      connectorId: 'http-request',
      visibility: 'personal',
      account: {
        accountLabel: title + ' 连接 ' + i,
        audience: 'https://layout-acceptance.invalid',
        accessToken: randomBytes(24).toString('base64url'),
        operations: ['get']
      }
    });
  }
  const scopes = await api('/api/v1/memory/scopes');
  const personal = scopes.scopes.find((x) => x.kind === 'personal');
  await api('/api/v1/memory/document', {
    scope: { kind: 'personal', id: personal.id },
    commandId: 'layout-memory',
    memory: {
      text:
        '# 布局验收个人记忆\n\n' +
        description.repeat(20) +
        '\n\n| 项目 | 说明 | 进展 |\n| --- | --- | --- |\n' +
        Array.from({ length: 12 }, (_, i) => `| ${title} ${i} | ${description} | 已完成 |`).join(
          '\n'
        )
    },
    enabled: true,
    private: true
  });
  await api('/api/v1/account/decision-preferences', {
    ...(await api('/api/v1/account/decision-preferences')),
    completion: 'human',
    recovery: 'human'
  });
  await api('/api/self/v1/asr-preference/update', {
    mode: 'stream',
    provider: 'xfyun_rtasr',
    providerConfig: { appId: 'layout-test-only', apiKey: 'isolated-nonfunctional-test-key' }
  });
  for (let i = 0; i < 8; i++)
    await api('/api/v1/highlights', {
      scope: { kind: 'personal' },
      type: 'memory_change',
      source: { kind: 'memory_record', scopeKind: 'personal', scopeId: personal.id },
      title: title + ' 收藏 ' + i,
      note: description.repeat(5)
    });
  const sessions = pgSessionStore(pool);
  const sessionId = newEntityId();
  await sessions.createSession({
    sessionId,
    tenantId,
    workspaceId: config.runtime.workspaceId,
    ownerType: 'human',
    ownerId: userId,
    title: title + ' 会话',
    now: new Date()
  });
  for (let i = 0; i < 12; i++)
    await insert('session_items', {
      id: newEntityId(),
      session_id: sessionId,
      tenant_id: tenantId,
      kind: i % 2 ? 'agent_message' : 'user_message',
      payload: JSON.stringify(
        i % 2
          ? {
              answeringInputSeq: Math.floor(i / 2) + 1,
              text:
                description.repeat(4) +
                '\n\n| 布局验收项目 | 说明 |\n| --- | --- |\n| 长名称测试 | ' +
                description +
                ' |\n\n```text\n' +
                'long_unbroken_code_segment_'.repeat(15) +
                '\n```'
            }
          : { inputSeq: Math.floor(i / 2) + 1, text: title + ' 提问 ' + i }
      ),
      through_seq: i
    });
  await pool.query('UPDATE sessions SET next_event_seq=12 WHERE id=$1', [sessionId]);
  report.sessionFixture =
    'Persisted session item projections for history layout only; no model execution is claimed.';
  report.sessionRoute = '/session/' + sessionId;
  return {
    routes: [
      '/market',
      '/session/' + sessionId,
      '/settings?section=authorizations',
      '/settings?section=decisions',
      '/settings?section=voice',
      '/settings?section=account',
      '/files',
      '/files?layout=list',
      '/knowledge',
      '/knowledge?layout=list',
      '/memory/personal',
      '/highlights',
      '/automations',
      '/market/plugins',
      '/market/agents',
      '/market/skills',
      '/market/workflows',
      '/market/models',
      '/profile',
      '/profile/token',
      '/profile/billing',
      '/profile/api-keys',
      '/profile/model-access',
      '/profile/connections',
      '/notifications'
    ]
  };
}

export function modelCatalog(newEntityId, createHash) {
  const now = new Date().toISOString();
  const payload = {
    schemaVersion: 'community.model-hub/v1',
    models: Array.from({ length: 12 }, (_, i) => ({
      id: newEntityId(),
      vendor: ['OpenAI', 'Anthropic', 'Google'][i % 3],
      publisher: '布局验收发布方',
      officialName: 'layout-model-' + i,
      baseModelName: 'layout-model-' + i,
      displayName: '布局验收：适用于长文本推理与资料整理的模型 ' + i,
      modelTypes: ['llm'],
      modelFeatures: ['reasoning', 'tool_call'],
      modalities: ['text', 'image'],
      contextWindow: 128000,
      maxOutputTokens: 8192,
      modelSource: 'open',
      description: '用于验证模型列表、规格、标签与操作区在窄窗中的显示。'.repeat(4),
      openDocUrl: '',
      releaseDate: now,
      status: i % 3 ? 'stable' : 'preview',
      builtin: false,
      protocolCapabilities: {},
      createdAt: now,
      updatedAt: now,
      modelIds: ['layout-model-' + i],
      defaultModelId: 'layout-model-' + i,
      aliases: [],
      strengths: ['长文本处理', '工具调用与复杂资料整理'],
      pricingNote: '仅用于隔离布局验收',
      sources: [],
      officialPrices: []
    })),
    providers: [],
    protocols: []
  };
  const canonical = (x) =>
    Array.isArray(x)
      ? `[${x.map(canonical).join(',')}]`
      : x && typeof x === 'object'
        ? `{${Object.entries(x)
            .sort(([a], [b]) => a.localeCompare(b, 'en'))
            .map(([k, v]) => JSON.stringify(k) + ':' + canonical(v))
            .join(',')}}`
        : JSON.stringify(x);
  return { ...payload, revision: createHash('sha256').update(canonical(payload)).digest('hex') };
}
