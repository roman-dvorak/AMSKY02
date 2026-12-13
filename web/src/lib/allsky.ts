/**
 * All-sky projekce dvou MLX90642 do kruhu oblohy — stejný model jako
 * `sw/amsky_allsky.py` v Python vieweru (popis geometrie a režimů je tam).
 *
 * Kalibrační konstanty (překryv, azimut, model čočky, montáž a zamíření
 * senzorů) drží zařízení v EEPROM a posílá je zprávou `$ALLSKY`; v HDF5 logu
 * jsou jako atribut `allsky_calibration` (JSON). Režim, slučování překryvu
 * a orientace zobrazení jsou jen nastavení prohlížeče.
 */

export type AllSkyMode = 'simple' | 'calibrated';
export type AllSkyBlend = 'feather' | 'average' | 'sensor1' | 'sensor2';

export const FOV_X_TYP = 110;
export const FOV_Y_TYP = 75;

/** Klíče kalibračních konstant shodné s firmwarem (`allsky_set <key> <value>`). */
export const CAL_KEYS = [
  'overlap',
  'north_az',
  'half_x',
  'half_y',
  'k_x',
  'k_y',
  's1_tilt',
  's1_cross',
  's1_roll',
  's1_point_x',
  's1_point_y',
  's2_tilt',
  's2_cross',
  's2_roll',
  's2_point_x',
  's2_point_y',
] as const;

export type CalKey = (typeof CAL_KEYS)[number];
export type Calibration = Record<CalKey, number>;

/** Výchozí hodnoty firmwaru (překryv ~18°, model čočky z bubble diagramu datasheetu). */
export const DEFAULT_CALIBRATION: Calibration = {
  overlap: 18,
  north_az: 0,
  half_x: 54.5,
  half_y: 41.5,
  k_x: 0.085,
  k_y: 0.07,
  s1_tilt: 0,
  s1_cross: 0,
  s1_roll: 0,
  s1_point_x: 0,
  s1_point_y: 0,
  s2_tilt: 0,
  s2_cross: 0,
  s2_roll: 0,
  s2_point_x: 0,
  s2_point_y: 0,
};

/** Kalibrace se zdrojem: zařízení (`eeprom`/`default`/`modified`), soubor… */
export interface CalibrationInfo {
  values: Calibration;
  source: string;
}

export interface AllSkyDisplay {
  mode: AllSkyMode;
  blend: AllSkyBlend;
  /** Pohled zespodu na oblohu (klasický all-sky snímek: východ vlevo). */
  eastLeft: boolean;
  /** Zenitová vzdálenost na okraji kruhu [°]. */
  zenithMax: number;
}

export const DEFAULT_DISPLAY: AllSkyDisplay = { mode: 'calibrated', blend: 'feather', eastLeft: true, zenithMax: 90 };

function isCalKey(key: string): key is CalKey {
  return (CAL_KEYS as readonly string[]).includes(key);
}

/** Doplní chybějící/neplatné hodnoty výchozími. */
export function normalizeCalibration(value: unknown): Calibration {
  const out = { ...DEFAULT_CALIBRATION };
  if (value && typeof value === 'object') {
    for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
      if (isCalKey(key) && typeof v === 'number' && Number.isFinite(v)) out[key] = v;
    }
  }
  return out;
}

/** `$ALLSKY,1,<source>,key=value,...` → kalibrace, nebo null. */
export function parseAllSkyLine(line: string): CalibrationInfo | null {
  const parts = line.trim().split(',').map((p) => p.trim());
  if (parts[0] !== '$ALLSKY' || parts[1] !== '1' || parts.length < 4) return null;
  const values: Partial<Calibration> = {};
  for (const item of parts.slice(3)) {
    const eq = item.indexOf('=');
    if (eq < 0) continue;
    const key = item.slice(0, eq);
    const v = Number(item.slice(eq + 1));
    if (isCalKey(key) && item.slice(eq + 1) !== '' && Number.isFinite(v)) values[key] = v;
  }
  if (Object.keys(values).length === 0) return null;
  return { source: parts[2], values: normalizeCalibration(values) };
}

/** Řádek `$ALLSKY` pro danou kalibraci (např. z JSON API vieweru). */
export function formatAllSkyLine(info: CalibrationInfo): string {
  return `$ALLSKY,1,${info.source},${CAL_KEYS.map((k) => `${k}=${info.values[k]}`).join(',')}`;
}

