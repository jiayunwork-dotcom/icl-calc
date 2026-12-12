/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_APP_VERSION: string;
  // Seven-character commit, shown in the footer link text.
  readonly VITE_APP_COMMIT: string;
  // Full 40-character commit (or 'dev' locally): the Sentry release key.
  readonly VITE_APP_COMMIT_FULL: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
