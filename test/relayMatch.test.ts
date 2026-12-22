import { describe, expect, it } from 'vitest';
import { matchRanges, relayLabel, relayMatches } from '../src/relayMatch.js';

describe('relay search rule (shared by browser and server)', () => {
  it('whole word: matches complete words of the name or the relay number', () => {
    expect(relayMatches('Circuit 3', 3, '3')).toBe(true);
    expect(relayMatches('Circuit 13', 13, '3')).toBe(false);
    expect(relayMatches('Circuit 13', 13, '13')).toBe(true);
    expect(relayMatches('Lobby Lights', 5, 'lobby')).toBe(true);
    expect(relayMatches('Lobby Lights', 5, 'lob')).toBe(false);
    expect(relayMatches('Lobbyist', 5, 'lobby')).toBe(false);
    expect(relayMatches('Lobby Lights', 5, '5')).toBe(true); // relay number
    expect(relayMatches('Lobby Lights', 5, 'R5')).toBe(true);
    expect(relayMatches('Lobby Lights', 15, '5')).toBe(false);
  });

  it('any part: matches inside words and inside the relay number', () => {
    expect(relayMatches('Lobby Lights', 5, 'lob', 'part')).toBe(true);
    expect(relayMatches('Circuit 13', 13, '3', 'part')).toBe(true);
    expect(relayMatches('Hall', 21, '1', 'part')).toBe(true);
    expect(relayMatches('Hall', 22, '1', 'part')).toBe(false);
  });

  it('needs every word, ignores case and punctuation, and empty text matches all', () => {
    expect(relayMatches('Lobby Lights', 5, 'LIGHTS lobby')).toBe(true);
    expect(relayMatches('Lobby Lights', 5, 'lobby hall')).toBe(false);
    expect(relayMatches('L1-A Corridor', 2, 'l1 a')).toBe(true);
    expect(relayMatches('L1-A Corridor', 2, 'L1-A')).toBe(true);
    expect(relayMatches('Café Terrasse', 1, 'café')).toBe(true);
    expect(relayMatches('Anything', 1, '   ')).toBe(true);
  });

  it('unnamed relays are searched as "Relay <n>"', () => {
    expect(relayLabel('', 7)).toBe('Relay 7');
    expect(relayMatches(null, 7, 'relay 7')).toBe(true);
    expect(relayMatches('  ', 7, 'relay')).toBe(true);
  });

  it('highlights whole words or the matching parts', () => {
    expect(matchRanges('Lobby Lights', 'lights')).toEqual([[6, 12]]);
    expect(matchRanges('Lobby Lights', 'l', 'part')).toEqual([[0, 1], [6, 7]]);
    expect(matchRanges('Lobby Lights', 'lob', 'word')).toEqual([]);
    expect(matchRanges('aaaa', 'aa aaa', 'part')).toEqual([[0, 4]]); // overlaps merged
  });
});
