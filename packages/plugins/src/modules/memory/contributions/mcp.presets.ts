import type { McpPreset } from '../../../composition/slots/mcp.presets.js';
import { configureLinkeeMemPlugin } from '../host/offer.js';
import { linkeeMemConnection } from '../public.js';

export default {
  order: 0,
  value: {
    integration: linkeeMemConnection.serverName,
    keyword: 'LinkeeMem',
    recognizes: (name) => /^linkeemem(?:-enterprise)?$/i.test(name),
    configure: configureLinkeeMemPlugin
  } satisfies McpPreset
};
