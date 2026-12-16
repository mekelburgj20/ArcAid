import { describe, expect, it } from 'vitest';
import { getRoomSlugForPath } from '../routeClass';

// B19: a room page's theme is fetched by its slug; /share is not a room.
describe('getRoomSlugForPath and the photo page', () => {
  it('never reads /share or /share-target as a room', () => {
    expect(getRoomSlugForPath('/share')).toBeNull();
    expect(getRoomSlugForPath('/share-target')).toBeNull();
  });
  it('still reads a room whose name starts with the same word', () => {
    expect(getRoomSlugForPath('/shared_tables/lobby')).toBe('shared_tables');
  });
});
