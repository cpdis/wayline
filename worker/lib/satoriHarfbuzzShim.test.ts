import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));

// The shim answers satori's runtime HarfBuzz compile with a vendored copy of the same binary.
// If satori is upgraded, re-extract worker/lib/vendor/satori-harfbuzz.wasm and its fingerprint.
describe('vendored satori HarfBuzz wasm', () => {
  it('matches the binary embedded in the installed satori/standalone build', () => {
    const require = createRequire(import.meta.url);
    const dist = readFileSync(require.resolve('satori/standalone'), 'utf8');
    const match = /="([A-Za-z0-9+/=]{100000,})",\w+=typeof Buffer/.exec(dist);
    expect(match, 'embedded HarfBuzz base64 not found in satori/standalone').not.toBeNull();
    const embedded = Buffer.from(match![1]!, 'base64');
    const vendored = readFileSync(join(here, 'vendor/satori-harfbuzz.wasm'));
    expect(vendored.equals(embedded)).toBe(true);

    const shim = readFileSync(join(here, 'satoriHarfbuzzShim.ts'), 'utf8');
    const declared = /SATORI_HARFBUZZ_BYTES = ([\d_]+);/.exec(shim)?.[1]?.replace(/_/g, '');
    expect(Number(declared)).toBe(vendored.length);
    const bytesOf = (name: string) =>
      (new RegExp(`const ${name} = \\[([^\\]]+)\\]`).exec(shim)?.[1] ?? '')
        .split(',')
        .map((b) => Number(b.trim()));
    expect(bytesOf('HEAD')).toEqual([...vendored.subarray(8, 24)]);
    expect(bytesOf('TAIL')).toEqual([...vendored.subarray(vendored.length - 16)]);
  });
});
