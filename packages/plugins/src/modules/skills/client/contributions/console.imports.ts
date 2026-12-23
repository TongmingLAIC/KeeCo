export default {
  value: {
    '@keeco/plugins/skills/client/OpenSkillImportDrawer': () =>
      import('@keeco/plugins/skills/client/OpenSkillImportDrawer'),
    '@keeco/plugins/skills/client/SkillProfileEditor': () =>
      import('@keeco/plugins/skills/client/SkillProfileEditor'),
    '@keeco/plugins/skills/client/SkillRevisionEditorModal': () =>
      import('@keeco/plugins/skills/client/SkillRevisionEditorModal'),
    '@keeco/plugins/skills/client/api/endpoints': () =>
      import('@keeco/plugins/skills/client/api/endpoints'),
    '@keeco/plugins/skills/client/hooks/skills': () =>
      import('@keeco/plugins/skills/client/hooks/skills'),
    '@keeco/plugins/skills/client/skillRevisionDraft': () =>
      import('@keeco/plugins/skills/client/skillRevisionDraft')
  }
};