/** Příkazy pro zápis změněných hodnot do zařízení (+ uložení do EEPROM). */
export function calibrationCommands(next: Calibration, current: Calibration | null): string[] {
  const cmds = CAL_KEYS.filter((k) => !current || Math.abs(current[k] - next[k]) > 5e-4).map(
    (k) => `allsky_set ${k} ${next[k].toFixed(4)}`,
  );
  return [...cmds, 'allsky_save'];
}

// ---------------------------------------------------------------------------
// Geometrie
// ---------------------------------------------------------------------------

export interface Geometry {
  cal: Calibration;
  display: AllSkyDisplay;
}

function halfAngles(g: Geometry): [number, number] {
  return g.display.mode === 'calibrated' ? [g.cal.half_x, g.cal.half_y] : [FOV_X_TYP / 2, FOV_Y_TYP / 2];
}

/** Náklon optické osy senzoru (0/1) od zenitu [°]. */
export function sensorTilt(g: Geometry, sensor: number): number {
  return halfAngles(g)[1] - g.cal.overlap / 2 + (sensor === 0 ? g.cal.s1_tilt : g.cal.s2_tilt);
}

const RAD = Math.PI / 180;

/**
 * Pozice (řádek r, sloupec c; i neceločíselné) na čipu → bod v rovině obrazu
 * (kruh o poloměru 1, y nahoru = sever) a zenitová vzdálenost [°].
 */
export function projectPixel(g: Geometry, sensor: number, r: number, c: number, rows: number, cols: number) {
  const u = ((c + 0.5) / cols) * 2 - 1;
  const v = ((r + 0.5) / rows) * 2 - 1;
  const [hx, hy] = halfAngles(g);
  const p = sensor === 0 ? 's1' : 's2';
  const cal = g.cal;
  let tx = hx * u;
  let ty = hy * v;
  if (g.display.mode === 'calibrated') {
    tx = hx * u * (1 + cal.k_x * v * v) + cal[`${p}_point_x`];
    ty = hy * v * (1 + cal.k_y * u * u) + cal[`${p}_point_y`];
  }
  const clamp = (a: number) => Math.max(-89, Math.min(89, a)) * RAD;
  let x = Math.tan(clamp(tx));
  let y = Math.tan(clamp(ty));
  const n = Math.sqrt(x * x + y * y + 1);
  x /= n;
  y /= n;
  let z = 1 / n;
  // roll kolem optické osy
  const a = cal[`${p}_roll`] * RAD;
  [x, y] = [x * Math.cos(a) - y * Math.sin(a), x * Math.sin(a) + y * Math.cos(a)];
  // vychýlení napříč (kolem osy Y)
  const b = cal[`${p}_cross`] * RAD;
  [x, z] = [x * Math.cos(b) + z * Math.sin(b), -x * Math.sin(b) + z * Math.cos(b)];
  // náklon od zenitu kolem osy X: senzor 1 k −Y, senzor 2 k +Y
  const t = sensorTilt(g, sensor) * RAD * (sensor === 0 ? 1 : -1);
  [y, z] = [y * Math.cos(t) - z * Math.sin(t), y * Math.sin(t) + z * Math.cos(t)];

  const zenith = Math.acos(Math.max(-1, Math.min(1, z))) / RAD;
  const az = (Math.atan2(x, y) / RAD + cal.north_az + 720) % 360;
  const rr = zenith / g.display.zenithMax;
  return {
    px: rr * Math.sin(az * RAD) * (g.display.eastLeft ? -1 : 1),
    py: rr * Math.cos(az * RAD),
    zenith,
    az,
  };
}

/** Bod v rovině obrazu → výška a azimut [°]. */
export function planeToAltAz(g: Geometry, px: number, py: number): { alt: number; az: number } {
  const sx = g.display.eastLeft ? -px : px;
  return { alt: 90 - Math.hypot(sx, py) * g.display.zenithMax, az: ((Math.atan2(sx, py) / RAD) + 360) % 360 };
}

export interface AllSkyMap {
  size: number;
  rows: number;
  cols: number;
  /** Pro každý senzor: výstupní pixel (řádek 0 = dole/jih) → index pixelu senzoru, −1 = nic. */
  idx: [Int32Array, Int32Array];
  /** Váha pro „feather“ (klesá k okraji čipu ve směru švu). */
  weight: [Float32Array, Float32Array];
}

