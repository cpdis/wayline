// Non-JS modules bundled by wrangler (see "rules" in wrangler.jsonc). Wasm must be a static
// import: workerd forbids compiling WebAssembly from bytes at runtime.
declare module '*.wasm' {
  const module: WebAssembly.Module;
  export default module;
}

declare module '*.woff' {
  const data: ArrayBuffer;
  export default data;
}
