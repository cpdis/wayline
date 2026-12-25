/** The one Vite flag that browser modules shared with Worker code read (src/lib/routing.ts). */
interface ImportMetaEnv {
  readonly DEV: boolean;
}
interface ImportMeta {
  readonly env: ImportMetaEnv;
}
