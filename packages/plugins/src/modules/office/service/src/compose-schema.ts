import {
  DECK_THEMES,
  DRAWING_KINDS,
  OFFICE_CHART_KINDS,
  OFFICE_THEME_IDS,
  SLIDE_LAYOUTS
} from '@keeco/office-kernel';

const canvasFrame = {
  type: 'object',
  description:
    'On a new canvas, place this native object in whole-slide percentages. In a supplied template omit frame to inherit the placeholder.',
  properties: {
    x: { type: 'number' },
    y: { type: 'number' },
    w: { type: 'number' },
    h: { type: 'number' }
  },
  required: ['x', 'y', 'w', 'h'],
  additionalProperties: false
} as const;

const pictureProperties = {
  assetId: { type: 'string', minLength: 1 },
  name: { type: 'string' },
  frame: canvasFrame,
  picture: {
    type: 'object',
    properties: {
      fit: { type: 'string', enum: ['cover', 'contain'] },
      focusX: { type: 'number', minimum: 0, maximum: 100 },
      focusY: { type: 'number', minimum: 0, maximum: 100 },
      behindText: { type: 'boolean' }
    },
    required: ['fit'],
    additionalProperties: false
  }
} as const;

/** Model-facing projection of kernel/compose.ts DeckPlan and SlideSpec.
 * Document/template ownership and resource-dependent checks stay in composeDeck. */
export const DECK_PLAN_SCHEMA = {
  type: 'object',
  properties: {
    title: { type: 'string' },
    audience: { type: 'string' },
    theme: { type: 'string', enum: [...Object.keys(DECK_THEMES), ...OFFICE_THEME_IDS] },
    replaceExisting: { type: 'boolean' },
    reuseTemplateSlides: { type: 'boolean' },
    designMode: { type: 'string', enum: ['preserveTemplate', 'newTheme'] },
    slides: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          clientRef: { type: 'string' },
          bullets: { type: 'array', items: { type: 'string' } },
          autoPlaceLabels: {
            type: 'boolean',
            description:
              'On a standalone canvas diagram, move colliding text annotations clear of the title and opaque symbols. Page generation enables this by default. Set false for exact art-directed positions.'
          },
          headline: {
            type: 'object',
            description:
              'Canvas only: move and size the native slide title to fit the composition. Whole-slide percentages; size in points.',
            properties: {
              ...canvasFrame.properties,
              size: { type: 'number', minimum: 8, maximum: 144 }
            },
            required: ['x', 'y', 'w', 'h', 'size'],
            additionalProperties: false
          },
          drawing: {
            type: 'array',
            minItems: 1,
            description:
              'Ordered editable vector layers for a bespoke slide. x,y,w,h are percentages of the full slide. On canvas keep the art below y=24 when using the default title, or move the title with headline. Earlier layers paint first. Add literal labels separately or inside shapes. Pick a causal, spatial or comparative composition that communicates the claim.',
            items: {
              type: 'object',
              required: ['kind', 'name'],
              additionalProperties: false,
              properties: {
                kind: { type: 'string', enum: [...DRAWING_KINDS] },
                name: { type: 'string' },
                x: { type: 'number', minimum: 0, maximum: 100 },
                y: { type: 'number', minimum: 0, maximum: 100 },
                w: { type: 'number', exclusiveMinimum: 0, maximum: 100 },
                h: { type: 'number', exclusiveMinimum: 0, maximum: 100 },
                fill: {
                  type: 'string',
                  description:
                    'Theme color (ink, paper, accent, soft, muted, dk1, lt2, accent1..6) or #RRGGBB. Omit for transparent.'
                },
                gradientTo: { type: 'string', description: 'Second color of a linear gradient.' },
                gradientAngle: { type: 'number', minimum: 0, maximum: 360 },
                opacity: { type: 'number', minimum: 0, maximum: 100 },
                stroke: { type: 'string' },
                strokeWidth: { type: 'number', description: 'Points' },
                path: {
                  type: 'string',
                  description:
                    'Absolute M, L, Q, C and Z in 0..100. Coordinates are relative to the layer frame, or the entire slide when x,y,w,h are all omitted. E.g. M 0 80 C 30 80 70 20 100 20.'
                },
                text: { type: 'string' },
                color: { type: 'string' },
                size: { type: 'number', description: 'Text size in points' },
                bold: { type: 'boolean' },
                align: { type: 'string', enum: ['left', 'center', 'right'] }
              }
            }
          },
          blocks: {
            type: 'array',
            description:
              'Named text groups for a new-theme slide. case-study (input and output), columns and comparison take two; steps takes three consecutive stages, branch takes three (condition and two labeled outcomes), decision takes three (choice, evidence, next action). Architecture takes three layers, top to bottom. Pipeline takes input, processing, delivery. Cycle takes three repeating stages, clockwise. For handoffs between owners, use swimlane with two to six chronological blocks across two to four owners. Each heading is the owner (repeat the same name on return), each body a short action. Put details in notes. Use these when the relationship fits. Each is independently editable. Omit bullets.',
            items: {
              type: 'object',
              properties: {
                heading: { type: 'string', minLength: 1 },
                body: { type: 'string', minLength: 1 }
              },
              required: ['heading', 'body'],
              additionalProperties: false
            }
          },
          notes: { type: 'string' },
          layout: {
            type: 'string',
            enum: [...SLIDE_LAYOUTS],
            description:
              'Use quote for a verbatim title with attribution or context in bullets, figure for one value and unit as title with its meaning and measurement status in bullets, and canvas for a composition with positioned evidence.'
          },
          templateSlideId: { type: 'string', minLength: 1 },
          titleElementId: { type: 'string', minLength: 1 },
          bodyElementId: { type: 'string', minLength: 1 },
          textBodies: {
            type: 'array',
            description:
              'For in-place template pages with multiple text frames. Map each inspected body elementId explicitly; do not combine with bullets/bodyElementId.',
            items: {
              type: 'object',
              properties: {
                elementId: { type: 'string', minLength: 1 },
                paragraphs: { type: 'array', items: { type: 'string' } }
              },
              required: ['elementId', 'paragraphs'],
              additionalProperties: false
            }
          },
          image: {
            type: 'object',
            properties: pictureProperties,
            required: ['assetId'],
            additionalProperties: false
          },
          images: {
            type: 'array',
            minItems: 1,
            description:
              'Multiple independently editable authorized PNG/JPEG pictures on a new canvas, in back-to-front order. Each has a frame. Defaults to cover. Use contain for a screenshot or diagram whose edges matter.',
            items: {
              type: 'object',
              properties: pictureProperties,
              required: ['assetId', 'frame'],
              additionalProperties: false
            }
          },
          chart: {
            type: 'object',
            properties: {
              frame: canvasFrame,
              highlightCategory: {
                type: 'string',
                description:
                  'Name one category to emphasize in a single-series bar or column chart. Peer categories use a muted theme color.'
              },
              chartType: { type: 'string', enum: [...OFFICE_CHART_KINDS] },
              title: { type: 'string' },
              categories: { type: 'array', minItems: 1, items: { type: 'string' } },
              series: {
                type: 'array',
                minItems: 1,
                items: {
                  type: 'object',
                  properties: {
                    name: { type: 'string' },
                    values: { type: 'array', minItems: 1, items: { type: 'number' } }
                  },
                  required: ['name', 'values'],
                  additionalProperties: false
                }
              }
            },
            required: ['chartType', 'categories', 'series'],
            additionalProperties: false
          },
          table: {
            type: 'object',
            properties: {
              frame: canvasFrame,
              rows: { type: 'integer', minimum: 1 },
              columns: { type: 'integer', minimum: 1 },
              cells: { type: 'array', items: { type: 'array', items: { type: 'string' } } }
            },
            required: ['rows', 'columns'],
            additionalProperties: false
          }
        },
        required: ['title', 'clientRef'],
        additionalProperties: false
      }
    }
  },
  required: ['title', 'slides'],
  additionalProperties: false
};

