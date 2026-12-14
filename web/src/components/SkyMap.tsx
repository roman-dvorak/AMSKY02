import { useEffect, useMemo, useRef, useState } from 'react';
import type { AllSkyBlend, AllSkyDisplay, Calibration, CalibrationInfo, CalKey, Geometry } from '../lib/allsky';
import {
  DEFAULT_CALIBRATION,
  buildAllSkyMap,
  lookupSources,
  normalizeCalibration,
  planeToAltAz,
  projectFrames,
  sensorCenter,
  sensorOutline,
  sensorTilt,
} from '../lib/allsky';
import type { ColorRange, PaletteName, SkyLayout } from '../lib/sky';
import { PALETTES, composeSky, isPaletteName, paletteLut } from '../lib/sky';
import { useStoredState } from '../lib/storage';

export interface SkyPanel {
  label: string;
  rows: number;
  cols: number;
  pixels: Float32Array | null;
  /** Doplňující text pod mapou (čas snímku, teplota středu…). */
  caption?: string;
}

/** `grid` = mřížka pixelů obou čipů, jinak all-sky kruh v daném režimu. */
export type SkyProjection = 'grid' | 'simple' | 'calibrated';

export interface SkyViewSettings {
  layout: SkyLayout;
  palette: PaletteName;
  projection: SkyProjection;
  blend: AllSkyBlend;
  eastLeft: boolean;
  zenithMax: number;
  outlines: boolean;
}

const DEFAULT_SETTINGS: SkyViewSettings = {
  layout: 'rotated',
  palette: 'thermal',
  projection: 'calibrated',
  blend: 'feather',
  eastLeft: true,
  zenithMax: 90,
  outlines: true,
};

const PROJECTIONS: { id: SkyProjection; label: string }[] = [
  { id: 'grid', label: 'Sensor grid' },
  { id: 'simple', label: 'All-sky simple' },
  { id: 'calibrated', label: 'All-sky calibrated' },
];

const BLENDS: { id: AllSkyBlend; label: string }[] = [
  { id: 'feather', label: 'Feather (fade towards chip edge)' },
  { id: 'average', label: 'Average' },
  { id: 'sensor1', label: 'Sensor 1 on top' },
  { id: 'sensor2', label: 'Sensor 2 on top' },
];

/** Uložené nastavení doplněné o výchozí hodnoty (starší uložená nastavení nemají all-sky položky). */
function normalizeSettings(value: unknown): SkyViewSettings {
  const v = (value ?? {}) as Partial<SkyViewSettings>;
  return {
    layout: v.layout === 'stacked' ? 'stacked' : 'rotated',
    palette: isPaletteName(v.palette) ? v.palette : DEFAULT_SETTINGS.palette,
    projection: PROJECTIONS.some((p) => p.id === v.projection) ? v.projection! : DEFAULT_SETTINGS.projection,
    blend: BLENDS.some((b) => b.id === v.blend) ? v.blend! : DEFAULT_SETTINGS.blend,
    eastLeft: typeof v.eastLeft === 'boolean' ? v.eastLeft : DEFAULT_SETTINGS.eastLeft,
    zenithMax: typeof v.zenithMax === 'number' && v.zenithMax >= 30 && v.zenithMax <= 120 ? v.zenithMax : 90,
    outlines: typeof v.outlines === 'boolean' ? v.outlines : true,
  };
}

const isObject = (value: unknown): value is object => !!value && typeof value === 'object';

const SETTINGS_KEY = 'amsky.skyView2';
const LEGACY_SETTINGS_KEY = 'amsky.skyView';

/**
 * Výchozí hodnota úložiště. Starší verze ukládala celé nastavení včetně
 * projekce `grid`, i když ji uživatel nikdy nezvolil; z ní se převezme vše
 * kromě projekce, aby platil nový výchozí all-sky calibrated.
 */
function initialSettings(): object {
  try {
    const raw = localStorage.getItem(LEGACY_SETTINGS_KEY);
    if (raw) {
      const legacy: unknown = JSON.parse(raw);
      if (isObject(legacy)) return { ...legacy, projection: DEFAULT_SETTINGS.projection };
    }
  } catch {
    /* úložiště nedostupné */
  }
  return DEFAULT_SETTINGS;
}

