/**
 * Server-side access to the relay search rule. The rule lives in public/relay-match.js so the
 * browser and the server run the very same code (dashboard filter, history filter, CSV export).
 */
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export type MatchMode = 'word' | 'part';

interface RelayMatchModule {
  MATCH_MODES: MatchMode[];
  searchWords(text: string): string[];
  relayLabel(name: string | null, relayNo: number): string;
  relayMatches(name: string | null, relayNo: number, text: string, mode?: MatchMode): boolean;
  matchRanges(label: string, text: string, mode?: MatchMode): [number, number][];
}

const here = dirname(fileURLToPath(import.meta.url));
/** The web front end: <repo>/public, from src/ (tsx) or dist/src/ (built). */
export const PUBLIC_DIR = [resolve(here, '../public'), resolve(here, '../../public')].find((p) => existsSync(p))!;

const mod = (await import(pathToFileURL(resolve(PUBLIC_DIR, 'relay-match.js')).href)) as RelayMatchModule;

export const { MATCH_MODES, searchWords, relayLabel, relayMatches, matchRanges } = mod;
