import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { seedRoomDefaults } from '../../../shared/roomDoc';
import { MAIN_VARIANT_ID as SHARED_MAIN_VARIANT_ID } from '../../../shared/roomId';
import {
  isVotableVariant,
  observeVariantRemovals,
  variantIdsToDrop,
  type VariantRemovals,
} from '../../../worker/room/votes';
import type { RouteVariant, Waypoint } from '../../types/route';
import { MAIN_VARIANT_ID } from '../RoomContext';
import { RoomDocController } from './roomDocController';

/**
 * The room decides what happens to votes by watching the document (worker/room/votes.ts), never
 * by trusting a client message. These tests drive the REAL client actions and check what the
 * room's observer makes of the updates they produce.
 */
const wp = (id: string, lng: number, lat: number): Waypoint => ({ id, lng, lat, modeFromPrev: 'trail' });
const variant = (id: string, waypoints: Waypoint[]): RouteVariant => ({
  id,
  name: id,
  color: '#2563EB',
  authorId: 'usr_1',
  authorName: 'Zoë',
  createdAt: 1,
  waypoints,
});

/** A server-side document fed only by updates from a client's controller, like the room. */
function room() {
  const server = new Y.Doc();
  seedRoomDefaults(server, 'seed');
  const seen: VariantRemovals[] = [];
  observeVariantRemovals(server, (removals) => seen.push(removals));
  const client = new Y.Doc();
  Y.applyUpdate(client, Y.encodeStateAsUpdate(server), 'remote');
  const controller = new RoomDocController(client);
  let online = true;
  const queued: Uint8Array[] = [];
  client.on('update', (update: Uint8Array, origin: unknown) => {
    if (origin === 'remote') return;
    if (online) Y.applyUpdate(server, update, 'client');
    else queued.push(update);
  });
  return {
    server,
    controller,
    seen,
    offline: () => {
      online = false;
    },
    /** Reconnect: everything made offline arrives as ONE update, as a SyncStep2 does. */
    reconnect: () => {
      online = true;
      Y.applyUpdate(server, Y.mergeUpdates(queued.splice(0)), 'client');
    },
  };
}

function seeded() {
  const r = room();
  r.controller.addWaypoint(MAIN_VARIANT_ID, 115.8, -31.9);
  r.controller.addWaypoint(MAIN_VARIANT_ID, 115.9, -31.95);
  r.controller.createVariant(variant('var_a', [wp('a1', 1, 1), wp('a2', 2, 2), wp('a3', 3, 3)]));
  r.controller.createVariant(variant('var_b', [wp('b1', 5, 5), wp('b2', 6, 6)]));
  expect(r.seen).toEqual([]);
  return r;
}

describe('votes follow the document: what the room sees of the client actions', () => {
  it('the Main id shared with the Worker is the one the client uses', () => {
    expect(SHARED_MAIN_VARIANT_ID).toBe(MAIN_VARIANT_ID);
  });

  it('creating, renaming and editing variants or Main removes nothing', () => {
    const r = seeded();
    r.controller.renameVariant('var_a', 'Scenic');
    r.controller.addWaypoint('var_a', 4, 4);
    r.controller.addWaypoint(MAIN_VARIANT_ID, 116, -32);
    r.controller.reverseRoute(MAIN_VARIANT_ID);
    r.controller.clearRoute(MAIN_VARIANT_ID);
    expect(r.seen).toEqual([]);
    expect(isVotableVariant(r.server, 'var_a')).toBe(true);
    expect(isVotableVariant(r.server, MAIN_VARIANT_ID)).toBe(true);
    expect(isVotableVariant(r.server, 'var_nope')).toBe(false);
  });

  it('deleteVariant drops that variant\'s votes and leaves Main\'s alone', () => {
    const r = seeded();
    r.controller.deleteVariant('var_a');
    expect(r.seen).toEqual([{ removed: ['var_a'], adopted: false }]);
    expect(variantIdsToDrop(r.seen[0]!)).toEqual(['var_a']);
    expect(isVotableVariant(r.server, 'var_a')).toBe(false);
  });

  it('adoptVariantAsMain is recognised from the document: the variant goes and Main resets', () => {
    const r = seeded();
    r.controller.adoptVariantAsMain('var_a');
    expect(r.seen).toEqual([{ removed: ['var_a'], adopted: true }]);
    expect(variantIdsToDrop(r.seen[0]!)).toEqual(['var_a', MAIN_VARIANT_ID]);
  });

  it('an adopt made offline and merged on reconnect is still an adopt', () => {
    const r = seeded();
    r.offline();
    r.controller.adoptVariantAsMain('var_b');
    r.reconnect();
    expect(r.seen).toEqual([{ removed: ['var_b'], adopted: true }]);
  });

  it('a delete merged together with unrelated Main edits is NOT an adopt', () => {
    const r = seeded();
    r.offline();
    r.controller.deleteVariant('var_a');
    r.controller.addWaypoint(MAIN_VARIANT_ID, 116, -32);
    r.controller.reverseRoute(MAIN_VARIANT_ID);
    r.reconnect();
    expect(r.seen).toEqual([{ removed: ['var_a'], adopted: false }]);
  });

  it('deleting a variant whose route equals Main, without touching Main, is NOT an adopt', () => {
    const r = room();
    r.controller.addWaypoint(MAIN_VARIANT_ID, 1, 1);
    r.controller.addWaypoint(MAIN_VARIANT_ID, 2, 2);
    r.controller.createVariant(variant('var_same', [wp('s1', 1, 1), wp('s2', 2, 2)]));
    r.controller.deleteVariant('var_same');
    expect(r.seen).toEqual([{ removed: ['var_same'], adopted: false }]);
  });

  it('undoing an adopt brings the variant back as a votable option; no second removal is seen', () => {
    const r = seeded();
    r.controller.adoptVariantAsMain('var_a');
    r.controller.undo();
    expect(isVotableVariant(r.server, 'var_a')).toBe(true);
    expect(r.seen).toHaveLength(1);
  });
});