/** Předpočítá mapování výstupních pixelů na pixely senzorů. */
export function buildAllSkyMap(g: Geometry, rows: number, cols: number, size = 301): AllSkyMap {
  const n = size;
  const idx: [Int32Array, Int32Array] = [new Int32Array(n * n).fill(-1), new Int32Array(n * n).fill(-1)];
  const weight: [Float32Array, Float32Array] = [new Float32Array(n * n), new Float32Array(n * n)];
  const [hx, hy] = halfAngles(g);
  const pixDeg = Math.max((2 * hx) / cols, (2 * hy) / rows) * 1.3;
  const outDeg = (2 * g.display.zenithMax) / n;
  const s = Math.min(24, Math.max(4, Math.ceil((2 * pixDeg) / outDeg)));
  for (let sensor = 0; sensor < 2; sensor++) {
    for (let r = 0; r < rows; r++) {
      for (let i = 0; i < s; i++) {
        const rr = r + (i + 0.5) / s - 0.5;
        const v = ((rr + 0.5) / rows) * 2 - 1;
        const w = Math.max(0.02, Math.min(1, 1 - Math.abs(v)));
        for (let c = 0; c < cols; c++) {
          for (let j = 0; j < s; j++) {
            const cc = c + (j + 0.5) / s - 0.5;
            const p = projectPixel(g, sensor, rr, cc, rows, cols);
            if (p.zenith > g.display.zenithMax) continue;
            const ix = Math.round(((p.px + 1) / 2) * (n - 1));
            const iy = Math.round(((p.py + 1) / 2) * (n - 1));
            if (ix < 0 || ix >= n || iy < 0 || iy >= n) continue;
            const o = iy * n + ix;
            idx[sensor][o] = r * cols + c;
            weight[sensor][o] = w;
          }
        }
      }
    }
  }
  return { size: n, rows, cols, idx, weight };
}

/** Oba snímky (NaN/null = bez dat) → obraz size×size po řádcích, řádek 0 = dole. */
export function projectFrames(
  map: AllSkyMap,
  frames: (Float32Array | null)[],
  blend: AllSkyBlend,
): Float32Array {
  const n = map.size * map.size;
  const out = new Float32Array(n).fill(NaN);
  const stride = map.rows * map.cols;
  const value = (sensor: number, o: number) => {
    const frame = frames[sensor];
    const k = map.idx[sensor][o];
    return frame && frame.length === stride && k >= 0 ? frame[k] : NaN;
  };
  for (let o = 0; o < n; o++) {
    const a = value(0, o);
    const b = value(1, o);
    const okA = Number.isFinite(a);
    const okB = Number.isFinite(b);
    if (!okA && !okB) continue;
    if (blend === 'sensor1') out[o] = okA ? a : b;
    else if (blend === 'sensor2') out[o] = okB ? b : a;
    else if (okA && okB) {
      const wa = blend === 'feather' ? map.weight[0][o] : 1;
      const wb = blend === 'feather' ? map.weight[1][o] : 1;
      out[o] = (a * wa + b * wb) / (wa + wb);
    } else out[o] = okA ? a : b;
  }
  return out;
}

/** Zdrojové pixely senzorů pro bod (px, py) v rovině obrazu. */
export function lookupSources(map: AllSkyMap, px: number, py: number): { sensor: number; row: number; col: number }[] {
  if (Math.hypot(px, py) > 1) return [];
  const n = map.size;
  const ix = Math.round(((px + 1) / 2) * (n - 1));
  const iy = Math.round(((py + 1) / 2) * (n - 1));
  if (ix < 0 || ix >= n || iy < 0 || iy >= n) return [];
  const out: { sensor: number; row: number; col: number }[] = [];
  for (let sensor = 0; sensor < 2; sensor++) {
    const k = map.idx[sensor][iy * n + ix];
    if (k >= 0) out.push({ sensor, row: Math.floor(k / map.cols), col: k % map.cols });
  }
  return out;
}

/** Obrys zorného pole senzoru v rovině obrazu (uzavřená lomená čára). */
export function sensorOutline(g: Geometry, sensor: number, rows: number, cols: number, steps = 24): [number, number][] {
  const pts: [number, number][] = [];
  const lo = -0.5;
  const edge = (r: number, c: number) => {
    const p = projectPixel(g, sensor, r, c, rows, cols);
    pts.push([p.px, p.py]);
  };
  for (let i = 0; i < steps; i++) edge(lo, lo + (i / steps) * cols);
  for (let i = 0; i < steps; i++) edge(lo + (i / steps) * rows, cols - 0.5);
  for (let i = 0; i < steps; i++) edge(rows - 0.5, cols - 0.5 - (i / steps) * cols);
  for (let i = 0; i < steps; i++) edge(rows - 0.5 - (i / steps) * rows, lo);
  pts.push(pts[0]);
  return pts;
}

export function sensorCenter(g: Geometry, sensor: number, rows: number, cols: number): [number, number] {
  const p = projectPixel(g, sensor, (rows - 1) / 2, (cols - 1) / 2, rows, cols);
  return [p.px, p.py];
}
