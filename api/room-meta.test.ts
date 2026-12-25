import { describe, expect, it, vi } from 'vitest';

vi.mock('./_previewStore.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./_previewStore.js')>();
  return { ...actual, fetchRoutePreview: vi.fn() };
});

import { escapeHtml, fetchRoutePreview } from './_previewStore.js';
import { renderRoomMeta } from './room-meta';

const BASE = `<!doctype html><html><head>
<title>Wayline</title>
<meta name="description" content="x" />
<meta property="og:title" content="x" />
<meta property="og:description" content="x" />
<meta property="og:image" content="x" />
<meta property="og:image:alt" content="x" />
<meta name="twitter:title" content="x" />
<meta name="twitter:image:alt" content="x" />
</head><body><div id="root"></div></body></html>`;

function previewWithTitle(title: string) {
  return {
    roomId: 'room-abc123',
    title,
    sport: 'run' as const,
    distanceMeters: 5000,
    ascentMeters: 40,
    durationSeconds: 1800,
    waypointCount: 3,
    variantCount: 1,
    color: '#ff0000',
    encodedPath: '_p~iF~ps|U_ulLnnqC',
    altPaths: [],
    eleProfile: [],
  };
}

describe('renderRoomMeta replacement patterns', () => {
  it.each(['$`'.repeat(60), "$'".repeat(60), '$&'.repeat(60), '$$x$1'])(
    'treats %s in a title as literal text',
    async (title) => {
      vi.mocked(fetchRoutePreview).mockResolvedValueOnce(previewWithTitle(title));
      const res = await renderRoomMeta(
        new Request('https://wayline.run/api/room-meta?room=room-abc123'),
        async () => BASE
      );
      const html = await res.text();
      expect(html.length).toBeLessThan(BASE.length + 4000);
      expect(html.match(/<head>/g)).toHaveLength(1);
      expect(html).toContain(`<title>${escapeHtml(title)} — Wayline</title>`);
    }
  );
});

describe('renderRoomMeta for a read-only link', () => {
  it('describes the room but names only the id the link was shared with', async () => {
    vi.mocked(fetchRoutePreview).mockResolvedValueOnce(previewWithTitle('FCTC Marathon'));
    const res = await renderRoomMeta(
      new Request('https://wayline.run/api/room-meta?room=room-abc123'),
      async () => BASE,
      'abcd-efgh-jkmn-pqrs'
    );
    const html = await res.text();
    expect(fetchRoutePreview).toHaveBeenLastCalledWith('room-abc123');
    expect(html).toContain('FCTC Marathon');
    expect(html).toContain('/api/og?room=abcd-efgh-jkmn-pqrs');
    expect(html).not.toContain('room-abc123');
  });
});
