import entries, { type AutomationProvider } from './bindings/automation.runtime.js';

if (entries.length > 1) throw new Error('duplicate_automation_provider');
export const automationProvider: AutomationProvider | undefined = entries[0];
export type SessionAutomationTools = ReturnType<AutomationProvider['sessionTools']>;
