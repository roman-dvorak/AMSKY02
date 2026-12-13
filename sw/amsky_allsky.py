"""All-sky projekce dvou MLX90642 (AMSKY02) do kruhového obrazu oblohy.

Geometrie
---------
Každý senzor má 32 sloupců (osa X, typ. FOV 110°) a 24 řádků (osa Y, typ.
FOV 75° u varianty BCA). Oba senzory jsou nakloněné od zenitu na opačné
strany podél osy Y, takže dohromady pokryjí pás cca 110° × 150°. Šev mezi
nimi leží u zenitu: poslední řádek senzoru 1 sousedí s prvním řádkem
senzoru 2 (stejně jako v obdélníkovém zobrazení vieweru).

Lokální souřadnice zařízení: +Z zenit, +Y směr, kam míří senzor 2, +X osa
sloupců senzoru (doprava při pohledu senzorem). Azimut osy +Y vůči severu
se zadává parametrem ``north_azimuth``.

Režimy
------
``simple``      – úhel dopadu roste lineárně s indexem pixelu, celkový rozsah
                  odpovídá typickému FOV z datasheetu (110° × 75°).
``calibrated``  – model zkreslení podle bubble diagramu z datasheetu
                  (MLX90642BCA, Figure 23): krajní pixely sahají dál a rohy
                  se „rozevírají“ (polštářovité zkreslení), plus kompenzace
                  chyby zamíření optické osy (datasheet: max ±6°) pro každý
                  senzor. Volitelně lze místo modelu načíst změřenou tabulku
                  úhlů pro každý pixel (``pixel_table``, .npz).

Model úhlu dopadu pixelu (u, v ∈ <-1, 1> na okrajích čipu)::

    θx = half_x · u · (1 + k_x · v²) + point_x
    θy = half_y · v · (1 + k_y · u²) + point_y

Překryv senzorů ``overlap`` [°] určuje náklon: tilt = half_y − overlap/2
(0 = okraje se potkají přesně v zenitu, kladný = překryv, záporný = mezera).
K tomu se přičítá individuální ``tilt_offset`` každého senzoru (mechanická
odchylka montáže), ``cross_offset`` (vychýlení napříč) a ``roll``.

Výstup je azimutální ekvidistantní projekce: poloměr ∝ zenitová vzdálenost.

Kalibrační konstanty (překryv, azimut, model čočky, montáž a zamíření
senzorů) jsou uložené v EEPROM zařízení a firmware je posílá zprávou
``$ALLSKY`` (viz ``parse_allsky_line`` a ``DEVICE_KEYS``). Režim, slučování
překryvu a orientace zobrazení jsou jen nastavení vieweru.
"""

from __future__ import annotations

import json
import math
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Optional, Sequence

import numpy as np

MODES = ("simple", "calibrated")
BLENDS = ("feather", "average", "sensor1", "sensor2")

# Typické FOV MLX90642BCA (datasheet, Table 22)
FOV_X_TYP = 110.0
FOV_Y_TYP = 75.0

# Odhad z bubble diagramu (Figure 23): středy krajních pixelů ve středním
# řádku ±53°, v rozích ±57° (X) a ±42° (Y), krajní řádky uprostřed ±40°.
CAL_HALF_X = 54.5
CAL_HALF_Y = 41.5
CAL_K_X = 0.085
CAL_K_Y = 0.07


@dataclass
class SensorMount:
    """Montáž a individuální kalibrace jednoho senzoru (vše ve stupních)."""
    tilt_offset: float = 0.0   # přídavek k náklonu od zenitu (+ = dál od zenitu)
    cross_offset: float = 0.0  # vychýlení optické osy napříč (kolem osy Y, + = k +X)
    roll: float = 0.0          # pootočení kolem optické osy
    point_x: float = 0.0       # chyba zamíření optické osy v X (jen calibrated)
    point_y: float = 0.0       # chyba zamíření optické osy v Y (jen calibrated)


@dataclass
class LensModel:
    """Parametry zkreslení pro režim calibrated."""
    half_x: float = CAL_HALF_X
    half_y: float = CAL_HALF_Y
    k_x: float = CAL_K_X
    k_y: float = CAL_K_Y


