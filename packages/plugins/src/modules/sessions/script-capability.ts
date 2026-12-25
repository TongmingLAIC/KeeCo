import { sessionCapabilityModule } from '@keeco/plugin-metadata';

export const scriptReader = { id: 'tools.script', sessionRole: 'scriptReader' } as const;
export const scriptSession = sessionCapabilityModule('session-script', [scriptReader.id]);
