/**
 * Procházení archivu HDF5 logů vystaveného jako výpis adresáře webového
 * serveru (Apache/nginx autoindex). Adresu adresáře zadává uživatel; soubory
 * se jmenují `<zařízení>_YYYYMMDD_HH.h5`.
 */
import type { DayMode } from './dayMode';
import { dateKeyToInput, fileBelongsToPeriod, nightDateKeyForFile, parseFileTimestamp } from './dayMode';
import type { H5FileEntry } from './types';

function hrefs(html: string): string[] {
  return Array.from(html.matchAll(/href="([^"]+)"/gi), (m) => m[1]);
}

/** Relativní odkazy na podadresáře; řazení (`?C=N`) a rodič (`/…`, `../`) se vynechají. */
export function parseApacheDirectories(html: string): string[] {
  const out: string[] = [];
  for (const href of hrefs(html)) {
    if (!href.endsWith('/') || href.startsWith('/') || href.startsWith('?') || href.includes('://')) continue;
    const name = decodeURIComponent(href.slice(0, -1));
    if (!name || name.includes('/') || name === '.' || name === '..') continue;
    if (!out.includes(name)) out.push(name);
  }
  return out;
}

const SIZE_UNITS: Record<string, number> = { '': 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4 };

/**
 * Velikost souboru z řádku výpisu: Apache ji dává jako poslední buňku
 * (`0`, `780K`, `12M`), nginx jako počet bajtů za datem. `-` = neznámá.
 */
export function parseListingSize(rest: string): number | undefined {
  const text = rest
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .trim();
  const match = text.match(/(?:^|\s)(\d+(?:\.\d+)?)([KMGT]?)\s*$/i);
  if (!match) return undefined;
  return Math.round(Number(match[1]) * SIZE_UNITS[match[2].toUpperCase()]);
}

export function parseApacheFiles(html: string, baseUrl: string, extension: string): H5FileEntry[] {
  const out: H5FileEntry[] = [];
  const seen = new Set<string>();
  for (const match of html.matchAll(/href="([^"]+)"/gi)) {
    const href = match[1];
    const clean = href.split('?')[0];
    if (!clean.toLowerCase().endsWith(extension)) continue;
    const filename = decodeURIComponent(clean.split('/').pop() ?? '');
    if (!filename || seen.has(filename)) continue;
    seen.add(filename);
    const entry: H5FileEntry = { filename, url: `${baseUrl}${encodeURIComponent(filename)}` };
    // Zbytek řádku za odkazem (do dalšího odkazu nebo konce řádku) nese datum a velikost.
    const after = html.slice(match.index! + match[0].length);
    const end = after.search(/\n|<a\s|<\/tr>/i);
    const rest = (end >= 0 ? after.slice(0, end) : after).replace(/^[^>]*>[^<]*<\/a>/i, '');
    const size = parseListingSize(rest);
    if (size !== undefined) entry.size = size;
    out.push(entry);
  }
  return out;
}

async function fetchText(url: string, what: string): Promise<string> {
  let response: Response;
  try {
    response = await fetch(url, { cache: 'no-store' });
  } catch {
    throw new Error(
      `Cannot load ${what}. The server is unreachable or does not allow reading from this page (missing CORS header).`,
    );
  }
  if (!response.ok) throw new Error(`Cannot load ${what} (${response.status})`);
  return response.text();
}

/**
 * Soubory .h5 ve zdrojovém adresáři. Když v něm žádné nejsou, zkusí se jeho
 * podadresáře — lze tak zadat i adresář stanice s více zařízeními.
 */
export async function listSourceFiles(sourceUrl: string): Promise<H5FileEntry[]> {
  const html = await fetchText(sourceUrl, 'the directory listing');
  const direct = parseApacheFiles(html, sourceUrl, '.h5');
  if (direct.length > 0) return direct.sort((a, b) => a.filename.localeCompare(b.filename));

  const subdirs = parseApacheDirectories(html);
  const lists = await Promise.all(
    subdirs.map(async (subdir) => {
      const url = `${sourceUrl}${encodeURIComponent(subdir)}/`;
      try {
        const listing = await fetchText(url, subdir);
        return parseApacheFiles(listing, url, '.h5').map((file) => ({ ...file, source: subdir }));
      } catch {
        return [];
      }
    }),
  );
  return lists.flat().sort((a, b) => a.filename.localeCompare(b.filename));
}

export interface FetchOptions {
  signal?: AbortSignal;
  /** Průběh stahování; `total` je `null`, když ho server neuvádí. */
  onProgress?(loaded: number, total: number | null): void;
}

export async function fetchFile(entry: H5FileEntry, options: FetchOptions = {}): Promise<ArrayBuffer> {
  const { signal, onProgress } = options;
  const response = await fetch(entry.url, { cache: 'no-store', signal });
  if (!response.ok) throw new Error(`Cannot load file ${entry.filename} (${response.status})`);
  if (!onProgress || !response.body) return response.arrayBuffer();
  // Při kompresi přenosu content-length neodpovídá rozbaleným datům.
  const encoded = !!response.headers.get('content-encoding');
  const length = Number(response.headers.get('content-length'));
  const total = !encoded && length > 0 ? length : null;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let loaded = 0;
  onProgress(0, total);
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.length;
    onProgress(loaded, total !== null && loaded <= total ? total : null);
  }
  const out = new Uint8Array(loaded);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out.buffer;
}

/** Dostupná období (YYYYMMDD), nejnovější první. */
export function listAvailableDates(files: H5FileEntry[], mode: DayMode): string[] {
  const dates = new Set<string>();
  for (const file of files) {
    if (file.size === 0) continue;
    const parsed = parseFileTimestamp(file.filename);
    if (!parsed) continue;
    dates.add(mode === 'night' ? nightDateKeyForFile(parsed.dateKey, parsed.hour) : parsed.dateKey);
  }
  return Array.from(dates).sort((a, b) => b.localeCompare(a));
}

export function filterFilesByDate(files: H5FileEntry[], dateKey: string, mode: DayMode): H5FileEntry[] {
  return files.filter((file) => fileBelongsToPeriod(file.filename, dateKey, mode));
}

export function defaultDateInput(files: H5FileEntry[], mode: DayMode): string {
  const dates = listAvailableDates(files, mode);
  return dates.length === 0 ? new Date().toISOString().slice(0, 10) : dateKeyToInput(dates[0]);
}