/** Uspořádání, paleta a projekce jsou společné pro živý pohled i přehrávač a pamatují se v prohlížeči. */
export function useSkySettings(): [SkyViewSettings, (next: SkyViewSettings) => void] {
  const [initial] = useState(initialSettings);
  const [stored, setStored] = useStoredState<object>(SETTINGS_KEY, initial, isObject);
  return [useMemo(() => normalizeSettings(stored), [stored]), setStored];
}

const isRange = (value: unknown): value is ColorRange | null =>
  value === null ||
  (isObject(value) &&
    Number.isFinite((value as ColorRange).min) &&
    Number.isFinite((value as ColorRange).max) &&
    (value as ColorRange).max > (value as ColorRange).min);

/**
 * Ruční rozsah barevné škály (°C), společný pro všechny pohledy a uložený
 * v prohlížeči; `null` = automatický rozsah.
 */
export function useStoredColorRange(): [ColorRange | null, (range: ColorRange | null) => void] {
  return useStoredState<ColorRange | null>('amsky.skyRange', null, isRange);
}

interface Props {
  panels: SkyPanel[];
  range: ColorRange;
  settings: SkyViewSettings;
  onSettings(next: SkyViewSettings): void;
  /** Kalibrace ze zařízení nebo ze záznamu; bez ní platí kalibrace uložená v prohlížeči. */
  calibration?: CalibrationInfo | null;
  /** Zápis kalibrace do zařízení (jen při připojení přes sériovou linku). */
  onWriteCalibration?(values: Calibration): void;
}

interface Hover {
  text: string;
  /** Pozice kurzoru v rámci obrazu v procentech. */
  x: number;
  y: number;
}

const ALLSKY_SIZE = 301;
/** Okraj kolem kruhu (světové strany) v jednotkách poloměru. */
const PAD = 1.15;

function fmtTemp(value: number): string {
  return Number.isFinite(value) ? `${value.toFixed(2)} °C` : '—';
}

function sourceLabel(calibration: CalibrationInfo | null | undefined): string {
  if (!calibration) return 'browser (no device calibration)';
  switch (calibration.source) {
    case 'eeprom':
      return 'device (saved)';
    case 'default':
      return 'device (defaults, not saved)';
    case 'modified':
      return 'device (not saved)';
    case 'file':
      return 'recording';
    default:
      return calibration.source;
  }
}

