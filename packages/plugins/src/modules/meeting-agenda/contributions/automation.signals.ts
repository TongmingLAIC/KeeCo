import { agendaAutomationSignals } from '../automation-signals.js';
import type { SignalProvider } from '../../../composition/slots/automation.signals.js';
export default { order: 30, value: agendaAutomationSignals satisfies SignalProvider };
