export default {
  async 'skills.community'() {
    const { SkillHubClient } = await import('@keeco/skills');
    return { SkillHubClient };
  }
};
