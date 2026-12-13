# AMSKY01 Software Tools

Tools for working with AMSKY01 sensors (MLX90641, SHT4x, TSL2591).

## Real-time Monitoring Tools

### `amsky_viewer.py`
GUI visualizer with PyQt/PyQtGraph for real-time data display:
- IR thermal map from MLX90641 (12×16 pixels)
- Temperature and humidity from SHT4x including dew point
- Light from TSL2591 including SQM
- Sensor parameters (Vdd, Ta, IR map corners)

**Usage:**
```bash
python amsky_viewer.py --port /dev/ttyACM0 --baud 115200
python amsky_viewer.py --port /dev/ttyACM0 --debug  # with communication output
python amsky_viewer.py --replay log.h5 --allsky calibrated  # all-sky circle
```

**All-sky projection** (`View → Projection`, Ctrl+1/2/3; geometry `View → All-sky geometry…`, Ctrl+G):
both MLX90642 frames are projected into one sky circle (azimuthal equidistant, radius ∝ zenith distance)
with altitude circles, cardinal points and the field-of-view outline of each sensor. Hovering shows
altitude/azimuth and the source pixel(s) of each sensor.

- *Simple* – incidence angle linear in pixel index, typical FOV 110° × 75° (MLX90642BCA).
- *Calibrated* – distortion model fitted to the datasheet bubble diagram
  (`θx = Hx·u·(1+kx·v²)`, `θy = Hy·v·(1+ky·u²)`, u, v ∈ ⟨−1, 1⟩ at the chip edges), plus per-sensor
  pointing error compensation (datasheet: up to ±6°). A measured per-pixel table can replace the model:
  `.npz` with arrays `ax1, ay1, ax2, ay2` (degrees, 24 × 32).
- *Sensor overlap* sets the tilt of both sensors (`tilt = Hy − overlap/2`; 0 = edges meet at the zenith,
  negative = gap). Each sensor additionally has tilt/cross offset and roll for mounting errors.
  Overlapping pixels are blended (feather / average / sensor 1 or 2 on top).

The view switch (*Sensor grid / All-sky simple / All-sky calibrated*, outlines, *Geometry…*) is right above the map.

Calibration constants (overlap, sensor 2 azimuth, lens model, per-sensor mounting and pointing) live in the
device EEPROM: the firmware sends them as `$ALLSKY` after `$HELLO`, the viewer applies them and stores them
in the HDF5 log as the file attribute `allsky_calibration`, so replays use the same geometry. In
*Geometry…* use *Write to device* to save edited constants (`allsky_set` + `allsky_save`). Without a device
or a log attribute the last known values from the viewer settings are used (default overlap 18°);
`--allsky-config FILE.json` loads them from a file (same keys as `amsky_allsky.AllSkyConfig`).
Display options (mode, blending, east left/right, circle edge) are only viewer settings.
The projection code is in `amsky_allsky.py` (numpy only).

---

### `amsky_cli.py`
CLI viewer with curses interface + automatic CSV logging:
- Real-time sensor data display in terminal
- Automatic data saving to CSV files
- Log file rotation every 10 minutes

**Usage:**
```bash
python amsky_cli.py --port /dev/ttyACM0 --baud 115200
```

**Dependencies:** `pyserial`, `curses`

---

## Log Analysis Tools

### `amsky_plot.py`
Plot graphs from saved CSV logs:
- Support for multiple files simultaneously
- Interactive mode with auto-refresh
- Export to PNG

**Usage:**
```bash
amsky-plot sensor_logs/latest.csv
amsky-plot --interactive --refresh 30 sensor_logs/*.csv
amsky-plot --output myplot.png sensor_logs/data.csv
```

**Dependencies:** `pandas`, `matplotlib`, `numpy`

---

### `plot_latest.sh`
Bash wrapper for quick log plotting:
```bash
./plot_latest.sh              # Plot latest log
./plot_latest.sh --all        # Plot all logs
./plot_latest.sh specific.csv # Plot specific file
```

---

## UART Message Format

Device communicates via UART at 115200 baud (configurable). Messages:

- `$thrmap,<192 values>` - IR thermal map (12×16 pixels)
- `$cloud,<TL>,<TR>,<BL>,<BR>,<CENTER>` - Corners and center of IR map
- `$cloud_meta,<Vdd>,<Ta>` - Voltage and temperature of MLX90641
- `$hygro,<temp>,<humidity>,<dew_point>` - Temperature, humidity, dew point
- `$light,<lux>,<full>,<ir>,<gain>,<int_time>,<sqm>` - Light and SQM

---

## Installing Dependencies

```bash
pip install pyserial numpy pyqtgraph PyQt5 pandas matplotlib
```
