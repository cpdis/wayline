import { describe, expect, it } from 'vitest';
import { readTextCapped } from './_body';

function streamed(parts: string[]): Request {
  let pulled = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pulled >= parts.length) return controller.close();
      controller.enqueue(new TextEncoder().encode(parts[pulled++]));
    },
  });
  return new Request('https://wayline.run/x', { method: 'POST', body, duplex: 'half' } as RequestInit);
}

describe('readTextCapped', () => {
  it('returns a body within the cap', async () => {
    expect(await readTextCapped(streamed(['ab', 'cd']), 4)).toBe('abcd');
  });
  it('stops reading once the cap is passed', async () => {
    const parts = Array.from({ length: 1000 }, () => 'x'.repeat(1000));
    expect(await readTextCapped(streamed(parts), 10_000)).toBeNull();
  });
  it('refuses a declared length over the cap without reading', async () => {
    const req = new Request('https://wayline.run/x', {
      method: 'POST',
      body: 'x'.repeat(20),
      headers: { 'content-length': '20' },
    });
    expect(await readTextCapped(req, 10)).toBeNull();
  });
  it('treats a missing body as empty', async () => {
    expect(await readTextCapped(new Request('https://wayline.run/x', { method: 'POST' }), 10)).toBe('');
  });
});