@dataclass
class AllSkyConfig:
    mode: str = "simple"
    overlap: float = 18.0         # překryv senzorů u zenitu [°]
    north_azimuth: float = 0.0    # azimut osy +Y (směr senzoru 2) od severu přes východ [°]
    east_left: bool = True        # pohled zespodu na oblohu (klasický all-sky: V vlevo)
    blend: str = "feather"        # jak sloučit pixely v oblasti překryvu
    zenith_max: float = 90.0      # zenitová vzdálenost na okraji kruhu [°]
    size: int = 301               # rozlišení výstupu [px]
    lens: LensModel = field(default_factory=LensModel)
    sensors: list = field(default_factory=lambda: [SensorMount(), SensorMount()])
    pixel_table: str = ""         # .npz s ax1, ay1, ax2, ay2 [°] (rows × cols), jen calibrated

    # --- serializace ---

    def to_dict(self) -> dict:
        return asdict(self)

    def to_json(self) -> str:
        return json.dumps(self.to_dict(), indent=2)

    @classmethod
    def from_dict(cls, data: dict) -> "AllSkyConfig":
        cfg = cls()
        if not isinstance(data, dict):
            return cfg
        for key in ("mode", "blend", "pixel_table"):
            if isinstance(data.get(key), str):
                setattr(cfg, key, data[key])
        for key in ("overlap", "north_azimuth", "zenith_max"):
            if isinstance(data.get(key), (int, float)):
                setattr(cfg, key, float(data[key]))
        if isinstance(data.get("size"), int):
            cfg.size = max(51, min(1001, data["size"]))
        if isinstance(data.get("east_left"), bool):
            cfg.east_left = data["east_left"]
        if cfg.mode not in MODES:
            cfg.mode = "simple"
        if cfg.blend not in BLENDS:
            cfg.blend = "feather"
        lens = data.get("lens")
        if isinstance(lens, dict):
            for key in ("half_x", "half_y", "k_x", "k_y"):
                if isinstance(lens.get(key), (int, float)):
                    setattr(cfg.lens, key, float(lens[key]))
        sensors = data.get("sensors")
        if isinstance(sensors, list):
            for i, s in enumerate(sensors[:2]):
                if not isinstance(s, dict):
                    continue
                for key in ("tilt_offset", "cross_offset", "roll", "point_x", "point_y"):
                    if isinstance(s.get(key), (int, float)):
                        setattr(cfg.sensors[i], key, float(s[key]))
        return cfg

    @classmethod
    def from_json(cls, text: str) -> "AllSkyConfig":
        try:
            return cls.from_dict(json.loads(text))
        except (ValueError, TypeError):
            return cls()

    # --- odvozené hodnoty ---

    def half_angles(self) -> tuple:
        """Úhel dopadu na okraji čipu (u=±1 / v=±1) pro aktuální režim."""
        if self.mode == "calibrated":
            return self.lens.half_x, self.lens.half_y
        return FOV_X_TYP / 2, FOV_Y_TYP / 2

    def tilt(self, sensor: int) -> float:
        """Náklon optické osy senzoru (0 nebo 1) od zenitu [°]."""
        return self.half_angles()[1] - self.overlap / 2 + self.sensors[sensor].tilt_offset


# ---------------------------------------------------------------------------
# Kalibrační konstanty v zařízení ($ALLSKY / allsky_set)
# ---------------------------------------------------------------------------

_SENSOR_KEYS = (("tilt", "tilt_offset"), ("cross", "cross_offset"), ("roll", "roll"),
                ("point_x", "point_x"), ("point_y", "point_y"))

#: klíč ve firmware → (cesta v AllSkyConfig)
DEVICE_KEYS = {
    "overlap": ("overlap",),
    "north_az": ("north_azimuth",),
    "half_x": ("lens", "half_x"),
    "half_y": ("lens", "half_y"),
    "k_x": ("lens", "k_x"),
    "k_y": ("lens", "k_y"),
}
for _s in (1, 2):
    for _dev, _attr in _SENSOR_KEYS:
        DEVICE_KEYS[f"s{_s}_{_dev}"] = ("sensors", _s - 1, _attr)


def _resolve(cfg: AllSkyConfig, path: tuple):
    obj = cfg
    for part in path[:-1]:
        obj = obj[part] if isinstance(part, int) else getattr(obj, part)
    return obj, path[-1]


def parse_allsky_line(line: str) -> Optional[dict]:
    """``$ALLSKY,<format>,<source>,key=value,...`` → {"source": str, "values": {key: float}}."""
    s = line.strip()
    if not s.startswith("$ALLSKY,"):
        return None
    parts = [p.strip() for p in s.split(",")]
    if len(parts) < 3 or parts[1] != "1":
        return None
    values = {}
    for item in parts[3:]:
        key, sep, val = item.partition("=")
        if not sep or key not in DEVICE_KEYS:
            continue
        try:
            v = float(val)
        except ValueError:
            continue
        if math.isfinite(v):
            values[key] = v
    if not values:
        return None
    return {"source": parts[2], "values": values}


