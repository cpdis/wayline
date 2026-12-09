/**
 * Makes satori/standalone 0.64 loadable on workerd. Import this module BEFORE 'satori/standalone'
 * and call restoreSatoriShimGlobals() once that import has evaluated (see og.ts).
 *
 * Satori ships HarfBuzz as an Emscripten module whose wasm is embedded as base64 and compiled from
 * bytes when satori is first evaluated, with no hook to inject a module. Workers forbid compiling
 * wasm at runtime, and the Emscripten bootstrap also reads `self.location.href`, which workerd
 * lacks. So:
 *  1. `self.location` is defined just while satori evaluates (then removed again), and
 *  2. WebAssembly.instantiate(bytes) for exactly that HarfBuzz binary is answered from the same
 *     binary bundled as a static module (worker/lib/vendor/satori-harfbuzz.wasm, extracted from
 *     node_modules/satori/dist/standalone.js; a test fails if satori is upgraded without re-extracting).
 * Any other instantiate call passes through untouched.
 */
import harfbuzzModule from './vendor/satori-harfbuzz.wasm';

/** Fingerprint of the vendored HarfBuzz binary: length, bytes 8..24 and the last 16 bytes. */
export const SATORI_HARFBUZZ_BYTES = 381_964;
const HEAD = [0x01, 0xb6, 0x03, 0x35, 0x60, 0x01, 0x7f, 0x00, 0x60, 0x03, 0x7f, 0x7f, 0x7f, 0x01, 0x7f, 0x60];
const TAIL = [0x00, 0x00, 0x00, 0xb5, 0x00, 0x00, 0x00, 0xb6, 0x00, 0x00, 0x00, 0xb7, 0x00, 0x00, 0x00, 0xb8];

function asBytes(source: unknown): Uint8Array | null {
  if (source instanceof Uint8Array) return source;
  if (source instanceof ArrayBuffer) return new Uint8Array(source);
  if (ArrayBuffer.isView(source)) return new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
  return null;
}

export function isSatoriHarfbuzzBinary(source: unknown): boolean {
  const bytes = asBytes(source);
  if (!bytes || bytes.byteLength !== SATORI_HARFBUZZ_BYTES) return false;
  const tailStart = bytes.byteLength - TAIL.length;
  return HEAD.every((b, i) => bytes[8 + i] === b) && TAIL.every((b, i) => bytes[tailStart + i] === b);
}

const originalInstantiate = WebAssembly.instantiate.bind(WebAssembly);

const patchedInstantiate = (source: unknown, imports?: WebAssembly.Imports): Promise<unknown> => {
  if (isSatoriHarfbuzzBinary(source)) {
    return originalInstantiate(harfbuzzModule, imports).then((instance) => ({
      instance,
      module: harfbuzzModule,
    }));
  }
  return (originalInstantiate as (s: unknown, i?: WebAssembly.Imports) => Promise<unknown>)(source, imports);
};
(WebAssembly as { instantiate: unknown }).instantiate = patchedInstantiate;

const scope = globalThis as { location?: unknown };
const addedLocation = scope.location === undefined;
if (addedLocation) {
  Object.defineProperty(scope, 'location', {
    value: { href: 'https://wayline.run/' },
    configurable: true,
    writable: true,
  });
}

/** Removes the temporary `location` global once satori has bootstrapped HarfBuzz. */
export function restoreSatoriShimGlobals(): void {
  if (addedLocation) delete scope.location;
}
