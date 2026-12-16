import { z } from 'zod';
import {
  localizedTextSchema,
  type AgentAuthoringAssistSuggestion,
  type AgentAuthoringAssistToolSuggestion,
  type AssetText
} from '@keeco/contracts';
import type { AgentSpec } from '@keeco/plugins/agents/client/lifecycle';
import type { AuthorizedModelAuthoringView } from '@keeco/shared/api';
import {
  applySystemPromptToGraph,
  isUnresolvedStudioModelDependency,
  readModelDependencyId
} from './conversationalTemplate';

/**
 * ✦ AI 自动创建 backfill: model suggestions → create-studio form values.
 *
 * Hard rules (mirrored from the design):
 * - Every field is re-validated here against the same limits the server
 *   enforced; a suggestion field that fails validation is left untouched and
 *   reported — nothing partially-invalid reaches the form.
 * - modelHint only ever selects a model from the caller-supplied authorized
 *   view list (whitelist). An unrecognized catalog id is dropped, never pinned.
 * - toolSuggestions are returned verbatim for chip rendering; they never write
 *   the spec — joining a suggestion goes through the ordinary picker path.
 * - The caller decides when to apply; save/publish remain separate user
 *   actions on the studio's own buttons.
 */

export type AiAssistFieldId =
  'name' | 'description' | 'systemPrompt' | 'greeting' | 'suggestedQuestions' | 'model';

export interface AiAssistFillInput {
  spec: AgentSpec;
  /** Authorized model whitelist; suggestions may only pin ids found here. */
  models: readonly AuthorizedModelAuthoringView[];
  /** Restrict backfill to these fields (retry: only previously failed fields). */
  restrictToFields?: readonly AiAssistFieldId[];
}

export interface AiAssistFillResult {
  /** Next spec; unchanged when nothing applied. */
  spec: AgentSpec;
  /** Fields successfully backfilled. */
  applied: AiAssistFieldId[];
  /** Per-field validation failures: field left empty + inline error in dialog. */
  errors: Partial<Record<AiAssistFieldId, string>>;
  /** Resolved model candidate for the caller's pin flow (capture revision). */
  modelCatalogId?: string;
  /** Rendered as chips only; never written to the spec by this module. */
  toolSuggestions: AgentAuthoringAssistToolSuggestion[];
}

const fieldText = localizedTextSchema(200);
const fieldDescription = localizedTextSchema(2000);
const fieldInstruction = z.string().min(1).max(30000);
const fieldGreeting = localizedTextSchema(4000);
const fieldQuestions = z.array(localizedTextSchema(200)).min(1).max(8);

interface LocalizedValue {
  zh?: string;
  en?: string;
}

function readLocalized(value: unknown, max: number): LocalizedValue | undefined {
  const parsed = localizedTextSchema(max).safeParse(value);
  if (!parsed.success) return undefined;
  return {
    ...(parsed.data.zh?.trim() ? { zh: parsed.data.zh.trim() } : {}),
    ...(parsed.data.en?.trim() ? { en: parsed.data.en.trim() } : {})
  };
}

function isLocalizedFieldError(value: unknown, schema: z.ZodType<unknown>): boolean {
  return !schema.safeParse(value).success;
}

function localizedToAssetText(value: LocalizedValue): AssetText {
  const entries = Object.entries(value).filter(([, text]) => text);
  if (entries.length === 0) return '';
  return Object.fromEntries(entries) as AssetText;
}

function withMetadata(
  spec: AgentSpec,
  patch: { name?: AssetText; description?: AssetText }
): AgentSpec {
  return {
    ...spec,
    metadata: {
      ...spec.metadata,
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.description !== undefined ? { description: patch.description } : {})
    }
  };
}

function withConversation(
  spec: AgentSpec,
  patch: {
    greeting?: string;
    enGreeting?: string;
    questions?: string[];
    enQuestions?: Record<string, string>;
  }
): AgentSpec {
  const i18n = spec.conversation?.i18n;
  const translations = { ...(i18n?.translations ?? {}) };
  const en = { ...(translations.en ?? {}) };
  if (patch.enGreeting) en['greeting'] = patch.enGreeting;
  for (const [key, text] of Object.entries(patch.enQuestions ?? {})) en[key] = text;
  if (patch.enGreeting || Object.keys(patch.enQuestions ?? {}).length) translations.en = en;
  return {
    ...spec,
    conversation: {
      ...spec.conversation,
      ...(patch.greeting !== undefined ? { greeting: patch.greeting } : {}),
      ...(patch.questions !== undefined ? { suggestedQuestions: patch.questions } : {}),
      ...(Object.keys(translations).length || i18n
        ? {
            i18n: {
              defaultLocale: i18n?.defaultLocale ?? 'zh-CN',
              translations
            }
          }
        : {})
    }
  };
}

/**
 * Maps every valid field of the suggestion envelope onto the studio spec.
 * The server already parsed the envelope strictly; this pass re-validates
 * each field independently so one bad field cannot sink the rest.
 */
