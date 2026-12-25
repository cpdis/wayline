import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { CONTENT_SECURITY_POLICY, INLINE_THEME_SCRIPT_HASH, SECURITY_HEADERS, withSecurityHeaders } from './headers';

const here = dirname(fileURLToPath(import.meta.url));
const fromRoot = (path: string): string => join(here, '../..', path);

describe('security headers', () => {
  it('allows exactly the inline scripts in index.html', () => {
    const html = readFileSync(fromRoot('index.html'), 'utf8');
    const inline = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(
      (m) => `sha256-${createHash('sha256').update(m[1] ?? '').digest('base64')}`
    );
    expect(inline).toEqual([INLINE_THEME_SCRIPT_HASH]);
  });

  it('keeps public/_headers in step with the Worker headers', () => {
    const file = readFileSync(fromRoot('public/_headers'), 'utf8');
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
      expect(file).toContain(`  ${name}: ${value}\n`);
    }
  });

  it('adds CSP and HSTS without overriding a header the response set itself', () => {
    const own = new Response('x', { headers: { 'Content-Security-Policy': "default-src 'none'" } });
    const out = withSecurityHeaders(own);
    expect(out.headers.get('Content-Security-Policy')).toBe("default-src 'none'");
    expect(out.headers.get('Strict-Transport-Security')).toContain('max-age=31536000');
    expect(withSecurityHeaders(new Response('x')).headers.get('Content-Security-Policy')).toBe(
      CONTENT_SECURITY_POLICY
    );
  });
});
