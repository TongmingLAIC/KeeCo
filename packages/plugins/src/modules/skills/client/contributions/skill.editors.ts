import type { SkillEditors } from '@keeco/shared/pluginUI/skillEditors';
import {
  useCreateTenantSkill,
  useRevokeTenantSkillRevision,
  useTenantSkillRevision
} from '../hooks/skills';
import { tenantSkillsApi } from '../api/endpoints';
import { OpenSkillImportDrawer } from '../OpenSkillImportDrawer';
import { SkillProfileEditor } from '../SkillProfileEditor';
import { SkillRevisionEditorModal } from '../SkillRevisionEditorModal';

import { SKILL_INSTRUCTION_LIMIT_BYTES, byteSize } from '../skillRevisionDraft';
export default {
  value: {
    SKILL_INSTRUCTION_LIMIT_BYTES,
    byteSize,
    useTenantSkillRevision,
    useCreateTenantSkill,
    useRevokeTenantSkillRevision,
    tenantSkillsApi,
    OpenSkillImportDrawer,
    SkillProfileEditor,
    SkillRevisionEditorModal
  } satisfies SkillEditors
};
