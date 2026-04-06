import "solid-js";

declare module "solid-js" {
  namespace JSX {
    interface Directives {
      [name: string]: any;
    }
  }
}

interface ImportMetaEnv {
  readonly VITE_GOOGLE_CLIENT_ID?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}