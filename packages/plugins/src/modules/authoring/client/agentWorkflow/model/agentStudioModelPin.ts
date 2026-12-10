import { selfModelsApi, type AuthorizedModelAuthoringView } from '@keeco/shared/api';

export interface ConversationalModelPin {
  modelCatalogId: string;
  modelId: string;
  revisionDigest: string;
}

/**
 * The publication pin capture is the usability judgment, shared with the
 * session composer: it resolves the model for the current actor and requires
 * an enabled route on an active credentialed provider, in any language
 * protocol. A model the composer can chat with passes here too; a failed
 * capture surfaces as one actionable error, not a protocol whitelist.
 */
export async function captureUsableModelRevision(modelCatalogId: string) {
  try {
    return await selfModelsApi.capturePublicationRevision(modelCatalogId);
  } catch (error) {
    const reason = (error as Error).message || '通道解析失败';
    throw new Error(
      `该模型当前没有可用执行通道（${reason}）。请在「模型与供应商」检查供应商凭据与模型状态后重试。`,
      { cause: error }
    );
  }
}

export async function resolveConversationalModelPin(
  models: readonly AuthorizedModelAuthoringView[],
  requestedCatalogId: string
): Promise<{ model: AuthorizedModelAuthoringView; pin: ConversationalModelPin }> {
  const normalizedCatalogId = requestedCatalogId.trim().toLowerCase();
  const model = models.find(
    ({ modelCatalogId }) => modelCatalogId.trim().toLowerCase() === normalizedCatalogId
  );
  if (!model) throw new Error('所选模型已不在当前授权范围内');
  const revision = await captureUsableModelRevision(model.modelCatalogId);
  return {
    model,
    pin: {
      modelCatalogId: model.modelCatalogId,
      modelId: model.modelId,
      revisionDigest: revision.revisionDigest
    }
  };
}