/** Projection of docx-format.ts parseWordComposePlan; format-specific content,
 * aggregate size and page-layout validation remain in the document owner. */
export const WORD_PLAN_SCHEMA = {
  type: 'object',
  properties: {
    kind: { type: 'string', const: 'docx' },
    title: { type: 'string', minLength: 1 },
    replaceExisting: { type: 'boolean' },
    pageLayout: { type: 'object' },
    blocks: {
      type: 'array',
      description:
        '只写读者要用的正文。单一议题的会前短稿用几段连贯的文字，开门见山说建议，算清关键差距，讲明什么情况下判断会变。小标题、数据表和附录都可省。确需表格就一行一个方案，只列影响选择的数。原材料中与议题无关的另一件事整段舍去，连附注也不要写。交稿前逐段自问“删掉这段会改变判断吗”，能删就删。用户要求全文、逐项记录或指定模板时按其要求保留。',
      minItems: 1,
      items: {
        anyOf: [
          {
            type: 'object',
            properties: {
              type: { type: 'string', const: 'paragraph' },
              text: { type: 'string' },
              style: {
                type: 'string',
                maxLength: 120,
                description:
                  'Existing paragraph style ID. Built-in Word headings use Heading1, Heading2, Heading3 (no spaces); Title is the document title. Preserve the selected template style IDs.'
              },
              align: { type: 'string', enum: ['left', 'center', 'right', 'justify'] },
              bold: { type: 'boolean' },
              fontSizePt: { type: 'number', minimum: 1, maximum: 400, multipleOf: 0.5 }
            },
            required: ['type'],
            additionalProperties: false
          },
          {
            type: 'object',
            properties: {
              type: { type: 'string', const: 'table' },
              rows: {
                type: 'array',
                minItems: 1,
                items: { type: 'array', minItems: 1, items: { type: 'string' } }
              }
            },
            required: ['type', 'rows'],
            additionalProperties: false
          }
        ]
      }
    }
  },
  required: ['kind', 'title', 'blocks'],
  additionalProperties: false
};
