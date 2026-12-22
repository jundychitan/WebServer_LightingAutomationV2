// Relay search rule, shared by the browser (dashboard and history) and the server (history
// queries and CSV export), so both always agree on what matches. Plain ES module, no DOM.
//
// The search text is split into words on anything that is not a letter or digit. A relay matches
// when EVERY word matches its name or its number:
//   mode "word" (whole word): the word equals a whole word of the name ("3" finds "Circuit 3" and
//                             relay 3, not "Circuit 13"; "lobby" finds "Lobby Lights", not "Lobbyist"),
//                             or the relay number ("3", "r3").
//   mode "part" (any part):   the word appears inside a word of the name ("lob" finds "Lobby"),
//                             or inside the relay number ("1" finds relays 1, 10-19, 21, ...).

const WORD = /[\p{L}\p{N}]+/gu;

export const MATCH_MODES = ['word', 'part'];

/** Lower-cased search words of a text. */
export function searchWords(text) {
  return (String(text ?? '').toLowerCase().match(WORD) ?? []);
}

/** The name shown for a relay (unnamed relays are "Relay <n>"). */
export function relayLabel(name, relayNo) {
  const n = String(name ?? '').trim();
  return n || `Relay ${relayNo}`;
}

/** Does relay (name, number) match the search text? Empty text matches everything. */
export function relayMatches(name, relayNo, text, mode = 'word') {
  const tokens = searchWords(text);
  if (!tokens.length) return true;
  const words = searchWords(relayLabel(name, relayNo));
  const no = String(relayNo);
  return tokens.every((t) => (mode === 'part'
    ? words.some((w) => w.includes(t)) || no.includes(t)
    : words.includes(t) || t === no || t === `r${no}`));
}

/**
 * Ranges [start, end) of the relay label to highlight for this search: whole matching words in
 * "word" mode, the matching parts in "part" mode.
 */
export function matchRanges(label, text, mode = 'word') {
  const tokens = searchWords(text);
  const ranges = [];
  if (!tokens.length) return ranges;
  for (const m of String(label).matchAll(WORD)) {
    const word = m[0];
    const lower = word.toLowerCase();
    if (lower.length !== word.length) continue; // rare case-mapping changes length: skip highlight
    for (const t of tokens) {
      if (mode === 'part') {
        for (let i = lower.indexOf(t); i >= 0; i = lower.indexOf(t, i + 1)) ranges.push([m.index + i, m.index + i + t.length]);
      } else if (lower === t) {
        ranges.push([m.index, m.index + word.length]);
      }
    }
  }
  // Merge overlaps.
  ranges.sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const r of ranges) {
    const last = out[out.length - 1];
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else out.push([...r]);
  }
  return out;
}
