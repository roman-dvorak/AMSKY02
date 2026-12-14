import { useEffect, useRef, useState } from 'react';
import { absHourParts, fileAbsHour } from '../lib/timeline';
import type { H5FileEntry } from '../lib/types';
import { isEmptyFile } from '../lib/types';

/** `preview` = načtený jen náhled (poslední snímek mapy), celý soubor ne. */
export type FileState = 'queued' | 'loading' | 'preview' | 'done' | 'failed';

export interface FileLoad {
  state: FileState;
  loaded: number;
  total: number | null;
}

interface Row {
  label: string | null;
  byHour: Map<number, H5FileEntry>;
}

function rowsFor(files: H5FileEntry[]): Row[] {
  const sources = Array.from(new Set(files.map((f) => f.source ?? '')));
  return sources.map((source) => {
    const byHour = new Map<number, H5FileEntry>();
    for (const file of files) {
      if ((file.source ?? '') !== source) continue;
      const abs = fileAbsHour(file.filename);
      if (abs !== null) byHour.set(abs, file);
    }
    return { label: sources.length > 1 ? source || '—' : null, byHour };
  });
}

function fraction(load: FileLoad | undefined): number {
  if (!load) return 0;
  if (load.state === 'done' || load.state === 'failed' || load.state === 'preview') return 1;
  if (load.state === 'queued') return 0;
  return load.total ? Math.min(load.loaded / load.total, 1) : 0.15;
}

interface Drag {
  row: number;
  from: number;
  to: number;
}

/**
 * Časová osa období po hodinách: klik vybere hodinu, tažení nebo Shift+klik
 * rozsah, Ctrl/⌘+klik přidá či odebere jednu hodinu. Výběr se načte až po
 * puštění myši, takže tažení nespouští zbytečná stahování.
 */
export function HourTimeline({
  hours,
  files,
  selected,
  loads,
  onSelect,
}: {
  hours: number[];
  files: H5FileEntry[];
  selected: string[];
  loads: Record<string, FileLoad>;
  onSelect(names: string[]): void;
}) {
  const rows = rowsFor(files);
  const [drag, setDrag] = useState<Drag | null>(null);
  const dragRef = useRef<Drag | null>(null);
  dragRef.current = drag;
  const anchor = useRef<{ row: number; abs: number } | null>(null);
  const selectedSet = new Set(selected);
  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;
  const rowsRef = useRef(rows);
  rowsRef.current = rows;

  const rangeNames = (row: number, a: number, b: number): string[] => {
    const lo = Math.min(a, b);
    const hi = Math.max(a, b);
    const out: string[] = [];
    for (const [abs, file] of rowsRef.current[row]?.byHour ?? []) {
      if (abs >= lo && abs <= hi && !isEmptyFile(file)) out.push(file.filename);
    }
    return out;
  };

  useEffect(() => {
    if (!drag) return;
    const finish = () => {
      const current = dragRef.current;
      setDrag(null);
      if (!current) return;
      anchor.current = { row: current.row, abs: current.from };
      onSelectRef.current(rangeNames(current.row, current.from, current.to));
    };
    const cancel = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setDrag(null);
    };
    document.addEventListener('pointerup', finish);
    document.addEventListener('keydown', cancel);
    return () => {
      document.removeEventListener('pointerup', finish);
      document.removeEventListener('keydown', cancel);
    };
    // Posluchače stačí registrovat při začátku tažení.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [drag !== null]);

  /** Začátek rozsahu pro Shift: poslední klik, jinak první vybraná hodina řádku. */
  const rangeAnchor = (row: number): number | null => {
    if (anchor.current?.row === row) return anchor.current.abs;
    for (const [abs, file] of rows[row]?.byHour ?? []) if (selectedSet.has(file.filename)) return abs;
    return null;
  };

  const toggle = (file: H5FileEntry) => {
    const next = new Set(selected);
    if (next.has(file.filename)) next.delete(file.filename);
    else next.add(file.filename);
    onSelect(files.map((f) => f.filename).filter((n) => next.has(n)));
  };

  const down = (event: React.PointerEvent, row: number, abs: number) => {
    if (event.button !== 0) return;
    event.preventDefault();
    // Dotyk má implicitní capture; bez uvolnění by tažení nepřecházelo na další sloty.
    (event.target as Element).releasePointerCapture?.(event.pointerId);
    const file = rows[row].byHour.get(abs);
    if ((event.ctrlKey || event.metaKey) && file && !isEmptyFile(file)) {
      anchor.current = { row, abs };
      toggle(file);
      return;
    }
    const from = event.shiftKey ? (rangeAnchor(row) ?? abs) : abs;
    setDrag({ row, from, to: abs });
  };

  const key = (event: React.KeyboardEvent, row: number, abs: number) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    const file = rows[row].byHour.get(abs);
    if (!file || isEmptyFile(file)) return;
    if (event.ctrlKey || event.metaKey) toggle(file);
    else if (event.shiftKey && rangeAnchor(row) !== null) onSelect(rangeNames(row, rangeAnchor(row)!, abs));
    else {
      anchor.current = { row, abs };
      onSelect([file.filename]);
    }
  };

  const inDrag = (row: number, abs: number) =>
    !!drag && drag.row === row && abs >= Math.min(drag.from, drag.to) && abs <= Math.max(drag.from, drag.to);

  return (
    <div className="hour-timeline" role="group" aria-label="Hours of the period">
      {rows.map((row, r) => (
        <div className="hour-row" key={row.label ?? r}>
          {row.label && <span className="hour-row-label">{row.label}</span>}
          <div className="hour-slots">
            {hours.map((abs) => {
              const file = row.byHour.get(abs);
              const empty = !!file && isEmptyFile(file);
              const load = file ? loads[file.filename] : undefined;
              const isSelected = drag ? inDrag(r, abs) && !!file && !empty : !!file && selectedSet.has(file.filename);
              const { hour } = absHourParts(abs);
              const classes = [
                'hour-slot',
                file ? '' : 'missing',
                empty ? 'zero-size' : '',
                isSelected ? 'selected' : '',
                load ? `is-${load.state}` : '',
                drag && inDrag(r, abs) ? 'dragging' : '',
              ]
                .filter(Boolean)
                .join(' ');
              return (
                <button
                  key={abs}
                  type="button"
                  className={classes}
                  style={{ '--p': fraction(load) } as React.CSSProperties}
                  title={
                    !file
                      ? `${String(hour).padStart(2, '0')}:00 UTC — no file`
                      : empty
                        ? `${file.filename} — empty file (0 bytes)`
                        : `${file.filename}${file.size ? ` · ${formatBytes(file.size)}` : ''}${load?.state === 'failed' ? ' — failed to load' : ''}${load?.state === 'preview' ? ' — preview (last sky frame)' : ''}`
                  }
                  aria-pressed={file ? selectedSet.has(file.filename) : undefined}
                  aria-label={`${String(hour).padStart(2, '0')}:00${row.label ? ` ${row.label}` : ''}`}
                  tabIndex={file && !empty ? 0 : -1}
                  onPointerDown={(e) => down(e, r, abs)}
                  onPointerEnter={() => drag && drag.row === r && setDrag({ ...drag, to: abs })}
                  onKeyDown={(e) => key(e, r, abs)}
                >
                  <span className="hour-fill" />
                  <span className="hour-text">{String(hour).padStart(2, '0')}</span>
                </button>
              );
            })}
          </div>
        </div>
      ))}
    </div>
  );
}

