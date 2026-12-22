/**
 * Wall-clock arithmetic for server-run schedules, in one IANA timezone (the server's, see config.ts).
 * All instants are UTC epoch milliseconds; local dates/times are computed with Intl, so the result does
 * not depend on the process's own TZ and can be tested for any zone.
 *
 * Daylight-saving rules:
 *  - a local time that does not exist (spring-forward gap, e.g. 02:30 in New York in March) runs at the
 *    first instant after the gap (03:00 local + the 30 minutes, i.e. 03:30 local);
 *  - a local time that occurs twice (fall-back) runs once, at its first occurrence.
 */

export const DAY_CODES = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
export type DayCode = (typeof DAY_CODES)[number];

/** Days as a bitmask: bit 0 = Monday … bit 6 = Sunday. */
export function daysToMask(days: readonly DayCode[]): number {
  return days.reduce((m, d) => m | (1 << DAY_CODES.indexOf(d)), 0);
}
export function maskToDays(mask: number): DayCode[] {
  return DAY_CODES.filter((_, i) => (mask & (1 << i)) !== 0);
}

/** "HH:MM" (24 h) <-> minute of the day. */
export const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
export function parseTimeOfDay(s: string): number | null {
  const m = TIME_RE.exec(s);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}
export function formatTimeOfDay(minute: number): string {
  return `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;
}

export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric',
      hour: 'numeric', minute: 'numeric', second: 'numeric',
    });
    formatters.set(tz, f);
  }
  return f;
}

export interface LocalParts { y: number; mo: number; d: number; h: number; mi: number; s: number }

/** Local calendar date and time of an instant in `tz`. */
export function zonedParts(ms: number, tz: string): LocalParts {
  const p: Record<string, number> = {};
  for (const x of formatter(tz).formatToParts(new Date(ms))) if (x.type !== 'literal') p[x.type] = Number(x.value);
  return { y: p.year!, mo: p.month!, d: p.day!, h: p.hour! % 24, mi: p.minute!, s: p.second! };
}

/** UTC offset of `tz` at an instant, in ms (east positive). */
export function offsetMs(ms: number, tz: string): number {
  const p = zonedParts(ms, tz);
  return Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s) - Math.floor(ms / 1000) * 1000;
}

/** "+08:00" style offset at an instant. */
export function formatOffset(ms: number, tz: string): string {
  const off = Math.round(offsetMs(ms, tz) / 60_000);
  const a = Math.abs(off);
  return `${off < 0 ? '-' : '+'}${String(Math.floor(a / 60)).padStart(2, '0')}:${String(a % 60).padStart(2, '0')}`;
}

/** The instant of a local date and time in `tz` (see the DST rules above). */
export function zonedToUtc(y: number, mo: number, d: number, minuteOfDay: number, tz: string): number {
  const h = Math.floor(minuteOfDay / 60);
  const mi = minuteOfDay % 60;
  const asUtc = Date.UTC(y, mo - 1, d, h, mi);
  const t1 = asUtc - offsetMs(asUtc, tz);
  const t2 = asUtc - offsetMs(t1, tz);
  const matches = (t: number) => { const p = zonedParts(t, tz); return p.h === h && p.mi === mi && p.d === new Date(asUtc).getUTCDate(); };
  const ok = [t1, t2].filter(matches);
  if (ok.length) return Math.min(...ok); // exists (twice in a fall-back: the first)
  // In a spring-forward gap: shift by the gap, i.e. the same distance past the transition.
  return Math.max(t1, t2);
}

export interface Recurrence { minuteOfDay: number; days: number }

/** Local calendar day `k` days from the local date of `ms`, with its weekday (0 = Monday). */
function localDay(ms: number, k: number, tz: string) {
  const p = zonedParts(ms, tz);
  const dt = new Date(Date.UTC(p.y, p.mo - 1, p.d + k));
  return { y: dt.getUTCFullYear(), mo: dt.getUTCMonth() + 1, d: dt.getUTCDate(), dow: (dt.getUTCDay() + 6) % 7 };
}

/** The latest occurrence at or before `now`, or null if none in the past 8 days (no days set). */
export function lastOccurrence(r: Recurrence, now: number, tz: string): number | null {
  for (let k = 0; k >= -8; k--) {
    const day = localDay(now, k, tz);
    if ((r.days & (1 << day.dow)) === 0) continue;
    const t = zonedToUtc(day.y, day.mo, day.d, r.minuteOfDay, tz);
    if (t <= now) return t;
  }
  return null;
}

/** The first occurrence strictly after `after`. */
export function nextOccurrence(r: Recurrence, after: number, tz: string): number | null {
  for (let k = 0; k <= 8; k++) {
    const day = localDay(after, k, tz);
    if ((r.days & (1 << day.dow)) === 0) continue;
    const t = zonedToUtc(day.y, day.mo, day.d, r.minuteOfDay, tz);
    if (t > after) return t;
  }
  return null;
}

/** "2026-12-22T19:47:00+08:00": an instant as local time in `tz`, with the offset (for logs). */
export function formatLocal(ms: number, tz: string): string {
  const p = zonedParts(ms, tz);
  const z = (n: number) => String(n).padStart(2, '0');
  return `${p.y}-${z(p.mo)}-${z(p.d)}T${z(p.h)}:${z(p.mi)}:${z(p.s)}${formatOffset(ms, tz)}`;
}
