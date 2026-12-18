# KeeCo icons and brands

| Artwork                        | Figma Spectrum                                                                       | Client entry point                                                                                                   |
| ------------------------------ | ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| KeeCo mark and wordmark        | [Brand / KeeCo](https://www.figma.com/design/1vTa87nzT7a1nUJPffhqSR?node-id=282-447) | `@keeco/shared/productBrand`                                                                                         |
| Service, model and agent logos | [Brands](https://www.figma.com/design/1vTa87nzT7a1nUJPffhqSR?node-id=278-435)        | Named exports from `@keeco/shared/assets/logos` for fixed identities, `@keeco/shared/brandLogos` for provider lookup |
| Navigation and actions         | [Interface](https://www.figma.com/design/1vTa87nzT7a1nUJPffhqSR?node-id=278-444)     | `NavigationIcon` for the workspace, `consoleIconNames` for both consoles                                             |
| Color icons                    | [Spectrum](https://www.figma.com/design/1vTa87nzT7a1nUJPffhqSR?node-id=0-1)          | `SpectrumIcon`                                                                                                       |

Use the component description to find the matching export. After replacing brand artwork, run `node scripts/sync-product-brand.mjs` from the repository root to refresh public and bundled plugin copies.

## Brand logo attribution

Primary sources used in this snapshot:

- Lobe Icons static SVG package: `@lobehub/icons-static-svg@1.91.0`
- Iconify API collections: TDesign, Ant Design, Logos
- Feishu app SVG from the Flathub `cn.feishu.Feishu` package
- Google Search wordmark from [Google's official branding asset](https://www.google.com/images/branding/googlelogo/2x/googlelogo_color_272x92dp.png)

All trademarks belong to their respective owners. These assets are for product UI
identification only.

- ZCode icon: bundled `Contents/Resources/icon.icns` in ZCode 3.15.3.
- WorkBuddy icon: bundled `Contents/Resources/icon.icns` in WorkBuddy 5.8.3.
  Both are reduced PNGs used solely to identify the corresponding installed application.
- Hermes Agent icon: NousResearch/hermes-agent, `website/static/img/favicon.svg` (MIT project); retained for application identification.
- Cursor icon: installed Cursor desktop application's `cursor_blame_logo.svg`; retained for application identification.
- Kimi Work icon: existing Kimi brand asset with a dark background for contrast; retained for application identification.