/** Teplotní mapy senzorů — mřížka pixelů nebo all-sky kruh — se společnou barevnou škálou. */
export function SkyMap({ panels, range, settings, onSettings, calibration, onWriteCalibration }: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [hover, setHover] = useState<Hover | null>(null);
  const [showGeometry, setShowGeometry] = useState(false);
  const [localCal, setLocalCal] = useStoredState<object>('amsky.allskyCalibration', DEFAULT_CALIBRATION, isObject);
  /** Neuložené úpravy kalibrace, která přišla ze zařízení/záznamu. */
  const [draft, setDraft] = useState<Calibration | null>(null);

  // Jiná kalibrace (nové $ALLSKY ze zařízení, jiný záznam) ruší neuložené úpravy.
  useEffect(() => setDraft(null), [calibration]);

  const allsky = settings.projection !== 'grid';
  const effectiveCal: Calibration = useMemo(
    () => draft ?? calibration?.values ?? normalizeCalibration(localCal),
    [draft, calibration, localCal],
  );
  const display: AllSkyDisplay = useMemo(
    () => ({
      mode: settings.projection === 'simple' ? 'simple' : 'calibrated',
      blend: settings.blend,
      eastLeft: settings.eastLeft,
      zenithMax: settings.zenithMax,
    }),
    [settings.projection, settings.blend, settings.eastLeft, settings.zenithMax],
  );
  const geometry: Geometry = useMemo(() => ({ cal: effectiveCal, display }), [effectiveCal, display]);

  // All-sky potřebuje oba senzory se stejným rozlišením; jinak zůstává mřížka.
  const shape = panels[0] ? { rows: panels[0].rows, cols: panels[0].cols } : null;
  const canAllsky = !!shape && panels.length === 2 && panels[1].rows === shape.rows && panels[1].cols === shape.cols;
  const showAllsky = allsky && canAllsky;

  const composite = useMemo(
    () => (showAllsky ? null : composeSky(panels, settings.layout)),
    [panels, settings.layout, showAllsky],
  );
  const map = useMemo(
    () => (showAllsky && shape ? buildAllSkyMap(geometry, shape.rows, shape.cols, ALLSKY_SIZE) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [showAllsky, geometry, shape?.rows, shape?.cols],
  );
  const image = useMemo(() => {
    if (map) {
      const data = projectFrames(map, [panels[0].pixels, panels[1].pixels], settings.blend);
      return { width: map.size, height: map.size, data, flipY: true };
    }
    if (composite) return { width: composite.width, height: composite.height, data: composite.data, flipY: false };
    return null;
  }, [map, composite, panels, settings.blend]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx || !image) return;
    // Kreslí se 1 px na pixel obrazu; zvětšení bez vyhlazení dělá CSS.
    canvas.width = image.width;
    canvas.height = image.height;
    const lut = paletteLut(settings.palette);
    const out = ctx.createImageData(image.width, image.height);
    const span = range.max - range.min || 1;
    for (let y = 0; y < image.height; y++) {
      // All-sky obraz má řádek 0 dole (sever nahoře), canvas nahoře.
      const srcRow = image.flipY ? image.height - 1 - y : y;
      for (let x = 0; x < image.width; x++) {
        const value = image.data[srcRow * image.width + x];
        const o = (y * image.width + x) * 4;
        if (Number.isNaN(value)) {
          // Mimo zorné pole v all-sky necháme průhledné (vidět je pozadí rámu).
          if (image.flipY) continue;
          out.data[o] = 13;
          out.data[o + 1] = 22;
          out.data[o + 2] = 34;
        } else {
          const level = Math.max(0, Math.min(255, Math.round(((value - range.min) / span) * 255))) * 4;
          out.data[o] = lut[level];
          out.data[o + 1] = lut[level + 1];
          out.data[o + 2] = lut[level + 2];
        }
        out.data[o + 3] = 255;
      }
    }
    ctx.putImageData(out, 0, 0);
  }, [image, range.min, range.max, settings.palette]);

  const overlay = useMemo(() => {
    if (!showAllsky || !shape) return null;
    const zmax = settings.zenithMax;
    const circles = [0, 30, 60].filter((alt) => 90 - alt <= zmax + 1e-6).map((alt) => ({ alt, r: (90 - alt) / zmax }));
    const edge = Math.min(1, 90 / zmax) + 0.08;
    const cardinals = (
      [
        ['N', 0],
        ['E', 90],
        ['S', 180],
        ['W', 270],
      ] as const
    ).map(([name, az]) => ({
      name,
      x: edge * Math.sin((az * Math.PI) / 180) * (settings.eastLeft ? -1 : 1),
      y: edge * Math.cos((az * Math.PI) / 180),
    }));
    const outlines = [0, 1].map((sensor) => {
      // Body za okrajem kruhu se nekreslí (lomená čára se v nich přeruší).
      const pts = sensorOutline(geometry, sensor, shape.rows, shape.cols);
      const segments: string[] = [];
      let current: string[] = [];
      for (const [x, y] of pts) {
        if (Math.hypot(x, y) <= 1.02) current.push(`${x.toFixed(4)},${(-y).toFixed(4)}`);
        else if (current.length) {
          segments.push(current.join(' '));
          current = [];
        }
      }
      if (current.length) segments.push(current.join(' '));
      const [cx, cy] = sensorCenter(geometry, sensor, shape.rows, shape.cols);
      return { sensor, segments, cx, cy };
    });
    return { circles, cardinals, outlines };
  }, [showAllsky, shape?.rows, shape?.cols, geometry, settings.zenithMax, settings.eastLeft]);

  if (!image) return null;

  const handleMove = (event: React.MouseEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const fx = (event.clientX - rect.left) / rect.width;
    const fy = (event.clientY - rect.top) / rect.height;
    const at = { x: fx * 100, y: fy * 100 };
    if (map && shape) {
      const px = fx * 2 * PAD - PAD;
      const py = -(fy * 2 * PAD - PAD);
      if (Math.hypot(px, py) > 1) {
        setHover(null);
        return;
      }
      const { alt, az } = planeToAltAz(geometry, px, py);
      const lines = [`alt ${alt.toFixed(1)}°  az ${az.toFixed(1)}°`];
      const sources = lookupSources(map, px, py);
      for (const s of sources) {
        const pixels = panels[s.sensor].pixels;
        lines.push(`${panels[s.sensor].label} [${s.row},${s.col}]  ${fmtTemp(pixels ? pixels[s.row * shape.cols + s.col] : NaN)}`);
      }
      if (sources.length === 0) lines.push('outside the sensors');
      setHover({ text: lines.join('\n'), ...at });
      return;
    }
    if (!composite) return;
    const x = Math.floor(fx * composite.width);
    const y = Math.floor(fy * composite.height);
    const loc = composite.locate(x, y);
    const panel = loc && panels[loc.tile];
    if (!loc || !panel?.pixels) {
      setHover(null);
      return;
    }
    const value = panel.pixels[loc.row * panel.cols + loc.col];
    setHover({ text: `${panel.label}  x=${loc.col}, y=${loc.row}  ${fmtTemp(value)}`, ...at });
  };

  const gradient = `linear-gradient(to top, ${PALETTES[settings.palette].colors.join(', ')})`;
  const rotated = settings.layout === 'rotated';
  const canvasInset = `${((PAD - 1) / (2 * PAD)) * 100}%`;
  const canvasSize = `${(1 / PAD) * 100}%`;

  const editCal = (next: Calibration) => {
    if (calibration) setDraft(next);
    else setLocalCal(next);
  };

  return (
    <div className="sky-map">
      <div className="sky-toolbar">
        <div className="segmented" role="group" aria-label="Sky view">
          {PROJECTIONS.map((p) => (
            <button
              key={p.id}
              type="button"
              className={settings.projection === p.id ? 'active' : ''}
              onClick={() => onSettings({ ...settings, projection: p.id })}
              disabled={p.id !== 'grid' && !canAllsky}
              title={p.id !== 'grid' && !canAllsky ? 'Needs frames from both sensors' : undefined}
            >
              {p.label}
            </button>
          ))}
        </div>
        {allsky && (
          <label className="check">
            <input type="checkbox" checked={settings.outlines} onChange={(e) => onSettings({ ...settings, outlines: e.target.checked })} />
            Outlines
          </label>
        )}
        <button type="button" className={`quiet${showGeometry ? ' active' : ''}`} onClick={() => setShowGeometry((v) => !v)}>
          Geometry…
        </button>
        <span className="sky-cal-source">
          Calibration: {sourceLabel(calibration)}
          {draft ? ' · edited' : ''}
        </span>
      </div>

      <div className="sky-panels">
        <div
          className={`sky-frame ${showAllsky ? 'allsky' : settings.layout}`}
          style={{ aspectRatio: showAllsky ? '1 / 1' : `${image.width} / ${image.height}` }}
          onMouseMove={handleMove}
          onMouseLeave={() => setHover(null)}
        >
          <canvas
            ref={canvasRef}
            className="sky-canvas"
            style={showAllsky ? { position: 'absolute', left: canvasInset, top: canvasInset, width: canvasSize, height: canvasSize } : undefined}
          />
          {showAllsky && overlay && (
            <svg className="sky-overlay" viewBox={`${-PAD} ${-PAD} ${2 * PAD} ${2 * PAD}`} aria-hidden="true">
              {overlay.circles.map(({ alt, r }) => (
                <g key={alt}>
                  <circle cx={0} cy={0} r={r} className={alt === 0 ? 'horizon' : 'alt-circle'} />
                  <text x={r * 0.26} y={-r * 0.966} className="alt-label">
                    {alt}°
                  </text>
                </g>
              ))}
              {overlay.cardinals.map((c) => (
                <text key={c.name} x={c.x} y={-c.y} className="cardinal" textAnchor="middle" dominantBaseline="central">
                  {c.name}
                </text>
              ))}
              {settings.outlines &&
                overlay.outlines.map((o) => (
                  <g key={o.sensor} className={`outline s${o.sensor + 1}`}>
                    {o.segments.map((points, i) => (
                      <polyline key={i} points={points} />
                    ))}
                    <text x={o.cx} y={-o.cy} textAnchor="middle" dominantBaseline="central">
                      S{o.sensor + 1}
                    </text>
                  </g>
                ))}
            </svg>
          )}
          {!showAllsky &&
            panels.map((panel, index) => {
              const share = 100 / panels.length;
              const style = rotated ? { left: `${index * share}%`, top: 0 } : { left: 0, top: `${index * share}%` };
              return (
                <span key={panel.label} className="sky-tag" style={style}>
                  {panel.label}
                  {panel.pixels ? '' : ' — no data'}
                </span>
              );
            })}
          {!showAllsky &&
            panels.slice(1).map((panel, index) => {
              const at = `${((index + 1) * 100) / panels.length}%`;
              return (
                <span
                  key={panel.label}
                  className="sky-divider"
                  style={rotated ? { left: at, top: 0, bottom: 0, width: 1 } : { top: at, left: 0, right: 0, height: 1 }}
                />
              );
            })}
          {hover && (
            <div
              className={`sky-tooltip${hover.x > 60 ? ' left' : ''}${hover.y < 20 ? ' below' : ''}`}
              style={{ left: `${hover.x}%`, top: `${hover.y}%` }}
            >
              {hover.text}
            </div>
          )}
        </div>
        <div className="sky-scale" aria-label="Temperature colour scale">
          <span>{range.max.toFixed(1)} °C</span>
          <div className="sky-scale-bar" style={{ background: gradient }} />
          <span>{range.min.toFixed(1)} °C</span>
        </div>
      </div>
      <div className="sky-captions">
        {panels.map((panel) => (
          <span key={panel.label}>
            <strong>{panel.label}</strong> {panel.caption ?? (panel.pixels ? '' : 'no data')}
          </span>
        ))}
      </div>
      {showGeometry && (
        <GeometryPanel
          settings={settings}
          onSettings={onSettings}
          calibration={effectiveCal}
          onCalibration={editCal}
          deviceCalibration={calibration ?? null}
          edited={draft !== null}
          onDiscard={() => setDraft(null)}
          onWrite={
            onWriteCalibration
              ? () => {
                  onWriteCalibration(effectiveCal);
                  setDraft(null);
                }
              : undefined
          }
        />
      )}
    </div>
  );
}

