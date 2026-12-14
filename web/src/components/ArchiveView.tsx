import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FetchOptions } from '../lib/archive';
import { defaultDateInput, fetchFile, filterFilesByDate, listSourceFiles } from '../lib/archive';
import type { DayMode } from '../lib/dayMode';
import { dateKeyToInput, inputToDateKey, periodDescription, periodLabel } from '../lib/dayMode';
import { parseH5 } from '../lib/hdf5';
import { cachedPreview, loadPreview } from '../lib/preview';
import { useStoredState } from '../lib/storage';
import { mergeDatasets } from '../lib/merge';
import type { ArchiveSource } from '../lib/sources';
import { loadSources, normalizeSourceUrl, removeSource, setPinned, sourceLabel, touchSource } from '../lib/sources';
import type { Dataset, H5FileEntry } from '../lib/types';
import { isEmptyFile } from '../lib/types';
import { fileAbsHour, filesPerPeriod, latestHour, periodHours, periodOfAbsHour, shiftNames, shiftSelection } from '../lib/timeline';
import { readDate, readDayMode, readFiles, readSource, writeParams } from '../lib/urlState';
import { DatasetView } from './DatasetView';
import type { FileLoad } from './TimeNavigator';
import { DateStrip, HourTimeline, LoadProgress } from './TimeNavigator';

const MODE_LABEL: Record<DayMode, string> = {
  daytime: 'Day (midnight to midnight)',
  night: 'Night (noon to noon)',
};

/** Naposledy rozparsované soubory, aby přepínání výběru nestahovalo znovu. */
const parsedCache = new Map<string, Dataset>();
const CACHE_LIMIT = 48;
/** Počet souběžně stahovaných souborů; zbytek čeká ve frontě a jde zrušit. */
const CONCURRENCY = 4;
/** Jak často se během načítání překreslí částečně načtená data. */
const PARTIAL_UPDATE_MS = 700;

async function loadEntry(entry: H5FileEntry, options: FetchOptions): Promise<Dataset> {
  const cached = parsedCache.get(entry.url);
  if (cached) return cached;
  const bytes = await fetchFile(entry, options);
  options.signal?.throwIfAborted();
  const parsed = await parseH5(entry.filename, bytes);
  parsedCache.set(entry.url, parsed);
  if (parsedCache.size > CACHE_LIMIT) parsedCache.delete(parsedCache.keys().next().value!);
  return parsed;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : 'Unexpected error while loading data.';
}

/** Výběr zdroje: zadání adresy a seznam připnutých a naposledy použitých. */
function SourcePicker({
  sources,
  onOpen,
  onPin,
  onRemove,
}: {
  sources: ArchiveSource[];
  onOpen(url: string): void;
  onPin(url: string, pinned: boolean): void;
  onRemove(url: string): void;
}) {
  const [input, setInput] = useState('');
  const [invalid, setInvalid] = useState(false);

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    const url = normalizeSourceUrl(input);
    if (!url) {
      setInvalid(true);
      return;
    }
    onOpen(url);
  };

  const pinned = sources.filter((s) => s.pinned);
  const recent = sources.filter((s) => !s.pinned);

  const group = (title: string, items: ArchiveSource[]) =>
    items.length > 0 && (
      <div className="source-group">
        <span className="label">{title}</span>
        <ul className="source-list">
          {items.map((source) => (
            <li key={source.url} className="source-item">
              <button type="button" className="source-open" onClick={() => onOpen(source.url)}>
                <span className="source-name">{sourceLabel(source.url)}</span>
                <span className="source-url">{source.url}</span>
              </button>
              <button
                type="button"
                className={`icon-btn ${source.pinned ? 'active' : ''}`}
                onClick={() => onPin(source.url, !source.pinned)}
                title={source.pinned ? 'Unpin' : 'Pin'}
                aria-label={source.pinned ? `Unpin ${source.url}` : `Pin ${source.url}`}
                aria-pressed={source.pinned}
              >
                {source.pinned ? '★' : '☆'}
              </button>
              <button
                type="button"
                className="icon-btn"
                onClick={() => onRemove(source.url)}
                title="Remove from the list"
                aria-label={`Remove ${source.url} from the list`}
              >
                ✕
              </button>
            </li>
          ))}
        </ul>
      </div>
    );

  return (
    <section className="card source-picker">
      <div className="card-head">
        <h2>Open an archive</h2>
      </div>
      <form className="source-form" onSubmit={submit}>
        <label className="field grow">
          <span className="label">Address of a directory with HDF5 logs</span>
          <input
            type="text"
            inputMode="url"
            value={input}
            onChange={(e) => {
              setInput(e.target.value);
              setInvalid(false);
            }}
            placeholder="https://example.org/meteo/station/AMSKY02/"
            spellCheck={false}
            autoComplete="url"
            aria-invalid={invalid}
          />
        </label>
        <button type="submit" className="primary" disabled={!input.trim()}>
          Open
        </button>
      </form>
      {invalid && <div className="error-banner">Enter a valid address starting with http:// or https://.</div>}
      <p className="note">
        Enter the address of a folder where a web server lists hourly files <code>…_YYYYMMDD_HH.h5</code>. The server must
        allow reading from this page (CORS).
      </p>
      {group('Pinned', pinned)}
      {group('Recently used', recent)}
      {sources.length === 0 && (
        <div className="empty">No sources yet. Once opened, an address is remembered here and can be pinned.</div>
      )}
    </section>
  );
}

