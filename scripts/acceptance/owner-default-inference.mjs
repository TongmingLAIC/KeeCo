// The configured desktop host owns model selection and credentials. Only synthetic
// acceptance payloads reach this adapter. Session data and metering live in the test host.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { configPath, loadConfig } from '@keeco/config';
import { SecretsAccess } from '@keeco/secrets';
import { resolvePersonalDataRoot } from '@keeco/storage';
import { parameterProfileOf } from '@keeco/model-adapters';
import { modelParameterCapabilities } from '@keeco/model-gateway/portable';
import {
  createNativeModelCall,
  PersonalLocalModelAccessPolicy,
  ProviderCredentialResolver,
  resolveAuthorizedModel,
  SqlModelCatalogStore
} from '@keeco/model-gateway';
import { desktopLayout } from '../../apps/desktop/dist/config-bootstrap.js';
import {
  HostKeyProvider,
  SocketHostControlTransport
} from '../../apps/api/dist/host-key-provider.js';

export async function openOwnerDefaultInference({ outputLimit = 4096 } = {}) {
  assert(Number.isSafeInteger(outputLimit) && outputLimit > 0 && outputLimit <= 8192);
  const { personal } = await loadConfig(configPath([]));
  assert(personal?.dataRoot, '当前开发宿主尚未配置个人数据目录。');
  const layout = desktopLayout(personal.dataRoot, process.platform, tmpdir());
  const db = new DatabaseSync(resolvePersonalDataRoot(personal.dataRoot).databaseFile, {
    readOnly: true
  });
  const transport = new SocketHostControlTransport({
    socketPath: layout.socketPath,
    handshakePath: layout.noncePath
  });
  const key = new HostKeyProvider({
    transport: {
      request(op, body, timeout) {
        assert(['vault.status', 'vault.get', 'vault.list'].includes(op));
        return transport.request(
          op,
          op === 'vault.get' ? { ...body, createIfMissing: false } : body,
          timeout
        );
      },
      close: () => transport.close()
    }
  });
  const close = async () => {
    try {
      await key.close();
    } finally {
      db.close();
    }
  };
  try {
    const current =
      db.prepare(`SELECT h.tenant_id AS tenantId, h.owner_user_id AS userId, p.default_model_id AS modelId
      FROM host_owners h JOIN model_catalog_account_preferences p ON h.owner_id=p.owner_id WHERE h.singleton=1`);
    const owner = current.get();
    assert(owner, '请先在当前 KeeCo 宿主的模型设置中选择默认模型。');
    const store = new SqlModelCatalogStore({
      async query(sql, args = []) {
        assert(/^\s*(SELECT|WITH)\b/i.test(sql));
        return { rows: db.prepare(sql).all(...args), changes: 0 };
      }
    });
    const policy = new PersonalLocalModelAccessPolicy(store, async (principal) => [principal]);
    const selected = await resolveAuthorizedModel(store, policy, owner, owner.modelId);
    assert(
      ['anthropic.messages', 'openai.chat'].includes(selected.route.protocol),
      '当前响应速度验收器支持 Anthropic Messages 和 OpenAI Chat 两种会话协议。'
    );
    const verify = (binding) => {
      assert.deepEqual(current.get(), owner, '宿主的默认模型或所有者已变更。');
      assert.equal(binding.provider.id, selected.provider.id);
      assert.equal(binding.model.id, owner.modelId);
      assert.equal(binding.provider.ownerUserId, owner.userId);
      assert.equal(
        binding.provider.spendLimitMicros,
        null,
        '有费用上限的来源需要在其原有网关结算。'
      );
    };
    verify(selected);
    const gateway = createNativeModelCall({
      store,
      policy,
      credentials: new ProviderCredentialResolver(await new SecretsAccess(key).box()),
      onStart: async (binding) => {
        verify(binding);
        return { beforeSend: async () => verify(binding), settle: async () => {} };
      }
    });
    let calls = 0;
    return {
      modelId: selected.route.upstreamModelId,
      protocol: selected.route.protocol,
      parameterProfile: parameterProfileOf(
        selected.route.protocol,
        modelParameterCapabilities(selected)
      ),
      contextLength: selected.model.contextLength,
      maxOutputTokens: Math.min(selected.model.maxOutputTokens ?? outputLimit, outputLimit),
      async request(body, signal) {
        assert.equal(body.model, selected.route.upstreamModelId);
        assert(++calls <= 32, 'Acceptance request limit');
        const response = await gateway({
          ...owner,
          modelIdentifier: owner.modelId,
          request: { protocol: selected.route.protocol, operation: 'inference', body, signal }
        });
        return {
          status: response.status,
          headers: new globalThis.Headers(response.headers),
          body: response.body
        };
      },
      close
    };
  } catch (error) {
    await close();
    throw error;
  }
}
