/**
 * Náhledy hodinových logů přes HTTP Range (viz h5preview.worker.ts).
 * Několik workerů běží souběžně; každý obslouží jeden soubor naráz.
 */
import type { PreviewRequest, PreviewResponse } from './h5preview.worker';
import type { Dataset, H5FileEntry } from './types';

export interface Preview {
  data: Dataset;
  /** Stažené bajty a velikost celého souboru. */
  bytes: number;
  size: number;
}

/** Server neumí Range nebo ho CORS nepovolí — má se stáhnout celý soubor. */
export class PreviewUnsupported extends Error {}

const POOL = 4;
const cache = new Map<string, Preview>();
const CACHE_LIMIT = 96;

interface Slot {
  worker: Worker;
  busy: boolean;
}

const slots: Slot[] = [];
const queue: { request: PreviewRequest; resolve(r: PreviewResponse): void }[] = [];
const waiting = new Map<number, (r: PreviewResponse) => void>();
let nextId = 0;
/** Po prvním neúspěchu kvůli Range se na tomto zdroji náhledy přestanou zkoušet. */
const unsupportedOrigins = new Set<string>();

function slot(): Slot | null {
  const free = slots.find((s) => !s.busy);
  if (free) return free;
  if (slots.length >= POOL) return null;
  const worker = new Worker(new URL('./h5preview.worker.ts', import.meta.url), { type: 'module' });
  const created: Slot = { worker, busy: false };
  worker.onmessage = (event: MessageEvent<PreviewResponse>) => {
    created.busy = false;
    waiting.get(event.data.id)?.(event.data);
    waiting.delete(event.data.id);
    pump();
  };
  slots.push(created);
  return created;
}

function pump(): void {
  while (queue.length > 0) {
    const free = slot();
    if (!free) return;
    const { request, resolve } = queue.shift()!;
    free.busy = true;
    waiting.set(request.id, resolve);
    free.worker.postMessage(request);
  }
}

function origin(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return url;
  }
}

export function cachedPreview(entry: H5FileEntry): Preview | undefined {
  return cache.get(entry.url);
}

/** Náhled souboru; zrušení signálem vyřadí požadavek z fronty (rozběhnutý doběhne). */
export async function loadPreview(entry: H5FileEntry, signal?: AbortSignal): Promise<Preview> {
  const cached = cache.get(entry.url);
  if (cached) return cached;
  if (typeof Worker === 'undefined' || unsupportedOrigins.has(origin(entry.url))) {
    throw new PreviewUnsupported('range requests are not available');
  }
  signal?.throwIfAborted();
  const request: PreviewRequest = { id: ++nextId, url: entry.url, filename: entry.filename };
  const response = await new Promise<PreviewResponse>((resolve, reject) => {
    const item = { request, resolve };
    queue.push(item);
    signal?.addEventListener(
      'abort',
      () => {
        const i = queue.indexOf(item);
        if (i >= 0) queue.splice(i, 1);
        reject(signal.reason);
      },
      { once: true },
    );
    pump();
  });
  signal?.throwIfAborted();
  if (!response.ok) {
    if (response.unsupported) unsupportedOrigins.add(origin(entry.url));
    throw new PreviewUnsupported(response.error);
  }
  const preview: Preview = { data: response.data, bytes: response.bytes, size: response.size };
  console.debug(
    `preview ${entry.filename}: ${(response.bytes / 1024).toFixed(0)} kB of ${(response.size / 1048576).toFixed(1)} MB in ${response.requests} range requests`,
  );
  cache.set(entry.url, preview);
  if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value!);
  return preview;
}
