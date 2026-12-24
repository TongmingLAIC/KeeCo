import { optionalWorkspaceService } from '@keeco/shared/pluginUI/workspaceServices';

export const requirementPresentation = optionalWorkspaceService<{
  present(text: string): string;
  draft(text: string): { text: string; toPrompt(edit: string): string };
}>('task.requirement') ?? {
  present: (text: string) => text,
  draft: (text: string) => ({
    text,
    toPrompt: (edit: string) => (edit === text ? text : edit.trim())
  })
};