def device_calibration(cfg: AllSkyConfig) -> dict:
    """Kalibrační konstanty z konfigurace ve tvaru klíčů firmware."""
    out = {}
    for key, path in DEVICE_KEYS.items():
        obj, attr = _resolve(cfg, path)
        out[key] = float(getattr(obj, attr))
    return out


def apply_device_calibration(cfg: AllSkyConfig, values: dict) -> AllSkyConfig:
    """Nová konfigurace = ``cfg`` s kalibračními konstantami přepsanými z ``values``."""
    new = AllSkyConfig.from_dict(cfg.to_dict())
    for key, value in values.items():
        path = DEVICE_KEYS.get(key)
        if path is None:
            continue
        obj, attr = _resolve(new, path)
        setattr(obj, attr, float(value))
    return new


# ---------------------------------------------------------------------------
# Geometrie
# ---------------------------------------------------------------------------

def _bilinear(table: np.ndarray, r: np.ndarray, c: np.ndarray) -> np.ndarray:
    """Bilineární interpolace (s lineární extrapolací na okrajích) v tabulce rows × cols."""
    rows, cols = table.shape
    r0 = np.clip(np.floor(r).astype(int), 0, max(rows - 2, 0))
    c0 = np.clip(np.floor(c).astype(int), 0, max(cols - 2, 0))
    r1 = np.minimum(r0 + 1, rows - 1)
    c1 = np.minimum(c0 + 1, cols - 1)
    fr = r - r0
    fc = c - c0
    top = table[r0, c0] * (1 - fc) + table[r0, c1] * fc
    bot = table[r1, c0] * (1 - fc) + table[r1, c1] * fc
    return top * (1 - fr) + bot * fr


def load_pixel_table(path: str, rows: int, cols: int) -> Optional[list]:
    """Načte změřené úhly dopadu [(ax, ay), (ax, ay)] pro oba senzory, jinak None."""
    if not path:
        return None
    try:
        with np.load(Path(path).expanduser()) as data:
            out = []
            for s in (1, 2):
                ax = np.asarray(data[f"ax{s}"], dtype=np.float64)
                ay = np.asarray(data[f"ay{s}"], dtype=np.float64)
                if ax.shape != (rows, cols) or ay.shape != (rows, cols):
                    return None
                out.append((ax, ay))
            return out
    except (OSError, KeyError, ValueError):
        return None


def incidence_angles(cfg: AllSkyConfig, sensor: int, r: np.ndarray, c: np.ndarray,
                     rows: int, cols: int, table: Optional[list] = None) -> tuple:
    """Úhly dopadu (θx, θy) [°] pro (i neceločíselné) pozice řádku r a sloupce c."""
    if cfg.mode == "calibrated" and table is not None:
        ax, ay = table[sensor]
        return _bilinear(ax, r, c), _bilinear(ay, r, c)
    u = (c + 0.5) / cols * 2 - 1
    v = (r + 0.5) / rows * 2 - 1
    hx, hy = cfg.half_angles()
    if cfg.mode == "calibrated":
        mount = cfg.sensors[sensor]
        tx = hx * u * (1 + cfg.lens.k_x * v * v) + mount.point_x
        ty = hy * v * (1 + cfg.lens.k_y * u * u) + mount.point_y
        return tx, ty
    return hx * u, hy * v


def sensor_directions(cfg: AllSkyConfig, sensor: int, r: np.ndarray, c: np.ndarray,
                      rows: int, cols: int, table: Optional[list] = None) -> tuple:
    """Jednotkové vektory (x, y, z) v lokálních souřadnicích zařízení."""
    tx, ty = incidence_angles(cfg, sensor, r, c, rows, cols, table)
    tx = np.radians(np.clip(tx, -89.0, 89.0))
    ty = np.radians(np.clip(ty, -89.0, 89.0))
    x = np.tan(tx)
    y = np.tan(ty)
    n = np.sqrt(x * x + y * y + 1.0)
    x, y, z = x / n, y / n, 1.0 / n

    mount = cfg.sensors[sensor]
    # roll kolem optické osy (Z senzoru)
    a = math.radians(mount.roll)
    x, y = x * math.cos(a) - y * math.sin(a), x * math.sin(a) + y * math.cos(a)
    # vychýlení napříč (kolem osy Y)
    b = math.radians(mount.cross_offset)
    x, z = x * math.cos(b) + z * math.sin(b), -x * math.sin(b) + z * math.cos(b)
    # náklon od zenitu kolem osy X: senzor 1 k −Y, senzor 2 k +Y
    t = math.radians(cfg.tilt(sensor)) * (1 if sensor == 0 else -1)
    y, z = y * math.cos(t) - z * math.sin(t), y * math.sin(t) + z * math.cos(t)
    return x, y, z


