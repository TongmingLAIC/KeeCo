import {
  A2uiMessageSchema,
  ButtonApi,
  Catalog,
  MessageProcessor,
  basicCatalog
} from '@a2ui/web_core/v0_9';
import {
  sessionA2uiCatalogId,
  sessionChartApi,
  sessionChartDataSchema
} from '@keeco/contracts/session-a2ui';

const sessionCatalog = new Catalog(
  sessionA2uiCatalogId,
  'v0.9',
  [...basicCatalog.components.values(), sessionChartApi],
  [...basicCatalog.functions.values()],
  basicCatalog.themeSchema
);

/** Capabilities come from the same installed catalog that validates the
 * submitted stream. Bindings use the upstream data model, including array paths. */
export const sessionA2uiToolGuidance =
  `Installed A2UI v0.9 basic components: ${JSON.stringify([...basicCatalog.components.keys()])}. ` +
  'Slider is supported: max and value are required; min and label are optional. Do not add step or onChange. ' +
  'Use JSON Pointer bindings, including array entries: a Chart bound to /rows and a Slider value bound to /rows/0/value read and write the same first row value. Initialize /rows through updateDataModel with only the requested rows. ' +
  'The local Slider needs no Button, server action or custom JavaScript. A separate /productCount field does not update a chart bound to /rows. ' +
  'Describe a published interface using its visible title, values, ranges and controls. Use ordinary language such as "调整滑块会更新产品团队数值" and "范围为0至10". ' +
  'Keep protocol IDs, catalog URNs, action tokens, renderer keys, data paths and schema property names in tool addressing; do not repeat them in ordinary prose or report tables unless technical diagnostics were requested. A successful publish confirms saved protocol data, not that the user has already tested every control. ';

/** A2UI v0.9, following OpenClaw's JSONL entry point and the official SDK.
 * Validate only; store the exact submitted JSONL, including message order. */
export function validateA2uiJsonl(jsonl: string): { eventNames: string[] } {
  const lines = jsonl.split(/\r?\n/).filter((line) => line.trim());
  if (lines.length === 0 || lines.length > 256)
    throw new Error('A2UI requires 1–256 JSONL messages.');
  const messages = lines.map((line, index) => {
    const parsed: unknown = JSON.parse(line);
    const result = A2uiMessageSchema.safeParse(parsed);
    if (!result.success)
      throw new Error(`A2UI message ${index + 1}: ${result.error.issues[0]?.message}`);
    return result.data;
  });
  const processor = new MessageProcessor([basicCatalog, sessionCatalog], undefined, {
    validationConfig: {
      targetVersion: 'v0.9',
      allowUnknownElements: false,
      allowMissingRoot: true,
      allowDanglingReferences: true,
      allowOrphanComponents: true
    }
  });
  try {
    processor.processMessages(messages);
    if (processor.getSurfaces().size === 0) throw new Error('界面内容为空，无法发布。');
    const eventNames = new Set<string>();
    for (const surface of processor.getSurfaces().values()) {
      surface.componentsModel.validateTopology({
        allowMissingRoot: false,
        allowDanglingReferences: false,
        allowOrphanComponents: false
      });
      for (const component of surface.componentsModel.values) {
        // Button is the action-bearing component in the admitted v0.9 catalogs.
        // Inspect the final component model, not superseded or deleted messages.
        if (component.type === 'Button') {
          const { action } = ButtonApi.schema.parse(component.properties);
          if ('event' in action) eventNames.add(action.event.name);
        }
        if (component.type !== 'Chart') continue;
        const props = sessionChartApi.schema.parse(component.properties);
        const data = Array.isArray(props.chartData)
          ? props.chartData
          : surface.dataModel.get<unknown>(props.chartData.path);
        // Validate the final bound data as well as the component envelope.
        sessionChartDataSchema.parse(data);
      }
    }
    return { eventNames: [...eventNames] };
  } finally {
    processor.dispose();
  }
}