/** Procházení archivu: zdroj zadaný adresou, výběr dne a hodinových souborů. */
export function ArchiveView({ request }: { request?: { url: string; id: number } | null }) {
  const [sources, setSources] = useState<ArchiveSource[]>(loadSources);
  const [source, setSource] = useState<string | null>(null);
  const [mode, setMode] = useState<DayMode>(readDayMode);
  const [date, setDate] = useState('');
  const [allFiles, setAllFiles] = useState<H5FileEntry[]>([]);
  const [dayFiles, setDayFiles] = useState<H5FileEntry[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [data, setData] = useState<Dataset | null>(null);
  const [loadingList, setLoadingList] = useState(false);
  const [loadingFile, setLoadingFile] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Soubory, které se nepodařilo načíst (zbytek období se zobrazí). */
  const [skipped, setSkipped] = useState<string[]>([]);
  const [linkCopied, setLinkCopied] = useState(false);
  /** Stav načítání jednotlivých vybraných souborů. */
  const [loads, setLoads] = useState<Record<string, FileLoad>>({});
  /** Některé vybrané hodiny jsou zatím jen náhled (poslední snímek mapy). */
  const [previewOnly, setPreviewOnly] = useState(false);
  /** Stahovat rovnou všechny snímky map, nebo až na požádání. */
  const [fullFrames, setFullFrames] = useStoredState<boolean>('amsky.archiveFullFrames', false, (v): v is boolean => typeof v === 'boolean');
  const loadsRef = useRef<Record<string, FileLoad>>({});
  const loadsTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  // Každé nové načtení zneplatní výsledky těch rozběhnutých dříve.
  const fileToken = useRef(0);
  const listToken = useRef(0);
  // Výběr dne a souborů z odkazu, kterým byla stránka otevřena.
  const initialLink = useRef({ date: readDate(), files: readFiles() });

  /** Průběh se do stavu propisuje nejvýš ~15× za sekundu (časovač běží i v neaktivní záložce). */
  const updateLoad = useCallback((name: string | null, load?: FileLoad) => {
    if (name === null) loadsRef.current = {};
    else if (load) loadsRef.current = { ...loadsRef.current, [name]: load };
    if (loadsTimer.current !== null) return;
    loadsTimer.current = setTimeout(() => {
      loadsTimer.current = null;
      setLoads(loadsRef.current);
    }, 60);
  }, []);

  /**
   * Načte vybrané soubory (nejvýš CONCURRENCY najednou). Nový výběr zruší
   * rozběhnuté stahování; data se zobrazují průběžně, jak soubory přibývají.
   */
  const fullFramesRef = useRef(fullFrames);
  fullFramesRef.current = fullFrames;

  const selectFiles = useCallback(
    async (names: string[], files: H5FileEntry[], full = fullFramesRef.current) => {
      const token = ++fileToken.current;
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      setSelected(names);
      writeParams({ files: names.length > 0 ? names.join(',') : null });
      updateLoad(null);
      setError(null);
      setSkipped([]);
      if (names.length === 0) {
        setData(null);
        setLoadingFile(false);
        return;
      }
      const byName = new Map(files.map((f) => [f.filename, f]));
      const entries = names.map((n) => byName.get(n)).filter((e): e is H5FileEntry => !!e);
      for (const entry of entries) {
        updateLoad(entry.filename, { state: parsedCache.has(entry.url) ? 'done' : 'queued', loaded: 0, total: null });
      }
      setLoadingFile(true);
      setPreviewOnly(false);

      const results: (Dataset | undefined)[] = [];
      /** Náhledy (všechny řady, z map oblohy jen poslední snímek) do načtení celého souboru. */
      const previews: (Dataset | undefined)[] = [];
      const failures: string[] = [];
      let lastUpdate = 0;
      let pending: ReturnType<typeof setTimeout> | null = null;
      const showPartial = () => {
        pending = null;
        if (token !== fileToken.current) return;
        const parsed = entries.map((_, i) => results[i] ?? previews[i]).filter((r): r is Dataset => !!r);
        if (parsed.length === 0) return;
        lastUpdate = Date.now();
        setData(mergeDatasets(parsed));
      };
      const partial = () => {
        if (pending) return;
        const wait = PARTIAL_UPDATE_MS - (Date.now() - lastUpdate);
        if (wait <= 0) showPartial();
        else pending = setTimeout(showPartial, wait);
      };

      // 1) Náhledy přes HTTP Range — zlomek dat, zobrazí se hned.
      const needFull = new Set<number>();
      await Promise.all(
        entries.map(async (entry, i) => {
          if (parsedCache.has(entry.url)) {
            results[i] = parsedCache.get(entry.url);
            return;
          }
          try {
            const preview = cachedPreview(entry) ?? (await loadPreview(entry, controller.signal));
            if (controller.signal.aborted) return;
            previews[i] = preview.data;
            updateLoad(entry.filename, {
              state: full ? 'loading' : 'preview',
              loaded: full ? 0 : preview.bytes,
              total: full ? null : preview.size,
            });
            if (full) needFull.add(i);
            partial();
          } catch {
            // Bez Range (nebo náhled selhal) se soubor stáhne celý.
            if (!controller.signal.aborted) needFull.add(i);
          }
        }),
      );
      if (!controller.signal.aborted && previews.some(Boolean) && needFull.size === 0) {
        if (pending) clearTimeout(pending);
        showPartial();
      }

      // 2) Celé soubory (všechny snímky map) — automaticky, nebo jen tam, kde náhled nešel.
      const fullList = entries.map((_, i) => i).filter((i) => needFull.has(i));
      let next = 0;
      const worker = async () => {
        while (next < fullList.length && !controller.signal.aborted) {
          const i = fullList[next++];
          const entry = entries[i];
          updateLoad(entry.filename, { state: 'loading', loaded: 0, total: null });
          try {
            results[i] = await loadEntry(entry, {
              signal: controller.signal,
              onProgress: (loaded, total) => updateLoad(entry.filename, { state: 'loading', loaded, total }),
            });
            if (controller.signal.aborted) return;
            const previous = loadsRef.current[entry.filename];
            updateLoad(entry.filename, { state: 'done', loaded: previous?.loaded ?? 0, total: previous?.total ?? null });
            partial();
          } catch (e) {
            if (controller.signal.aborted) return;
            // Vadný soubor (prázdný, poškozený) nesmí shodit celé období — přeskočí se.
            failures.push(errorText(e));
            updateLoad(entry.filename, { state: 'failed', loaded: 0, total: null });
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(CONCURRENCY, fullList.length) }, worker));
      if (pending) clearTimeout(pending);
      if (token !== fileToken.current) return;

      const loadedNames = entries.filter((_, i) => results[i] || previews[i]).map((e) => e.filename);
      const parsed = entries.map((_, i) => results[i] ?? previews[i]).filter((r): r is Dataset => !!r);
      if (controller.signal.aborted) {
        // Zastaveno uživatelem: zůstane to, co se stihlo načíst.
        setSelected(loadedNames);
        writeParams({ files: loadedNames.length > 0 ? loadedNames.join(',') : null });
        const done = loadsRef.current;
        updateLoad(null);
        entries.forEach((entry, i) => {
          const load = done[entry.filename];
          if (results[i] || load?.state === 'failed') updateLoad(entry.filename, load);
          else if (previews[i]) updateLoad(entry.filename, { state: 'preview', loaded: 0, total: null });
        });
      }
      if (parsed.length === 0) {
        setData(null);
        if (failures.length > 0) setError([...failures].sort().join('\n'));
      } else {
        setSkipped([...failures].sort());
        setData(mergeDatasets(parsed));
      }
      setPreviewOnly(entries.some((_, i) => previews[i] && !results[i]));
      setLoadingFile(false);
    },
    [updateLoad],
  );

  const stopLoading = useCallback(() => abortRef.current?.abort(), []);

  /** Přefiltruje soubory na zvolené období a vybere, co se má zobrazit. */
  const applyPeriod = useCallback(
    (files: H5FileEntry[], nextDate: string, nextMode: DayMode, wanted: string[]) => {
      const period = filterFilesByDate(files, inputToDateKey(nextDate), nextMode);
      setDayFiles(period);
      const available = new Set(period.map((f) => f.filename));
      const kept = wanted.filter((n) => available.has(n));
      // Bez platného výběru se zobrazí poslední hodina období, která má data.
      const fallback = period.filter((f) => !isEmptyFile(f)).slice(-1);
      void selectFiles(kept.length > 0 ? kept : fallback.map((f) => f.filename), period);
    },
    [selectFiles],
  );

  const openSource = useCallback(
    async (url: string, fromLink?: { date: string | null; files: string[] }) => {
      const token = ++listToken.current;
      const nextMode = readDayMode();
      setSource(url);
      setMode(nextMode);
      setLoadingList(true);
      setError(null);
      setAllFiles([]);
      setDayFiles([]);
      setSelected([]);
      setData(null);
      writeParams({ src: url, date: null, files: null });
      try {
        const files = await listSourceFiles(url);
        if (token !== listToken.current) return;
        setAllFiles(files);
        if (files.length === 0) {
          setError('There are no .h5 files in that directory.');
          return;
        }
        // Zdroj se zapamatuje, až když se z něj opravdu podařilo číst.
        setSources((list) => touchSource(list, url));
        const linkDate = fromLink?.date;
        const useLinkDate = !!linkDate && filterFilesByDate(files, inputToDateKey(linkDate), nextMode).length > 0;
        const nextDate = useLinkDate ? linkDate! : defaultDateInput(files, nextMode);
        setDate(nextDate);
        writeParams({ date: nextDate, mode: nextMode === 'night' ? 'night' : null });
        applyPeriod(files, nextDate, nextMode, fromLink?.files ?? []);
      } catch (e) {
        if (token !== listToken.current) return;
        setError(errorText(e));
      } finally {
        if (token === listToken.current) setLoadingList(false);
      }
    },
    [applyPeriod],
  );

  useEffect(() => {
    const fromUrl = normalizeSourceUrl(readSource() ?? '');
    if (fromUrl) void openSource(fromUrl, initialLink.current);
    // Spouští se jen jednou při otevření archivu.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Zdroj zvolený jinde (úvodní stránka) při už otevřeném archivu; požadavek
  // platný při připojení obslouží výše uvedené čtení adresy.
  const handledRequest = useRef(request?.id ?? 0);
  useEffect(() => {
    if (!request || request.id === handledRequest.current) return;
    handledRequest.current = request.id;
    void openSource(request.url);
  }, [request, openSource]);

  const closeSource = () => {
    listToken.current++;
    fileToken.current++;
    abortRef.current?.abort();
    updateLoad(null);
    setSource(null);
    setData(null);
    setError(null);
    setLoadingList(false);
    setLoadingFile(false);
    setSources(loadSources());
    writeParams({ src: null, date: null, mode: null, files: null });
  };

  const periodCounts = useMemo(() => filesPerPeriod(allFiles, mode), [allFiles, mode]);
  const sourceCount = useMemo(() => Math.max(new Set(allFiles.map((f) => f.source ?? '')).size, 1), [allFiles]);

  const changeDate = (next: string) => {
    if (!next) return;
    // Na jiném dni zůstanou vybrané stejné hodiny.
    const days = date
      ? Math.round((Date.parse(`${next}T00:00:00Z`) - Date.parse(`${date}T00:00:00Z`)) / 86_400_000)
      : 0;
    setDate(next);
    writeParams({ date: next });
    applyPeriod(allFiles, next, mode, days !== 0 ? shiftNames(allFiles, selected, days * 24) : selected);
  };

  const changeMode = (next: DayMode) => {
    setMode(next);
    // Období, ve kterém leží vybrané hodiny (noc 12–12 vs. den 0–24).
    const firstSelected = selected.map(fileAbsHour).find((h): h is number => h !== null);
    const hasCurrent = filterFilesByDate(allFiles, inputToDateKey(date), next).length > 0;
    const nextDate =
      firstSelected !== undefined
        ? dateKeyToInput(periodOfAbsHour(firstSelected, next))
        : hasCurrent
          ? date
          : defaultDateInput(allFiles, next);
    setDate(nextDate);
    writeParams({ mode: next === 'night' ? 'night' : null, date: nextDate });
    applyPeriod(allFiles, nextDate, next, selected);
  };

  /** Předchozí / další den s daty (dny bez souborů se přeskočí). */
  const neighbourDate = (direction: 1 | -1): string | undefined => {
    if (!date) return undefined;
    const current = inputToDateKey(date);
    const keys = Array.from(periodCounts.keys()).sort();
    return direction > 0 ? keys.find((k) => k > current) : keys.filter((k) => k < current).pop();
  };
  const shiftDate = (direction: 1 | -1) => {
    const target = neighbourDate(direction);
    if (target) changeDate(dateKeyToInput(target));
  };

  /** Přejde na zadané soubory a podle hodiny `anchor` zvolí období. */
  const goTo = (target: { names: string[]; anchor: number } | null) => {
    if (!target) return;
    const nextDate = dateKeyToInput(periodOfAbsHour(target.anchor, mode));
    setDate(nextDate);
    writeParams({ date: nextDate });
    applyPeriod(allFiles, nextDate, mode, target.names);
  };

  const stepHours = (direction: 1 | -1) => goTo(shiftSelection(allFiles, selected, direction));

  // Klávesy [ a ] posouvají výběr hodin, { a } (Shift) celý den.
  const keyActions = useRef({ stepHours, shiftDate });
  keyActions.current = { stepHours, shiftDate };
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target;
      if (target instanceof HTMLInputElement || target instanceof HTMLSelectElement || target instanceof HTMLTextAreaElement) {
        return;
      }
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      const actions = keyActions.current;
      if (event.key === '[') actions.stepHours(-1);
      else if (event.key === ']') actions.stepHours(1);
      else if (event.key === '{') actions.shiftDate(-1);
      else if (event.key === '}') actions.shiftDate(1);
      else return;
      event.preventDefault();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  useEffect(
    () => () => {
      abortRef.current?.abort();
      if (loadsTimer.current !== null) clearTimeout(loadsTimer.current);
    },
    [],
  );

  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(window.location.href);
      setLinkCopied(true);
      setTimeout(() => setLinkCopied(false), 2000);
    } catch {
      setError('The link could not be copied.');
    }
  };

  if (!source) {
    return (
      <SourcePicker
        sources={sources}
        onOpen={(url) => void openSource(url)}
        onPin={(url, pinned) => setSources((list) => setPinned(list, url, pinned))}
        onRemove={(url) => setSources((list) => removeSource(list, url))}
      />
    );
  }

  const fileLabel = selected.length === 0 ? '—' : selected.length === 1 ? selected[0] : `${selected.length} files`;
  const saved = sources.find((s) => s.url === source);
  const hasFiles = allFiles.length > 0;
  const dateKey = date ? inputToDateKey(date) : '';
  const hours = dateKey ? periodHours(dateKey, mode) : [];
  const canStep = selected.length > 0;
  const usableDayFiles = dayFiles.filter((f) => !isEmptyFile(f));
  const emptyCount = dayFiles.length - usableDayFiles.length;

  return (
    <>
      <section className="card archive-bar">
        <div className="source-bar">
          <div className="source-current">
            <span className="label">Source</span>
            <span className="source-url">{source}</span>
          </div>
          <div className="source-actions">
            {saved && (
              <button
                type="button"
                className={saved.pinned ? 'active' : ''}
                aria-pressed={saved.pinned}
                onClick={() => setSources((list) => setPinned(list, source, !saved.pinned))}
              >
                {saved.pinned ? '★ Pinned' : '☆ Pin'}
              </button>
            )}
            {hasFiles && (
              <button type="button" onClick={() => void copyLink()}>
                {linkCopied ? 'Link copied' : 'Copy link'}
              </button>
            )}
            <button type="button" onClick={closeSource}>
              Change source
            </button>
          </div>
        </div>

        {hasFiles && (
          <div className="selectors">
            <div className="field">
              <span className="label">Period</span>
              <div className="segmented" role="radiogroup" aria-label="Period">
                {(['daytime', 'night'] as const).map((m) => (
                  <button
                    key={m}
                    type="button"
                    role="radio"
                    aria-checked={mode === m}
                    className={mode === m ? 'active' : ''}
                    title={MODE_LABEL[m]}
                    onClick={() => mode !== m && changeMode(m)}
                  >
                    {m === 'daytime' ? 'Day' : 'Night'}
                  </button>
                ))}
              </div>
            </div>
            <label className="field">
              <span className="label">{periodLabel(mode)}</span>
              <span className="date-row">
                <button type="button" onClick={() => shiftDate(-1)} disabled={!neighbourDate(-1)} aria-label="Previous day" title="Previous day with data ({)">
                  ‹
                </button>
                <input type="date" value={date} onChange={(e) => changeDate(e.target.value)} />
                <button type="button" onClick={() => shiftDate(1)} disabled={!neighbourDate(1)} aria-label="Next day" title="Next day with data (})">
                  ›
                </button>
              </span>
            </label>
            <div className="field date-strip-field">
              <span className="label">Days with data</span>
              <DateStrip
                counts={periodCounts}
                selected={dateKey}
                perPeriod={24 * sourceCount}
                onPick={(key) => changeDate(dateKeyToInput(key))}
              />
            </div>

            <div className="field file-selector">
              <div className="header">
                <span className="label">
                  Hours (UTC) · {selected.length} of {usableDayFiles.length} selected
                  {emptyCount > 0 && ` · ${emptyCount} empty`}
                </span>
                <div className="actions">
                  <button type="button" onClick={() => stepHours(-1)} disabled={!canStep} title="Previous hours ([)">
                    ‹ Earlier
                  </button>
                  <button type="button" onClick={() => stepHours(1)} disabled={!canStep} title="Next hours (])">
                    Later ›
                  </button>
                  <button type="button" onClick={() => goTo(latestHour(allFiles))} title="Newest hour in the archive">
                    Latest
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      void selectFiles(
                        usableDayFiles.map((f) => f.filename),
                        dayFiles,
                      )
                    }
                    disabled={usableDayFiles.length === 0}
                  >
                    All
                  </button>
                  <button type="button" onClick={() => void selectFiles([], dayFiles)} disabled={selected.length === 0}>
                    None
                  </button>
                </div>
              </div>
              {dayFiles.length > 0 ? (
                <HourTimeline
                  hours={hours}
                  files={dayFiles}
                  selected={selected}
                  loads={loads}
                  onSelect={(names) => void selectFiles(names, dayFiles)}
                />
              ) : (
                <span className="hint">No files for this period.</span>
              )}
              <span className="hint timeline-hint">
                Click an hour, drag or Shift+click for a range, Ctrl+click to add or remove · keys [ ] hours, {'{ }'} days
              </span>
            </div>
          </div>
        )}
      </section>

      <LoadProgress loads={loads} listing={loadingList} onStop={stopLoading} />
      {(previewOnly || fullFrames) && !loadingList && dayFiles.length > 0 && (
        <div className="preview-banner">
          {previewOnly && (
            <>
              <span>
                <strong>Preview</strong> — charts are complete, the sky map shows the last frame of each hour.
              </span>
              <button type="button" className="primary" onClick={() => void selectFiles(selected, dayFiles, true)}>
                Load all frames
              </button>
            </>
          )}
          <label className="check">
            <input type="checkbox" checked={fullFrames} onChange={(e) => {
                setFullFrames(e.target.checked);
                if (e.target.checked && previewOnly) void selectFiles(selected, dayFiles, true);
              }}
            />
            Always load all frames
          </label>
        </div>
      )}
      {error && <div className="error-banner">{error}</div>}
      {!loadingFile && !error && skipped.length > 0 && (
        <div className="error-banner">
          {skipped.length === 1 ? 'One file was skipped' : `${skipped.length} files were skipped`}:
          <br />
          {skipped.map((reason) => (
            <span key={reason}>
              {reason}
              <br />
            </span>
          ))}
        </div>
      )}
      {!loadingList && !error && hasFiles && dayFiles.length === 0 && (
        <div className="status-banner">No HDF5 data is available for the selected day.</div>
      )}

      {data && (
        <DatasetView
          group="archive"
          data={data}
          info={[
            { label: 'Period', value: periodDescription(mode, date) },
            { label: 'Files', value: fileLabel },
          ]}
        />
      )}
    </>
  );
}