def directions_to_plane(cfg: AllSkyConfig, x, y, z) -> tuple:
    """Lokální vektory → (px, py) v rovině obrazu (kruh o poloměru 1), zenit, azimut [°]."""
    zenith = np.degrees(np.arccos(np.clip(z, -1.0, 1.0)))
    az = (np.degrees(np.arctan2(x, y)) + cfg.north_azimuth) % 360.0
    rr = zenith / cfg.zenith_max
    a = np.radians(az)
    px = rr * np.sin(a) * (-1.0 if cfg.east_left else 1.0)
    py = rr * np.cos(a)
    return px, py, zenith, az


def plane_to_altaz(cfg: AllSkyConfig, px: float, py: float) -> tuple:
    """Bod v rovině obrazu → (výška, azimut) [°]."""
    sx = -px if cfg.east_left else px
    rr = math.hypot(sx, py)
    az = math.degrees(math.atan2(sx, py)) % 360.0
    return 90.0 - rr * cfg.zenith_max, az


# ---------------------------------------------------------------------------
# Projektor
# ---------------------------------------------------------------------------

class AllSkyProjector:
    """Předpočítaná mapa výstupní pixel → pixel senzoru; projekce snímku je pak jen indexace."""

    def __init__(self, cfg: AllSkyConfig, rows: int, cols: int):
        self.cfg = cfg
        self.rows = rows
        self.cols = cols
        self.table = load_pixel_table(cfg.pixel_table, rows, cols) if cfg.mode == "calibrated" else None
        n = cfg.size
        self.size = n
        self.idx = np.full((2, n, n), -1, dtype=np.int32)
        self.weight = np.zeros((2, n, n), dtype=np.float32)
        self._build()

    def _samples(self) -> int:
        """Podvzorkování pixelu tak, aby ve výstupu nevznikaly díry."""
        hx, hy = self.cfg.half_angles()
        pix_deg = max(2 * hx / self.cols, 2 * hy / self.rows) * 1.3
        out_deg = 2 * self.cfg.zenith_max / self.size
        return int(min(24, max(4, math.ceil(2.0 * pix_deg / out_deg))))

    def _build(self):
        rows, cols, n = self.rows, self.cols, self.size
        s = self._samples()
        sub = (np.arange(s) + 0.5) / s - 0.5
        rr = (np.arange(rows)[:, None] + sub[None, :]).ravel()
        cc = (np.arange(cols)[:, None] + sub[None, :]).ravel()
        R, C = np.meshgrid(rr, cc, indexing="ij")
        pix = np.rint(R).astype(np.int32) * cols + np.rint(C).astype(np.int32)
        v = (R + 0.5) / rows * 2 - 1
        # váha pro „feather“: klesá k okraji čipu ve směru švu
        w = np.clip(1.0 - np.abs(v), 0.02, 1.0).astype(np.float32)
        for sensor in (0, 1):
            x, y, z = sensor_directions(self.cfg, sensor, R, C, rows, cols, self.table)
            px, py, zen, _ = directions_to_plane(self.cfg, x, y, z)
            ok = zen <= self.cfg.zenith_max
            ix = np.rint((px[ok] + 1) / 2 * (n - 1)).astype(np.int32)
            iy = np.rint((py[ok] + 1) / 2 * (n - 1)).astype(np.int32)
            inside = (ix >= 0) & (ix < n) & (iy >= 0) & (iy < n)
            ix, iy = ix[inside], iy[inside]
            self.idx[sensor, iy, ix] = pix[ok][inside]
            self.weight[sensor, iy, ix] = w[ok][inside]

    def project(self, frames: Sequence[Optional[np.ndarray]]) -> np.ndarray:
        """Oba snímky (rows × cols, NaN = bez dat) → obraz size × size, řádek 0 = jih/dole."""
        n = self.size
        acc = np.zeros((n, n), dtype=np.float64)
        wsum = np.zeros((n, n), dtype=np.float64)
        blend = self.cfg.blend
        values = []
        for sensor in (0, 1):
            frame = frames[sensor] if sensor < len(frames) else None
            val = np.full((n, n), np.nan)
            if frame is not None and frame.shape == (self.rows, self.cols):
                m = self.idx[sensor] >= 0
                val[m] = np.asarray(frame, dtype=np.float64).ravel()[self.idx[sensor][m]]
            values.append(val)
        if blend in ("sensor1", "sensor2"):
            first = 0 if blend == "sensor1" else 1
            out = values[first].copy()
            fill = np.isnan(out)
            out[fill] = values[1 - first][fill]
            return out.astype(np.float32)
        for sensor in (0, 1):
            val = values[sensor]
            m = np.isfinite(val)
            w = self.weight[sensor] if blend == "feather" else np.ones((n, n), dtype=np.float32)
            acc[m] += val[m] * w[m]
            wsum[m] += w[m]
        out = np.full((n, n), np.nan, dtype=np.float32)
        m = wsum > 0
        out[m] = acc[m] / wsum[m]
        return out

    def lookup(self, px: float, py: float, frames: Sequence[Optional[np.ndarray]] = ()) -> Optional[dict]:
        """Info o bodě (px, py) v rovině obrazu: výška/azimut a zdrojové pixely senzorů."""
        if math.hypot(px, py) > 1.0:
            return None
        n = self.size
        ix = int(round((px + 1) / 2 * (n - 1)))
        iy = int(round((py + 1) / 2 * (n - 1)))
        if not (0 <= ix < n and 0 <= iy < n):
            return None
        alt, az = plane_to_altaz(self.cfg, px, py)
        sources = []
        for sensor in (0, 1):
            k = int(self.idx[sensor, iy, ix])
            if k < 0:
                continue
            row, col = divmod(k, self.cols)
            value = float("nan")
            if sensor < len(frames) and frames[sensor] is not None:
                value = float(frames[sensor][row, col])
            sources.append({"sensor": sensor + 1, "row": row, "col": col, "value": value})
        return {"alt": alt, "az": az, "sources": sources}

    def outline(self, sensor: int, steps: int = 24) -> tuple:
        """Obrys zorného pole senzoru v rovině obrazu (uzavřená lomená čára)."""
        rows, cols = self.rows, self.cols
        lo_r, hi_r, lo_c, hi_c = -0.5, rows - 0.5, -0.5, cols - 0.5
        t = np.linspace(0, 1, steps, endpoint=False)
        r = np.concatenate([np.full_like(t, lo_r), lo_r + t * (hi_r - lo_r),
                            np.full_like(t, hi_r), hi_r - t * (hi_r - lo_r), [lo_r]])
        c = np.concatenate([lo_c + t * (hi_c - lo_c), np.full_like(t, hi_c),
                            hi_c - t * (hi_c - lo_c), np.full_like(t, lo_c), [lo_c]])
        x, y, z = sensor_directions(self.cfg, sensor, r, c, rows, cols, self.table)
        px, py, _, _ = directions_to_plane(self.cfg, x, y, z)
        return px, py

    def boresight(self, sensor: int) -> tuple:
        """Poloha středu čipu senzoru v rovině obrazu."""
        r = np.array([(self.rows - 1) / 2])
        c = np.array([(self.cols - 1) / 2])
        x, y, z = sensor_directions(self.cfg, sensor, r, c, self.rows, self.cols, self.table)
        px, py, _, _ = directions_to_plane(self.cfg, x, y, z)
        return float(px[0]), float(py[0])


def altitude_circle(cfg: AllSkyConfig, altitude: float, steps: int = 180) -> tuple:
    """Kružnice konstantní výšky v rovině obrazu."""
    rr = (90.0 - altitude) / cfg.zenith_max
    a = np.linspace(0, 2 * np.pi, steps + 1)
    return rr * np.cos(a), rr * np.sin(a)


def cardinal_positions(cfg: AllSkyConfig, radius: float = 1.07) -> list:
    """[(text, px, py)] pro světové strany na okraji kruhu."""
    out = []
    for name, az in (("N", 0.0), ("E", 90.0), ("S", 180.0), ("W", 270.0)):
        a = math.radians(az)
        px = radius * math.sin(a) * (-1.0 if cfg.east_left else 1.0)
        py = radius * math.cos(a)
        out.append((name, px, py))
    return out
