import { describe, expect, it } from 'vitest';
import type { SavedRouteSummary } from './savedRoutes';
import { isViewLinkId, viewAliasCandidates, viewAliases, viewIdFromLink } from './viewLinkAliases';

const route = (roomId: string, title: string): SavedRouteSummary =>
  ({
    roomId,
    title,
    sport: 'run',
    distanceMeters: 10000,
    ascentMeters: 208,
    waypointCount: 12,
    pinned: false,
    updatedAt: '2026-12-12T03:00:00Z',
    folder: null,
    tags: [],
    shape: null,
  }) as SavedRouteSummary;

const ROOM = 'm4fj-uhhc-rg5j';
const VIEW = 'ypg5-u6jq-quxq-nqg3';

describe('view link aliases', () => {
  it('tells view ids from room ids', () => {
    expect(isViewLinkId(VIEW)).toBe(true);
    expect(isViewLinkId(ROOM)).toBe(false);
  });

  it('looks up only same-titled rooms when a view entry is listed', () => {
    const routes = [route(ROOM, 'FCTC 10k'), route(VIEW, ' fctc 10k '), route('aaaa-bbbb-cccc', 'Other')];
    expect(viewAliasCandidates(routes, {}, null)).toEqual([ROOM]);
    expect(viewAliasCandidates(routes, { [ROOM]: VIEW }, null)).toEqual([]);
    expect(viewAliasCandidates([route(ROOM, 'FCTC 10k')], {}, null)).toEqual([]);
    expect(viewAliasCandidates([route(ROOM, 'FCTC 10k')], {}, 'FCTC 10k')).toEqual([ROOM]);
  });

  it('maps a listed view id to its listed room', () => {
    const routes = [route(ROOM, 'FCTC 10k'), route(VIEW, 'FCTC 10k')];
    expect([...viewAliases(routes, { [ROOM]: VIEW })]).toEqual([[VIEW, ROOM]]);
    expect(viewAliases([route(VIEW, 'x')], { [ROOM]: VIEW }).size).toBe(0);
  });

  it('reads the view id off a link', () => {
    expect(viewIdFromLink(`https://wayline.run/r/${VIEW}`)).toBe(VIEW);
    expect(viewIdFromLink(`https://wayline.run/r/${ROOM}`)).toBeNull();
    expect(viewIdFromLink(null)).toBeNull();
  });
});
