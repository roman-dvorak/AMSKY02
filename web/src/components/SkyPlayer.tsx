import { useEffect, useMemo, useRef, useState } from 'react';
import type { CalibrationInfo } from '../lib/allsky';
import { centerAverage, indexAtTime, skyColorRange } from '../lib/sky';
import { formatUtc } from '../lib/time';
import type { SkyData } from '../lib/types';
import { SkyControls, SkyMap, useSkySettings, useStoredColorRange } from './SkyMap';
import type { SkyPanel } from './SkyMap';

const CURSOR_EMIT_MS = 100;

interface Props {
  skies: SkyData[];
  /** Kalibrace geometrie all-sky uložená v záznamu. */
  calibration?: CalibrationInfo;
  onTimeChange(time: number): void;
}

function fmt(value: number): string {
  return Number.isFinite(value) ? `${value.toFixed(2)} °C` : '—';
}

/** Přehrávač zaznamenaných teplotních map se synchronizací kurzoru v grafech. */
export function SkyPlayer({ skies, calibration, onTimeChange }: Props) {
  // Časovou osu určuje senzor s nejvíce snímky; ostatní se dohledají podle času.
  const master = useMemo(() => skies.reduce((a, b) => (b.frames.length > a.frames.length ? b : a), skies[0]), [skies]);
  const maxIndex = Math.max(master.frames.length, 1) - 1;

  const [index, setIndex] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [intervalMs, setIntervalMs] = useState(500);
  const autoRange = useMemo(() => skyColorRange(skies), [skies]);
  const [manualRange, setManualRange] = useStoredColorRange();
  const range = manualRange ?? autoRange;
  const [settings, setSettings] = useSkySettings();

  const frameIndex = Math.min(index, maxIndex);
  const time = master.t[frameIndex];

  // Při doplnění dat (postupné načítání dalších hodin) zůstane přehrávač na
  // stejném čase; nová data bez toho času začnou od prvního snímku.
  const lastTime = useRef<number | undefined>(undefined);
  lastTime.current = time;
  const firstSkies = useRef(true);
  useEffect(() => {
    if (firstSkies.current) {
      firstSkies.current = false;
      return;
    }
    const previous = lastTime.current;
    const t = master.t;
    const keep = previous !== undefined && t.length > 0 && previous >= t[0] && previous <= t[t.length - 1];
    setIndex(keep ? Math.max(indexAtTime(t, previous), 0) : 0);
    if (!keep) setPlaying(false);
  }, [skies, master]);

  useEffect(() => {
    if (!playing) return;
    const timer = setInterval(() => setIndex((i) => (i >= maxIndex ? 0 : i + 1)), intervalMs);
    return () => clearInterval(timer);
  }, [playing, intervalMs, maxIndex]);

  // Kurzor v grafech se posouvá nejvýš 10× za sekundu, jinak by přehrávání brzdil.
  const emitRef = useRef({ last: 0, timer: null as ReturnType<typeof setTimeout> | null, pending: 0 });
  const onTimeRef = useRef(onTimeChange);
  onTimeRef.current = onTimeChange;
  useEffect(() => {
    if (time === undefined) return;
    const state = emitRef.current;
    state.pending = time;
    const flush = () => {
      state.timer = null;
      state.last = Date.now();
      onTimeRef.current(state.pending);
    };
    const elapsed = Date.now() - state.last;
    if (elapsed >= CURSOR_EMIT_MS) flush();
    else if (!state.timer) state.timer = setTimeout(flush, CURSOR_EMIT_MS - elapsed);
  }, [time]);
  useEffect(() => {
    const state = emitRef.current;
    return () => {
      if (state.timer) clearTimeout(state.timer);
    };
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target;
      if (target instanceof HTMLInputElement || target instanceof HTMLSelectElement || target instanceof HTMLTextAreaElement) {
        return;
      }
      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        setIndex((i) => Math.max(Math.min(i, maxIndex) - 1, 0));
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        setIndex((i) => Math.min(i + 1, maxIndex));
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [maxIndex]);

  const panels: SkyPanel[] = useMemo(
    () =>
      skies.map((sky) => {
        const i = sky === master ? frameIndex : time === undefined ? -1 : indexAtTime(sky.t, time);
        const pixels = i >= 0 ? (sky.frames[i] ?? null) : null;
        if (!pixels) return { label: sky.name, rows: sky.rows, cols: sky.cols, pixels: null };
        const center = centerAverage(pixels, sky.rows, sky.cols);
        return {
          label: sky.name,
          rows: sky.rows,
          cols: sky.cols,
          pixels,
          caption: `centre ${fmt(center)} · centre − sensor ${fmt(center - sky.temp[i])}`,
        };
      }),
    [skies, master, frameIndex, time],
  );

  const stats = useMemo(
    () =>
      skies.map((sky, n) => {
        const pixels = panels[n]?.pixels;
        const i = sky === master ? frameIndex : time === undefined ? -1 : indexAtTime(sky.t, time);
        if (!pixels || i < 0) return { name: sky.name, values: null };
        let min = Infinity;
        let max = -Infinity;
        let sum = 0;
        let count = 0;
        for (const v of pixels) {
          if (!Number.isFinite(v)) continue;
          min = Math.min(min, v);
          max = Math.max(max, v);
          sum += v;
          count++;
        }
        const center = centerAverage(pixels, sky.rows, sky.cols);
        return {
          name: sky.name,
          values: { center, min, max, mean: count ? sum / count : NaN, sensor: sky.temp[i], delta: center - sky.temp[i] },
        };
      }),
    [skies, panels, master, frameIndex, time],
  );

  if (master.frames.length === 0) {
    return <div className="status-banner">The recording contains no sky thermal maps.</div>;
  }

  const extents = useMemo(() => {
    const out = [];
    const values = stats.flatMap((s) => (s.values ? [s.values] : []));
    if (values.length > 0) {
      out.push({
        label: 'Frame min–max',
        title: 'Coldest to warmest pixel of the current frame',
        range: { min: Math.min(...values.map((v) => v.min)), max: Math.max(...values.map((v) => v.max)) },
      });
    }
    out.push({ label: 'Recording', title: 'Whole recording (5th–95th percentile of frames)', range: autoRange });
    return out;
  }, [stats, autoRange]);

  const short = (value: number | undefined) => (value !== undefined && Number.isFinite(value) ? value.toFixed(1) : '—');

  return (
    <div className="sky-player">
      <div className="sky-player-map">
        <SkyMap panels={panels} range={range} settings={settings} onSettings={setSettings} calibration={calibration ?? null} />
      </div>
      <aside className="sky-player-side">
        <table className="sky-stats">
          <thead>
            <tr>
              <th scope="col">°C</th>
              {stats.map((s) => (
                <th scope="col" key={s.name}>
                  {s.name}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {(
              [
                ['Centre', 'center'],
                ['Min', 'min'],
                ['Max', 'max'],
                ['Mean', 'mean'],
                ['Sensor', 'sensor'],
                ['Centre − sensor', 'delta'],
              ] as const
            ).map(([label, key]) => (
              <tr key={key}>
                <th scope="row">{label}</th>
                {stats.map((s) => (
                  <td key={s.name}>{short(s.values?.[key])}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
        <SkyControls
          settings={settings}
          onSettings={setSettings}
          range={range}
          auto={manualRange === null}
          autoLabel="whole recording"
          onRange={setManualRange}
          onAuto={() => setManualRange(null)}
          extents={extents}
        />
      </aside>
      {/* Přehrávač je přichycený ke spodní hraně okna, aby šel ovládat i při prohlížení grafů. */}
      <div className="player-bar" role="group" aria-label="Sky map player">
        <div className="player-bar-inner">
          <span className="sky-time">{formatUtc(time)}</span>
          <div className="controls">
            <button type="button" onClick={() => setIndex(Math.max(frameIndex - 1, 0))} disabled={frameIndex === 0} aria-label="Previous frame" title="Previous frame (←)">
              ‹
            </button>
            <button type="button" className="primary" onClick={() => setPlaying((p) => !p)}>
              {playing ? 'Pause' : 'Play'}
            </button>
            <button type="button" onClick={() => setIndex(Math.min(frameIndex + 1, maxIndex))} disabled={frameIndex >= maxIndex} aria-label="Next frame" title="Next frame (→)">
              ›
            </button>
          </div>
          <label className="player-frame">
            <span>
              {frameIndex + 1} / {maxIndex + 1}
            </span>
            <input type="range" min={0} max={maxIndex} value={frameIndex} onChange={(e) => setIndex(Number(e.target.value))} aria-label="Frame" />
          </label>
          <label className="player-speed" title="Playback speed">
            <span>{intervalMs} ms</span>
            <input type="range" min={50} max={2000} step={50} value={intervalMs} onChange={(e) => setIntervalMs(Number(e.target.value))} aria-label="Milliseconds per frame" />
          </label>
        </div>
      </div>
    </div>
  );
}
