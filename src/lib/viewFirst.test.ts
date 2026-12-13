import { describe, expect, it } from 'vitest';
import { hasEditedThisLoad, setEditedThisLoad, shouldOpenViewFirst, type ViewFirstInputs } from './viewFirst';

const guest: ViewFirstInputs = {
  coarsePointer: true,
  canEdit: true,
  routeLocked: false,
  hasRoute: true,
  createdHere: false,
  isOwner: false,
  editedThisLoad: false,
};

describe('shouldOpenViewFirst', () => {
  it('opens a shared route look-only on touch', () => {
    expect(shouldOpenViewFirst(guest)).toBe(true);
  });

  it.each([
    ['desktop', { coarsePointer: false }],
    ['view-only role', { canEdit: false }],
    ['route already locked', { routeLocked: true }],
    ['empty room', { hasRoute: false }],
    ['room created in this browser', { createdHere: true }],
    ['signed-in owner', { isOwner: true }],
    ['already tapped Edit this page load', { editedThisLoad: true }],
  ] as const)('opens ready to draw for %s', (_label, patch) => {
    expect(shouldOpenViewFirst({ ...guest, ...patch })).toBe(false);
  });
});

describe('edited-this-load memory', () => {
  it('remembers per room until cleared', () => {
    expect(hasEditedThisLoad('abcd-efgh-jkmn')).toBe(false);
    setEditedThisLoad('abcd-efgh-jkmn', true);
    expect(hasEditedThisLoad('abcd-efgh-jkmn')).toBe(true);
    expect(hasEditedThisLoad('other-room')).toBe(false);
    setEditedThisLoad('abcd-efgh-jkmn', false);
    expect(hasEditedThisLoad('abcd-efgh-jkmn')).toBe(false);
  });
});