export function applyAssistSuggestions(
  suggestion: AgentAuthoringAssistSuggestion,
  input: AiAssistFillInput
): AiAssistFillResult {
  const allowed = (field: AiAssistFieldId) =>
    !input.restrictToFields || input.restrictToFields.includes(field);
  const applied: AiAssistFieldId[] = [];
  const errors: Partial<Record<AiAssistFieldId, string>> = {};
  let next = input.spec;

  // name / description → metadata i18n (zh + en).
  if (allowed('name')) {
    if (suggestion.name === undefined || isLocalizedFieldError(suggestion.name, fieldText)) {
      if (suggestion.name !== undefined) errors.name = '名称建议未通过校验';
    } else {
      const value = readLocalized(suggestion.name, 200);
      if (value && (value.zh || value.en)) {
        next = withMetadata(next, { name: localizedToAssetText(value) });
        applied.push('name');
      } else if (suggestion.name !== undefined) {
        errors.name = '名称建议为空，已留空';
      }
    }
  }
  if (allowed('description')) {
    if (
      suggestion.description === undefined ||
      isLocalizedFieldError(suggestion.description, fieldDescription)
    ) {
      if (suggestion.description !== undefined) errors.description = '描述建议未通过校验';
    } else {
      const value = readLocalized(suggestion.description, 2000);
      if (value && (value.zh || value.en)) {
        next = withMetadata(next, { description: localizedToAssetText(value) });
        applied.push('description');
      }
    }
  }

  // instruction → system prompt via the conversational graph chain.
  if (allowed('systemPrompt')) {
    if (suggestion.instruction !== undefined) {
      const parsed = fieldInstruction.safeParse(suggestion.instruction);
      if (!parsed.success) {
        errors.systemPrompt = '指令建议未通过校验';
      } else {
        next = applySystemPromptToGraph(next, parsed.data);
        applied.push('systemPrompt');
      }
    }
  }

  // greeting / suggestedQuestions → spec.conversation (zh scalar + en i18n).
  if (allowed('greeting')) {
    if (suggestion.greeting !== undefined) {
      const parsed = fieldGreeting.safeParse(suggestion.greeting);
      if (!parsed.success) {
        errors.greeting = '欢迎语建议未通过校验';
      } else {
        const value = readLocalized(suggestion.greeting, 4000) ?? {};
        next = withConversation(next, {
          ...(value.zh ? { greeting: value.zh } : {}),
          ...(value.en ? { enGreeting: value.en } : {})
        });
        applied.push('greeting');
      }
    }
  }
  if (allowed('suggestedQuestions')) {
    if (suggestion.suggestedQuestions !== undefined) {
      const parsed = fieldQuestions.safeParse(suggestion.suggestedQuestions);
      if (!parsed.success) {
        errors.suggestedQuestions = '推荐问题建议未通过校验';
      } else {
        const questions: string[] = [];
        const enQuestions: Record<string, string> = {};
        parsed.data.forEach((item, index) => {
          const zh = item.zh?.trim();
          const en = item.en?.trim();
          questions.push(zh || en || '');
          if (en) enQuestions[`suggestedQuestions.${index}`] = en;
        });
        next = withConversation(next, {
          questions,
          ...(Object.keys(enQuestions).length ? { enQuestions } : {})
        });
        applied.push('suggestedQuestions');
      }
    }
  }

  // modelHint → use-default keeps the current pin; a whitelisted catalog id
  // becomes a pin candidate resolved by the caller. Unrecognized ids are
  // dropped without touching the form.
  let modelCatalogId: string | undefined;
  if (allowed('model') && suggestion.modelHint?.modelCatalogId) {
    const requested = suggestion.modelHint.modelCatalogId.trim().toLowerCase();
    const model = input.models.find(
      (candidate) => candidate.modelCatalogId?.trim().toLowerCase() === requested
    );
    if (!model?.modelCatalogId || isUnresolvedStudioModelDependency(model.modelCatalogId)) {
      // 不识别不回填：unrecognized ids never reach the form.
      modelCatalogId = undefined;
    } else {
      modelCatalogId = model.modelCatalogId;
      applied.push('model');
    }
  }

  return {
    spec: next,
    applied,
    errors,
    ...(modelCatalogId ? { modelCatalogId } : {}),
    toolSuggestions: suggestion.toolSuggestions ?? []
  };
}

/** Fields the provenance badge covers; manual edits remove their badge. */
export const AI_ASSIST_PROVENANCE_FIELDS: readonly AiAssistFieldId[] = [
  'name',
  'description',
  'systemPrompt',
  'greeting',
  'suggestedQuestions',
  'model'
];

/** The current spec still holds an unresolved placeholder pin → model counts as unset. */
export function isModelUnresolved(spec: AgentSpec): boolean {
  return isUnresolvedStudioModelDependency(readModelDependencyId(spec));
}
