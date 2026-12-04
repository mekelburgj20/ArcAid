import { describe, it, expect } from 'vitest';
import { findScopeRoom, scopeRoomById, scopeRoomOptions } from '../globalBoardScope';

/**
 * B38 (v2.304.3) — the Global game page's room filter must be able to NAME
 * every room the board can be filtered to. Its list was listed rooms only, so
 * an unlisted room (Mox's Game Room) had no option and the select showed
 * "All rooms (global)" over one room's scores.
 */
const MOX = { id: 'r-mox', slug: 'mox_s_game_room', name: "Mox's Game Room" };
const RTX = { id: 'r-rtx', slug: 'rtx_pinball', name: 'RTX Pinball' };
const WIZ = { id: 'r-wiz', slug: 'the_wizard_room', name: 'The Wizard Room' };

const member = (r: typeof MOX) => ({ roomId: r.id, slug: r.slug, name: r.name });

describe('scopeRoomOptions', () => {
  it('lists the room the viewer came from even when it is unlisted and not theirs', () => {
    const opts = scopeRoomOptions({ myRooms: [], fromRoom: MOX, listedRooms: [RTX, WIZ] });
    expect(opts.yours).toEqual([]);
    expect(opts.others.map(r => r.id)).toEqual(['r-mox', 'r-rtx', 'r-wiz']);
  });

  it("puts the viewer's own rooms first, unlisted ones included, and never twice", () => {
    const opts = scopeRoomOptions({
      myRooms: [member(MOX), member(RTX)],
      fromRoom: MOX,
      listedRooms: [RTX, WIZ],
    });
    expect(opts.yours.map(r => r.id)).toEqual(['r-mox', 'r-rtx']);
    expect(opts.others.map(r => r.id)).toEqual(['r-wiz']);
  });

  it('skips a room it cannot name (an optimistic join row has no slug or name yet)', () => {
    const opts = scopeRoomOptions({
      myRooms: [{ roomId: 'r-new', slug: '', name: '' }],
      fromRoom: null,
      listedRooms: [RTX],
    });
    expect(opts.yours).toEqual([]);
    expect(opts.others.map(r => r.id)).toEqual(['r-rtx']);
  });
});

describe('findScopeRoom / scopeRoomById', () => {
  const opts = scopeRoomOptions({ myRooms: [member(MOX)], fromRoom: null, listedRooms: [RTX] });

  it('finds a ?room= slug in either group, without case', () => {
    expect(findScopeRoom(opts, 'MOX_S_GAME_ROOM')?.id).toBe('r-mox');
    expect(findScopeRoom(opts, 'rtx_pinball')?.id).toBe('r-rtx');
    expect(findScopeRoom(opts, 'nowhere')).toBeNull();
  });

  it('finds a select value by id', () => {
    expect(scopeRoomById(opts, 'r-rtx')?.slug).toBe('rtx_pinball');
    expect(scopeRoomById(opts, 'r-gone')).toBeNull();
  });
});
