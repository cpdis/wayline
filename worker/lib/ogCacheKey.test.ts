import { describe, expect, it } from 'vitest';
import type { RoutePreviewRecord } from '../../api/_previewStore';
import { ogContentKey } from './ogCacheKey';

const base: RoutePreviewRecord = {
  roomId: 'room-abc123',
  title: 'Loop',
  sport: 'run',
  distanceMeters: 5000,
  ascentMeters: 40,
  durationSeconds: 1800,
  waypointCount: 3,
  variantCount: 1,
  color: '#ff0000',
  encodedPath: 'abc',
  altPaths: [],
  eleProfile: [1, 2, 3],
  updatedAt: '2026-12-10T00:00:00Z',
};

describe('ogContentKey', () => {
  it('ignores updated_at, so rewriting the same preview keeps the cached image', async () => {
    expect(await ogContentKey({ ...base, updatedAt: '2026-12-11T00:00:00Z' })).toBe(await ogContentKey(base));
  });
  it('changes when anything drawn changes', async () => {
    const key = await ogContentKey(base);
    for (const change of [{ title: 'Other' }, { encodedPath: 'abd' }, { color: '#00ff00' }, { eleProfile: [1, 2] }]) {
      expect(await ogContentKey({ ...base, ...change })).not.toBe(key);
    }
  });
});