const WEEKDAY = ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'];
const STRIP_DAYS = 14;

/** Pás posledních dní s počtem dostupných hodinových souborů. */
export function DateStrip({
  counts,
  selected,
  perPeriod,
  onPick,
}: {
  counts: Map<string, number>;
  selected: string;
  /** Plný počet souborů období (24 × počet zdrojů). */
  perPeriod: number;
  onPick(dateKey: string): void;
}) {
  const keys = Array.from(counts.keys()).sort();
  if (keys.length === 0) return null;
  // Okno dní končí nejnovějším dnem s daty, nebo vybraným dnem, je-li dál.
  const last = [keys[keys.length - 1], selected].sort()[1];
  const lastMs = Date.UTC(Number(last.slice(0, 4)), Number(last.slice(4, 6)) - 1, Number(last.slice(6, 8)));
  const selectedMs = Date.UTC(Number(selected.slice(0, 4)), Number(selected.slice(4, 6)) - 1, Number(selected.slice(6, 8)));
  // Vybraný den musí být v okně; jinak se okno posune k němu.
  const endMs = selectedMs <= lastMs - STRIP_DAYS * 86_400_000 ? selectedMs + 3 * 86_400_000 : lastMs;
  const days = Array.from({ length: STRIP_DAYS }, (_, i) => {
    const date = new Date(endMs - (STRIP_DAYS - 1 - i) * 86_400_000);
    const key = date.toISOString().slice(0, 10).replace(/-/g, '');
    return { key, date };
  });
  return (
    <div className="date-strip" role="group" aria-label="Days with data">
      {days.map(({ key, date }) => {
        const count = counts.get(key) ?? 0;
        const label = `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`;
        return (
          <button
            key={key}
            type="button"
            className={`date-cell ${key === selected ? 'selected' : ''} ${count === 0 ? 'no-data' : ''}`}
            onClick={() => onPick(key)}
            disabled={count === 0}
            title={`${label}: ${count} file${count === 1 ? '' : 's'}`}
            aria-pressed={key === selected}
            style={{ '--fill': Math.min(count / perPeriod, 1) } as React.CSSProperties}
          >
            <span className="date-wd">{WEEKDAY[date.getUTCDay()]}</span>
            <span className="date-day">{date.getUTCDate()}</span>
            <span className="date-bar" />
          </button>
        );
      })}
    </div>
  );
}

function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} kB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** Průběh načítání vybraných souborů s možností zastavení. */
export function LoadProgress({
  loads,
  listing,
  onStop,
}: {
  loads: Record<string, FileLoad>;
  listing: boolean;
  onStop(): void;
}) {
  const items = Object.values(loads);
  if (listing) {
    return (
      <div className="load-progress" role="status">
        <div className="load-text">Loading the file list…</div>
        <div className="progress-track indeterminate">
          <div className="progress-bar" />
        </div>
      </div>
    );
  }
  const total = items.length;
  const finished = items.filter((l) => l.state === 'done' || l.state === 'failed' || l.state === 'preview').length;
  if (total === 0 || finished === total) return null;
  const failed = items.filter((l) => l.state === 'failed').length;
  const bytes = items.reduce((sum, l) => sum + l.loaded, 0);
  const value = items.reduce((sum, l) => sum + fraction(l), 0) / total;
  return (
    <div className="load-progress" role="status">
      <div className="load-text">
        <span>
          Loading {finished} / {total} file{total === 1 ? '' : 's'}
          {bytes > 0 && ` · ${formatBytes(bytes)}`}
          {failed > 0 && ` · ${failed} failed`}
        </span>
        <button type="button" className="link-btn" onClick={onStop}>
          Stop
        </button>
      </div>
      <div
        className="progress-track"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(value * 100)}
      >
        <div className="progress-bar" style={{ width: `${Math.max(value * 100, 2)}%` }} />
      </div>
    </div>
  );
}
