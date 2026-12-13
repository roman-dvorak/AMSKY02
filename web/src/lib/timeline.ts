/**
 * Časová osa hodinových souborů: absolutní hodina (od epochy, UTC), sloty
 * období (den / noc) a posun výběru o jeho délku dopředu či dozadu.
 */
import type { DayMode } from './dayMode';
import { addDaysToDateKey, nightDateKeyForFile, parseFileTimestamp } from './dayMode';
import type { H5FileEntry } from './types';
import { isEmptyFile } from './types';

const HOUR_MS = 3_600_000;

function dateKeyToMs(dateKey: string): number {
  return Date.UTC(Number(dateKey.slice(0, 4)), Number(dateKey.slice(4, 6)) - 1, Number(dateKey.slice(6, 8)));
}

function msToDateKey(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10).replace(/-/g, '');
}

/** Hodiny od 1970-01-01 00:00 UTC pro soubor `…_YYYYMMDD_HH.h5`. */
export function fileAbsHour(filename: string): number | null {
  const stamp = parseFileTimestamp(filename);
  return stamp ? dateKeyToMs(stamp.dateKey) / HOUR_MS + stamp.hour : null;
}

export function absHourParts(abs: number): { dateKey: string; hour: number } {
  const ms = abs * HOUR_MS;
  return { dateKey: msToDateKey(ms), hour: new Date(ms).getUTCHours() };
}

/** Období (datum v `YYYYMMDD`), do kterého hodina patří. */
export function periodOfAbsHour(abs: number, mode: DayMode): string {
  const { dateKey, hour } = absHourParts(abs);
  return mode === 'night' ? nightDateKeyForFile(dateKey, hour) : dateKey;
}

/** Absolutní hodiny všech 24 slotů období v časovém pořadí. */
export function periodHours(dateKey: string, mode: DayMode): number[] {
  const start = mode === 'night' ? dateKeyToMs(addDaysToDateKey(dateKey, -1)) / HOUR_MS + 12 : dateKeyToMs(dateKey) / HOUR_MS;
  return Array.from({ length: 24 }, (_, i) => start + i);
}

const fileKey = (source: string | undefined, abs: number) => `${source ?? ''}|${abs}`;

/**
 * Posune výběr o jeho délku (rozpětí hodin) ve směru `direction`. Když v cílovém
 * okně nejsou žádné soubory, posouvá se dál (nejvýš o `maxSteps` oken).
 * Vrací vybrané soubory a hodinu, podle které se má zvolit období.
 */
export function shiftSelection(
  files: H5FileEntry[],
  selected: string[],
  direction: 1 | -1,
  maxSteps = 24 * 31,
): { names: string[]; anchor: number } | null {
  const byKey = usableByKey(files);
  const current = selectedHours(files, selected);
  if (current.length === 0) return null;
  const hours = current.map((f) => f.abs);
  const span = Math.max(...hours) - Math.min(...hours) + 1;
  for (let step = 1; step <= maxSteps; step++) {
    const found = shiftFiles(byKey, current, direction * step * span);
    if (found) return found;
  }
  return null;
}

/** Soubory podle zdroje a hodiny; prázdné (0 B) se přeskakují. */
function usableByKey(files: H5FileEntry[]): Map<string, H5FileEntry> {
  const byKey = new Map<string, H5FileEntry>();
  for (const file of files) {
    const abs = fileAbsHour(file.filename);
    if (abs !== null && !isEmptyFile(file)) byKey.set(fileKey(file.source, abs), file);
  }
  return byKey;
}

function selectedHours(files: H5FileEntry[], selected: string[]): { source: string | undefined; abs: number }[] {
  const wanted = new Set(selected);
  return files
    .filter((f) => wanted.has(f.filename))
    .map((f) => ({ source: f.source, abs: fileAbsHour(f.filename) }))
    .filter((f): f is { source: string | undefined; abs: number } => f.abs !== null);
}

function shiftFiles(
  byKey: Map<string, H5FileEntry>,
  current: { source: string | undefined; abs: number }[],
  offset: number,
): { names: string[]; anchor: number } | null {
  const names: string[] = [];
  let anchor = Infinity;
  for (const f of current) {
    const file = byKey.get(fileKey(f.source, f.abs + offset));
    if (!file) continue;
    names.push(file.filename);
    anchor = Math.min(anchor, f.abs + offset);
  }
  return names.length > 0 ? { names, anchor } : null;
}

/** Stejné hodiny posunuté o `hours` (např. o den); chybějící se vynechají. */
export function shiftNames(files: H5FileEntry[], selected: string[], hours: number): string[] {
  return shiftFiles(usableByKey(files), selectedHours(files, selected), hours)?.names ?? [];
}

/** Soubory nejnovější hodiny s daty (ze všech zdrojů). */
export function latestHour(files: H5FileEntry[]): { names: string[]; anchor: number } | null {
  const usable = files.filter((f) => !isEmptyFile(f));
  let latest = -Infinity;
  for (const file of usable) latest = Math.max(latest, fileAbsHour(file.filename) ?? -Infinity);
  if (!Number.isFinite(latest)) return null;
  return { names: usable.filter((f) => fileAbsHour(f.filename) === latest).map((f) => f.filename), anchor: latest };
}

/** Počet neprázdných souborů v každém období (pro přehled dostupných dní). */
export function filesPerPeriod(files: H5FileEntry[], mode: DayMode): Map<string, number> {
  const counts = new Map<string, number>();
  for (const file of files) {
    const abs = fileAbsHour(file.filename);
    if (abs === null || isEmptyFile(file)) continue;
    const key = periodOfAbsHour(abs, mode);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}
