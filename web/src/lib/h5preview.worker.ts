/// <reference lib="webworker" />
/**
 * Náhled hodinového HDF5 logu bez stažení celého souboru.
 *
 * Soubor se do h5wasm připojí jako „líný“ soubor: každé čtení knihovny HDF5
 * se převede na HTTP Range dotaz (synchronní XHR, proto ve workeru) a stáhnou
 * se jen bloky, které jsou opravdu potřeba — struktura souboru, malé řady
 * (cloud, light, hygro, časy) a poslední snímek map oblohy. Logger ukládá
 * každý snímek jako samostatný chunk, takže náhled je zlomek celého souboru.
 */
import type { File as H5File } from 'h5wasm';
import { loadApi, readDataset } from './hdf5';
import type { Dataset } from './types';

export interface PreviewRequest {
  id: number;
  url: string;
  filename: string;
}

export type PreviewResponse =
  | { id: number; ok: true; data: Dataset; bytes: number; requests: number; size: number }
  | { id: number; ok: false; error: string; unsupported?: boolean };

const BLOCK = 64 * 1024;

class RangeUnsupported extends Error {}

/** Bloky souboru stažené přes Range; souvislé chybějící bloky jdou jedním dotazem. */
class RangeReader {
  readonly size: number;
  bytes = 0;
  requests = 0;
  private blocks = new Map<number, Uint8Array>();

  constructor(private url: string) {
    // Content-Length je u CORS vždy čitelná hlavička, Content-Range ne.
    const xhr = new XMLHttpRequest();
    xhr.open('HEAD', url, false);
    xhr.send();
    if (xhr.status < 200 || xhr.status >= 300) throw new Error(`HTTP ${xhr.status}`);
    if (xhr.getResponseHeader('Content-Encoding')) throw new RangeUnsupported('compressed response');
    this.size = Number(xhr.getResponseHeader('Content-Length'));
    if (!(this.size > 0)) throw new RangeUnsupported('unknown file size');
  }

  private fetch(first: number, last: number): void {
    const from = first * BLOCK;
    const to = Math.min((last + 1) * BLOCK, this.size) - 1;
    const xhr = new XMLHttpRequest();
    xhr.open('GET', this.url, false);
    xhr.responseType = 'arraybuffer';
    xhr.setRequestHeader('Range', `bytes=${from}-${to}`);
    xhr.send();
    this.requests++;
    // 200 místo 206 = server Range ignoruje a posílá celý soubor.
    if (xhr.status !== 206) throw new RangeUnsupported(`HTTP ${xhr.status} instead of 206`);
    const data = new Uint8Array(xhr.response as ArrayBuffer);
    if (data.length !== to - from + 1) throw new RangeUnsupported('unexpected range length');
    this.bytes += data.length;
    for (let b = first; b <= last; b++) {
      this.blocks.set(b, data.subarray((b - first) * BLOCK, Math.min((b - first + 1) * BLOCK, data.length)));
    }
  }

  read(target: Uint8Array | Int8Array, offset: number, length: number, position: number): number {
    if (position >= this.size) return 0;
    const end = Math.min(position + length, this.size);
    const firstBlock = Math.floor(position / BLOCK);
    const lastBlock = Math.floor((end - 1) / BLOCK);
    let missingFrom = -1;
    for (let b = firstBlock; b <= lastBlock + 1; b++) {
      const missing = b <= lastBlock && !this.blocks.has(b);
      if (missing && missingFrom < 0) missingFrom = b;
      if (!missing && missingFrom >= 0) {
        this.fetch(missingFrom, b - 1);
        missingFrom = -1;
      }
    }
    let written = 0;
    for (let pos = position; pos < end; ) {
      const b = Math.floor(pos / BLOCK);
      const block = this.blocks.get(b)!;
      const start = pos - b * BLOCK;
      const count = Math.min(block.length - start, end - pos);
      target.set(block.subarray(start, start + count), offset + written);
      written += count;
      pos += count;
    }
    return written;
  }
}

let counter = 0;

async function preview(request: PreviewRequest): Promise<PreviewResponse> {
  const { h5, fs } = await loadApi();
  const reader = new RangeReader(request.url);
  const name = `lazy_${++counter}.h5`;
  // Uzel souboru jako v Emscripten createLazyFile, jen s vlastním čtením.
  const node = fs.createFile('/', name, {}, true, false) as {
    contents: unknown;
    stream_ops: Record<string, unknown>;
  };
  node.contents = { length: reader.size };
  Object.defineProperty(node, 'usedBytes', { get: () => reader.size });
  // Výjimka z JS by prošla skrz wasm; knihovně se hlásí jako chyba I/O (EIO).
  let readError: unknown = null;
  const Errno = (fs as unknown as { ErrnoError: new (code: number) => Error }).ErrnoError;
  node.stream_ops = {
    ...node.stream_ops,
    read: (_stream: unknown, buffer: Int8Array, offset: number, length: number, position: number) => {
      try {
        return reader.read(buffer, offset, length, position);
      } catch (e) {
        readError ??= e;
        throw new Errno(29);
      }
    },
  };
  let file: H5File | null = null;
  try {
    try {
      file = new h5.File(`/${name}`, 'r');
    } catch (e) {
      throw readError ?? e;
    }
    const data = readDataset(file, request.filename, true);
    if (readError) throw readError;
    return { id: request.id, ok: true, data, bytes: reader.bytes, requests: reader.requests, size: reader.size };
  } finally {
    try {
      file?.close();
    } catch {
      /* ignore */
    }
    try {
      fs.unlink(`/${name}`);
    } catch {
      /* ignore */
    }
  }
}

self.onmessage = async (event: MessageEvent<PreviewRequest>) => {
  let response: PreviewResponse;
  try {
    response = await preview(event.data);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    // Range nefunguje (server, CORS, síť) → náhled nejde, načte se celý soubor.
    // Jiná chyba (poškozený soubor) se týká jen tohoto souboru.
    const unsupported = e instanceof RangeUnsupported || (e instanceof DOMException && e.name === 'NetworkError');
    response = { id: event.data.id, ok: false, error: message, unsupported };
  }
  (self as unknown as Worker).postMessage(response);
};
