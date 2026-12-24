/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Content-versioned default favicon URL injected into HTML and React by Vite. */
  readonly VITE_DEFAULT_FAVICON_URL: string;
  /** Base URL for the control-plane API (e.g. http://localhost:8080). */
  readonly VITE_API_BASE_URL?: string;
  readonly VITE_APP_VERSION?: string;
  readonly KEECO_DEFAULT_ENTERPRISE_ORIGIN?: string;
  readonly KEECO_DEFAULT_ENTERPRISE_NAME?: string;
  /** Base URL where the unified Docusaurus site is served. */
  readonly VITE_DOCS_FRAME_BASE_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