/** Číselné pole, které rozepsanou hodnotu („-", „-2") nepřepisuje pod rukama. */
function NumberField({
  value,
  onCommit,
  label,
  step = 1,
  digits = 1,
  unit,
  title,
}: {
  value: number;
  onCommit(value: number): boolean | void;
  label: string;
  step?: number;
  digits?: number;
  unit?: string;
  title?: string;
}) {
  const [text, setText] = useState<string | null>(null);
  return (
    <label title={title}>
      {label}
      <input
        type="number"
        step={step}
        value={text ?? String(Number(value.toFixed(digits)))}
        onChange={(e) => {
          setText(e.target.value);
          const parsed = Number(e.target.value);
          if (e.target.value.trim() !== '' && Number.isFinite(parsed)) onCommit(parsed);
        }}
        onBlur={() => setText(null)}
      />
      {unit && <span className="unit">{unit}</span>}
    </label>
  );
}

const SENSOR_FIELDS: { key: string; label: string; title: string; calibratedOnly?: boolean }[] = [
  { key: 'tilt', label: 'Tilt offset', title: 'Added to the tilt from the zenith (+ = further from the zenith)' },
  { key: 'cross', label: 'Cross offset', title: 'Optical axis deflection across (around the Y axis)' },
  { key: 'roll', label: 'Roll', title: 'Rotation around the optical axis' },
  { key: 'point_x', label: 'Pointing X', title: 'Pointing error of the optical axis (datasheet: up to ±6°)', calibratedOnly: true },
  { key: 'point_y', label: 'Pointing Y', title: 'Pointing error of the optical axis (datasheet: up to ±6°)', calibratedOnly: true },
];

/** Geometrie all-sky: kalibrační konstanty zařízení a nastavení zobrazení. */
function GeometryPanel({
  settings,
  onSettings,
  calibration,
  onCalibration,
  deviceCalibration,
  edited,
  onDiscard,
  onWrite,
}: {
  settings: SkyViewSettings;
  onSettings(next: SkyViewSettings): void;
  calibration: Calibration;
  onCalibration(next: Calibration): void;
  deviceCalibration: CalibrationInfo | null;
  edited: boolean;
  onDiscard(): void;
  onWrite?: () => void;
}) {
  const calibrated = settings.projection !== 'simple';
  const set = (key: CalKey) => (value: number) => onCalibration({ ...calibration, [key]: value });
  const geometry: Geometry = {
    cal: calibration,
    display: { mode: calibrated ? 'calibrated' : 'simple', blend: settings.blend, eastLeft: settings.eastLeft, zenithMax: settings.zenithMax },
  };
  return (
    <div className="sky-geometry">
      <div className="geo-section">
        <h3>Calibration constants {deviceCalibration ? '(device EEPROM)' : '(stored in this browser)'}</h3>
        <div className="geo-row">
          <NumberField
            label="Sensor overlap"
            value={calibration.overlap}
            onCommit={set('overlap')}
            step={0.5}
            unit="°"
            title="Overlap of both fields of view at the zenith; sets the tilt of both sensors (0 = edges meet at the zenith, negative = gap)"
          />
          <NumberField
            label="Sensor 2 azimuth"
            value={calibration.north_az}
            onCommit={set('north_az')}
            unit="°"
            title="Azimuth (from north through east) of the direction sensor 2 points to"
          />
          <span className="geo-note">
            Tilt S1 {sensorTilt(geometry, 0).toFixed(1)}°, S2 {sensorTilt(geometry, 1).toFixed(1)}° from the zenith
          </span>
        </div>
        <table className="geo-table">
          <thead>
            <tr>
              <th />
              {SENSOR_FIELDS.map((f) => (
                <th key={f.key} title={f.title}>
                  {f.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {[1, 2].map((s) => (
              <tr key={s}>
                <th>Sensor {s}</th>
                {SENSOR_FIELDS.map((f) => {
                  const key = `s${s}_${f.key}` as CalKey;
                  return (
                    <td key={f.key} className={f.calibratedOnly && !calibrated ? 'inactive' : ''}>
                      <NumberField label="" value={calibration[key]} onCommit={set(key)} step={0.5} unit="°" />
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
        <div className={`geo-row${calibrated ? '' : ' inactive'}`}>
          <span className="geo-note">Lens model (calibrated): θx = Hx·u·(1+kx·v²), θy = Hy·v·(1+ky·u²)</span>
          <NumberField label="Hx" value={calibration.half_x} onCommit={set('half_x')} step={0.5} unit="°" />
          <NumberField label="Hy" value={calibration.half_y} onCommit={set('half_y')} step={0.5} unit="°" />
          <NumberField label="kx" value={calibration.k_x} onCommit={set('k_x')} step={0.005} digits={3} />
          <NumberField label="ky" value={calibration.k_y} onCommit={set('k_y')} step={0.005} digits={3} />
          <button
            type="button"
            className="quiet"
            onClick={() =>
              onCalibration({
                ...calibration,
                half_x: DEFAULT_CALIBRATION.half_x,
                half_y: DEFAULT_CALIBRATION.half_y,
                k_x: DEFAULT_CALIBRATION.k_x,
                k_y: DEFAULT_CALIBRATION.k_y,
              })
            }
          >
            Datasheet defaults
          </button>
        </div>
        <div className="geo-row">
          {onWrite ? (
            <button type="button" className="primary" onClick={onWrite}>
              Write to device
            </button>
          ) : (
            <span className="geo-note">
              {deviceCalibration
                ? 'Edits apply only to this view — connect the device over USB to write them.'
                : 'No calibration from a device or recording; these values are kept in this browser.'}
            </span>
          )}
          {edited && (
            <button type="button" className="quiet" onClick={onDiscard}>
              Discard edits
            </button>
          )}
        </div>
      </div>
      <div className="geo-section">
        <h3>Display</h3>
        <div className="geo-row">
          <label>
            Overlap blending
            <select value={settings.blend} onChange={(e) => onSettings({ ...settings, blend: e.target.value as AllSkyBlend })}>
              {BLENDS.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.label}
                </option>
              ))}
            </select>
          </label>
          <label className="check">
            <input type="checkbox" checked={settings.eastLeft} onChange={(e) => onSettings({ ...settings, eastLeft: e.target.checked })} />
            East on the left (looking up)
          </label>
          <NumberField
            label="Circle edge"
            value={settings.zenithMax}
            unit="° from zenith"
            step={5}
            digits={0}
            onCommit={(v) => {
              if (v < 30 || v > 120) return false;
              onSettings({ ...settings, zenithMax: v });
              return true;
            }}
          />
        </div>
      </div>
    </div>
  );
}

export interface RangeExtent {
  label: string;
  title?: string;
  range: ColorRange;
}

const isRangeList = (value: unknown): value is ColorRange[] => Array.isArray(value) && value.every((r) => r && isRange(r));

const round1 = (value: number) => Math.round(value * 10) / 10;

function rangeText(range: ColorRange): string {
  return `${range.min.toFixed(1)} … ${range.max.toFixed(1)} °C`;
}

/** Ovládání zobrazení mapy: uspořádání, paleta a rozsah barevné škály. */
export function SkyControls({
  settings,
  onSettings,
  range,
  auto,
  autoLabel,
  onRange,
  onAuto,
  extents = [],
}: {
  settings: SkyViewSettings;
  onSettings(next: SkyViewSettings): void;
  range: ColorRange;
  auto: boolean;
  /** Co znamená automatika v daném pohledu (aktuální snímek / celý záznam). */
  autoLabel: string;
  onRange(range: ColorRange): void;
  onAuto(): void;
  /** Rychlé nastavení rozsahu podle dat (např. min–max snímku). */
  extents?: RangeExtent[];
}) {
  const [presets, setPresets] = useStoredState<ColorRange[]>('amsky.skyRangePresets', [], isRangeList);
  const current = { min: round1(range.min), max: round1(range.max) };
  const saved = presets.some((p) => p.min === current.min && p.max === current.max);
  const savePreset = () => {
    if (saved || current.max <= current.min) return;
    setPresets([...presets, current].sort((a, b) => a.min - b.min || a.max - b.max).slice(-8));
    onRange(current);
  };
  const isActive = (r: ColorRange) => !auto && round1(range.min) === r.min && round1(range.max) === r.max;
  const commit = (key: 'min' | 'max') => (value: number) => {
    const next = { ...range, [key]: value };
    if (next.max <= next.min) return false;
    onRange(next);
    return true;
  };
  return (
    <div className="sky-controls">
      {settings.projection === 'grid' && (
        <label>
          Layout
          <select value={settings.layout} onChange={(e) => onSettings({ ...settings, layout: e.target.value as SkyLayout })}>
            <option value="rotated">Rotated, side by side</option>
            <option value="stacked">Stacked (sky1 on top)</option>
          </select>
        </label>
      )}
      <label>
        Palette
        <select value={settings.palette} onChange={(e) => onSettings({ ...settings, palette: e.target.value as PaletteName })}>
          {Object.entries(PALETTES).map(([name, palette]) => (
            <option key={name} value={name}>
              {palette.label}
            </option>
          ))}
        </select>
      </label>
      <span className="sky-range">
        <NumberField label="Scale from" value={range.min} onCommit={commit('min')} />
        <NumberField label="to" value={range.max} onCommit={commit('max')} />
        <span className="unit">°C</span>
      </span>
      <label className="check">
        <input type="checkbox" checked={auto} onChange={(e) => (e.target.checked ? onAuto() : onRange(range))} />
        Auto ({autoLabel})
      </label>
      <div className="range-buttons" role="group" aria-label="Colour range shortcuts">
        {extents.map((extent) => {
          const r = { min: round1(extent.range.min), max: round1(extent.range.max) };
          return (
            <button
              key={extent.label}
              type="button"
              className={isActive(r) ? 'active' : ''}
              title={`${extent.title ?? extent.label}: ${rangeText(r)}`}
              onClick={() => onRange(r.max > r.min ? r : { min: r.min - 0.5, max: r.max + 0.5 })}
            >
              {extent.label}
            </button>
          );
        })}
        <button type="button" onClick={savePreset} disabled={saved} title={`Save ${rangeText(current)} as a preset`}>
          {saved ? 'Saved' : 'Save range'}
        </button>
        {presets.map((preset) => (
          <span key={`${preset.min}:${preset.max}`} className={`range-preset${isActive(preset) ? ' active' : ''}`}>
            <button type="button" onClick={() => onRange(preset)} title="Use this saved range">
              {preset.min.toFixed(1)} … {preset.max.toFixed(1)}
            </button>
            <button
              type="button"
              className="range-remove"
              onClick={() => setPresets(presets.filter((p) => p !== preset))}
              aria-label={`Remove saved range ${rangeText(preset)}`}
              title="Remove"
            >
              ×
            </button>
          </span>
        ))}
      </div>
    </div>
  );
}
